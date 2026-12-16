// agy（Antigravity CLI）のヘッドレスprint modeの試験用模擬。モデル通信はしない。
// 実機 1.5.31 で観測した init / step_update / result の形を返す。呼出し記録は FAKE_AGY_LOG（JSONL）へ追記する。
import readline from "node:readline";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const out = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const record = entry => { if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`); };
record({ argv, cwd: process.cwd(), depth: process.env.MAMCP_DEPTH ?? null });

if (argv[0] === "models") {
  process.stderr.write("Fetching available models...\n");
  process.stdout.write("gemini-x-low\tGemini X (Low)\ngemini-x-high\tGemini X (High)\nnot a model line\n");
  process.exit(0);
}
if (argv[0] === "conversations" && argv[1] === "clean") {
  if (process.env.FAKE_AGY_CLEAN_FAIL) { process.stderr.write("Error: conversation not found\n"); process.exit(1); }
  process.stdout.write(`Deleted ${argv.length - 3} conversation(s)\n`);
  process.exit(0);
}
const settings = arg("--settings") ? JSON.parse(arg("--settings")) : {};
if (argv[0] === "-p" && argv[1] === "/permissions") {
  const deny = process.env.FAKE_AGY_DROP_DENY ? [] : settings.permissions?.deny || [];
  out({ conversation_id: "", status: "SUCCESS", response: "", command: { name: "permissions",
    data: { permissions: [{ scope: "project" }, { scope: "shared" }, { scope: "global", ...(deny.length && { deny }) }] } } });
  process.exit(0);
}

const conversation = process.env.FAKE_AGY_CONVERSATION || randomUUID();
const subagent = process.env.FAKE_AGY_SUBAGENT || randomUUID();
const skip = argv.includes("--dangerously-skip-permissions");
const permissionMode = process.env.FAKE_AGY_MODE || (skip ? "always-proceed" : settings.toolPermission || "request-review");
out({ event: "init", conversation_id: conversation, init: { model: process.env.FAKE_MODEL_OVERRIDE || arg("--model"),
  cwd: process.cwd(), tools: ["run_command"], permission_mode: permissionMode } });
const memory = [];
let step = 0;
const stepUpdate = s => out({ event: "step_update", step_update: { conversation_id: conversation, step_index: step++, ...s } });

readline.createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  if (msg.event !== "user") return;
  const text = msg.message.content;
  stepUpdate({ state: "DONE", step_type: "user_input" });
  if (text.includes("HANG")) return; // 中断要求が無いため、取消は子プロセスの終了で扱われる
  memory.push(text);
  stepUpdate({ state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command",
    parameters: { CommandLine: "echo ok" }, output: "Command exited with code 0.\n\nCommand output:\nok\r\n" } });
  stepUpdate({ state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command",
    parameters: { CommandLine: "exit 1" }, output: "Command exited with code 1." } });
  if (text.includes("SUBAGENT")) stepUpdate({ state: "DONE", step_type: "subagent", tool_name: "invoke_subagent",
    subagent_info: { subagents: [{ type_name: "self", conversation_id: subagent }] } });
  const result = { conversation_id: conversation, status: "SUCCESS", num_turns: 1, duration_seconds: 0.1,
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
  if (text.includes("FAIL")) Object.assign(result, { status: "ERROR", error: "model error", finished_reason: "error", response: "" });
  else if (text.includes("ASK")) Object.assign(result, { response: "", denied_actions: [{ action: "write_file", display_name: "Edit" }] });
  else {
    result.response = JSON.stringify({ memory, model: arg("--model"), skip, settings, schema: arg("--json-schema") });
    if (arg("--json-schema")) result.structured_output = { answer: "blue" };
  }
  stepUpdate({ state: "DONE", step_type: "agent_response", text_delta: "x" });
  out({ event: "result", result });
});
