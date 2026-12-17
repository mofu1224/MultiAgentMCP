// 1.1.0の動作安定性・効率改善の回帰試験。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, chmodSync, existsSync, readFileSync, appendFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-stability-"));
process.env.MAMCP_ALLOWLIST = path.join(dir, "allow.json");
const { runProcess, resolveCommand } = await import("../src/proc.mjs");
const { lineReader } = await import("../src/adapters/session.mjs");
const { Coordinator, acquireShared } = await import("../src/coordinator.mjs");
const { Registry } = await import("../src/registry.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { Runner } = await import("../src/runner.mjs");
const { loadConfig } = await import("../src/config.mjs");
const { ChildControl } = await import("../src/child-control/control.mjs");
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const posix = process.platform !== "win32";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } }
async function waitDead(pid, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (!alive(pid)) return true; await sleep(10); }
  return !alive(pid);
}

// ---- プロセス実行 ----
test("子の終了後もstdioを握る孫が残っても、猶予後にパイプを切り離して完了する", { skip: !posix }, async () => {
  const pidFile = path.join(dir, "grandchild.pid");
  const source = `
    const {spawn}=require('node:child_process');
    const c=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:['ignore','inherit','inherit'],detached:true});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));
    c.unref(); console.log('PARENT_DONE');
  `;
  let grandchild;
  try {
    const started = Date.now();
    const result = await runProcess({ command: process.execPath, args: ["-e", source], timeoutMs: 20000, stdioGraceMs: 200 });
    grandchild = Number(readFileSync(pidFile, "utf8"));
    assert.ok(Date.now() - started < 10000, "孫の終了まで待たない");
    assert.equal(result.code, 0);
    assert.equal(result.stdioDetached, true);
    assert.match(result.stdout, /PARENT_DONE/);
  } finally { if (grandchild) try { process.kill(grandchild, "SIGKILL"); } catch { /* 終了済み */ } }
});

test("出力の進捗通知はチャンクごとではなく間隔でまとめ、終了時に残りを必ず通知する", async () => {
  const events = [];
  const source = "let i=0;const t=setInterval(()=>{process.stdout.write('x'.repeat(100)+'\\n');if(++i===50)clearInterval(t)},1)";
  const result = await runProcess({ command: process.execPath, args: ["-e", source], onProgress: e => events.push(e),
    progressIntervalMs: 60000 });
  const output = events.filter(e => e.stage === "output" && e.stream === "stdout");
  assert.ok(output.length <= 2, `通知数 ${output.length}`);
  assert.equal(output.reduce((n, e) => n + e.bytes, 0), result.stdout.length);
});

test("POSIXではwhichを使わずPATHから実行可能ファイルだけを解決し、消えたCLIのキャッシュを使わない", { skip: !posix }, () => {
  const bin = mkdtempSync(path.join(dir, "bin-"));
  const previous = process.env.PATH;
  try {
    writeFileSync(path.join(bin, "mamcp-noexec"), "#!/bin/sh\n");
    const tool = path.join(bin, "mamcp-tool");
    writeFileSync(tool, "#!/bin/sh\n"); chmodSync(tool, 0o755);
    process.env.PATH = `${path.join(dir, "missing")}${path.delimiter}${bin}`;
    assert.deepEqual(resolveCommand("mamcp-tool"), { file: tool, shell: false });
    assert.equal(resolveCommand("mamcp-noexec"), null, "実行権限の無いファイルは選ばない");
    rmSync(tool);
    assert.equal(resolveCommand("mamcp-tool"), null, "削除後はキャッシュを返さない");
  } finally { process.env.PATH = previous; }
});

test("サーバーが終了するとき、終了を確認していない子プロセスを残さない", { skip: !posix }, async () => {
  const pidFile = path.join(dir, "orphan.pid");
  const moduleUrl = pathToFileURL(path.resolve("src/proc.mjs")).href;
  const script = `import {runProcess} from ${JSON.stringify(moduleUrl)};
    void runProcess({command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{},1000)", ${JSON.stringify(pidFile)}]});
    const fs = await import("node:fs");
    while (!fs.existsSync(${JSON.stringify(pidFile)})) await new Promise(r => setTimeout(r, 10));
    process.exit(0);`;
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
    child.on("error", reject); child.on("close", code => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
  });
  const pid = Number(readFileSync(pidFile, "utf8"));
  try { assert.equal(await waitDead(pid), true, "親の終了時に子を終了させる"); }
  finally { try { process.kill(pid, "SIGKILL"); } catch { /* 終了済み */ } }
});

test("lineReader: 改行の無い最終行も終了時に渡し、行処理の例外でストリームを止めない", async () => {
  const stream = new PassThrough();
  const lines = [];
  lineReader(stream, line => { if (line === "BAD") throw new Error("boom"); lines.push(line); });
  const write = process.stderr.write;
  process.stderr.write = () => true; // 診断出力を試験ログへ出さない
  try {
    stream.write('{"a":1}\nBAD\n{"b"');
    stream.write(':2}\r\n\n{"tail":true}');
    stream.end();
    await new Promise(resolve => stream.on("end", resolve));
  } finally { process.stderr.write = write; }
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"tail":true}']);
});

// ---- 共有実行枠 ----
test("Coordinator: 同じプロセス内の解放で待機者を即時に起こし、DBファイルの削除後も開き直して動く", async () => {
  const state = mkdtempSync(path.join(dir, "coord-"));
  const c = new Coordinator(state, { maxConcurrent: 1, heartbeatMs: 3600000 });
  try {
    c.reserve("a"); assert.equal(c.tryAcquire("a"), true);
    c.reserve("b");
    const started = Date.now();
    const waiting = acquireShared(c, "b", undefined, { minMs: 5000, maxMs: 5000 });
    await sleep(20);
    c.release("a");
    await waiting;
    assert.ok(Date.now() - started < 2000, "バックオフ間隔を待たずに取得する");
    c.release("b");
    const ctrl = new AbortController();
    c.reserve("x"); c.tryAcquire("x"); c.reserve("y");
    const cancelled = acquireShared(c, "y", ctrl.signal, { minMs: 5000, maxMs: 5000 });
    ctrl.abort();
    await assert.rejects(cancelled);
    c.release("x"); c.release("y");
    rmSync(path.join(state, "control.sqlite"), { force: true });
    c.reserve("after");
    assert.equal(c.tryAcquire("after"), true);
    assert.ok(existsSync(path.join(state, "control.sqlite")), "削除後は新しいDBへ書く");
    assert.equal(c.status().leases.length, 1);
  } finally { c.close(); }
});

// ---- モデル一覧 ----
test("Registry: 同時の一覧要求は1回の取得を共有し、未知モデルの強制再取得を短時間に繰り返さない", async () => {
  let calls = 0;
  const provider = { listModels: async () => { calls++; await sleep(30); return [{ id: "m", efforts: [] }]; } };
  const reg = new Registry({ providers: {}, policy: { modelCacheTtlMs: 600000 } }, { observedModels: () => [] });
  reg.providers.set("p", provider);
  const results = await Promise.all(Array.from({ length: 8 }, () => reg.findModel("p", "m")));
  assert.equal(calls, 1);
  assert.ok(results.every(r => r.model?.id === "m"));
  for (let i = 0; i < 5; i++) assert.equal((await reg.findModel("p", "unknown")).model, null);
  assert.equal(calls, 1, "取得直後の未知モデルで再取得しない");
  reg.cache.get("p").at -= 6000;
  await reg.findModel("p", "unknown");
  assert.equal(calls, 2, "時間が経てば一度だけ再取得する");
  await reg.findModel("p", "unknown");
  assert.equal(calls, 2);
});

test("Registry: 同期例外を投げる一覧取得でも取得中の状態を残さない", async () => {
  let calls = 0;
  const provider = { listModels() { calls++; throw new Error("sync failure"); } };
  const reg = new Registry({ providers: {}, policy: { modelCacheTtlMs: 600000 } }, { observedModels: () => [] });
  reg.providers.set("p", provider);
  assert.equal((await reg.models("p")).error, "sync failure");
  assert.equal(reg.inflight.size, 0);
  await reg.models("p", { refresh: true });
  assert.equal(calls, 2);
});

// ---- 実行記録 ----
test("RunLog: 追記分だけを読み、他インスタンスの追記・圧縮による置換も反映する", () => {
  const logDir = mkdtempSync(path.join(dir, "log-"));
  const a = new RunLog(logDir), b = new RunLog(logDir);
  a.append({ runId: "r1", phase: "end", provider: "p", ok: true });
  assert.deepEqual(a.read().map(r => r.runId), ["r1"]);
  b.append({ runId: "r2", phase: "end", provider: "p", ok: true, modelsObserved: ["obs"] });
  appendFileSync(a.file, '{"runId":"partial"'); // 書きかけの行は次回へ持ち越す
  assert.deepEqual(a.read().map(r => r.runId), ["r1", "r2"]);
  appendFileSync(a.file, "}\n");
  assert.deepEqual(a.read().map(r => r.runId), ["r1", "r2", "partial"]);
  assert.deepEqual(a.observedModels("p"), ["obs"]);
  const tmp = `${a.file}.tmp`;
  writeFileSync(tmp, '{"runId":"replaced"}\n');
  renameSync(tmp, a.file);
  assert.deepEqual(a.read().map(r => r.runId), ["replaced"]);
});

test("Runner: 実行先が報告した観測モデルを実行記録へ残す", async () => {
  writeFileSync(process.env.MAMCP_ALLOWLIST, JSON.stringify({ providers: { p: { models: { m: { efforts: "*" } } } } }));
  const cfg = loadConfig();
  cfg.dataDir = mkdtempSync(path.join(dir, "state-"));
  const provider = { type: "fake", capabilities: { tools: false, fileAccess: false, jsonSchema: false, permissions: ["read-only"] },
    available: async () => ({ ok: true }),
    run: async () => ({ ok: true, text: "done", modelUsed: "m", modelsObserved: ["m", "helper-model"] }) };
  const registry = { get: () => provider, findModel: async (_p, id) => ({ model: { id, efforts: [] }, error: null }) };
  const log = new RunLog(mkdtempSync(path.join(dir, "runs-")));
  const runner = new Runner(cfg, registry, log);
  try {
    const result = await runner.run({ provider: "p", model: "m", task: "t" });
    assert.equal(result.status, "succeeded", result.error);
    assert.deepEqual(log.observedModels("p"), ["m", "helper-model"]);
  } finally { runner.coordinator.close(); }
});

// ---- 待機 ----
function controlWith(run) {
  const runner = { run, reg: { get: () => ({}) } };
  return new ChildControl(runner, { waitTimeouts: { minMs: 1, defaultMs: 30000, maxMs: 300000 } });
}

test("wait_agents: 動いているバックグラウンドジョブが無ければ期限まで待たずに戻る", async () => {
  const control = controlWith(async () => ({ status: "succeeded", output: "" }));
  try {
    const started = Date.now();
    const waited = await control.waitAny({ timeout_ms: 20000 });
    assert.ok(Date.now() - started < 1000);
    assert.equal(waited.idle, true);
    assert.equal(waited.timedOut, true);
    assert.deepEqual(waited.completed, []);
  } finally { await control.shutdown(); }
});

test("wait_agents: 終了通知を積まない同期ジョブをjob_idsで待っても終了で即時に戻る", async () => {
  let finish;
  const control = controlWith(() => new Promise(resolve => { finish = resolve; }));
  try {
    const job = control.start({ provider: "p", model: "m", task: "t" }, { notify: false });
    const started = Date.now();
    const waiting = control.waitAny({ job_ids: [job.jobId], timeout_ms: 20000 });
    await sleep(20);
    finish({ status: "succeeded", output: "ok" });
    const waited = await waiting;
    assert.equal(waited.timedOut, false);
    assert.equal(waited.jobs[0].status, "succeeded");
    assert.ok(Date.now() - started < 2000, "期限まで待たない");
  } finally { await control.shutdown(); }
});

test("Coordinator: 操作ごとに閉じる方式（Windows既定）はDBファイルを開いたままにせず、常時接続方式は使い回す", { skip: process.platform !== "linux" }, async () => {
  const { readdirSync, readlinkSync } = await import("node:fs");
  const openHandles = file => readdirSync("/proc/self/fd").filter(fd => {
    try { return readlinkSync(`/proc/self/fd/${fd}`) === file; } catch { return false; }
  }).length;
  for (const persistent of [false, true]) {
    const state = mkdtempSync(path.join(dir, `coord-mode-${persistent}-`));
    const c = new Coordinator(state, { maxConcurrent: 1, heartbeatMs: 3600000, persistent });
    try {
      c.reserve("a"); assert.equal(c.tryAcquire("a"), true); c.release("a");
      const file = path.join(state, "control.sqlite");
      assert.equal(openHandles(file), persistent ? 1 : 0, `persistent=${persistent}`);
      if (!persistent) {
        rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // Windowsでは開いたファイルがあると失敗する操作
        c.reserve("b");
        assert.equal(c.tryAcquire("b"), true, "削除後も表を作り直して動く");
        assert.equal(c.status().accepted, 1);
      }
    } finally { c.close(); }
  }
});
