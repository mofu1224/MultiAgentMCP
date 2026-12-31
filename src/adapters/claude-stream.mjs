// Claude向け実行アダプター（full-access会話）。公式CLIの `--input-format stream-json` を会話ごとの長寿命プロセスとして使い、
// 同じプロセスへ新しいユーザー入力だけを送って継続する。既定では--no-session-persistenceでディスクに会話を保存しない。
// persist指定の会話だけClaude Code自身の会話記録へ残し、--resume・--fork-sessionで再開・分岐する。
// 取消は制御要求 interrupt。モデル変更はset_model、Effort変更はapply_flag_settings（get_settingsで照合）。
// 入力にはuuidを付け、CLIの受領通知（command_lifecycle / 再送されたuserメッセージ）で「どの入力の結果か」を対応付ける。
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnLongLived } from "../proc.mjs";
import { usageDelta } from "../usage.mjs";
import { claudeFailure, isoTime } from "../failure.mjs";
import { awaitTurn, lineReader, cancelledBeforeInput } from "./session.mjs";
import { sameClaudeModel } from "../providers/claude-models.mjs";

/** resume: { id, fork, at }（atは分岐する位置のメッセージID）。persistで新しく作る会話（分岐を含む）はsessionIdを先に決め、応答前に落ちても追跡できるようにする。 */
export function buildClaudeStreamArgs({ model, effort, persist = false, interactive = false, sessionId, resume = null }) {
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages",
    ...(persist ? [] : ["--no-session-persistence"]),
    ...(resume ? ["--resume", resume.id, ...(resume.fork ? ["--fork-session"] : []),
      ...(resume.fork && resume.at ? ["--resume-session-at", resume.at] : [])] : []),
    ...(persist && sessionId && (!resume || resume.fork) ? ["--session-id", sessionId] : []),
    "--dangerously-skip-permissions", "--permission-mode", "bypassPermissions",
    // 子から別のMCP（このMultiAgentMCPを含む）へ再委譲しない。標準ツールは既定のまま使う。
    ...(interactive ? ["--permission-prompt-tool", "stdio"] : []),
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }),
    "--model", model];
  if (effort) args.push("--effort", effort);
  return args;
}

/** 構造化出力はプロセス単位のため、ターンごとのSchemaは指示＋Runner側のJSON Schema検証で扱う。 */
export function withSchemaInstruction(prompt, jsonSchema) {
  if (!jsonSchema) return prompt;
  return `${prompt}\n\n# 出力の厳守事項\n最終応答は次のJSON Schemaに適合するJSONオブジェクトだけを出力する（前後に文章やコードフェンスを付けない）。\n${JSON.stringify(jsonSchema)}`;
}

// 許可リスト（モデル・Effort）や固定制御（権限・MCP・設定）を会話の途中で変える操作、認証の操作、
// 1回の結果で終わらず動き続ける操作は、親からのコマンド実行では受け付けない。
export const CLAUDE_DENIED_COMMANDS = Object.freeze(["model", "effort", "fast", "advisor", "config", "settings", "permissions",
  "mcp", "login", "logout", "remote-control", "goal", "loop", "resume", "plugin", "reload-plugins"]);

/** 道具の入力のうち、何をしているかが分かる項目を1つ選ぶ。 */
export function claudeToolDetail(input) {
  for (const key of ["command", "file_path", "notebook_path", "path", "pattern", "query", "url", "description", "skill"])
    if (typeof input?.[key] === "string" && input[key]) return input[key];
  return "";
}

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** 使用量のうち加算できる数値だけを足す（途中指示で複数の結果に分かれたターンの合算用）。 */
function addUsage(a, b) {
  const out = { ...a };
  for (const [key, value] of Object.entries(b || {})) out[key] = typeof value === "number" && typeof out[key] === "number" ? out[key] + value : value;
  return out;
}

export async function openClaudeSession({ command = "claude", prefixArgs = [], model, effort, cwd, permission, env, signal,
  persist = false, interactive = false, resume = null, usageBaseline = null, startupTimeoutMs = 60000 }) {
  if (permission !== "full-access") throw new Error("Claude stream-jsonアダプターはfull-access会話専用です");
  const plannedId = persist && (!resume || resume.fork) ? randomUUID() : null;
  const proc = spawnLongLived({ command, args: [...prefixArgs, ...buildClaudeStreamArgs({ model, effort, persist, interactive, resume, sessionId: plannedId })], cwd, env });
  let closed = false, current = null, init = null, stderrTail = "", activeModel = model, activeEffort = effort, dead = null;
  let nativeId = resume && !resume.fork ? resume.id : null, commands = null;
  let lifecycleSeen = false, replaySeen = false;
  // total_cost_usdは会話の累計で、再開後も引き継がれる。分岐では引き継がれるかがCLIの状態で変わるため、前回の累計を不明とする。
  // 累計が不明な最初の1回は、CLIが前回の結果以降の費用を報告しない限り、費用を出さない（累計を1回分と偽らない）。
  let lastCost = !resume ? 0 : resume.fork ? null : usageBaseline?.costUsd ?? null;
  let checkpoint; // 直近の応答のメッセージID（分岐の位置）。未観測はundefined、消去後はnull
  let rateLimit = null; // 直近に通知された契約の利用枠の状態
  // 子が背景で動かしている作業（run_in_background等）。終わるとCLIが自発的に続きのターンを始め、その応答は依頼の結果とは別に届く。
  let backgroundTasks = [], lastTurnId = null, onFollowUp = null;
  const previousIds = new Set();
  const followUp = ev => {
    if (!lastTurnId || (!ev.result && !ev.is_error)) return;
    onFollowUp?.({ turnId: lastTurnId, text: String(ev.result ?? ""), ok: !ev.is_error, usage: ev.usage || {} });
  };
  const controls = new Map();
  proc.child.stderr.setEncoding("utf8");
  proc.child.stderr.on("data", d => { stderrTail = (stderrTail + d).slice(-2000); });
  proc.exited.then(exit => {
    // 待機中に終了した場合も記録し、次のターンを期限まで待たせず即座に失敗させる。
    dead = `claudeが終了しました (${exit.code ?? exit.signal ?? exit.error}) ${stderrTail.slice(-300)}`;
    if (!closed) current?.reject(new Error(dead));
    for (const resolve of [...controls.values()]) resolve({ subtype: "closed" });
  });
  const send = message => proc.child.stdin.write(`${JSON.stringify(message)}\n`);
  /** 制御要求を送り、対応するcontrol_responseを待つ。期限内に応答が無ければ失敗。 */
  const control = (request, timeoutMs = 15000) => new Promise(resolve => {
    if (dead || !proc.alive) return resolve({ subtype: "closed" });
    const id = randomUUID();
    const timer = setTimeout(() => { controls.delete(id); resolve({ subtype: "timeout" }); }, timeoutMs);
    controls.set(id, response => { clearTimeout(timer); controls.delete(id); resolve(response); });
    send({ type: "control_request", request_id: id, request });
  });
  const notifyControl = request => send({ type: "control_request", request_id: randomUUID(), request });

  /** 会話ID。/clear等でCLIが新しい会話へ移った場合も追跡し、古いIDは削除用に残す。 */
  const observeSession = id => {
    if (typeof id !== "string" || !id || id === nativeId) return;
    if (nativeId) { if (persist) previousIds.add(nativeId); checkpoint = null; }
    nativeId = id;
  };
  /** CLIが入力を読んだことを記録する。消費された途中指示は、以後の結果に反映される。 */
  const consumed = (uuid, state = "started") => {
    if (!current || !uuid || state === "queued") return;
    if (uuid === current.uuid) {
      if (state !== "cancelled") current.acked = true;
      else if (current.interrupted && !current.acked) current.resolve({ ok: false, aborted: true, text: "", error: "中断されました" });
      return;
    }
    if (!current.steers.has(uuid)) return;
    current.steers.delete(uuid);
    if (state !== "cancelled" && current.held) current.running = true; // 続きのターンが始まった
    // 結果の後に未処理の途中指示が取り消された場合、次の結果は来ないため保留中の結果で終える。
    if (state === "cancelled" && !current.steers.size && current.held && !current.running) current.finish(current.held);
  };

  // Claudeの質問は権限照会と同じ経路で届く。質問専用ツール以外にallowを返さない。
  function handleRequest({ request_id, request }) {
    const turn = current, items = request?.input?.questions;
    const reply = response => send({ type: "control_response", response: { subtype: "success", request_id, response } });
    const deny = () => reply({ behavior: "deny", message: "No input provided by the parent." });
    if (!interactive || !turn?.verified || turn.mismatch || turn.interrupted || turn.signal?.aborted
      || request?.subtype !== "can_use_tool" || request.tool_name !== "AskUserQuestion" || !request.tool_use_id
      || !turn.askTools.delete(request.tool_use_id) || !Array.isArray(items) || items.length > 8
      || new Set(items.map(q => q?.question)).size !== items.length) return deny();
    const accepted = turn.onEvent?.({ turnId: turn.turnId, type: "question", key: request_id, items,
      respond: values => {
        if (current !== turn || turn.signal?.aborted || closed || dead) throw new Error("この質問は終了しました");
        if (!values) return deny();
        const answers = Object.fromEntries(items.map((q, i) => [q.question, values[i].join(", ")]));
        reply({ behavior: "allow", updatedInput: { questions: items, answers } });
      } });
    if (!accepted) deny();
  }

  lineReader(proc.child.stdout, line => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === "control_request") return handleRequest(ev);
    if (ev.type === "control_cancel_request") return current?.onEvent?.({ type: "question_withdrawn", turnId: current.turnId, key: ev.request_id });
    if (ev.type === "control_response") { controls.get(ev.response?.request_id)?.(ev.response); return; }
    if (ev.type === "command_lifecycle") { lifecycleSeen = true; consumed(ev.command_uuid, ev.state); return; }
    if (ev.type === "rate_limit_event") { rateLimit = ev.rate_limit_info || rateLimit; return; }
    if (ev.type === "system" && ev.subtype === "init") {
      init = { model: ev.model ?? null, permissionMode: ev.permissionMode ?? null, sessionId: ev.session_id ?? null };
      observeSession(ev.session_id);
      if (current) current.running = true;
      if (current && !current.verified) {
        current.verified = true;
        const problems = [];
        if (!sameClaudeModel(init.model, current.model) && !String(init.model).startsWith(current.model)) problems.push(`model=${init.model}`);
        if (init.permissionMode !== "bypassPermissions") problems.push(`permissionMode=${init.permissionMode}`);
        if (problems.length) {
          current.mismatch = `実効設定が要求と一致しません: ${problems.join(", ")}`;
          notifyControl({ subtype: "interrupt" });
        }
      }
      current?.onEvent?.({ turnId: current.turnId, type: "turn_started" });
      return;
    }
    if (ev.type === "user" && ev.isReplay && ev.uuid) { replaySeen = true; consumed(ev.uuid); }
    if (ev.type === "system" && ev.subtype === "background_tasks_changed") backgroundTasks = (ev.tasks || []).filter(t => t && !t.ambient)
      .map(t => ({ type: String(t.task_type), description: String(t.description || "").slice(0, 200) }));
    if (!current) { // ターン外の出力は状態へ反映しない
      if (ev.type !== "result") return;
      if (typeof ev.total_cost_usd === "number") lastCost = ev.total_cost_usd;
      return followUp(ev);
    }
    const emit = event => current.onEvent?.({ turnId: current.turnId, ...event });
    if (ev.type === "system" && ev.subtype === "status" && ev.compact_result && ev.compact_result !== "success") current.compactError = String(ev.compact_error || ev.compact_result);
    if (ev.type === "system" && ev.subtype === "compact_boundary") current.compacted = ev.compact_metadata || {};
    if (ev.type === "tool_progress") emit({ type: "activity" });
    if (ev.type === "system" && ev.subtype === "api_retry") emit({ type: "activity", retry: {
      reason: ev.usage_limit ? "usage_limit" : claudeFailure({ category: ev.error, status: ev.error_status, terminalReason: "api_error" })?.kind,
      attempt: ev.attempt, maxAttempts: ev.max_retries, delayMs: ev.retry_delay_ms, resetsAt: isoTime(ev.usage_limit?.resets_at) } });
    const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
    for (const block of blocks) {
      if (ev.type === "assistant" && !ev.parent_tool_use_id && block.type === "tool_use" && block.name === "AskUserQuestion")
        current.askTools.add(block.id);
      if (block.type === "tool_use" && ["Bash", "PowerShell"].includes(block.name)) current.shell.add(block.id);
      const target = block.type === "tool_use" && EDIT_TOOLS.has(block.name) && (block.input?.file_path || block.input?.notebook_path);
      if (target) current.edits.set(block.id, target);
      if (block.type === "tool_result" && current.edits.has(block.tool_use_id) && !block.is_error) current.changed.add(current.edits.get(block.tool_use_id));
      // 子がさらに内部のサブエージェントへ任せた作業は、任せた道具（Task等）の実行中として見える。
      if (block.type === "tool_use") emit({ type: "activity", ...(!ev.parent_tool_use_id && { tool: { id: block.id, name: block.name, detail: claudeToolDetail(block.input) } }) });
      if (block.type === "tool_result") emit({ type: "activity", ...(!ev.parent_tool_use_id && { done: block.tool_use_id }) });
      if (block.type === "text" && ev.type === "assistant" && !ev.parent_tool_use_id && !ev.error) emit({ type: "activity", message: block.text });
      if (block.type === "tool_result" && current.shell.has(block.tool_use_id) && !block.is_error) current.toolUsage.successfulShellCalls++;
    }
    if (ev.type === "assistant") {
      emit({ type: "item_completed", itemType: "assistant" });
      if (ev.uuid && !ev.parent_tool_use_id) checkpoint = ev.uuid;
      if (!ev.parent_tool_use_id) current.errorCategory = ev.error ?? null;
      const u = ev.message?.usage;
      if (u && !ev.parent_tool_use_id && u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) > 0)
        current.usedTokens = u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    }
    if (ev.type !== "result") return;
    const cost = typeof ev.total_cost_usd === "number" ? ev.total_cost_usd : null;
    const since = ev.model_usage_since_last_result && Object.values(ev.model_usage_since_last_result);
    const turnCost = since?.every(m => typeof m?.costUSD === "number") ? since.reduce((sum, m) => sum + m.costUSD, 0)
      : cost === null || lastCost === null ? undefined : usageDelta({ cost }, { cost: lastCost }).cost;
    if (cost !== null) lastCost = cost;
    current.running = false;
    // 送った入力をCLIがまだ読んでいない間の結果は、背景タスクの完了等でCLIが自発的に始めたターンのもの。取り違えない。
    if (!current.acked && (lifecycleSeen || (replaySeen && !current.isCommand))) return followUp(ev);
    current.toolUsage.shellCalls = current.shell.size;
    const modelUsage = ev.modelUsage || {};
    const usage = { ...(ev.usage || {}), ...(turnCost !== undefined && { total_cost_usd_equivalent: turnCost }), num_turns: ev.num_turns };
    const windowTokens = modelUsage[init?.model]?.contextWindow ?? null;
    const held = current.held;
    const base = { text: [held?.text, ev.result ?? ""].filter(Boolean).join("\n\n"), structured: ev.structured_output,
      usage: held ? addUsage(held.usage, usage) : usage,
      ...(backgroundTasks.length && { backgroundTasks }),
      ...(current.usedTokens && { context: { usedTokens: current.usedTokens, windowTokens } }),
      // modelUsageは会話の累計のため、このターンのモデルは照合済みのinit応答から取る。
      modelUsed: init?.model || current.model, modelsObserved: Object.keys(modelUsage) };
    if (current.mismatch) {
      emit({ type: "turn_completed", error: current.mismatch });
      current.settle({ ...base, ok: false, error: current.mismatch, broken: current.mismatch });
    } else if (current.interrupted) {
      emit({ type: "turn_aborted", reason: "interrupted" });
      // 取り消せなかった途中指示が残ると、CLIが勝手に次のターンを始める。その会話のプロセスは続けて使わない。
      current.settle({ ...base, ok: false, aborted: true, error: "中断されました",
        ...(current.steers.size && { broken: "取消後も途中指示が子に残ったため子プロセスを終了しました" }) });
    } else if (ev.is_error || ev.subtype !== "success") {
      const error = ev.result || ev.errors?.join?.("; ") || ev.subtype || "error";
      const failure = claudeFailure({ category: current.errorCategory, status: ev.api_error_status, terminalReason: ev.terminal_reason, rateLimit });
      current.finish({ ...base, ok: false, error: String(error), ...(failure && { failure }) });
    } else if (current.steers.size) {
      current.held = { ...base, ok: true }; // 未処理の途中指示は続けて実行されるため、その結果まで同じターンとして待つ
    } else current.finish({ ...base, ok: true });
  });

  const close = async () => {
    if (!closed) {
      closed = true;
      current?.reject(new Error("セッションを終了しました"));
      for (const resolve of [...controls.values()]) resolve({ subtype: "closed" });
    }
    await proc.stop();
  };

  // 再開・分岐は、存在しない会話IDでCLIが終了する。最初の入力を送る前に初期化応答で確認する。
  if (resume) {
    const abort = signal && new Promise(resolve => {
      if (signal.aborted) resolve({ subtype: "aborted" });
      else signal.addEventListener("abort", () => resolve({ subtype: "aborted" }), { once: true });
    });
    const ready = await Promise.race([control({ subtype: "initialize" }, startupTimeoutMs), ...(abort ? [abort] : [])]);
    if (ready.subtype !== "success") {
      await Promise.race([proc.exited, new Promise(resolve => setTimeout(resolve, 500))]); // 終了理由（stderr）を待つ
      await close().catch(() => {});
      const reason = ready.subtype === "aborted" ? "取り消されました" : stderrTail.trim().slice(-300) || ready.error || ready.subtype;
      const hint = /No conversation found/i.test(reason)
        ? "。最初の入力の保存前に終了した場合は復元できません。作業場所の変更を確認してから新しい会話で続けてください" : "";
      throw new Error(`Claudeの会話を再開できません（${reason}）${hint}`);
    }
    commands = ready.response?.commands ?? null;
  }

  async function switchEffort(wanted) {
    if (!wanted || !activeEffort) return "Effortの指定の有無は会話中に変更できません。新しい会話を開始してください";
    const changed = await control({ subtype: "apply_flag_settings", settings: { effortLevel: wanted } });
    const applied = changed.subtype === "success" ? await control({ subtype: "get_settings" }) : null;
    if (applied?.subtype === "success" && applied.response?.applied?.effort === wanted) { activeEffort = wanted; return null; }
    if (changed.subtype === "success") await control({ subtype: "apply_flag_settings", settings: { effortLevel: activeEffort } });
    return `Effortを切り替えられませんでした（${changed.error || applied?.response?.applied?.effort || changed.subtype}）。会話は以前のEffortのままです`;
  }

  async function runTurn({ turnId, model: turnModel, effort: turnEffort, signal, interruptGraceMs, onEvent }, content, { isCommand = false } = {}) {
    if (closed) throw new Error("セッションは終了しています");
    if (current) throw new Error("同じ会話で同時ターンは実行できません");
    if (dead || !proc.alive) { const reason = dead || "claudeが終了しています"; return { ok: false, error: reason, broken: reason }; }
    if (signal?.aborted) return cancelledBeforeInput(); // 取消済みのターンの入力を子へ送らない
    if (turnModel !== activeModel) {
      const switched = await control({ subtype: "set_model", model: turnModel });
      if (switched.subtype !== "success" || !sameClaudeModel(switched.response?.model, turnModel))
        return { ok: false, error: `モデルを切り替えられませんでした（${switched.error || switched.subtype}）。会話は以前のモデルのままです` };
      activeModel = turnModel;
    }
    if ((turnEffort ?? null) !== (activeEffort ?? null)) {
      const error = await switchEffort(turnEffort);
      if (error) return { ok: false, error };
    }
    // 切替の応答待ちの間に取り消された場合も入力を送らない（切替済みのモデル・Effortは次のターンで使う）。
    if (signal?.aborted) return cancelledBeforeInput();
    let resolveEnded, rejectEnded;
    const ended = new Promise((resolve, reject) => { resolveEnded = resolve; rejectEnded = reject; });
    // 毎ターンのinit応答で実効モデル・権限を照合する（切替後も要求どおりかを確認）。
    current = { turnId, signal, askTools: new Set(), uuid: randomUUID(), model: activeModel, onEvent, isCommand, acked: false, running: false, steers: new Set(), held: null,
      verified: false, interrupted: false, mismatch: null, compacted: null, compactError: null, errorCategory: null, usedTokens: 0, shell: new Set(), edits: new Map(), changed: new Set(),
      toolUsage: { shellCalls: 0, successfulShellCalls: 0 }, resolve: resolveEnded, reject: rejectEnded };
    const state = current;
    // 結果と同じ読取りに自発的な続きのターンの出力が含まれることがある。確定した時点で、以後の出力をこのターンのものとして扱わない。
    state.settle = result => { lastTurnId = turnId; if (current === state) current = null; state.resolve(result); };
    state.finish = result => {
      onEvent?.({ turnId, type: "turn_completed", ...(result.error && { error: result.error }) });
      state.settle(result);
    };
    try {
      send({ type: "user", uuid: state.uuid, message: { role: "user", content } });
      const result = await awaitTurn(ended, { signal, graceMs: interruptGraceMs,
        interrupt: () => {
          state.interrupted = true;
          // 未処理の途中指示を先に取り消す（中断の後に、残った指示で新しいターンが始まらないようにする）。
          for (const uuid of [...(state.acked ? [] : [state.uuid]), ...state.steers]) notifyControl({ subtype: "cancel_async_message", message_uuid: uuid });
          notifyControl({ subtype: "interrupt" });
        },
        kill: close });
      return { ...result, toolUsage: state.toolUsage, changedFiles: [...state.changed], effective: session.effective, ...(state.compactError && { compactError: state.compactError }),
        ...(state.compacted && { compacted: state.compacted }) };
    } finally {
      if (current === state) current = null;
    }
  }

  async function listCommands({ refresh = false } = {}) {
    if (!commands || refresh) {
      const response = await control({ subtype: "initialize" });
      if (response.subtype !== "success" || !Array.isArray(response.response?.commands))
        throw new Error(`Claudeのコマンド一覧を取得できません（${response.error || response.subtype}）`);
      commands = response.response.commands;
    }
    return commands.filter(c => typeof c?.name === "string").map(c => ({ name: c.name,
      description: String(c.description || "").slice(0, 200), ...(c.argumentHint && { argumentHint: c.argumentHint }),
      ...(c.aliases?.length && { aliases: c.aliases }) }));
  }
  const denied = c => [c.name, ...(c.aliases || [])].some(name => CLAUDE_DENIED_COMMANDS.includes(name));

  const session = {
    // モデル切替はset_model、Effort切替はapply_flag_settings（反映をget_settingsで照合）。どちらも拒否されたら会話を壊さず失敗を返す。
    capabilities: { nativeContinuation: true, modelSwitch: true, effortSwitch: true, jsonSchema: "prompt-validated",
      persistence: persist ? "claude（会話記録へ保存。--resumeで再開）" : "none（--no-session-persistence。プロセス内のみ）" },
    get effective() {
      return { model: init?.model ?? "unreported", effort: activeEffort ? `${activeEffort}（CLI引数または設定変更。init応答で未報告）` : null,
        permissionMode: init?.permissionMode ?? "unreported", continuation: "native-process", verifiedBy: "system/init" };
    },
    get alive() { return !closed && !dead && proc.alive; },
    get pid() { return proc.child.pid; },
    get backgroundTasks() { return [...backgroundTasks]; },
    set onFollowUp(handler) { onFollowUp = handler; },
    get nativeId() { return nativeId; },
    get previousIds() { return [...previousIds]; },
    get checkpoint() { return checkpoint; },
    get usageBaseline() { return lastCost === null ? null : { costUsd: lastCost }; },
    async turn(opts) {
      const text = withSchemaInstruction(opts.prompt, opts.jsonSchema);
      return runTurn(opts, opts.images ? [...opts.images.map(({ type, data }) => ({
        type: "image", source: { type: "base64", media_type: type, data },
      })), { type: "text", text }] : text);
    },
    /**
     * 実行中のターンへ追加の指示を渡す（中断しない）。ツール実行の合間なら同じ応答に反映され、
     * 応答の生成中なら直後に続けて実行される。どちらも同じターンの結果にまとめる。
     */
    async steer({ turnId, text }) {
      const running = () => current && current.turnId === turnId && !current.interrupted;
      // 起動直後は受領通知がまだ届いていないだけの場合がある。CLIがターンを始めても通知が無ければ、未対応の版と判断する。
      for (let graceMs = 300; running() && !lifecycleSeen && !replaySeen && graceMs > 0;) {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (current?.running) graceMs -= 20;
      }
      if (!running()) throw new Error("実行中のターンがありません");
      if (!lifecycleSeen && !replaySeen) throw new Error("子が入力の受領を通知していないため、途中指示を追跡できません。ターンの完了後に送ってください");
      const uuid = randomUUID();
      current.steers.add(uuid);
      send({ type: "user", uuid, message: { role: "user", content: text } });
    },
    async listCommands(opts) { return (await listCommands(opts)).filter(c => !denied(c)); },
    /** スラッシュコマンド・スキルを1件実行する。一覧に無い名前は、通常の依頼として生成に回さず拒否する。 */
    async command(opts) {
      const { name, args = "" } = opts;
      if (closed) throw new Error("セッションは終了しています");
      if (dead || !proc.alive) { const reason = dead || "claudeが終了しています"; return { ok: false, error: reason, broken: reason }; }
      const find = list => list.find(c => c.name === name || c.aliases?.includes(name));
      let known;
      try { known = find(await listCommands()) || find(await listCommands({ refresh: true })); }
      catch (error) { return { ok: false, error: error.message }; }
      if (CLAUDE_DENIED_COMMANDS.includes(name) || (known && denied(known)))
        return { ok: false, error: `/${name} は許可リストや固定制御を変えるか、1回の結果で終わらない操作のため実行できません` };
      if (!known) return { ok: false, error: `コマンドが見つかりません: /${name}。list_agent_commandsで一覧を確認してください` };
      const { compacted, compactError, ...result } = await runTurn(opts, `/${name}${args.trim() ? ` ${args}` : ""}`, { isCommand: true });
      if (!result.ok) return result;
      if (compactError) return { ...result, ok: false, error: `会話履歴を圧縮できませんでした: ${compactError}` };
      if (compacted) return { ...result, text: `会話履歴を圧縮しました（${compacted.pre_tokens ?? "?"} → ${compacted.post_tokens ?? "?"} トークン）` };
      return { ...result, text: result.text || `/${known.name} を実行しました` };
    },
    close,
  };
  return session;
}

/** 契約の利用枠を読む（会話もモデル生成も行わない。会話記録も残さない）。 */
export async function readClaudeLimits({ command = "claude", prefixArgs = [], cwd, env, timeoutMs = 20000 } = {}) {
  const proc = spawnLongLived({ command, cwd, env, args: [...prefixArgs, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--no-session-persistence", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} })] });
  let timer, stderrTail = "";
  proc.child.stderr.setEncoding("utf8");
  proc.child.stderr.on("data", d => { stderrTail = (stderrTail + d).slice(-300); });
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("claudeが期限内に応答しません")), timeoutMs);
      proc.exited.then(() => reject(new Error(`claudeが終了しました ${stderrTail.trim()}`)));
      lineReader(proc.child.stdout, line => {
        let response;
        try { response = JSON.parse(line).response; } catch { return; }
        if (response?.request_id !== "limits") return;
        if (response.subtype === "success") resolve(response.response);
        else reject(new Error(response.error || "get_usageに未対応の版です"));
      });
      // 直近7日の会話記録の走査（利用傾向の分析）は時間がかかり、ここでは使わない。
      proc.child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "limits", request: { subtype: "get_usage", skip_behaviors: true } })}\n`);
    });
  } finally {
    clearTimeout(timer);
    await proc.stop();
  }
}

/** 保存した会話の記録を削除する。CLIに削除コマンドが無いため、記録場所にある完全一致のIDのファイル・フォルダだけを消す。 */
export function deleteClaudeSessions({ ids, configDir = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude") }) {
  const problems = [], projects = path.join(configDir, "projects");
  const wanted = ids.filter(id => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id));
  let folders = [];
  try { folders = readdirSync(projects, { withFileTypes: true }).filter(e => e.isDirectory()); }
  catch (error) { if (error.code !== "ENOENT") problems.push(error.message); }
  for (const folder of folders) for (const id of wanted) for (const name of [`${id}.jsonl`, id]) {
    try { rmSync(path.join(projects, folder.name, name), { recursive: true, force: true }); }
    catch (error) { problems.push(error.code || error.message); }
  }
  return problems.length ? `Claudeの会話記録を削除できませんでした: ${problems.join("; ")}` : null;
}
