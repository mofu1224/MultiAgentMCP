// claude -p --input-format stream-json の試験用模擬。モデル通信はしない。
// 実CLI 2.1.358で観測した受領通知（command_lifecycle・再送されたuserメッセージ）、再開・分岐、制御要求、累計費用の形を返す。
// FAKE_STORE: 会話記録のフォルダ（未指定なら保存なし）。FAKE_LEGACY: 受領通知と新しい制御要求の無い古いCLIを模擬する。
import readline from "node:readline";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
let batch = null; // 配列の間は書き出さずに溜める（複数の行が1回の読取りで届く場合の再現）
const out = message => { const line = `${JSON.stringify(message)}\n`; if (batch) batch.push(line); else process.stdout.write(line); };
const legacy = !!process.env.FAKE_LEGACY, noPersist = argv.includes("--no-session-persistence");
const file = id => path.join(process.env.FAKE_STORE || "", `${id}.jsonl`);
let sessionId = arg("--session-id") || randomUUID(), saved = { memory: [], cost: 0 };
if (arg("--resume")) {
  if (!process.env.FAKE_STORE || !existsSync(file(arg("--resume")))) {
    process.stderr.write(`No conversation found with session ID: ${arg("--resume")}\n`);
    process.exit(1);
  }
  saved = JSON.parse(readFileSync(file(arg("--resume")), "utf8"));
  if (!argv.includes("--fork-session")) sessionId = arg("--resume");
  if (arg("--resume-session-at")) saved.memory = saved.memory.slice(0, Number(arg("--resume-session-at").split("-")[1])); // at-<件数>
}
let { memory, cost } = saved;
const save = () => { if (!noPersist && process.env.FAKE_STORE) writeFileSync(file(sessionId), JSON.stringify({ memory, cost })); };
const used = new Set(), queue = [];
let pending = null, model = arg("--model"), effort = arg("--effort");

const lifecycle = (uuid, state) => { if (!legacy && uuid) out({ type: "command_lifecycle", command_uuid: uuid, state, session_id: sessionId }); };
const replay = (uuid, content) => { if (!legacy && argv.includes("--replay-user-messages")) out({ type: "user", isReplay: true, uuid, message: { role: "user", content } }); };
const init = () => out({ type: "system", subtype: "init", model: process.env.FAKE_MODEL_OVERRIDE || model,
  permissionMode: arg("--permission-mode"), session_id: sessionId });

function result(subtype, text, isError = false, extra = {}) {
  used.add(model);
  save();
  out({ type: "result", subtype, is_error: isError, result: text, session_id: sessionId, total_cost_usd: cost,
    usage: { input_tokens: 10, cache_read_input_tokens: 1000 * Math.max(0, memory.length - 1), cache_creation_input_tokens: 1000, output_tokens: 1 },
    modelUsage: Object.fromEntries([...used].map(m => [m, { contextWindow: 200000 }])), num_turns: 1, ...extra }); // 実CLI同様に会話の累計
  if (pending?.uuid) lifecycle(pending.uuid, isError ? "cancelled" : "completed");
  pending = null;
  next();
}
const respond = text => {
  memory.push(text); cost += 1;
  out({ type: "assistant", uuid: `at-${memory.length}`, message: { content: [{ type: "text", text: "ok" }] } });
  result("success", JSON.stringify({ memory, model, effort, noPersist, pid: process.pid }));
};

function next() {
  if (pending || !queue.length) return;
  const { uuid, text } = queue.shift();
  pending = { uuid, ignore: text.includes("IGNORE") };
  lifecycle(uuid, "started");
  init();
  replay(uuid, text);
  if (text.includes("ASK_PARENT")) {
    const tool = text.includes("APPROVAL") ? "Bash" : "AskUserQuestion";
    const questions = [{ header: "Format", question: "Which format?", multiSelect: true,
      options: [{ label: "CSV", description: "Table" }, { label: "JSON", description: "Object" }] }];
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "ask", name: tool, input: { questions } }] } });
    out({ type: "control_request", request_id: "ask-1", request: { subtype: "can_use_tool",
      tool_name: tool, tool_use_id: "ask", input: { questions }, requires_user_interaction: true } });
    if (text.includes("WITHDRAW")) out({ type: "control_cancel_request", request_id: "ask-1" });
    return;
  }
  if (text === "/context") return result("success", `context ${memory.length}`, false, { local_command: "context" });
  if (text.startsWith("/compact")) {
    if (memory.length < 2) { cost += 0; return result("success", "Not enough messages to compact.", false, { local_command: "compact" }); }
    const before = memory.length;
    memory = [`SUMMARY(${before})`]; cost += 1;
    out({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: before * 1000, post_tokens: 1000 } });
    return result("success", "", false, { local_command: "compact" });
  }
  if (text === "/clear") {
    sessionId = randomUUID(); memory = []; cost = 0;
    out({ type: "conversation_reset", new_conversation_id: sessionId });
    init();
    return result("success", "", false, { local_command: "clear" });
  }
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash" }], usage: { input_tokens: 10, cache_read_input_tokens: 1000 * memory.length, cache_creation_input_tokens: 1000 } } });
  if (text.includes("WORK")) { // 本文・道具の開始・再試行を伝えたまま動き続ける（外から様子を見るため）
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", is_error: false }] } });
    out({ type: "assistant", message: { content: [{ type: "text", text: "調査を終えました" }] } });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "w1", name: "Bash", input: { command: "npm test", description: "試験" } }] } });
    out({ type: "assistant", parent_tool_use_id: "w1", message: { content: [{ type: "tool_use", id: "inner", name: "Read", input: {} }] } });
    if (text.includes("RETRY")) out({ type: "system", subtype: "api_retry", attempt: 3, max_retries: 10, retry_delay_ms: 60000, error_status: 401, error: "authentication_failed" });
    return;
  }
  if (text.includes("HANG") || text.includes("IGNORE")) return;
  const [, failure] = text.match(/FAIL:(\S+)/) || []; // 実CLIと同じ形（errorの付いた合成メッセージ＋is_errorの結果）で失敗させる
  if (failure) {
    const { category, status = null, reason = "api_error", rateLimit } = JSON.parse(failure);
    if (rateLimit) out({ type: "rate_limit_event", rate_limit_info: rateLimit });
    out({ type: "assistant", uuid: `at-${memory.length}`, error: category, is_api_error_message: true, message: { model: "<synthetic>", content: [{ type: "text", text: "failed" }] } });
    return result("success", "failed", true, { api_error_status: status, terminal_reason: reason });
  }
  const finishTool = () => {
    if (!pending) return;
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", is_error: false }] } });
    // ツールの合間に届いていた途中指示は、同じターンの続きへ取り込まれる
    if (text.includes("TOOL")) for (const steer of queue.splice(0)) { replay(steer.uuid, steer.text); lifecycle(steer.uuid, "started"); memory.push(steer.text); }
    if (text.includes("EDIT")) for (const [name, failed] of [["src/a.js", false], ["denied.js", true]]) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: name, name: "Edit", input: { file_path: path.join(process.cwd(), name) } }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: name, is_error: failed }] } });
    }
    // 背景の作業（終わると自発的なターンが始まる）。NOWは、依頼の結果と同じ読取りに続きまで届く場合。
    if (text.includes("BACKGROUND")) out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_type: "local_bash", description: "試験を背景で実行" }, { task_type: "monitor", description: "監視", ambient: true }] });
    if (text.includes("BACKGROUND NOW")) batch = [];
    respond(text);
    if (text.includes("BACKGROUND")) {
      const report = () => {
        if (pending) return void setTimeout(report, 20); // 実CLI同様、依頼のターンの途中には割り込まない
        pending = {}; // 続きのターンの間に届いた依頼は、その後に始める
        out({ type: "system", subtype: "background_tasks_changed", tasks: [] }); init(); result("success", "背景の試験に合格");
      };
      // 背景の作業は、試験が合図のファイルを置くまで終わらない（時間で終えると、遅い環境では試験が確かめる前に終わる）。
      const gate = /UNTIL=(\S+)/.exec(text)?.[1];
      const poll = () => existsSync(gate) ? report() : void setTimeout(poll, 20);
      if (batch) { report(); process.stdout.write(batch.join("")); batch = null; } else if (gate) poll();
    }
    if (text.includes("DIE_AFTER")) setTimeout(() => process.exit(3), 20); // 応答後、待機中に異常終了する
    if (text.includes("SPONTANEOUS")) setTimeout(() => { pending = {}; init(); setTimeout(() => result("success", "background task"), 60); }, 20); // 背景タスクの完了による自発的なターン
  };
  if (text.includes("DIE_NOW")) { memory.push(text); save(); return process.exit(3); } // 応答前に異常終了する
  if (/TOOL|SLOW/.test(text)) return void setTimeout(finishTool, Number(process.env.FAKE_SLOW_MS || 150));
  finishTool();
}

readline.createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  if (msg.type === "control_response" && msg.response.request_id === "ask-1" && pending)
    return result("success", JSON.stringify(msg.response.response));
  if (msg.type === "user") {
    lifecycle(msg.uuid, "queued");
    const content = msg.message.content;
    const text = Array.isArray(content) ? content.map(c => c.type === "image" ? `data:${c.source.media_type};base64,${c.source.data}` : c.text).join("") : content;
    queue.push({ uuid: msg.uuid, text });
    return next();
  }
  if (msg.type !== "control_request") return;
  const ok = response => out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, ...(response && { response }) } });
  const refuse = error => out({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error } });
  const { subtype } = msg.request;
  if (subtype === "set_model") {
    if (msg.request.model === "reject-me") return refuse("unknown model");
    model = msg.request.model;
    return ok({ model });
  }
  if (subtype === "interrupt") {
    ok({});
    if (pending && !pending.ignore) result("error_during_execution", "interrupted", true);
    return;
  }
  if (legacy) return refuse(`Unsupported control request subtype: ${subtype}`);
  if (subtype === "initialize") return ok({ commands: [
    { name: "compact", description: "圧縮" }, { name: "context", description: "文脈" }, { name: "clear", description: "消去", aliases: ["reset"] },
    { name: "model", description: "モデル変更" }, { name: "usage", description: "使用量", aliases: ["cost"] }, { name: "speed", description: "別名", aliases: ["fast"] } ] });
  if (subtype === "get_usage") return ok(process.env.FAKE_NO_PLAN ? { rate_limits_available: false, rate_limits: null }
    : { subscription_type: "max", rate_limits_available: true, rate_limits: { five_hour: { utilization: 42, resets_at: "2100-01-01T00:00:00Z" },
      seven_day: { utilization: 100, resets_at: "2100-01-03T00:00:00Z" }, seven_day_opus: null, model_scoped: [{ display_name: "Big", utilization: 5, resets_at: null }] } });
  if (subtype === "apply_flag_settings") { if (msg.request.settings.effortLevel !== "nope") effort = msg.request.settings.effortLevel; return ok(); }
  if (subtype === "get_settings") return ok({ applied: { model, effort } });
  if (subtype === "cancel_async_message") {
    const i = queue.findIndex(q => q.uuid === msg.request.message_uuid);
    if (i >= 0) { queue.splice(i, 1); lifecycle(msg.request.message_uuid, "cancelled"); }
    return ok({ cancelled: i >= 0 });
  }
  refuse(`Unsupported control request subtype: ${subtype}`);
});
