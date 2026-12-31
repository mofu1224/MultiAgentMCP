// 子が背景で続けた作業と、結果の後に自発的に返した応答の試験。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-background-"));
process.env.MAMCP_ALLOWLIST = path.join(dir, "allow.json");
writeFileSync(process.env.MAMCP_ALLOWLIST, JSON.stringify({ providers: { claude: { models: { m1: { efforts: "*" } } } } }));
const { openClaudeSession } = await import("../src/adapters/claude-stream.mjs");
const { Runner } = await import("../src/runner.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { loadConfig } = await import("../src/config.mjs");
const { ChildControl } = await import("../src/child-control/control.mjs");
const { agentResult } = await import("../src/agent-response.mjs");
const cfg = loadConfig();
cfg.dataDir = path.join(dir, "data");
const provider = { capabilities: { permissions: ["full-access"], executionControl: "provider-native", session: {} }, available: async () => ({ ok: true }),
  openSession: opts => openClaudeSession({ command: process.execPath, prefixArgs: [path.resolve("test", "fixtures", "fake-claude-stream.mjs")], ...opts }) };
const control = new ChildControl(new Runner(cfg, { get: () => provider, findModel: async () => ({ model: { id: "m1", efforts: ["low"] } }) }, new RunLog(cfg.dataDir)),
  { maxLiveSessions: 2, waitTimeouts: { minMs: 20, defaultMs: 100, maxMs: 5000 } });
after(async () => { await control.shutdown(); control.runner.coordinator.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const base = { provider: "claude", model: "m1", effort: "low", cwd: dir };

test("背景の作業: 結果で知らせ、終わった後の子の報告を同じジョブに足して、もう一度通知する", async () => {
  const gate = "background-done"; // これを置くまで、子の背景の作業は終わらない
  const { jobId, conversationId } = control.start({ ...base, task: `BACKGROUND UNTIL=${gate}` });
  const first = await control.waitAny({ timeout_ms: 5000 });
  assert.deepEqual(first.completed.map(c => [c.jobId, c.followUp]), [[jobId, undefined]]);
  assert.deepEqual(agentResult(control.get(jobId).result).backgroundTasks, [{ type: "local_bash", description: "試験を背景で実行" }], "見張り等の常駐物は含めない");
  assert.equal(control.conversations()[0].backgroundTasks.length, 1);
  assert.deepEqual((await control.waitAny({ timeout_ms: 20 })).background.map(b => b.conversationId), [conversationId], "待っている理由が分かる");
  writeFileSync(path.join(dir, gate), "");
  const second = await control.waitAny({ timeout_ms: 5000 });
  assert.deepEqual(second.completed.map(c => [c.jobId, c.followUp]), [[jobId, true]]);
  const result = agentResult(control.get(jobId).result);
  assert.deepEqual([result.followUps.map(f => f.output), result.backgroundTasks], [["背景の試験に合格"], undefined]);
  assert.match(result.output, /BACKGROUND/, "元の結果は書き換えない");
  assert.equal((await control.waitAny({ timeout_ms: 5000 })).idle, true, "背景の作業が無くなれば待たずに戻る");
  const next = await control.wait(control.start({ ...base, conversation_id: conversationId, task: "NEXT" }).jobId);
  assert.match(next.output, /NEXT/, "続きの応答を、次の依頼の結果と取り違えない");
  await control.close(conversationId);
});

test("背景の作業: 結果と同時に届いた続きの報告も失わない", async () => {
  const { jobId, conversationId } = control.start({ ...base, task: "BACKGROUND NOW" });
  await control.wait(jobId);
  for (let i = 0; i < 100 && !control.get(jobId).result.followUps; i++) await new Promise(r => setTimeout(r, 20));
  const { output, followUps, backgroundTasks } = control.get(jobId).result;
  assert.match(output, /BACKGROUND NOW/);
  assert.deepEqual(followUps.map(f => f.output), ["背景の試験に合格"]);
  assert.equal(backgroundTasks, undefined, "報告まで済んだ作業を、まだ続いていると示さない");
  await control.close(conversationId);
});

test("常駐枠: 背景で作業中の子は、待機中の他の子より後に解放する", async () => {
  const busy = control.start({ ...base, task: "BACKGROUND" });
  await control.wait(busy.jobId);
  const idle = control.start({ ...base, task: "IDLE" });
  await control.wait(idle.jobId);
  const third = await control.wait(control.start({ ...base, task: "THIRD" }).jobId);
  assert.equal(third.status, "succeeded", third.error);
  const evicted = control.conversations().filter(c => c.evicted).map(c => c.conversationId);
  assert.deepEqual(evicted, [idle.conversationId], "先に使い終わったのは背景で作業中の子だが、止めない");
});
