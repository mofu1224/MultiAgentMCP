// 徹底検査で見つかった不具合の回帰試験（設定・許可リスト・記録・プロバイダー読込・開始期限・終了処理）。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-robust-"));
const allowFile = path.join(dir, "allow.json");
process.env.MAMCP_ALLOWLIST = allowFile;
const { loadConfig } = await import("../src/config.mjs");
const { loadAllowlist } = await import("../src/allowlist.mjs");
const { Registry } = await import("../src/registry.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { Runner } = await import("../src/runner.mjs");
const { ChildControl } = await import("../src/child-control/control.mjs");
const { openCodexSession } = await import("../src/adapters/codex-app-server.mjs");
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function withConfig(content, fn) {
  const file = path.join(dir, `config-${Math.random()}.json`);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  const previous = process.env.MAMCP_CONFIG;
  process.env.MAMCP_CONFIG = file;
  try { return fn(file); } finally {
    if (previous === undefined) delete process.env.MAMCP_CONFIG; else process.env.MAMCP_CONFIG = previous;
  }
}

// ---- 設定 ----
test("設定: __proto__等のキーで設定オブジェクトのプロトタイプを差し替えない", () => {
  const cfg = withConfig('{"policy":{"__proto__":{"maxConcurrent":99,"polluted":true},"maxDepth":1},"__proto__":{"x":1}}', () => loadConfig());
  assert.equal(Object.getPrototypeOf(cfg.policy), Object.prototype);
  assert.equal(Object.getPrototypeOf(cfg), Object.prototype);
  assert.equal(cfg.policy.polluted, undefined);
  assert.equal(cfg.policy.maxConcurrent, 3);
  assert.equal({}.polluted, undefined);
});

test("設定: 壊れた・形の違う設定はファイルと項目を示して起動前に拒否する", () => {
  withConfig('{"policy":', file => assert.throws(() => loadConfig(), e => e.message.includes(file) && /読み込めません/.test(e.message)));
  for (const content of ["null", "[]", "5"])
    withConfig(content, () => assert.throws(() => loadConfig(), /最上位はオブジェクト/));
  withConfig({ providers: { codex: null } }, () => assert.throws(() => loadConfig(), /providers\.codex/));
  withConfig({ providers: { extra: {} } }, () => assert.throws(() => loadConfig(), /providers\.extra\.type/));
  withConfig({ dataDir: 5 }, () => assert.throws(() => loadConfig(), /dataDir/));
  withConfig({ sandbox: null }, () => assert.throws(() => loadConfig(), /sandbox/));
  withConfig({ policy: "x" }, () => assert.throws(() => loadConfig(), /policy/));
  withConfig({ providers: { codex: { enabled: false } } }, () => assert.equal(loadConfig().providers.codex.enabled, false));
});

// ---- 許可リスト ----
test("許可リスト: 壊れた・形の違うファイルは場所を示して失敗し、providers省略は空として扱う", () => {
  writeFileSync(allowFile, "{bad");
  assert.throws(() => loadAllowlist(), e => e.message.includes(allowFile) && /読み込めません/.test(e.message));
  for (const content of ["null", "[]", '{"providers":[]}', '{"providers":null}']) {
    writeFileSync(allowFile, content);
    assert.throws(() => loadAllowlist(), /形式が不正/, content);
  }
  writeFileSync(allowFile, "{}");
  assert.deepEqual(loadAllowlist().providers, {});
  rmSync(allowFile);
});

// ---- プロバイダー読込 ----
test("Registry: 1件のプロバイダーの読込失敗でサーバー全体を止めず、そのプロバイダーだけを利用不可にする", async () => {
  const mod = (name, body) => { const f = path.join(dir, `${name}.mjs`); writeFileSync(f, body); return f; };
  const cfg = { policy: { modelCacheTtlMs: 600000 }, providers: {
    good: { module: mod("good", "export default id => ({ id, type: 'good', available: async () => ({ok:true}), listModels: async () => [], capabilities: {} });") },
    syntax: { module: mod("syntax", "export default (") },
    throws: { module: mod("throws", "export default () => { throw new Error('factory failed'); };") },
    nodefault: { module: mod("nodefault", "export const x = 1;") },
    shape: { module: mod("shape", "export default () => ({});") },
    traversal: { type: "../../evil" },
    off: { type: "../../evil", enabled: false },
  } };
  const reg = new Registry(cfg, { observedModels: () => [] });
  await reg.init();
  const described = Object.fromEntries((await reg.describeProviders()).map(p => [p.id, p]));
  assert.equal(described.good.available, true);
  for (const id of ["syntax", "throws", "nodefault", "shape", "traversal"]) {
    assert.equal(described[id].available, false, id);
    assert.ok(described[id].reason, id);
    assert.throws(() => reg.get(id));
  }
  assert.match(described.throws.reason, /factory failed/);
  assert.match(described.traversal.reason, /不正/);
  assert.equal(described.off, undefined);
});

test("Registry: 配列でないモデル一覧は取得失敗として以前の一覧を保持し、idの無い項目だけを除く", async () => {
  let reply = [{ id: "m", efforts: [] }];
  const reg = new Registry({ providers: {}, policy: { modelCacheTtlMs: 600000 } }, { observedModels: () => [] });
  reg.providers.set("p", { listModels: async () => reply });
  assert.equal((await reg.findModel("p", "m")).model.id, "m");
  for (const bad of [null, { models: [] }, "m"]) {
    reply = bad;
    const r = await reg.models("p", { refresh: true });
    assert.match(r.error, /形式が不正/, JSON.stringify(bad));
    assert.deepEqual(r.models.map(m => m.id), ["m"]);
    assert.equal(r.stale, true);
  }
  reply = [null, { name: "x" }, { id: "" }, { id: "ok", efforts: [] }];
  const r = await reg.models("p", { refresh: true });
  assert.equal(r.error, null);
  assert.deepEqual(r.models.map(m => m.id), ["ok"]);
});

// ---- 実行記録 ----
test("RunLog: 記録の失敗で例外を投げず、消えたデータフォルダは作り直す", () => {
  const logDir = path.join(dir, "log-a");
  const log = new RunLog(logDir);
  rmSync(logDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  assert.equal(log.append({ runId: "r1", phase: "end", provider: "p" }), true, "削除されたフォルダを作り直す");
  assert.equal(log.read()[0].runId, "r1");
  const blocked = new RunLog(path.join(dir, "log-b"));
  mkdirSync(blocked.file); // 記録ファイルの位置にフォルダがあり書き込めない
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try { assert.equal(blocked.append({ runId: "x", phase: "start" }), false); }
  finally { process.stderr.write = write; }
  assert.equal(blocked.failures, 1);
});

function runnerWith(provider, log) {
  writeFileSync(allowFile, JSON.stringify({ providers: { p: { models: { m: { efforts: "*" } } } } }));
  const cfg = loadConfig();
  cfg.dataDir = mkdtempSync(path.join(dir, "state-"));
  const registry = { get: () => provider, findModel: async (_p, id) => ({ model: { id, efforts: [] }, error: null }) };
  return new Runner(cfg, registry, log || new RunLog(mkdtempSync(path.join(dir, "runs-"))));
}
const textProvider = run => ({ type: "fake", capabilities: { tools: false, fileAccess: false, permissions: ["read-only"] },
  available: async () => ({ ok: true }), run });

test("Runner: 実行記録を書けなくても、実行済みの結果を失わない", async () => {
  const log = new RunLog(mkdtempSync(path.join(dir, "runs-")));
  mkdirSync(log.file);
  const runner = runnerWith(textProvider(async () => ({ ok: true, text: "DONE" })), log);
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const result = await runner.run({ provider: "p", model: "m", task: "t" });
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.output, "DONE");
    assert.equal(runner.coordinator.status().leases.length, 0, "枠を返す");
  } finally { process.stderr.write = write; runner.coordinator.close(); }
});

test("Runner: 機能情報が不正なプロバイダーは内部例外ではなく理由付きで拒否する", async () => {
  const runner = runnerWith({ type: "fake", available: async () => ({ ok: true }), run: async () => ({ ok: true }) });
  try {
    const result = await runner.run({ provider: "p", model: "m", task: "t" });
    assert.equal(result.status, "rejected");
    assert.match(result.error, /capabilities/);
  } finally { runner.coordinator.close(); }
});

// ---- 子制御 ----
test("ChildControl: 終了処理が例外になっても、ジョブを未完了・会話を実行中のまま残さない", async () => {
  const runner = { run: async () => null, reg: { get: () => ({}) } }; // 結果の形が壊れた実行器
  const control = new ChildControl(runner, {});
  const job = control.start({ provider: "p", model: "m", task: "t" });
  const result = await control.wait(job.jobId);
  assert.equal(result.status, "failed");
  assert.match(result.error, /形式が不正/);
  assert.equal(control.get(job.jobId).status, "failed");
  assert.equal(control.conversations()[0].busy, false);
  const waited = await control.waitAny({ job_ids: [job.jobId], timeout_ms: 1000 });
  assert.equal(waited.timedOut, false);
  const report = await control.shutdown();
  assert.equal(control.runtime.members, 0);
  assert.equal(report.ok, true);
});

test("ChildControl: 終了処理の途中で例外が出ても確定済みの結果を保ち、通知・待機者・会話状態を整える", async () => {
  let finish;
  const runner = { run: () => new Promise(resolve => { finish = resolve; }), reg: { get: () => ({}) } };
  const control = new ChildControl(runner, {});
  const job = control.start({ provider: "p", model: "m", task: "t" });
  control.agents.get(job.conversationId).status.set = () => { throw new Error("status channel broken"); };
  const waiting = control.waitAny({ timeout_ms: 5000 });
  finish({ status: "succeeded", output: "ok" });
  const result = await control.wait(job.jobId);
  assert.equal(result.status, "succeeded", "実行済みの結果は捨てない");
  assert.equal(result.output, "ok");
  const waited = await waiting;
  assert.equal(waited.timedOut, false);
  assert.deepEqual(waited.completed.map(n => n.jobId), [job.jobId]);
  assert.equal(control.conversations()[0].busy, false);
  await control.shutdown();
  assert.equal(control.runtime.members, 0);
});

test("ChildControl: shutdownで一時的に停止に失敗した子プロセスは一度だけ再停止して枠を返す", async () => {
  let closeCalls = 0, closed = false;
  const provider = { type: "fake", capabilities: { tools: true, fileAccess: true, executionControl: "provider-native",
    permissions: ["full-access"] }, available: async () => ({ ok: true }),
    openSession: async () => ({ capabilities: { modelSwitch: true, effortSwitch: true },
      turn: async () => ({ ok: true, text: "ok" }),
      close: async () => { if (++closeCalls === 1) throw new Error("一時的な停止失敗"); closed = true; } }) };
  const runner = runnerWith(provider);
  const control = new ChildControl(runner, { resolveProvider: () => provider });
  try {
    const job = control.start({ provider: "p", model: "m", task: "t", cwd: dir });
    assert.equal((await control.wait(job.jobId)).status, "succeeded");
    assert.equal(control.registry.total, 1);
    const report = await control.shutdown();
    assert.equal(closeCalls, 2);
    assert.equal(closed, true);
    assert.equal(control.registry.total, 0, "再停止の成功後に常駐枠を返す");
    assert.equal(report.failures[0].errorKind, "一時的な停止失敗", "最初の失敗は報告に残す");
  } finally { runner.coordinator.close(); }
});

// ---- 実行アダプター ----
test("Codexアダプター: app-serverが開始応答を返さなければ期限で失敗し、子を残さない", async () => {
  const started = Date.now();
  await assert.rejects(openCodexSession({ command: process.execPath, prefixArgs: [path.resolve("test", "fixtures", "fake-app-server.mjs")],
    model: "m1", effort: "low", cwd: tmpdir(), permission: "full-access", env: { FAKE_SILENT_INIT: "1" }, startupTimeoutMs: 300 }),
  /開始応答/);
  assert.ok(Date.now() - started < 10000);
});

// ---- MCP経由 ----
test("MCP: 壊れたプロバイダーがあっても起動し、壊れた許可リストは場所を示して拒否する", async () => {
  const good = path.join(dir, "mcp-good.mjs"), bad = path.join(dir, "mcp-bad.mjs"), allow = path.join(dir, "mcp-allow.json");
  writeFileSync(good, `export default id => ({ id, type: "fixture",
    capabilities: { tools: false, fileAccess: false, jsonSchema: false, permissions: ["read-only"] },
    available: async () => ({ ok: true }), listModels: async () => [{ id: "m", efforts: [] }],
    run: async () => ({ ok: true, text: "GOOD" }) });`);
  writeFileSync(bad, "export default () => { throw new Error('broken provider'); };");
  const config = path.join(dir, "mcp-config.json");
  writeFileSync(config, JSON.stringify({ dataDir: path.join(dir, "mcp-data"),
    providers: { codex: { enabled: false }, claude: { enabled: false }, agy: { enabled: false }, good: { module: good }, bad: { module: bad } } }));
  writeFileSync(allow, JSON.stringify({ providers: { good: { models: { m: { efforts: "*" } } } } }));
  const client = new Client({ name: "robustness", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")],
      env: { ...process.env, MAMCP_CONFIG: config, MAMCP_ALLOWLIST: allow }, stderr: "ignore" }));
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
    };
    const providers = (await call("list_providers")).body.providers;
    assert.equal(providers.find(p => p.id === "good").available, true);
    assert.match(providers.find(p => p.id === "bad").reason, /broken provider/);
    const ran = await call("run_agent", { provider: "good", model: "m", task: "t" });
    assert.equal(ran.body.status, "succeeded", ran.body.error);
    writeFileSync(allow, "{broken");
    const listed = await call("list_models");
    assert.equal(listed.isError, true);
    assert.ok(listed.body.error.includes(allow));
    const rejected = await call("run_agent", { provider: "good", model: "m", task: "t" });
    assert.equal(rejected.body.status, "rejected");
    assert.match(rejected.body.error, /許可リスト/);
  } finally { await client.close(); }
});
