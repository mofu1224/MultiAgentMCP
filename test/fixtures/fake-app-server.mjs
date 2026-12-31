// codex app-server（JSON-RPC over stdio）の試験用模擬。モデル通信はしない。
// 会話メモリをプロセス内に持ち、前ターンの遅延通知を新ターンの前に送る。
// 実CLI 0.180.0で観測した再開・分岐・途中指示・圧縮・シェル・レビューと、会話全体の累計使用量の形を返す。
// FAKE_STORE: 会話記録のフォルダ（ephemeral=falseの会話だけ書く）。
import readline from "node:readline";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

if (process.argv.includes("list") && process.argv.includes("--json")) {
  process.stdout.write("[]\n");
  process.exit(0);
}

const out = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const file = id => path.join(process.env.FAKE_STORE || "", `${id}.json`);
let memory = [], lengths = {}, total = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
let thread = null, turns = 0, active = null, lastTurnId = null;
const save = () => { if (thread && !thread.ephemeral && process.env.FAKE_STORE) writeFileSync(file(thread.id), JSON.stringify({ memory, lengths, total })); };
const load = id => { const s = JSON.parse(readFileSync(file(id), "utf8")); memory = s.memory; lengths = s.lengths; total = s.total; };

function finish(turnId, status, extra = {}) {
  lengths[turnId] = memory.length;
  save();
  out({ method: "turn/completed", params: { threadId: thread.id, turn: { id: turnId, status, error: null, items: [] , ...extra } } });
  if (active?.id === turnId) active = null;
}
function usage(turnId, inputTokens = 1000 * memory.length) {
  const last = { totalTokens: inputTokens + 10, inputTokens, cachedInputTokens: Math.max(0, inputTokens - 1000), outputTokens: 10 };
  total = Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v + last[k]]));
  out({ method: "thread/tokenUsage/updated", params: { threadId: thread.id, turnId, tokenUsage: { total, last, modelContextWindow: 200000 } } });
}
const opened = params => ({ thread, model: process.env.FAKE_MODEL_OVERRIDE || params.model,
  reasoningEffort: params.config?.model_reasoning_effort ?? null, sandbox: { type: "dangerFullAccess" },
  approvalPolicy: params.approvalPolicy, cwd: params.cwd });
const nextTurn = () => {
  const turnId = `native-${process.pid}-${++turns}`;
  lastTurnId = turnId;
  return turnId;
};

readline.createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (!method && id === 0 && active) {
    const text = JSON.stringify(msg.result ?? msg.error);
    out({ method: "item/completed", params: { threadId: thread.id, turnId: active.id, item: { type: "agentMessage", text } } });
    return finish(active.id, "completed");
  }
  const fail = message => out({ id, error: { code: -32600, message } });
  if (method === "initialize") return process.env.FAKE_SILENT_INIT ? undefined : out({ id, result: { userAgent: "fake" } });
  if (method === "initialized") return;
  if (method === "thread/start") {
    thread = { id: randomUUID(), ephemeral: params.ephemeral === true };
    return out({ id, result: opened(params) });
  }
  if (method === "thread/resume" || method === "thread/fork") {
    if (!process.env.FAKE_STORE || !existsSync(file(params.threadId))) return fail(`no rollout found for thread id ${params.threadId}`);
    load(params.threadId);
    if (params.lastTurnId) memory = memory.slice(0, lengths[params.lastTurnId]); // 指定したターンまでを分岐する
    thread = { id: method === "thread/fork" ? randomUUID() : params.threadId, ephemeral: params.ephemeral === true };
    return out({ id, result: opened(params) });
  }
  if (method === "thread/list") return out({ id, result: { data: existsSync(file("review-child")) ? [{ id: "review-child", parentThreadId: "parent-1" }] : [], nextCursor: null } });
  if (method === "thread/delete") {
    if (!existsSync(file(params.threadId))) return fail(`no rollout found for thread id ${params.threadId}`);
    if (process.env.FAKE_DELETE_FAIL) return fail(`cannot delete thread ${params.threadId}: forked history still references it`);
    rmSync(file(params.threadId));
    return out({ id, result: {} });
  }
  if (method === "turn/start") {
    // FAKE_TURN_START_DELAY_MS: 応答の遅いapp-server（turn/start応答前の取消）を模擬する。
    const delay = Number(process.env.FAKE_TURN_START_DELAY_MS || 0);
    if (delay) return void setTimeout(() => startTurn(id, params), delay);
    return startTurn(id, params);
  }
  if (method === "turn/steer") {
    if (!active || active.id !== params.expectedTurnId) return fail("no active turn to steer");
    active.steers.push(params.input.map(i => i.text).join(""));
    return out({ id, result: { turnId: active.id } });
  }
  if (method === "turn/interrupt") {
    out({ id, result: {} });
    if (active && active.id === params.turnId && !active.ignore) finish(params.turnId, "interrupted");
    return;
  }
  if (method === "thread/compact/start") {
    out({ id, result: {} });
    const turnId = nextTurn();
    out({ method: "turn/started", params: { threadId: thread.id, turn: { id: turnId } } });
    usage(turnId);
    memory = [`SUMMARY(${memory.length})`];
    out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "contextCompaction", id: "c" } } });
    return finish(turnId, "completed");
  }
  if (method === "thread/shellCommand") {
    out({ id, result: {} });
    const turnId = nextTurn();
    out({ method: "turn/started", params: { threadId: thread.id, turn: { id: turnId } } });
    if (params.command === "hang") { active = { id: turnId, steers: [] }; return; }
    out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "commandExecution", source: "userShell",
      aggregatedOutput: `ran:${params.command}\n`, exitCode: params.command.includes("fail") ? 3 : 0 } } });
    return finish(turnId, "completed");
  }
  if (method === "review/start") {
    const turnId = nextTurn();
    out({ id, result: { turn: { id: turnId, status: "inProgress", items: [] }, reviewThreadId: thread.id } });
    out({ method: "turn/started", params: { threadId: thread.id, turn: { id: `${turnId}-inner` } } });
    out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "exitedReviewMode", id: "r", review: `review:${JSON.stringify(params.target)}` } } });
    return finish(turnId, "completed");
  }
  if (method === "skills/list") return out({ id, result: { data: [{ cwd: params.cwds[0], skills: [
    { name: "deploy", description: "配備", path: "/skills/deploy/SKILL.md", scope: "user", enabled: true },
    { name: "off", description: "無効", path: "/skills/off/SKILL.md", scope: "user", enabled: false }] }] } });
  if (method === "thread/read") return out({ id, result: { thread: { ...thread, status: { type: "idle" }, model: "m1", reasoningEffort: "low", cwd: "/w", cliVersion: "fake" } } });
  if (method === "account/rateLimits/read") return out({ id, result: { accountId: "SECRET-ACCOUNT", ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 12 } } } });
  if (id !== undefined) out({ id, error: { code: -32601, message: `unknown ${method}` } });
});

function startTurn(id, params) {
  const previous = lastTurnId, turnId = nextTurn();
  const text = params.input.map(i => i.type === "skill" ? `[skill:${i.path}]` : i.type === "image" ? i.url : i.text).join("");
  const started = { id, result: { turn: { id: turnId, status: "inProgress", items: [] } } };
  if (!text.includes("EARLY_ASK_PARENT")) out(started);
  if (previous) out({ method: "turn/completed", params: { threadId: thread.id, turn: { id: previous, status: "completed", items: [] } } });
  out({ method: "turn/started", params: { threadId: thread.id, turn: { id: turnId } } });
  active = { id: turnId, ignore: text.includes("IGNORE"), steers: [] };
  memory.push(text);
  if (text.includes("ASK_PARENT")) {
    out({ id: 0, method: text.includes("APPROVAL") ? "item/commandExecution/requestApproval" : "item/tool/requestUserInput",
      params: { threadId: thread.id, turnId, questions: [{ id: "format", header: "Format", question: "Which format?",
        options: [{ label: "CSV", description: "Table" }, { label: "JSON", description: "Object" }],
        isOther: false, isSecret: text.includes("SECRET") }] } });
    if (text.includes("EARLY_ASK_PARENT")) out(started);
    if (text.includes("WITHDRAW")) out({ method: "serverRequest/resolved", params: { threadId: thread.id, requestId: 0 } });
    return;
  }
  if (text.includes("DIE_NOW")) { save(); process.exit(3); } // 応答前に異常終了する
  if (text.includes("HANG") || text.includes("IGNORE")) { memory.pop(); return; }
  const [, failure] = text.match(/FAIL:(\S+)/) || []; // 実CLIと同じ形（error通知＋失敗したturn/completed）で失敗させる
  if (failure) {
    const error = { message: `failed ${failure}`, codexErrorInfo: failure.startsWith("{") ? JSON.parse(failure) : failure };
    out({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: 4102444800 }, secondary: { usedPercent: 40, resetsAt: 4202444800 } } } });
    out({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: null, secondary: null } } });
    out({ method: "error", params: { error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 500 } } }, willRetry: true, threadId: thread.id, turnId } });
    out({ method: "error", params: { error, willRetry: false, threadId: thread.id, turnId } });
    return finish(turnId, "failed", { error });
  }
  if (text.includes("WORK")) { // 計画・道具の開始・再試行を伝えたまま動き続ける（外から様子を見るため）
    out({ method: "turn/plan/updated", params: { threadId: thread.id, turnId, plan: [{ step: "調査", status: "completed" }, { step: "修正", status: "inProgress" }, { step: "試験", status: "pending" }] } });
    out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "w0", text: "調査を終えました" } } });
    out({ method: "item/started", params: { threadId: thread.id, turnId, item: { type: "commandExecution", id: "w1", command: "/bin/bash -lc 'npm test'", commandActions: [{ type: "unknown", command: "npm test" }] } } });
    if (text.includes("RETRY")) out({ method: "error", params: { error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } }, willRetry: true, threadId: thread.id, turnId } });
    return;
  }
  const complete = () => {
    if (active?.id !== turnId) return;
    memory.push(...active.steers);
    if (text.includes("DIE_AFTER")) setTimeout(() => process.exit(3), 20); // 応答後、待機中に異常終了する
    out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "commandExecution", exitCode: 0 } } });
    if (text.includes("EDIT")) for (const [name, status] of [["src/a.js", "completed"], ["denied.js", "failed"]])
      out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "fileChange", id: name, status, changes: [{ path: path.join(process.cwd(), name), kind: { type: "update", move_path: null }, diff: "" }] } } });
    out({ method: "item/completed", params: { threadId: thread.id, turnId, item: { type: "agentMessage", id: "a", text:
      JSON.stringify({ turn: turns, model: params.model, effort: params.effort ?? null, inputItems: params.input.length, memory, schema: !!params.outputSchema, pid: process.pid }) } } });
    usage(turnId);
    finish(turnId, "completed");
  };
  if (text.includes("SLOW")) return void setTimeout(complete, 150);
  complete();
}
