// 実行中の子の様子（activity）の試験。親が、待つ・指示を足す・取り消すを判断できる情報が出ることを確かめる。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-activity-"));
process.env.MAMCP_ALLOWLIST = path.join(dir, "allow.json");
writeFileSync(process.env.MAMCP_ALLOWLIST, JSON.stringify({ providers: Object.fromEntries(["codex", "claude"].map(p => [p, { models: { m1: { efforts: "*" } } }])) }));
const { Activity } = await import("../src/child-control/activity.mjs");
const { codexTool, openCodexSession } = await import("../src/adapters/codex-app-server.mjs");
const { openClaudeSession } = await import("../src/adapters/claude-stream.mjs");
const { codexExecActivity, parseCodexExecution } = await import("../src/providers/codex-cli.mjs");
const { runProcess } = await import("../src/proc.mjs");
const { Runner } = await import("../src/runner.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { loadConfig } = await import("../src/config.mjs");
const { ChildControl } = await import("../src/child-control/control.mjs");
const { agentState } = await import("../src/agent-response.mjs");
const controls = [];
after(async () => {
  await Promise.allSettled(controls.map(c => c.shutdown()));
  for (const c of controls) c.runner.coordinator.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("要約: 最新の状態だけを上限付きで持ち、終わった道具・解消した再試行を残さない", () => {
  let now = 0;
  const a = new Activity(() => now);
  now = 4000;
  assert.deepEqual(a.describe(), { waitingSeconds: 4 }, "実行枠を待つ間は待ち時間だけ");
  a.start();
  a.apply({ tool: { id: "1", name: "Bash", detail: `echo\n\n${"x".repeat(1000)}` } });
  now = 10000;
  const running = a.describe();
  assert.deepEqual([running.elapsedSeconds, running.quietSeconds, running.toolCalls, running.running[0].seconds], [6, 6, 1, 6]);
  assert.equal(running.running[0].detail.length, 200);
  assert.ok(!running.running[0].detail.includes("\n"));
  a.apply({ retry: { reason: "auth", attempt: 2, maxAttempts: 10, delayMs: 5000 } });
  now = 12000;
  assert.deepEqual(a.describe().retrying, { reason: "auth", attempt: 2, maxAttempts: 10, nextAttemptInSeconds: 3 });
  a.apply({}); // 動いているだけの通知では、再試行中の表示を消さない
  assert.ok(a.describe().retrying);
  a.apply({ done: "1" });
  assert.deepEqual([a.describe().retrying, a.describe().running], [undefined, undefined]);
  for (let i = 0; i < 100; i++) a.apply({ tool: { id: `t${i}`, name: "x" } }); // 終了通知が欠けても増え続けない
  assert.equal(a.describe().running.length, 5);
  assert.equal(a.describe().running.at(-1).tool, "x");
});

test("Codexの項目: シェルの起動引数ではなく実際のコマンドを見せ、推論・本文は道具として数えない", () => {
  assert.equal(codexTool({ type: "commandExecution", id: "1", command: "/bin/bash -lc 'ls'", commandActions: [{ command: "ls" }] }).detail, "ls");
  assert.equal(codexTool({ type: "commandExecution", id: "1", command: "a | b", commandActions: [{ command: "a" }, { command: "b" }] }).detail, "a | b");
  assert.equal(codexTool({ type: "fileChange", id: "1", changes: [{ path: "a.js" }, { path: "b.js" }] }).detail, "a.js, b.js");
  for (const type of ["reasoning", "agentMessage", "userMessage"]) assert.equal(codexTool({ type, id: "1" }), null);
});

const openers = { codex: [openCodexSession, "fake-app-server.mjs"], claude: [openClaudeSession, "fake-claude-stream.mjs"] };
const manager = () => {
  const cfg = loadConfig();
  cfg.dataDir = path.join(dir, `data-${controls.length}`);
  const provider = id => ({ id, capabilities: { permissions: ["full-access"], executionControl: "provider-native", session: {} }, available: async () => ({ ok: true }),
    openSession: opts => openers[id][0]({ command: process.execPath, prefixArgs: [path.resolve("test", "fixtures", openers[id][1])], ...opts }) });
  const runner = new Runner(cfg, { get: provider, findModel: async () => ({ model: { id: "m1", efforts: ["low"] } }) }, new RunLog(cfg.dataDir));
  const control = new ChildControl(runner, { interruptGraceMs: 300, waitTimeouts: { minMs: 20, defaultMs: 100, maxMs: 5000 } });
  controls.push(control);
  return control;
};
async function until(fn) {
  for (let i = 0; i < 400; i++) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); }
  assert.fail("期限内に条件を満たしません");
}

for (const id of ["codex", "claude"]) test(`${id}: 編集用の道具で変えたファイルを、失敗した編集を除いて結果に出す`, async () => {
  const control = manager();
  const run = async task => control.wait(control.start({ provider: id, model: "m1", effort: "low", cwd: dir, task }).jobId);
  assert.deepEqual((await run("EDIT")).changedFiles, ["src/a.js"]);
  assert.equal((await run("何も変えない")).changedFiles, undefined);
});

test("codex exec（制限権限）: 1行ごとの出力から作業中の様子・変更したファイルを読み、同じ失敗を重ねない", async () => {
  const lines = [{ type: "turn.started" }, { type: "item.started", item: { id: "1", type: "command_execution", command: "/bin/bash -lc 'npm test'" } },
    { type: "item.completed", item: { id: "1", type: "command_execution", exit_code: 0 } }, { type: "item.completed", item: { id: "2", type: "agent_message", text: "調べた" } },
    { type: "item.completed", item: { id: "3", type: "file_change", status: "completed", changes: [{ path: "a.js" }] } },
    { type: "error", message: "limit" }, { type: "turn.failed", error: { message: "limit" } }];
  assert.deepEqual(codexExecActivity(JSON.stringify(lines[0])), null);
  assert.deepEqual(codexExecActivity(JSON.stringify(lines[1])), { tool: { id: "1", name: "shell", detail: "npm test" } });
  assert.deepEqual(codexExecActivity(JSON.stringify(lines[3])), { done: "2", message: "調べた" });
  assert.equal(codexExecActivity("not json"), null);
  const parsed = parseCodexExecution(lines.map(l => JSON.stringify(l)).join("\n"));
  assert.deepEqual([parsed.errors, parsed.changedFiles, parsed.toolUsage.shellCalls], [["limit"], ["a.js"], 1]);
  // 届いた時点で1行ずつ渡し、途中で分かれた行はつなぎ、処理の失敗で実行を止めない
  const seen = [];
  const r = await runProcess({ command: process.execPath, args: ["-e", `process.stdout.write("one\\ntw"); setTimeout(() => process.stdout.write("o\\nthree\\n"), 50)`],
    onLine: line => { seen.push(line); if (line === "one") throw new Error("x"); } });
  assert.deepEqual([r.code, seen], [0, ["one", "two", "three"]]);
});

for (const id of ["codex", "claude"]) test(`${id}: 実行中のコマンド・途中の本文・再試行の理由が見え、待機の期限切れでも返る`, async () => {
  const control = manager();
  const { jobId } = control.start({ provider: id, model: "m1", effort: "low", cwd: dir, task: "WORK RETRY" });
  const activity = await until(() => { const a = control.get(jobId).activity; return a?.retrying && a; });
  assert.deepEqual(activity.running.map(({ tool, detail }) => [tool, detail]), [[id === "codex" ? "shell" : "Bash", "npm test"]]);
  assert.equal(activity.lastMessage, "調査を終えました");
  assert.equal(activity.toolCalls, id === "codex" ? 1 : 2, "子の内部のサブエージェントの道具は数えない");
  if (id === "codex") {
    assert.equal(activity.plan, "1/3: 修正");
    assert.deepEqual(activity.retrying, { reason: "overloaded", attempt: 1 });
  } else assert.deepEqual([activity.retrying.reason, activity.retrying.attempt, activity.retrying.maxAttempts], ["auth", 3, 10]);
  assert.ok(!control.get(jobId).events.some(e => e.stage === "adapter:activity"), "イベントの履歴は増やさない");
  assert.equal(agentState(control.get(jobId)).activity.lastMessage, "調査を終えました");

  const expired = await control.waitAny({ job_ids: [jobId], timeout_ms: 20 });
  assert.equal(expired.jobs[0].activity.lastMessage, "調査を終えました");
  assert.equal((await control.waitAny({ timeout_ms: 20 })).jobs[0].jobId, jobId, "job_ids省略時も実行中のジョブを返す");
  control.cancel(jobId);
  await control.wait(jobId);
  assert.equal(control.get(jobId).activity, undefined, "終わったジョブには付けない");
});
