// Antigravity CLI（agy）向け実行アダプター。公式CLIのヘッドレスprint mode（`--input-format stream-json`）だけを使い、
// ACP・ローカルの言語サーバー・認証情報には触れない。プロンプトはstdinの1行JSONで渡す（引数の長さ制限を避ける）。
//
// 実機（agy 1.5.31）で確認した挙動:
// - 起動直後に init（model・permission_mode）が出る。入力ごとに1ターン実行し、result を返して次の入力を待つ。
// - ヘッドレスでは承認が必要な操作を確認なしで通す。制限は権限規則の deny だけが効く（deny は allow・
//   --dangerously-skip-permissions・自動承認より優先）。ask 規則はターンを打ち切るため使わない。
// - 会話はディスクへ保存されるため、終了時に `agy conversations clean` と brain/<ID> で削除する。
// - 実行中ターンの中断要求は無い。取消時は子プロセスを終了し、その会話は継続不能にする。
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { runProcess, spawnLongLived, killTree } from "../proc.mjs";
import { awaitTurn, lineReader, cancelledBeforeInput } from "./session.mjs";
import { withSchemaInstruction } from "./claude-stream.mjs";

export const AGY_HOME = path.join(homedir(), ".gemini", "antigravity-cli");
// read-only: 編集（edit・notebookを含む書込み全般）・コマンド・MCPツール・ブラウザ操作を拒否する。読取とWeb取得は残る。
export const READ_ONLY_DENY = Object.freeze(["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)"]);
// full-access: 標準ツールは使えるが、MCPツールは拒否する（本MCPへの再委譲・画面操作系MCPを子から使わせない）。
export const FULL_ACCESS_DENY = Object.freeze(["mcp(*)"]);
const EXPECTED_MODE = Object.freeze({ "full-access": "always-proceed", "read-only": "request-review" });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INIT_TIMEOUT_MS = 60000;

export function requiredDeny(permission) {
  if (permission === "full-access") return FULL_ACCESS_DENY;
  if (permission === "read-only") return READ_ONLY_DENY;
  // agyの権限規則は deny が allow より優先されるため、「作業場所だけ書込み可」を表現できない（実機確認）。
  throw new Error(`agyは権限 ${permission} に対応しません（workspace-writeは作業場所外への書込みを制限できないため非対応）`);
}

/** ユーザーのagy設定からpermissionsだけを読む。--settingsで上書きしても利用者の規則を失わないよう合成に使う。 */
export function readUserPermissions(file = path.join(AGY_HOME, "settings.json")) {
  let raw;
  try { raw = readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`agyのユーザー設定を読めません: ${error.code || error.message}`);
  }
  let settings;
  try { settings = JSON.parse(raw.replace(/^﻿/, "")); }
  catch { throw new Error("agyのユーザー設定（settings.json）を解析できないため、権限規則を合成できません"); }
  const p = settings?.permissions;
  if (p == null) return {};
  if (typeof p !== "object" || Array.isArray(p)) throw new Error("agyのユーザー設定のpermissionsが想定外の形式です");
  for (const key of ["allow", "deny", "ask"])
    if (p[key] != null && (!Array.isArray(p[key]) || !p[key].every(rule => typeof rule === "string")))
      throw new Error(`agyのユーザー設定のpermissions.${key}が想定外の形式です`);
  return p;
}

/** このセッションだけに適用する設定（保存されない）。利用者のdenyに必要なdenyを足す。 */
export function agySettings(permission, user = {}) {
  const deny = [...new Set([...(user.deny || []), ...requiredDeny(permission)])];
  const settings = { permissions: { ...user, deny } };
  if (permission === "read-only") settings.toolPermission = "request-review";
  return settings;
}

export function buildAgyArgs({ model, permission, settings, jsonSchema }) {
  requiredDeny(permission);
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
    "--model", model, "--settings", JSON.stringify(settings)];
  if (permission === "full-access") args.push("--dangerously-skip-permissions");
  if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
  return args;
}

export const userMessage = content => `${JSON.stringify({ event: "user", message: { role: "user", content } })}\n`;

/** 起動前に、同じ設定でagyが認識する拒否規則を生成なしの `/permissions` で確認する。 */
export async function verifyAgyPermissions({ command, prefixArgs = [], settings, required, cwd, env, signal }) {
  const r = await runProcess({ command, args: [...prefixArgs, "-p", "/permissions", "--output-format", "json",
    "--settings", JSON.stringify(settings)], cwd, env, signal, timeoutMs: 60000 });
  let data;
  try { data = JSON.parse(r.stdout.trim()); } catch { /* 下で失敗 */ }
  const scopes = data?.command?.data?.permissions;
  if (r.code !== 0 || r.timedOut || !Array.isArray(scopes))
    throw new Error(`agyの実効権限規則を確認できません（exit=${r.code}${r.timedOut ? "・timeout" : ""}）${r.stderr.slice(-300)}`);
  const denied = new Set(scopes.flatMap(scope => Array.isArray(scope?.deny) ? scope.deny : []));
  const missing = required.filter(rule => !denied.has(rule));
  if (missing.length) throw new Error(`agyの実効権限規則に必要な拒否がありません: ${missing.join(", ")}`);
}

/** stream-jsonの状態。会話ID（本体・サブエージェント）とシェル実行の成否を集める。 */
export class AgyStream {
  constructor() { this.init = null; this.mainIds = new Set(); this.subagentIds = new Set(); this.shell = new Map(); }
  get toolUsage() {
    const calls = [...this.shell.values()];
    return { shellCalls: calls.length, successfulShellCalls: calls.filter(Boolean).length };
  }
  accept(ev) {
    const main = ev.conversation_id ?? ev.step_update?.conversation_id ?? ev.result?.conversation_id;
    if (typeof main === "string" && UUID.test(main)) this.mainIds.add(main);
    if (ev.event === "init")
      this.init = { model: ev.init?.model ?? null, permissionMode: ev.init?.permission_mode ?? null, conversationId: ev.conversation_id ?? null };
    const step = ev.step_update;
    if (!step) return;
    for (const sub of step.subagent_info?.subagents || [])
      if (typeof sub?.conversation_id === "string" && UUID.test(sub.conversation_id)) this.subagentIds.add(sub.conversation_id);
    if (step.step_type === "tool" && step.tool_name === "run_command" && (step.state === "DONE" || step.state === "ERROR"))
      this.shell.set(`${step.conversation_id}:${step.step_index}`,
        step.state === "DONE" && /exited with code 0\b/.test(String(step.tool_info?.output ?? "")));
  }
}

export function verifyAgyInit(init, { model, permission }) {
  if (!init) return ["initを受信していません"];
  const problems = [];
  if (init.model !== model) problems.push(`model=${init.model}`);
  if (init.permissionMode !== EXPECTED_MODE[permission]) problems.push(`permission_mode=${init.permissionMode}`);
  return problems;
}

/** result イベントを共通の結果へ変換する。途中終了・承認待ちの打ち切りは成功扱いにしない。 */
export function agyTurnResult(result) {
  const denied = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
  let error;
  if (!result) error = "agyが結果を返しませんでした";
  else if (result.status !== "SUCCESS") error = String(result.error || result.finished_reason || result.status || "error");
  else if (result.finished_reason) error = `ターンが途中で終了しました（${result.finished_reason}）`;
  else if (denied.length) error = `承認が必要な操作で停止しました（ヘッドレスでは承認できません）: ${denied.map(a => a?.display_name || a?.action).join(", ")}`;
  return { ok: !error, text: result?.response ?? "", structured: result?.structured_output,
    usage: { ...(result?.usage || {}), num_turns: result?.num_turns, duration_seconds: result?.duration_seconds },
    ...(error && { error }) };
}

/** この実行で作られた会話だけを削除する。本体は公式の clean（サブエージェントも同時に削除）、残る brain/<ID> は直接消す。 */
export async function deleteAgyConversations({ command, prefixArgs = [], mainIds = [], subagentIds = [], env, home = AGY_HOME }) {
  const mains = [...new Set(mainIds)].filter(id => UUID.test(id));
  const all = [...new Set([...mains, ...subagentIds])].filter(id => UUID.test(id));
  if (!all.length) return null;
  const problems = [];
  if (mains.length) {
    try {
      const r = await runProcess({ command, args: [...prefixArgs, "conversations", "clean", "-y", ...mains], env, timeoutMs: 60000 });
      if (r.code !== 0) problems.push(`conversations clean exit=${r.code} ${r.stderr.trim().slice(-200)}`);
    } catch (error) { problems.push(error.message); }
  }
  const brain = path.join(home, "brain");
  for (const id of all) {
    try { rmSync(path.join(brain, id), { recursive: true, force: true }); }
    catch (error) { problems.push(`brain/${id}: ${error.code || error.message}`); }
  }
  return problems.length ? `agyの会話記録を削除できませんでした: ${problems.join("; ")}` : null;
}

/**
 * agyの子プロセスを起動し、initで実効モデル・権限を照合してから返す。permissionはfull-access/read-only。
 * jsonSchemaを渡すとプロセス全体に --json-schema を適用する（単発実行用）。
 */
export async function openAgyProcess({ command = "agy", prefixArgs = [], model, effort, cwd, permission, env, signal,
  jsonSchema, home = AGY_HOME, initTimeoutMs = INIT_TIMEOUT_MS }) {
  if (effort) throw new Error("agyのモデルIDはEffortを含むため、effortは指定できません");
  const settings = agySettings(permission, readUserPermissions(path.join(home, "settings.json")));
  await verifyAgyPermissions({ command, prefixArgs, settings, required: requiredDeny(permission), cwd, env, signal });
  signal?.throwIfAborted();
  const proc = spawnLongLived({ command, args: [...prefixArgs, ...buildAgyArgs({ model, permission, settings, jsonSchema })], cwd, env });
  const stream = new AgyStream();
  let closed = false, cleaned = false, current = null, dead = null, stderrTail = "", onInit = null;
  proc.child.stderr.setEncoding("utf8");
  proc.child.stderr.on("data", d => { stderrTail = (stderrTail + d).slice(-2000); });
  proc.exited.then(exit => {
    dead = `agyが終了しました (${exit.code ?? exit.signal ?? exit.error}) ${stderrTail.trim().slice(-300)}`;
    onInit?.();
    if (closed || !current) return;
    if (current.interrupted) {
      const reason = "agyは実行中ターンの中断に対応しないため、取消時に子プロセスを終了しました";
      current.onEvent?.({ turnId: current.turnId, type: "turn_aborted", reason: "killed" });
      current.resolve({ ok: false, aborted: true, text: "", error: "取消のためagyを終了しました", broken: reason });
    } else current.reject(new Error(dead));
  });

  lineReader(proc.child.stdout, line => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    stream.accept(ev);
    if (ev.event === "init") { onInit?.(); return; }
    if (!current) return; // ターン外の出力は状態へ反映しない
    const emit = event => current.onEvent?.({ turnId: current.turnId, ...event });
    const step = ev.step_update;
    if (step?.state === "DONE" && step.step_type === "user_input") emit({ type: "turn_started" });
    else if (step && step.state !== "ACTIVE" && step.step_type !== "user_input") emit({ type: "item_completed", itemType: step.step_type });
    if (ev.event === "result") {
      const out = agyTurnResult(ev.result);
      emit({ type: "turn_completed", ...(out.error && { error: out.error }) });
      current.resolve({ ...out, modelUsed: stream.init?.model || model });
    }
  });

  const cleanup = async () => {
    if (cleaned) return null;
    cleaned = true;
    return deleteAgyConversations({ command, prefixArgs, mainIds: stream.mainIds, subagentIds: stream.subagentIds, env, home });
  };
  /** 子の終了を確認してから会話記録を削除する。削除の失敗は警告として返す。 */
  const close = async () => {
    if (!closed) { closed = true; current?.reject(new Error("セッションを終了しました")); }
    await proc.stop();
    return cleanup();
  };

  // 起動直後のinitで実効設定を照合する。不一致・未受信なら入力を送らずに停止する。
  if (!stream.init && !dead) {
    let timer, wake;
    await new Promise(resolve => {
      wake = resolve;
      onInit = resolve;
      timer = setTimeout(resolve, initTimeoutMs);
      signal?.addEventListener("abort", resolve, { once: true });
    });
    clearTimeout(timer);
    signal?.removeEventListener("abort", wake);
    onInit = null;
  }
  const problems = verifyAgyInit(stream.init, { model, permission });
  if (problems.length || signal?.aborted) {
    const warning = await close().catch(error => error.message);
    signal?.throwIfAborted();
    throw new Error(`${dead && !stream.init ? dead : `実効設定が要求と一致しません: ${problems.join(", ")}`}${warning ? `（${warning}）` : ""}`);
  }

  return {
    capabilities: { nativeContinuation: true, modelSwitch: false, effortSwitch: false, jsonSchema: "prompt-validated",
      persistence: "終了時に削除（agy conversations clean＋brain/<ID>）" },
    get effective() {
      return { model: stream.init?.model ?? "unreported", effort: null, permissionMode: stream.init?.permissionMode ?? "unreported",
        deniedRules: settings.permissions.deny, continuation: "native-process", verifiedBy: "init＋/permissions" };
    },
    async turn({ turnId, prompt, model: turnModel, effort: turnEffort, jsonSchema: turnSchema, signal: turnSignal, interruptGraceMs, onEvent }) {
      if (closed) throw new Error("セッションは終了しています");
      if (current) throw new Error("同じ会話で同時ターンは実行できません");
      if (dead || !proc.alive) { const reason = dead || "agyが終了しています"; return { ok: false, error: reason, broken: reason }; }
      if (turnModel !== model) return { ok: false, error: "この実行先は会話中のモデル変更に未対応です" };
      if (turnEffort) return { ok: false, error: "agyのモデルIDはEffortを含むため、effortは指定できません" };
      if (turnSignal?.aborted) return cancelledBeforeInput(); // 取消済みのターンの入力を子へ送らない
      let resolveEnded, rejectEnded;
      const ended = new Promise((resolve, reject) => { resolveEnded = resolve; rejectEnded = reject; });
      stream.shell.clear();
      current = { turnId, onEvent, interrupted: false, resolve: resolveEnded, reject: rejectEnded };
      const state = current;
      try {
        // プロセス単位の--json-schemaがある場合はそれに従い、無い場合はターンごとの指示＋Runner側の検証で扱う。
        proc.child.stdin.write(userMessage(jsonSchema ? prompt : withSchemaInstruction(prompt, turnSchema)));
        const result = await awaitTurn(ended, { signal: turnSignal, graceMs: interruptGraceMs,
          interrupt: () => { state.interrupted = true; killTree(proc.child); },
          kill: () => proc.stop({ graceMs: 0 }) });
        return { ...result, toolUsage: stream.toolUsage, effective: this.effective };
      } finally {
        if (current === state) current = null;
      }
    },
    close,
  };
}

/** full-access会話（native継続）用。制限権限は単発実行（provider.run）を使う。 */
export async function openAgySession(opts) {
  if (opts.permission !== "full-access") throw new Error("agy stream-jsonアダプターはfull-access会話専用です");
  const session = await openAgyProcess({ ...opts, jsonSchema: undefined });
  const close = session.close;
  // 子制御はcloseの戻り値を使わないため、会話記録の削除失敗はサーバーのstderrへ残す。
  session.close = async () => {
    const warning = await close();
    if (warning) process.stderr.write(`[multi-agent-mcp] ${warning}\n`);
  };
  return session;
}
