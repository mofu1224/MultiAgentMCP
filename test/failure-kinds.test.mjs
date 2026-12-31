// 失敗の種類（errorKind・retryAt）の試験。親が文面を読まずに次の手を選べることを確かめる。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-failure-"));
process.env.MAMCP_ALLOWLIST = path.join(dir, "allow.json");
writeFileSync(process.env.MAMCP_ALLOWLIST, JSON.stringify({ providers: { x: { models: { m1: { efforts: "*" } } } } }));
const { codexFailure, claudeFailure, httpFailure, isoTime, FAILURE_KINDS } = await import("../src/failure.mjs");
const { openCodexSession } = await import("../src/adapters/codex-app-server.mjs");
const { openClaudeSession } = await import("../src/adapters/claude-stream.mjs");
const { parseClaudeExecution } = await import("../src/providers/claude-cli.mjs");
const createHttp = (await import("../src/providers/openai-compatible.mjs")).default;
const { Runner } = await import("../src/runner.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { loadConfig } = await import("../src/config.mjs");
const { agentResult } = await import("../src/agent-response.mjs");
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const fixture = name => path.resolve("test", "fixtures", name);
const open = (openSession, file) => openSession({ command: process.execPath, prefixArgs: [fixture(file)], model: "m1", effort: "low", cwd: dir, permission: "full-access" });
let n = 0;
const turn = (s, prompt) => s.turn({ turnId: `t${++n}`, model: "m1", effort: "low", signal: new AbortController().signal, interruptGraceMs: 300, onEvent() {}, prompt });

test("分類: 構造化された値だけから決め、分からない失敗には種類を付けない", () => {
  assert.equal(isoTime(4102444800), "2100-01-01T00:00:00.000Z");
  assert.equal(isoTime("not a time"), undefined);
  assert.equal(codexFailure("other"), undefined);
  assert.equal(codexFailure(null), undefined);
  assert.deepEqual(codexFailure({ responseStreamDisconnected: { httpStatusCode: 401 } }), { kind: "auth" });
  assert.deepEqual(codexFailure({ httpConnectionFailed: { httpStatusCode: null } }), { kind: "network" });
  assert.equal(codexFailure({ activeTurnNotSteerable: { turnKind: "review" } }), undefined);
  assert.deepEqual(codexFailure("usageLimitExceeded", { primary: { usedPercent: 100, resetsAt: 4102444800 }, secondary: { usedPercent: 100, resetsAt: 4102531200 } }),
    { kind: "usage_limit", retryAt: "2100-01-02T00:00:00.000Z" }, "両方を使い切ったら、後に空く方まで使えない");
  assert.deepEqual(codexFailure("usageLimitExceeded", { primary: { usedPercent: 100, resetsAt: 1 } }), { kind: "usage_limit" }, "過ぎた時刻は、古い通知なので伝えない");
  assert.deepEqual(claudeFailure({ category: "rate_limit", status: 429, terminalReason: "api_error" }), { kind: "rate_limit" });
  assert.deepEqual(claudeFailure({ category: "rate_limit", status: 429, rateLimit: { status: "rejected", resetsAt: 1 } }), { kind: "rate_limit" }, "もう戻った枠を理由にしない");
  assert.deepEqual(claudeFailure({ category: "rate_limit", status: 429, rateLimit: { status: "rejected" } }), { kind: "usage_limit" });
  assert.deepEqual(claudeFailure({ category: "invalid_request", status: 400, terminalReason: "prompt_too_long" }), { kind: "context_full" });
  assert.equal(claudeFailure({ category: "invalid_request", status: 400, terminalReason: "api_error" }), undefined);
  assert.deepEqual(claudeFailure({ category: "unknown", status: null, terminalReason: "api_error" }), { kind: "network" });
  assert.equal(claudeFailure({ terminalReason: "max_turns" }), undefined);
  assert.deepEqual(httpFailure(429, JSON.stringify({ error: { code: "insufficient_quota" } })), { kind: "usage_limit" });
  assert.deepEqual(httpFailure(400, JSON.stringify({ error: { code: "context_length_exceeded" } })), { kind: "context_full" });
  assert.equal(httpFailure(400, "<html>"), undefined);
  for (const kind of ["usage_limit", "auth", "context_full"]) assert.ok(FAILURE_KINDS.includes(kind));
});

test("Codex: 失敗の種類と利用枠が戻る時刻を返し、再接続中の一時的な失敗では上書きしない", async () => {
  const s = await open(openCodexSession, "fake-app-server.mjs");
  try {
    const limited = await turn(s, "FAIL:usageLimitExceeded");
    assert.deepEqual([limited.ok, limited.failure], [false, { kind: "usage_limit", retryAt: "2100-01-01T00:00:00.000Z" }]);
    assert.deepEqual((await turn(s, "FAIL:contextWindowExceeded")).failure, { kind: "context_full" });
    assert.equal((await turn(s, "FAIL:other")).failure, undefined);
    assert.equal((await turn(s, "ok")).ok, true, "失敗の後も会話を続けられる");
  } finally { await s.close(); }
});

test("Claude: 混雑の429と利用枠の使い切りを分け、前のターンの失敗を持ち越さない", async () => {
  const s = await open(openClaudeSession, "fake-claude-stream.mjs");
  const fail = info => turn(s, `FAIL:${JSON.stringify(info)}`);
  try {
    assert.deepEqual((await fail({ category: "rate_limit", status: 429 })).failure, { kind: "rate_limit" });
    assert.deepEqual((await fail({ category: "rate_limit", status: 429, rateLimit: { status: "rejected", resetsAt: 4102444800, rateLimitType: "five_hour" } })).failure,
      { kind: "usage_limit", retryAt: "2100-01-01T00:00:00.000Z" });
    assert.deepEqual((await fail({ category: "authentication_failed", status: 401 })).failure, { kind: "auth" });
    const ok = await turn(s, "ok");
    assert.deepEqual([ok.ok, ok.failure], [true, undefined]);
  } finally { await s.close(); }
});

test("Claude（制限権限）: 1回実行の出力からも種類を読む", () => {
  const lines = [{ type: "assistant", error: "overloaded", message: { content: [] } }, { type: "result", is_error: true, result: "Overloaded", api_error_status: 529, terminal_reason: "api_error" }];
  assert.deepEqual(parseClaudeExecution(lines.map(l => JSON.stringify(l)).join("\n")).failure, { kind: "overloaded" });
  assert.equal(parseClaudeExecution(JSON.stringify({ type: "result", is_error: false })).failure, undefined);
});

test("OpenAI互換API: 200で返る失敗・空の応答・途中で切れた応答を成功にしない", async () => {
  let body;
  const server = http.createServer((req, res) => res.end(typeof body === "string" ? body : JSON.stringify(body)));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const provider = createHttp("x", { baseUrl: `http://127.0.0.1:${server.address().port}` });
  const run = async value => { body = value; return provider.run({ model: "m1", prompt: "p", timeoutMs: 5000 }); };
  const choice = (content, finish_reason) => ({ choices: [{ message: { content }, finish_reason }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  try {
    assert.deepEqual([(await run(choice("done", "stop"))).ok, (await run(choice("done"))).ok], [true, true]);
    const upstream = await run({ error: { code: 429, message: "upstream busy" } });
    assert.deepEqual([upstream.ok, upstream.failure], [false, { kind: "rate_limit" }]);
    assert.equal((await run({ choices: [] })).ok, false);
    for (const content of [null, undefined, "", " \n", []]) {
      const empty = await run(choice(content, "stop"));
      assert.deepEqual([empty.ok, empty.failure?.kind, empty.usage.prompt_tokens], [false, "invalid_output", 1]);
    }
    const refused = await run({ choices: [{ message: { content: null, refusal: "declined" }, finish_reason: "stop" }] });
    assert.deepEqual([refused.ok, refused.failure?.kind], [false, "refused"]);
    assert.match((await run("<html>")).error, /JSONではありません/);
    const cut = await run(choice("half", "length"));
    assert.deepEqual([cut.ok, cut.text, cut.usage.prompt_tokens], [false, "half", 1]);
    assert.deepEqual((await run(choice("", "content_filter"))).failure, { kind: "refused" });
  } finally { server.close(); }
});

test("実行結果と集計: errorKind・retryAtを親へ返し、取消・期限切れには付けない", async () => {
  const server = http.createServer((req, res) => {
    if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "m1" }] }));
    res.writeHead(429, { "retry-after": "60" });
    res.end(JSON.stringify({ error: { message: "slow down", code: "rate_limited" } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const cfg = loadConfig();
  cfg.dataDir = path.join(dir, "data");
  const provider = createHttp("x", { baseUrl: `http://127.0.0.1:${server.address().port}`, effortParam: null });
  const log = new RunLog(cfg.dataDir);
  const runner = new Runner(cfg, { get: () => provider, findModel: async () => ({ model: { id: "m1", efforts: [] } }) }, log);
  try {
    const r = await runner.run({ provider: "x", model: "m1", task: "t" });
    assert.equal(r.errorKind, "rate_limit");
    assert.ok(Math.abs(Date.parse(r.retryAt) - Date.now() - 60000) < 5000);
    assert.equal(agentResult(r).errorKind, "rate_limit");
    assert.deepEqual(log.summary({})[0].errorKinds, { rate_limit: 1 });
    const execute = res => runner.run({ provider: "x", model: "m1", task: "t" }, { execute: async () => res });
    assert.equal((await execute({ ok: false, error: "x", broken: "x" })).errorKind, "child_lost");
    assert.equal((await execute({ ok: false, error: "x" })).errorKind, undefined);
    const cancelled = await execute({ ok: false, error: "x", failure: { kind: "network" }, proc: { aborted: true } });
    assert.deepEqual([cancelled.status, cancelled.errorKind], ["cancelled", undefined]);
    assert.deepEqual(agentResult({ status: "failed", error: "same", output: "same" }), { status: "failed", error: "same" });
  } finally { runner.coordinator.close(); server.close(); }
});
