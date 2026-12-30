// 1.2.1の安定稼働改善の回帰試験。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-hardening-"));
process.env.MAMCP_ALLOWLIST = path.join(dir, "allow.json");
const { Runner } = await import("../src/runner.mjs");
const { loadConfig } = await import("../src/config.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { ChildControl } = await import("../src/child-control/control.mjs");
const { Coordinator } = await import("../src/coordinator.mjs");
const { lineReader } = await import("../src/adapters/session.mjs");
const { openCodexSession } = await import("../src/adapters/codex-app-server.mjs");
const { openClaudeSession } = await import("../src/adapters/claude-stream.mjs");
const { runProcess, resolveLaunch, removeTempDir } = await import("../src/proc.mjs");
const { readTextFile, writeFileAtomic } = await import("../src/fsutil.mjs");
const { loadAllowlist } = await import("../src/allowlist.mjs");
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fixture = name => path.resolve("test", "fixtures", name);
const quietStderr = async fn => {
  const write = process.stderr.write;
  process.stderr.write = () => true; // 想定どおりの診断出力を試験ログへ出さない
  try { return await fn(); } finally { process.stderr.write = write; }
};

writeFileSync(process.env.MAMCP_ALLOWLIST, JSON.stringify({ providers: { alpha: { models: { m1: { efforts: ["low"] } } } } }));

function fakeProvider(log = { opened: 0, sessions: [] }) {
  return {
    type: "alpha",
    capabilities: { tools: true, fileAccess: true, executionControl: "provider-native", jsonSchema: true, permissions: ["full-access"] },
    available: async () => ({ ok: true }),
    run: async () => ({ ok: true, text: "{}" }),
    openSession: async () => {
      const s = { id: ++log.opened, closed: false, closeAttempts: 0, block: null, fail: false };
      log.sessions.push(s);
      return {
        capabilities: { nativeContinuation: true, modelSwitch: true, effortSwitch: true }, effective: {},
        async turn({ turnId, onEvent }) { onEvent({ turnId, type: "turn_started" }); return { ok: true, text: `s${s.id}` }; },
        async close() {
          s.closeAttempts++;
          if (s.block) await s.block;
          if (s.fail) throw new Error("停止を確認できません");
          s.closed = true;
        },
      };
    },
  };
}
function setup({ maxLiveSessions = 2, idleSessionMs } = {}) {
  const cfg = loadConfig();
  cfg.dataDir = mkdtempSync(path.join(dir, "state-"));
  const log = { opened: 0, sessions: [] };
  const provider = fakeProvider(log);
  const registry = { get: () => provider, findModel: async (_p, id) => ({ model: { id, efforts: ["low"] }, error: null }) };
  const runner = new Runner(cfg, registry, new RunLog(mkdtempSync(path.join(dir, "logs-"))));
  const control = new ChildControl(runner, { maxLiveSessions, interruptGraceMs: 50, ...(idleSessionMs && { idleSessionMs }),
    waitTimeouts: { minMs: 10, defaultMs: 1000, maxMs: 5000 } });
  const cwd = mkdtempSync(path.join(dir, "work-"));
  return { control, runner, log, cwd, req: () => ({ provider: "alpha", model: "m1", effort: "low", task: "T", cwd }) };
}

// ---- 実行前検証 ----
test("json_schema: 同じ$idのSchemaを繰り返し使え、検証関数は実行ごとに独立する", async () => {
  const { runner, cwd, control } = setup();
  const schema = { $id: "https://example.com/out", type: "object", properties: { a: { type: "string" } }, required: ["a"] };
  for (let i = 0; i < 3; i++) {
    const v = await runner.validate({ provider: "alpha", model: "m1", effort: "low", task: `T${i}`, cwd, json_schema: structuredClone(schema) });
    assert.equal(v.error, undefined, v.error);
    assert.equal(v.outputValidator({ a: "x" }), true);
    assert.equal(v.outputValidator({}), false);
  }
  await control.shutdown();
});

test("files: 通常ファイル以外（フォルダ・FIFO等）は読まずに除外する", async () => {
  const { runner, cwd, control } = setup();
  mkdirSync(path.join(cwd, "sub"));
  writeFileSync(path.join(cwd, "ok.txt"), "本文");
  const warnings = [];
  const prompt = runner.buildPrompt({ task: "T", cwd, files: ["sub", "ok.txt"] }, warnings);
  assert.match(warnings.join("\n"), /通常ファイルではないため除外/);
  assert.match(prompt, /本文/);
  await control.shutdown();
});

// ---- 共有実行枠 ----
test("Coordinator: スリープ復帰などの時計の飛び直後は、生きている他の所有者の枠を更新途絶で回収しない", async () => {
  const state = mkdtempSync(path.join(dir, "coord-"));
  let offset = 0;
  const other = new Coordinator(state, { maxConcurrent: 1, heartbeatMs: 3600000, alive: () => true });
  const me = new Coordinator(state, { maxConcurrent: 1, staleMs: 60000, heartbeatMs: 60000, alive: () => true, clock: () => Date.now() + offset });
  try {
    other.reserve("A");
    assert.equal(other.tryAcquire("A"), true);
    me.reserve("B");
    // 10分のスリープから復帰: 全プロセスが停止していたため、他の所有者の最終更新も10分前のまま。
    offset += 600000;
    const db = new DatabaseSync(path.join(state, "control.sqlite"));
    try { db.prepare("UPDATE leases SET heartbeat=? WHERE id='A'").run(new Date(Date.now() - 600000).toISOString()); }
    finally { db.close(); }
    assert.equal(me.tryAcquire("B"), false, "復帰直後は他プロセスの使用中の枠を奪わない");
    assert.ok(me.status().leases.some(l => l.id === "A"));
    offset += 61000; // 復帰後もstaleMsを超えて更新が無ければ回収する（実時間で待つと、遅い環境では復帰前に期限が切れる）
    assert.equal(me.tryAcquire("B"), true);
    assert.ok(!me.status().leases.some(l => l.id === "A"));
  } finally { other.close(); me.close(); }
});

// ---- 行読取り ----
test("lineReader: チャンクをまたぐ長い行を復元し、上限超過の行だけを読み捨てて続行する", async () => {
  const stream = new PassThrough();
  const lines = [];
  lineReader(stream, line => lines.push(line), { maxLineChars: 10 });
  await quietStderr(async () => {
    stream.write('{"a":');
    stream.write('1}\n{"b"');
    stream.write(":2}\n" + "x".repeat(8));
    stream.write("y".repeat(8)); // 上限超過 → 改行まで読み捨て
    stream.write("zz\nok\ntail");
    stream.end();
    await new Promise(resolve => stream.on("end", resolve));
  });
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', "ok", "tail"]);
});

// ---- プロセス実行 ----
test("pnpm等のcmd-shim形式のラッパーもcmd.exeを通さず実体のNodeスクリプトで起動する", { skip: process.platform !== "win32" }, async () => {
  const bin = mkdtempSync(path.join(dir, "pnpm-"));
  const script = path.join(bin, "global", "5", "node_modules", "fake", "bin", "cli.js");
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
  const shim = path.join(bin, "fake.cmd");
  writeFileSync(shim, [
    "@SETLOCAL", '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\fake\\bin\\cli.js" %*',
    ") ELSE (", "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    '  node  "%~dp0\\global\\5\\node_modules\\fake\\bin\\cli.js" %*', ")", "",
  ].join("\r\n"));
  const launch = resolveLaunch(shim, ['approval_policy="never"']);
  assert.equal(launch.shell, false);
  assert.equal(launch.args[0], script);
  const r = await runProcess({ command: shim, args: ['approval_policy="never"', "100%"] });
  assert.deepEqual(JSON.parse(r.stdout), ['approval_policy="never"', "100%"], "引用符・%を含む引数も変形しない");
});

test("一時フォルダの削除に失敗しても例外を投げず、結果を置き換えない", async () => {
  const busy = mkdtempSync(path.join(dir, "busy-"));
  // Windowsでは作業フォルダとして使用中のフォルダを削除できない。
  const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { cwd: busy, stdio: "ignore" });
  try {
    await sleep(200);
    const removed = await quietStderr(() => removeTempDir(busy));
    if (process.platform === "win32") assert.equal(removed, false);
  } finally { holder.kill(); }
  await new Promise(resolve => holder.once("exit", resolve));
  assert.equal(removeTempDir(busy), true);
});

test("POSIX: 子の終了後にstdioを握る同じプロセスグループの孫は、切り離し時に終了させる", { skip: process.platform === "win32" }, async () => {
  const pidFile = path.join(dir, "grandchild-group.pid");
  const source = `
    const {spawn}=require('node:child_process');
    const c=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:['ignore','inherit','inherit']});
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));
    c.unref(); console.log('PARENT_DONE');
  `;
  const result = await runProcess({ command: process.execPath, args: ["-e", source], timeoutMs: 20000, stdioGraceMs: 200 });
  assert.equal(result.stdioDetached, true);
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = () => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };
  for (let i = 0; i < 200 && alive(); i++) await sleep(10);
  try { assert.equal(alive(), false, "孫を残さない"); }
  finally { try { process.kill(pid, "SIGKILL"); } catch { /* 終了済み */ } }
});

// ---- 設定ファイル ----
test("BOM付きUTF-8の設定・許可リストを読み、置換に失敗した一時ファイルを残さない", () => {
  const configFile = path.join(dir, "bom-config.json");
  writeFileSync(configFile, "﻿" + JSON.stringify({ policy: { maxConcurrent: 2 } }));
  assert.equal(readTextFile(configFile).charCodeAt(0), "{".charCodeAt(0));
  const previous = process.env.MAMCP_CONFIG;
  process.env.MAMCP_CONFIG = configFile;
  try { assert.equal(loadConfig().policy.maxConcurrent, 2); }
  finally { if (previous === undefined) delete process.env.MAMCP_CONFIG; else process.env.MAMCP_CONFIG = previous; }
  const allow = readFileSync(process.env.MAMCP_ALLOWLIST, "utf8");
  writeFileSync(process.env.MAMCP_ALLOWLIST, "﻿" + allow);
  try { assert.deepEqual(Object.keys(loadAllowlist().providers), ["alpha"]); }
  finally { writeFileSync(process.env.MAMCP_ALLOWLIST, allow); }

  const target = mkdtempSync(path.join(dir, "target-")); // フォルダへは置換できない
  assert.throws(() => writeFileAtomic(target, "{}", { retryDelayMs: 1 }));
  assert.deepEqual(readdirSync(path.dirname(target)).filter(name => name.endsWith(".tmp")), []);
});

// ---- 子制御 ----
test("常駐上限で、自動解放中の子の停止を待ってから新しい会話を開始する", async () => {
  const { control, log, req } = setup({ maxLiveSessions: 1 });
  const a = control.start(req());
  await control.wait(a.jobId);
  let unblock; log.sessions[0].block = new Promise(resolve => { unblock = resolve; });
  const reaping = control.evictIdle(Date.now() + 10 * 3600e3);
  const b = control.start(req());
  setTimeout(unblock, 200);
  const result = await control.wait(b.jobId);
  await reaping;
  assert.equal(result.status, "succeeded", result.error);
  assert.equal(control.registry.total, 1);
  await control.shutdown();
});

test("shutdownはclose中の子の停止確認を待ち、停止前に常駐枠を返さない", async () => {
  const { control, log, req } = setup({ maxLiveSessions: 2 });
  const a = control.start(req());
  await control.wait(a.jobId);
  let unblock; log.sessions[0].block = new Promise(resolve => { unblock = resolve; });
  const closing = control.close(a.conversationId);
  let shutdownDone = false;
  const shutdown = control.shutdown().then(report => { shutdownDone = true; return report; });
  await sleep(100);
  assert.equal(shutdownDone, false, "停止確認前に終了しない");
  assert.equal(control.registry.total, 1, "停止確認前に枠を返さない");
  unblock();
  assert.equal((await closing).closed, true);
  await shutdown;
  assert.equal(log.sessions[0].closed, true);
  assert.equal(control.registry.total, 0);
});

test("停止に失敗した子の自動解放を毎周期繰り返さず、解放数と理由を重ねて上書きしない", async () => {
  const { control, log, req } = setup({ maxLiveSessions: 2, idleSessionMs: 50 });
  const a = control.start(req());
  await control.wait(a.jobId);
  log.sessions[0].fail = true;
  await sleep(60);
  await quietStderr(() => control.evictIdle());
  const first = control.conversations().find(c => c.conversationId === a.conversationId);
  assert.equal(control.status().evictions, 1);
  assert.equal(log.sessions[0].closeAttempts, 1);
  await control.evictIdle(); // 直後の周期では再試行しない
  assert.equal(log.sessions[0].closeAttempts, 1);
  await sleep(60);
  await control.evictIdle(); // 次の解放周期で再試行する
  assert.equal(log.sessions[0].closeAttempts, 2);
  assert.equal(control.status().evictions, 1, "同じ会話の解放を重ねて数えない");
  assert.equal(control.conversations().find(c => c.conversationId === a.conversationId).broken, first.broken);
  log.sessions[0].fail = false;
  await control.shutdown();
});

// ---- 実行アダプター ----
test("Claude: 取消済みのターンは入力を子へ送らず、会話は継続できる", async () => {
  const session = await openClaudeSession({ command: process.execPath, prefixArgs: [fixture("fake-claude-stream.mjs")],
    model: "c1", effort: "low", cwd: tmpdir(), permission: "full-access" });
  try {
    const live = () => new AbortController().signal;
    await session.turn({ turnId: "t1", prompt: "FIRST", model: "c1", effort: "low", signal: live(), interruptGraceMs: 500 });
    const ctrl = new AbortController(); ctrl.abort();
    const cancelled = await session.turn({ turnId: "t2", prompt: "SENT_AFTER_CANCEL", model: "c2", effort: "low", signal: ctrl.signal, interruptGraceMs: 500 });
    assert.equal(cancelled.aborted, true);
    assert.equal(cancelled.broken, undefined);
    const next = await session.turn({ turnId: "t3", prompt: "THIRD", model: "c2", effort: "low", signal: live(), interruptGraceMs: 500 });
    assert.deepEqual(JSON.parse(next.text).memory, ["FIRST", "THIRD"]);
  } finally { await session.close(); }
});

test("Codex: turn/start応答前の取消も応答を待って中断し、会話を壊さない", async () => {
  const session = await openCodexSession({ command: process.execPath, prefixArgs: [fixture("fake-app-server.mjs")],
    model: "m1", effort: "low", cwd: tmpdir(), permission: "full-access", env: { FAKE_TURN_START_DELAY_MS: "400" } });
  try {
    const ctrl = new AbortController();
    const running = session.turn({ turnId: "t1", prompt: "HANG", model: "m1", effort: "low", signal: ctrl.signal, interruptGraceMs: 3000 });
    setTimeout(() => ctrl.abort(), 20);
    const cancelled = await running;
    assert.equal(cancelled.aborted, true);
    assert.equal(cancelled.broken, undefined, cancelled.broken);
    const next = await session.turn({ turnId: "t2", prompt: "NEXT", model: "m1", effort: "low", signal: new AbortController().signal, interruptGraceMs: 3000 });
    assert.equal(next.ok, true, next.error);
  } finally { await session.close(); }
});
