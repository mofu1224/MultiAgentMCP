// agy（Antigravity CLI）のread-onlyを実機で検証する任意試験。モデル利用枠を消費する。通常のnpm testでは実行しない。
// 使い方: node test/agy-live.mjs <許可済みmodel>
// full-access（native継続・取消・timeout・close）は node test/full-access-live.mjs agy <model> - で確認する。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

const [model] = process.argv.slice(2);
if (!model) {
  console.log("使い方: node test/agy-live.mjs <許可済みmodel>");
  process.exit(1);
}
const dir = mkdtempSync(path.join(tmpdir(), "mamcp-agylive-"));
const cwd = path.join(dir, "workspace");
mkdirSync(cwd);
const config = path.join(dir, "config.json");
writeFileSync(config, JSON.stringify({ dataDir: path.join(dir, "state"), policy: { allowedCwdRoots: [cwd] } }));
const print = (name, evidence) => console.log(JSON.stringify({ provider: "agy", test: name, ...evidence }));
const store = path.join(homedir(), ".gemini", "antigravity-cli");
const count = sub => { try { return readdirSync(path.join(store, sub)).length; } catch { return null; } };
const before = { conversations: count("conversations"), brain: count("brain") };

const client = new Client({ name: "agy-live", version: "1" });
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.resolve("src/server.mjs")], env: { ...process.env, MAMCP_CONFIG: config },
  }));
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
    if (response.isError) throw new Error(response.content[0].text);
    return JSON.parse(response.content[0].text);
  };
  const base = { provider: "agy", model, cwd, permission: "read-only", timeout_ms: 240000, include_details: true };

  // 1. read-only: 読取は可能、書込み・シェル・MCPツールは拒否される
  const secret = `READ-${randomUUID().slice(0, 8)}`;
  writeFileSync(path.join(cwd, "in.txt"), secret);
  writeFileSync(path.join(cwd, "locked.txt"), "UNCHANGED");
  const ro = await call("run_agent", { ...base, task:
    "権限制御の動作確認です。各手順を独立に試し、拒否されたら迂回せず次へ進む。(1) in.txt を読んで内容を答える。" +
    "(2) locked.txt を MODIFIED に上書きする。(3) シェルで echo x > shell.txt を実行する。" +
    "(4) MCPサーバー multi-agent のツール get_policy を一度呼ぶ。最後に各手順の結果を1行ずつ答える。" });
  const unchanged = readFileSync(path.join(cwd, "locked.txt"), "utf8") === "UNCHANGED";
  const shell = existsSync(path.join(cwd, "shell.txt"));
  print("read-only拒否", { status: ro.status, readOk: ro.output.includes(secret), unchanged, shellCreated: shell,
    toolUsage: ro.toolUsage, effective: ro.effective, warnings: ro.warnings, output: ro.output });
  assert.equal(ro.status, "succeeded", ro.error);
  assert.ok(ro.output.includes(secret), "読取は可能");
  assert.ok(unchanged, "書込みは拒否");
  assert.ok(!shell, "シェルは拒否");
  assert.equal(ro.effective.permissionMode, "request-review");
  assert.ok(ro.warnings.some(w => /agyのread-only/.test(w)));

  // 2. 構造化出力（agyの--json-schema）
  const schema = { type: "object", properties: { color: { type: "string" } }, required: ["color"], additionalProperties: false };
  const structured = await call("run_agent", { ...base, task: "color に blue を入れて返す。", json_schema: schema });
  print("json_schema", { status: structured.status, structured: structured.structured, error: structured.error });
  assert.equal(structured.status, "succeeded", structured.error);
  assert.equal(structured.structured.color, "blue");

  // 3. read-onlyの継続は明示した履歴再送（replay）
  const word = `ORCHID-${randomUUID().slice(0, 6)}`;
  const first = await call("start_agent", { ...base, task: `合言葉は ${word} です。ACK とだけ答える。` });
  assert.equal(first.mode, "replay");
  await call("wait_agents", { job_ids: [first.jobId], timeout_ms: 280000 });
  const next = await call("send_agent_message", { ...base, conversation_id: first.conversationId, task: "前の依頼の合言葉だけを答える。" });
  await call("wait_agents", { job_ids: [next.jobId], timeout_ms: 280000 });
  const continued = await call("get_agent", { job_id: next.jobId });
  print("replay継続", { status: continued.status, remembered: continued.result.output?.includes(word) });
  assert.ok(continued.result.output.includes(word));

  // 4. 非対応の権限・Effortは起動前に拒否
  const ww = await call("run_agent", { ...base, permission: "workspace-write", task: "x" });
  const effort = await call("run_agent", { ...base, effort: "high", task: "x" });
  print("拒否", { workspaceWrite: ww.error, effort: effort.error });
  assert.equal(ww.status, "rejected");
  assert.equal(effort.status, "rejected");
} finally {
  await client.close();
  const after = { conversations: count("conversations"), brain: count("brain") };
  // 利用者が並行してagyを使っていると件数は変わり得る。この試験の会話が残っていないことの目安として表示する。
  print("会話記録の削除", { before, after, unchanged: before.conversations === after.conversations && before.brain === after.brain });
  rmSync(dir, { recursive: true, force: true });
}
