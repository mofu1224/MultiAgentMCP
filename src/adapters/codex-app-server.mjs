// OpenAI/Codex向け実行アダプター（full-access会話）。公式CLIの `codex app-server`（JSON-RPC over stdio）を
// 会話ごとの長寿命プロセスとして使い、thread/start（既定はephemeral）→ turn/start → turn/interrupt で継続・取消する。
// persist指定の会話だけ履歴をCodex自身の会話記録へ残し、thread/resume・thread/forkで再開・分岐する。
// 実行中の追加指示はturn/steer、ハーネスの操作（圧縮・レビュー・シェル・スキル等）は対応するapp-serverの要求で行う。
// これはCodex向けの接続方式であり、共通の子制御をapp-serverへ依存させるものではない。
import { spawnLongLived, runProcess } from "../proc.mjs";
import { awaitTurn, lineReader, cancelledBeforeInput } from "./session.mjs";
import { usageDelta } from "../usage.mjs";
import { codexFailure } from "../failure.mjs";
import { readFileSync } from "node:fs";

const CLIENT = { name: "multiagentmcp", title: null,
  version: JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version };

/** CLIが解決した一覧を使い、TOMLの記法・プロファイル・プロジェクト設定を独自解釈しない。 */
export function parseCodexMcpNames(stdout) {
  let rows;
  try { rows = JSON.parse(stdout); } catch { throw new Error("CodexのMCP設定一覧を解析できません"); }
  if (!Array.isArray(rows) || !rows.every(r => r && typeof r.name === "string" && r.name))
    throw new Error("CodexのMCP設定一覧の形式が不正です");
  return [...new Set(rows.map(r => r.name))];
}

const DISABLED_FEATURES = ["plugins", "apps", "computer_use", "hooks"].flatMap(f => ["--disable", f]);

export function buildAppServerArgs(mcpServers = [], interactive = false) {
  // 承認は常に不要、内部のマルチエージェントは無効（子からの再委譲をしない）。
  // ユーザーのMCP（multi-agent自身・画面操作系を含む）・プラグイン・アプリ・画面操作・フック・通知は子へ持ち込まない
  // （restrictedの `codex exec --ignore-user-config`、Claudeの空MCPと同じ扱い）。
  return ["app-server", "-c", 'approval_policy="never"', "-c", "agents.enabled=false",
    ...DISABLED_FEATURES, "-c", "notify=[]", ...(interactive ? ["-c", "features.default_mode_request_user_input=true"] : []),
    ...mcpServers.flatMap(name => {
      // -cのドット区切りは引用符を解釈しないため、名前はそのまま渡す。ドットを含む名前は無効化できないので起動しない。
      if (name.includes(".")) throw new Error(`Codexのユーザー設定のMCPサーバー「${name}」を子で無効化できません（名前にドットを含む）`);
      return ["-c", `mcp_servers.${name}.enabled=false`];
    })];
}

export function threadStartParams({ model, effort, cwd, persist = false }) {
  return { model, cwd, approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: !persist,
    ...(effort && { config: { model_reasoning_effort: effort } }) };
}

/** 会話を開く要求。resumeは { id, fork, at }（atは分岐に含める最後のターンID）。再開・分岐では履歴本文を受け取らない（巨大な1行の応答を避ける）。 */
export function openThreadRequest({ resume, ...options }) {
  if (!resume) return { method: "thread/start", params: threadStartParams(options) };
  const { ephemeral, ...params } = threadStartParams(options);
  return resume.fork
    ? { method: "thread/fork", params: { threadId: resume.id, ...params, ephemeral, excludeTurns: true, ...(resume.at && { lastTurnId: resume.at }) } }
    : { method: "thread/resume", params: { threadId: resume.id, ...params, excludeTurns: true } };
}

// 親が名前で呼べるハーネス操作。app-serverにはスラッシュコマンドの入口が無いため、対応する公式の要求へ割り当てる。
// モデル・設定・認証を変える操作は、許可リストと固定制御を迂回するため公開しない。
export const CODEX_COMMANDS = Object.freeze([
  { name: "compact", description: "会話履歴を要約して圧縮する" },
  { name: "review", description: "コードレビュー。引数なし=未コミットの変更、base <ブランチ>、commit <SHA>、それ以外は自由な指示", argumentHint: "[base <branch> | commit <sha> | <instructions>]" },
  { name: "shell", description: "会話のシェルでコマンドを直接実行し、結果を会話の文脈にも残す（モデル生成なし）", argumentHint: "<command>" },
  { name: "skills", description: "使えるスキルの一覧（モデル生成なし）" },
  { name: "skill", description: "スキルを名前で指定して実行する", argumentHint: "<name> [instructions]" },
  { name: "status", description: "会話の状態とトークン使用量（モデル生成なし）" },
  { name: "limits", description: "アカウントの利用枠の残り（モデル生成なし）" },
]);

export function reviewTarget(args = "") {
  const text = args.trim();
  if (!text) return { type: "uncommittedChanges" };
  const [, kind, value] = text.match(/^(base|commit)\s+(\S+)$/) || [];
  if (kind === "base") return { type: "baseBranch", branch: value };
  if (kind === "commit") return { type: "commit", sha: value, title: null };
  return { type: "custom", instructions: text };
}

/** 作業中の様子として親に見せる項目。推論・本文など、道具の使用でないものはnull。 */
export function codexTool(item) {
  switch (item?.type) {
    case "commandExecution": {
      // commandはシェルの起動引数を含むため、分かる場合は実際のコマンドだけを見せる。
      const [action, ...others] = item.commandActions || [];
      return { id: item.id, name: "shell", detail: action?.command && !others.length ? action.command : item.command };
    }
    case "fileChange": return { id: item.id, name: "edit", detail: (item.changes || []).map(c => c?.path).filter(Boolean).join(", ") };
    case "mcpToolCall": return { id: item.id, name: `${item.server}.${item.tool}` };
    case "dynamicToolCall": return { id: item.id, name: String(item.tool) };
    case "webSearch": return { id: item.id, name: "web_search", detail: item.query };
    case "contextCompaction": return { id: item.id, name: "compact" };
    default: return null;
  }
}

/** thread/start応答の実効値を要求と照合する。不一致は失敗として返し、別設定で続行しない。 */
export function verifyThreadStart(response, { model, effort, persist = false }) {
  const sandbox = response?.sandbox?.type ?? response?.sandbox ?? null;
  const effective = { model: response?.model ?? null, effort: response?.reasoningEffort ?? null,
    sandbox, approvalPolicy: response?.approvalPolicy ?? null, ephemeral: response?.thread?.ephemeral ?? null };
  const problems = [];
  if (effective.model !== model) problems.push(`model=${effective.model}`);
  if (effort && effective.effort !== effort) problems.push(`effort=${effective.effort}`);
  if (!/^danger-?full-?access$/i.test(String(sandbox))) problems.push(`sandbox=${JSON.stringify(sandbox)}`);
  if (effective.approvalPolicy !== "never") problems.push(`approvalPolicy=${JSON.stringify(effective.approvalPolicy)}`);
  if (effective.ephemeral !== !persist) problems.push(`ephemeral=${effective.ephemeral}`);
  return { effective, problems };
}

// app-serverが起動しても応答しない場合、実行全体の期限（既定15分）まで待たずに失敗させる。
export const STARTUP_TIMEOUT_MS = 60000;

/**
 * persist: 会話をCodexの会話記録へ残す。resume: { id, fork } で既存の会話を再開・分岐する。
 * usageBaseline: 再開する会話の、前回までの累計使用量（このターンの分を差分で求めるため）。
 */
export async function openCodexSession({ command = "codex", prefixArgs = [], model, effort, cwd, permission, env, signal,
  persist = false, interactive = false, resume = null, usageBaseline = null, startupTimeoutMs = STARTUP_TIMEOUT_MS }) {
  if (permission !== "full-access") throw new Error("codex app-serverアダプターはfull-access会話専用です");
  const configured = await runProcess({ command, args: [...prefixArgs, ...DISABLED_FEATURES, "mcp", "list", "--json"],
    cwd, env, signal, timeoutMs: 15000 });
  if (configured.code !== 0 || configured.aborted || configured.timedOut)
    throw new Error("CodexのMCP設定を確認できないため子を起動しません");
  const mcpServers = parseCodexMcpNames(configured.stdout);
  signal?.throwIfAborted();
  const proc = spawnLongLived({ command, args: [...prefixArgs, ...buildAppServerArgs(mcpServers, interactive)], cwd, env });
  let nextId = 1, closed = false, threadId = null, current = null, materialized = !!resume && !resume.fork, stderrTail = "", dead = null;
  // app-serverの使用量は会話全体の累計。最後に見た累計を覚え、ターンごとの使用量は差分で求める。
  let lastTotal = resume ? usageBaseline : {};
  let checkpoint; // 直近に終わったターンのID（分岐の位置）
  let limits = null; // 直近に通知されたアカウントの利用枠（差分通知のため、値のある項目だけ重ねる）
  const pending = new Map(), nativeToOurs = new Map();
  const fail = error => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    current?.reject(error);
  };
  proc.child.stderr.setEncoding("utf8");
  proc.child.stderr.on("data", d => { stderrTail = (stderrTail + d).slice(-2000); });
  proc.exited.then(exit => {
    // 待機中に終了した場合も記録し、以後の要求を期限まで待たせず即座に失敗させる。
    dead = `codex app-serverが終了しました (${exit.code ?? exit.signal ?? exit.error}) ${stderrTail.slice(-300)}`;
    if (!closed) fail(new Error(dead));
  });
  const send = message => proc.child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error("セッションは終了しています"));
    if (dead) return reject(new Error(dead));
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });

  function requestInput({ id, params }) {
    const turn = current, items = params?.questions;
    if (!interactive || !turn?.nativeId || turn.signal?.aborted || params?.threadId !== threadId || params.turnId !== turn.nativeId) return false;
    if (!Array.isArray(items) || items.length > 8 || items.some(q => typeof q?.id !== "string" || !q.id || q.isSecret)
      || new Set(items.map(q => q.id)).size !== items.length) return false;
    return turn.onEvent?.({ turnId: turn.turnId, type: "question", key: id,
      items: items.map(q => ({ question: q.question, header: q.header, options: q.options, allowOther: !!q.isOther || !q.options?.length })),
      respond: values => {
        if (current !== turn || turn.signal?.aborted || dead || closed) throw new Error("この質問は終了しました");
        const answers = values ? Object.fromEntries(items.map((q, i) => [q.id, { answers: values[i] }])) : {};
        send({ id, result: { answers } });
      } });
  }

  function serverRequest(message) {
    if (message.method === "item/tool/requestUserInput" && interactive) {
      // turn/start応答と質問が同じ読取りに入る場合も、ターンIDの照合後に渡す。
      if (current?.nativeId === null && message.params?.threadId === threadId) {
        current.buffer.push(() => serverRequest(message));
        return;
      }
      if (requestInput(message)) return;
    }
    // 未対応の要求（操作の承認等）は拒否する。
    send({ id: message.id, error: { code: -32601, message: "multiagentmcp: server requests are not supported" } });
  }

  const onNotification = (method, params) => {
    const native = params?.turnId ?? params?.turn?.id ?? null;
    if (params?.threadId && threadId && params.threadId !== threadId) { // 別スレッド（レビュー用の内部会話等）
      current?.onEvent?.({ turnId: current.turnId, type: "activity" }); // 内容は混ぜず、動いていることだけを伝える
      return;
    }
    if (method === "thread/tokenUsage/updated" && !current) lastTotal = params.tokenUsage?.total ?? lastTotal;
    if (method === "account/rateLimits/updated") {
      const update = Object.fromEntries(Object.entries(params?.rateLimits || {}).filter(([, v]) => v !== null));
      limits = update.limitId && limits?.limitId && update.limitId !== limits.limitId ? update : { ...limits, ...update };
      return;
    }
    if (!current) return;
    // 圧縮・シェルの要求は応答でターンIDを返さないため、直後のturn/startedのIDをこのターンのものとして採用する。
    if (method === "turn/started" && native && current.adopt && current.nativeId === null && !nativeToOurs.has(native))
      current.adopt(native);
    if ((native || method === "serverRequest/resolved") && current.nativeId === null) {
      current.buffer.push(() => onNotification(method, params));
      return;
    }
    const ours = native ? nativeToOurs.get(native) : current.turnId;
    const emit = event => current.onEvent?.({ turnId: ours ?? "unknown", ...event });
    if (native && native !== current.nativeId) {
      if (method === "thread/tokenUsage/updated") lastTotal = params.tokenUsage?.total ?? lastTotal;
      emit({ type: "late", method });
      return;
    }
    switch (method) {
      case "serverRequest/resolved": emit({ type: "question_withdrawn", key: params.requestId }); break;
      case "turn/started": emit({ type: "turn_started" }); break;
      case "item/started": { const tool = codexTool(params.item); if (tool) emit({ type: "activity", tool }); break; }
      case "turn/plan/updated": emit({ type: "activity", plan: params.plan }); break;
      case "item/completed":
        if (params.item?.type === "agentMessage") current.lastMessage = params.item.text ?? "";
        if (params.item?.type === "commandExecution") {
          current.toolUsage.shellCalls++;
          if (params.item.exitCode === 0 || params.item.exit_code === 0) current.toolUsage.successfulShellCalls++;
          if (params.item.source === "userShell")
            current.shell = { output: params.item.aggregatedOutput ?? "", exitCode: params.item.exitCode ?? null };
        }
        if (params.item?.type === "fileChange" && params.item.status === "completed")
          for (const c of params.item.changes || []) if (c?.path) current.changed.add(c.kind?.move_path || c.path);
        if (params.item?.type === "exitedReviewMode" && params.item.review) current.lastMessage = params.item.review;
        emit({ type: "activity", done: params.item?.id, ...(params.item?.type === "agentMessage" && { message: params.item.text }) });
        emit({ type: "item_completed", itemType: params.item?.type });
        break;
      case "thread/tokenUsage/updated": {
        const { total, last, modelContextWindow } = params.tokenUsage || {};
        if (!total) break;
        // 再開直後で前回の累計が不明なら、最初の更新の「直近の分」を引いた値を開始時点の累計とみなす。
        if (lastTotal === null) lastTotal = current.baseTotal = last ? usageDelta(total, last) : {};
        lastTotal = total;
        current.usage = usageDelta(total, current.baseTotal);
        if (last?.totalTokens) current.context = { usedTokens: last.totalTokens, windowTokens: modelContextWindow ?? null };
        break;
      }
      case "error": if (params.willRetry) {
        const { kind: reason = "network", retryAt: resetsAt } = codexFailure(params.error?.codexErrorInfo, limits) || {};
        emit({ type: "activity", retry: { reason, attempt: ++current.retries, resetsAt } });
      } else {
        current.errors.push(params.error?.message || "unknown error");
        current.errorInfo ??= params.error?.codexErrorInfo ?? null;
      } break;
      case "turn/completed": {
        const turn = params.turn || {};
        checkpoint = native ?? checkpoint;
        if (turn.status === "interrupted") {
          emit({ type: "turn_aborted", reason: "interrupted" });
          current.resolve({ ok: false, aborted: true, error: "中断されました" });
        } else if (turn.status === "completed" && !current.errors.length) {
          emit({ type: "turn_completed", lastMessage: null });
          current.resolve({ ok: true });
        } else {
          const error = turn.error?.message || current.errors.join("\n") || `turn status=${turn.status}`;
          emit({ type: "turn_completed", error });
          const failure = codexFailure(turn.error?.codexErrorInfo ?? current.errorInfo, limits);
          current.resolve({ ok: false, error, ...(failure && { failure }) });
        }
        break;
      }
      // 本文・出力の差分は内容を積まず、動いていることだけを記録する。
      default: if (/[dD]elta$/.test(method)) emit({ type: "activity" }); break;
    }
  };

  lineReader(proc.child.stdout, line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined) && !message.method) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else entry.resolve(message.result);
    } else if (message.method && message.id !== undefined) {
      serverRequest(message);
    } else if (message.method) onNotification(message.method, message.params);
  });

  const close = async () => {
    if (!closed) {
      closed = true;
      fail(new Error("セッションを終了しました"));
    }
    await proc.stop();
  };

  let started;
  let onStartupAbort, startupTimer;
  try {
    const abort = new Promise((_, reject) => {
      if (signal?.aborted) reject(new Error("cancelled"));
      onStartupAbort = () => reject(new Error("cancelled"));
      signal?.addEventListener("abort", onStartupAbort, { once: true });
      startupTimer = setTimeout(() => reject(new Error(`codex app-serverが${startupTimeoutMs}ms以内に開始応答を返しません`)), startupTimeoutMs);
    });
    abort.catch(() => {}); // 開始成功後に期限切れになっても未処理のrejectionを作らない
    await Promise.race([request("initialize", { clientInfo: CLIENT }), abort]);
    send({ method: "initialized" });
    const open = openThreadRequest({ model, effort, cwd, persist, resume });
    started = await Promise.race([request(open.method, open.params), abort]);
    threadId = started?.thread?.id;
    const { problems } = verifyThreadStart(started, { model, effort, persist });
    if (resume && !resume.fork && threadId !== resume.id) problems.push(`thread.id=${threadId}`);
    if (!threadId) problems.push("thread.idなし");
    if (problems.length) throw new Error(`実効設定が要求と一致しません: ${problems.join(", ")}`);
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(startupTimer);
    signal?.removeEventListener("abort", onStartupAbort);
  }
  const opened = verifyThreadStart(started, { model, effort, persist }).effective;

  const textInput = text => ({ type: "text", text, text_elements: [] });

  /**
   * 1ターンを実行する。beginは要求を送り、ターンを含む応答を返す。応答でターンIDを返さない要求はadoptを指定し、直後のturn/startedのIDで確定する
   * （レビューのturn/startedは内部ターンの別IDを含むため、IDを返す要求では採用しない）。
   * 取消・強制終了・遅延通知の扱いは通常の入力とハーネス操作で共通。
   */
  async function runTurn({ turnId, model: turnModel, effort: turnEffort, signal: turnSignal, interruptGraceMs, onEvent }, begin, finish, { adopt = false } = {}) {
    if (closed) throw new Error("セッションは終了しています");
    if (current) throw new Error("同じ会話で同時ターンは実行できません");
    if (dead || !proc.alive) { const reason = dead || "codex app-serverが終了しています"; return { ok: false, error: reason, broken: reason }; }
    if (turnSignal?.aborted) return cancelledBeforeInput(); // 取消済みのターンの入力を子へ送らない
    let resolveEnded, rejectEnded;
    const ended = new Promise((resolve, reject) => { resolveEnded = resolve; rejectEnded = reject; });
    ended.catch(() => {}); // turn/start応答前に終了した場合も未処理のrejectionを作らない
    current = { turnId, signal: turnSignal, nativeId: null, buffer: [], onEvent, lastMessage: "", usage: {}, baseTotal: lastTotal, context: null, errors: [], errorInfo: null, retries: 0, changed: new Set(),
      shell: null, toolUsage: { shellCalls: 0, successfulShellCalls: 0 }, resolve: resolveEnded, reject: rejectEnded };
    const state = current;
    const identify = nativeId => {
      state.nativeId = nativeId;
      materialized = true;
      // 遅延通知の識別に直前のターンだけ残し、長寿命会話で対応表を増やし続けない。
      if (nativeToOurs.size >= 2) nativeToOurs.delete(nativeToOurs.keys().next().value);
      nativeToOurs.set(nativeId, turnId);
      for (const deliver of state.buffer.splice(0)) deliver();
    };
    const startTurn = async () => {
      if (adopt) {
        const adopted = new Promise(resolve => { state.adopt = nativeId => { state.adopt = null; identify(nativeId); resolve(); }; });
        await begin();
        await Promise.race([adopted, ended]);
        return;
      }
      const response = await begin();
      const nativeId = response?.turn?.id ?? null;
      if (!nativeId) throw new Error("turn/start応答にturn.idがありません");
      identify(nativeId);
    };
    // turn/startの拒否（未対応モデル等）はプロセスが生きていれば会話を壊さず失敗として返す。
    const starting = startTurn();
    const run = starting.then(() => ended,
      error => !closed && proc.alive ? { ok: false, error: `turn/startが拒否されました: ${error.message}` } : Promise.reject(error));
    try {
      const result = await awaitTurn(run, { signal: turnSignal, graceMs: interruptGraceMs,
        interrupt: async () => {
          // turn/startの応答（turn.id）を待ってから中断する。固定時間で諦めると、応答の遅いapp-serverで
          // 中断を送らないまま猶予切れの強制終了になり、会話を失う（待機は猶予時間で打ち切られる）。
          if (!state.nativeId) await starting.catch(() => {});
          if (state.nativeId) await request("turn/interrupt", { threadId, turnId: state.nativeId });
        },
        kill: close });
      const out = { ...result, text: state.lastMessage, usage: state.usage, toolUsage: state.toolUsage, changedFiles: [...state.changed],
        ...(state.context && { context: state.context }),
        modelUsed: turnModel, effective: { ...opened, model: turnModel, effort: turnEffort ?? opened.effort,
          continuation: "native-process", turnOverride: "turn/start引数で指定（応答による確認なし）" } };
      return finish ? finish(out, state) : out;
    } finally {
      if (current === state) current = null;
    }
  }

  // ターンを作らない照会は中断要求を送れないため、取消・期限では応答を待たずに戻る（会話は壊れない）。
  const query = (method, params, signal) => new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("照会が取り消されました"));
    signal?.addEventListener("abort", onAbort, { once: true });
    request(method, params).then(resolve, reject).finally(() => signal?.removeEventListener("abort", onAbort));
  });
  async function skills(signal) {
    const response = await query("skills/list", { cwds: [cwd] }, signal);
    return (response?.data || []).flatMap(entry => entry.skills || []).filter(s => s && s.enabled !== false && s.name && s.path);
  }
  const answer = (value, opts) => ({ ok: true, text: typeof value === "string" ? value : JSON.stringify(value), usage: {},
    toolUsage: {}, modelUsed: opts.model });

  return {
    capabilities: { nativeContinuation: true, modelSwitch: true, effortSwitch: true, jsonSchema: "native",
      persistence: persist ? "codex（会話記録へ保存。thread/resumeで再開）" : "ephemeral（app-serverのthread/start ephemeral=true。プロセス内のみ）" },
    effective: { ...opened, continuation: "native-process", verifiedBy: resume ? `${resume.fork ? "thread/fork" : "thread/resume"}応答` : "thread/start応答" },
    get alive() { return !closed && !dead && proc.alive; },
    get pid() { return proc.child.pid; },
    /** 再開に使える会話ID。最初のターンが始まるまでは会話記録が作られないためnull。 */
    get nativeId() { return materialized ? threadId : null; },
    get usageBaseline() { return lastTotal; },
    get checkpoint() { return checkpoint; },
    async turn(opts) {
      const images = (opts.images || []).map(({ type, data }) => ({ type: "image", url: `data:${type};base64,${data}` }));
      return runTurn(opts, () => request("turn/start", { threadId, input: [...images, textInput(opts.prompt)],
        model: opts.model, ...(opts.effort && { effort: opts.effort }), ...(opts.jsonSchema && { outputSchema: opts.jsonSchema }) }));
    },
    /** 実行中のターンへ追加の指示を渡す（中断しない）。ターンが終わっていれば受け付けず例外を返す。 */
    async steer({ turnId, text }) {
      if (!current || current.turnId !== turnId || !current.nativeId) throw new Error("実行中のターンがありません");
      await request("turn/steer", { threadId, expectedTurnId: current.nativeId, input: [textInput(text)] });
    },
    async listCommands() { return CODEX_COMMANDS.map(c => ({ ...c })); },
    /** ハーネス操作を1件実行する。モデル生成を伴わない照会は、ターンを作らずに返す。 */
    async command(opts) {
      const { name, args = "" } = opts;
      if (closed) throw new Error("セッションは終了しています");
      if (dead || !proc.alive) { const reason = dead || "codex app-serverが終了しています"; return { ok: false, error: reason, broken: reason }; }
      if (opts.signal?.aborted) return cancelledBeforeInput();
      switch (name) {
        case "compact":
          return runTurn(opts, () => request("thread/compact/start", { threadId }),
            out => out.ok ? { ...out, text: "会話履歴を圧縮しました" } : out, { adopt: true });
        case "shell":
          if (!args.trim()) return { ok: false, error: "shellには実行するコマンドが必要です" };
          return runTurn(opts, () => request("thread/shellCommand", { threadId, command: args }),
            (out, state) => !state.shell ? out : { ...out, text: state.shell.output,
              ...(out.ok && state.shell.exitCode !== 0 && { ok: false, error: `コマンドが終了コード${state.shell.exitCode}で終了しました` }) }, { adopt: true });
        case "review":
          return runTurn(opts, () => request("review/start", { threadId, target: reviewTarget(args) }));
        case "skills":
          return answer((await skills(opts.signal)).map(({ name: skill, description, scope }) => ({ name: skill, description, scope })), opts);
        case "skill": {
          const [, wanted, rest = ""] = args.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/) || [];
          const found = wanted && (await skills(opts.signal)).find(s => s.name === wanted);
          if (!found) return { ok: false, error: `スキルが見つかりません: ${wanted || "（名前なし）"}。skillsで一覧を確認してください` };
          return runTurn(opts, () => request("turn/start", { threadId, model: opts.model, ...(opts.effort && { effort: opts.effort }),
            input: [{ type: "skill", name: found.name, path: found.path }, textInput(`$${found.name} ${rest}`.trim())] }));
        }
        case "status": {
          const thread = (await query("thread/read", { threadId }, opts.signal))?.thread || {};
          return answer({ threadId, status: thread.status?.type ?? thread.status ?? null, model: thread.model ?? null,
            effort: thread.reasoningEffort ?? null, cwd: thread.cwd ?? null, cliVersion: thread.cliVersion ?? null, totalUsage: lastTotal }, opts);
        }
        case "limits": {
          const { ordinaryUsageAllowed = null, rateLimits = null, rateLimitsByLimitId = null } = (await query("account/rateLimits/read", undefined, opts.signal)) || {};
          return answer({ ordinaryUsageAllowed, rateLimits, rateLimitsByLimitId }, opts); // アカウント識別子は返さない
        }
        default: return { ok: false, error: `未対応の操作です: ${name}（対応: ${CODEX_COMMANDS.map(c => c.name).join(", ")}）` };
      }
    },
    close,
  };
}

/** 会話を開かない短い用事のためにapp-serverを起動し、fn(request)の間だけ使う。停止まで待つ。 */
async function withAppServer({ command = "codex", prefixArgs = [], cwd, env, timeoutMs = STARTUP_TIMEOUT_MS }, fn) {
  let proc, timer;
  try {
    proc = spawnLongLived({ command, args: [...prefixArgs, "app-server", ...DISABLED_FEATURES, "-c", "notify=[]"], cwd, env });
    const waiting = new Map();
    let nextId = 1;
    lineReader(proc.child.stdout, line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message.method) waiting.get(message.id)?.(message);
    });
    proc.child.stderr.resume();
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("codex app-serverが期限内に応答しません")), timeoutMs);
      proc.exited.then(() => reject(new Error("codex app-serverが終了しました")));
    });
    expired.catch(() => {});
    const request = (method, params) => Promise.race([expired, new Promise(resolve => {
      const id = nextId++;
      waiting.set(id, resolve);
      proc.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    })]);
    const init = await request("initialize", { clientInfo: CLIENT });
    if (init.error) throw new Error(init.error.message);
    proc.child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
    return await fn(request);
  } finally {
    clearTimeout(timer);
    await proc?.stop();
  }
}

/** アカウントの利用枠を読む（会話もモデル生成も行わない）。 */
export async function readCodexLimits(options = {}) {
  const { result, error } = await withAppServer({ timeoutMs: 20000, ...options }, request => request("account/rateLimits/read"));
  if (error) throw new Error(error.message || "account/rateLimits/readが失敗しました");
  return result;
}

/** 保存した会話をCodex自身の記録から削除する（公式のthread/delete）。失敗した理由を返し、例外は投げない。 */
export async function deleteCodexThreads({ ids, cwd, ...options }) {
  const problems = [];
  try {
    await withAppServer({ cwd, ...options }, async request => {
      // レビュー等でCodexが作った内部の子スレッドは、親を消しても記録が残るため先に消す。一覧に未対応の版では親だけを消す。
      const children = [];
      for (let cursor = null, page = 0; page < 20; page++) {
        const { result } = await request("thread/list", { cwd, limit: 100, cursor,
          sourceKinds: ["subAgent", "subAgentReview", "subAgentCompact", "subAgentThreadSpawn", "subAgentOther"] });
        children.push(...(result?.data || []).filter(t => ids.includes(t.parentThreadId)).map(t => t.id));
        cursor = result?.nextCursor ?? null;
        if (!cursor) break;
      }
      for (const id of [...children, ...ids]) {
        const response = await request("thread/delete", { threadId: id });
        if (response.error && !/no rollout found|not found/i.test(response.error.message || "")) problems.push(response.error.message);
      }
    });
  } catch (error) { problems.push(error.message); }
  return problems.length ? `Codexの会話記録を削除できませんでした: ${problems.join("; ")}` : null;
}
