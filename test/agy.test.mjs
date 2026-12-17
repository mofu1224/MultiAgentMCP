import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { agySettings, buildAgyArgs, readUserPermissions, requiredDeny, agyTurnResult, AgyStream, verifyAgyInit,
  openAgySession, READ_ONLY_DENY, FULL_ACCESS_DENY } from "../src/adapters/agy-stream.mjs";
import create, { createAgyProvider, parseAgyModels } from "../src/providers/agy-cli.mjs";

const fixture = path.resolve("test", "fixtures", "fake-agy.mjs");
function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "mamcp-agy-"));
  const home = path.join(dir, "home"), cwd = path.join(dir, "work"), log = path.join(dir, "calls.jsonl");
  mkdirSync(path.join(home, "brain"), { recursive: true });
  mkdirSync(cwd);
  return { dir, home, cwd, log, calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)) : [],
    done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}
const provider = s => createAgyProvider("agy", { command: process.execPath, prefixArgs: [fixture], home: s.home });
const turn = (session, turnId, prompt, extra = {}) => {
  const events = [];
  return session.turn({ turnId, prompt, model: "gemini-x-low", signal: new AbortController().signal,
    interruptGraceMs: 200, onEvent: e => events.push(e), ...extra }).then(r => ({ ...r, events }));
};

test("agy権限: full-accessはMCP拒否＋skip、read-onlyは書込み・コマンド・MCP・ブラウザ拒否、workspace-writeは拒否", () => {
  assert.deepEqual(requiredDeny("full-access"), ["mcp(*)"]);
  assert.deepEqual(requiredDeny("read-only"), ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)"]);
  assert.throws(() => requiredDeny("workspace-write"), /workspace-writeは作業場所外への書込みを制限できない/);
  const full = buildAgyArgs({ model: "m", permission: "full-access", settings: agySettings("full-access") });
  assert.ok(full.includes("--dangerously-skip-permissions"));
  for (const flag of ["--input-format", "--output-format", "--disable-slash-commands"]) assert.ok(full.includes(flag), flag);
  assert.ok(!full.includes("-p"), "プロンプトは引数でなくstdinで渡す");
  assert.equal(full[full.indexOf("--model") + 1], "m");
  const ro = buildAgyArgs({ model: "m", permission: "read-only", settings: agySettings("read-only"), jsonSchema: { type: "object" } });
  assert.ok(!ro.includes("--dangerously-skip-permissions"));
  assert.deepEqual(JSON.parse(ro[ro.indexOf("--settings") + 1]), { permissions: { deny: [...READ_ONLY_DENY] }, toolPermission: "request-review" });
  assert.equal(ro[ro.indexOf("--json-schema") + 1], '{"type":"object"}');
  assert.ok(!ro.includes("--effort"), "モデルIDがEffortを含むため渡さない");
});

test("agy権限: 利用者の権限規則を保ったうえで必要な拒否を足す。壊れた設定は合成せず失敗する", () => {
  const s = sandbox();
  try {
    const file = path.join(s.home, "settings.json");
    assert.deepEqual(readUserPermissions(file), {}, "設定が無ければ空");
    writeFileSync(file, `\uFEFF${JSON.stringify({ model: "x", permissions: { allow: ["command(git status)"], deny: ["read_file(C:\\secret)", "mcp(*)"], ask: ["command(rm)"] } })}`);
    const merged = agySettings("full-access", readUserPermissions(file));
    assert.deepEqual(merged.permissions.allow, ["command(git status)"]);
    assert.deepEqual(merged.permissions.ask, ["command(rm)"]);
    assert.deepEqual(merged.permissions.deny, ["read_file(C:\\secret)", "mcp(*)"], "重複は1つにまとめる");
    writeFileSync(file, JSON.stringify({ permissions: { deny: "mcp(*)" } }));
    assert.throws(() => readUserPermissions(file), /permissions.deny/);
    writeFileSync(file, "{broken");
    assert.throws(() => readUserPermissions(file), /解析できない/);
  } finally { s.done(); }
});

test("agyモデル一覧: タブ区切りの行だけを採用し、Effortは指定させない", () => {
  const models = parseAgyModels("Fetching available models...\ngemini-x-high\tGemini X (High)\r\nbroken line\ngemini-x-high\tdup\n");
  assert.deepEqual(models, [{ id: "gemini-x-high", displayName: "Gemini X (High)", efforts: [], defaultEffort: null, extra: { effortInModelId: true } }]);
  assert.throws(() => parseAgyModels("nothing"), /取得できません/);
  assert.throws(() => create("agy", { extraArgs: ["--sandbox"] }), /extraArgs/);
  const p = create("agy", {});
  assert.deepEqual(p.capabilities.permissions, ["full-access", "read-only"]);
  assert.equal(p.capabilities.brokered, false);
  assert.equal(p.capabilities.session.modelSwitch, false);
  assert.equal(typeof p.infer, "undefined", "brokered用の推論専用経路は持たない");
});

test("agy結果: 成功・失敗・途中終了・承認待ちの打ち切りを区別し、シェル成否と会話IDを集める", () => {
  assert.equal(agyTurnResult({ status: "SUCCESS", response: "ok" }).ok, true);
  assert.match(agyTurnResult({ status: "ERROR", error: "quota" }).error, /quota/);
  assert.match(agyTurnResult({ status: "SUCCESS", finished_reason: "print_timeout" }).error, /途中で終了/);
  assert.match(agyTurnResult({ status: "SUCCESS", response: "", denied_actions: [{ action: "write_file", display_name: "Edit" }] }).error, /承認が必要な操作で停止.*Edit/);
  assert.equal(agyTurnResult({ status: "SUCCESS", structured_output: { a: 1 } }).structured.a, 1);
  const id = randomUUID(), sub = randomUUID();
  const st = new AgyStream();
  st.accept({ event: "init", conversation_id: id, init: { model: "m", permission_mode: "always-proceed" } });
  st.accept({ event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command" } });
  st.accept({ event: "step_update", step_update: { conversation_id: id, step_index: 1, state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { output: "Command exited with code 0." } } });
  st.accept({ event: "step_update", step_update: { conversation_id: id, step_index: 2, state: "ERROR", step_type: "tool", tool_name: "run_command" } });
  st.accept({ event: "step_update", step_update: { conversation_id: id, step_index: 3, state: "DONE", step_type: "subagent", subagent_info: { subagents: [{ conversation_id: sub }, { conversation_id: "../x" }] } } });
  assert.deepEqual(st.toolUsage, { shellCalls: 2, successfulShellCalls: 1 });
  assert.deepEqual([...st.mainIds], [id]);
  assert.deepEqual([...st.subagentIds], [sub], "UUID以外は削除対象にしない");
  assert.deepEqual(verifyAgyInit(st.init, { model: "m", permission: "full-access" }), []);
  assert.deepEqual(verifyAgyInit(st.init, { model: "n", permission: "read-only" }), ["model=m", "permission_mode=always-proceed"]);
  assert.deepEqual(verifyAgyInit(null, { model: "m", permission: "full-access" }), ["initを受信していません"]);
});

test("agyアダプター: 同じプロセスで継続し、終了時にこの会話とサブエージェントの記録だけを削除する", async () => {
  const s = sandbox();
  const conv = randomUUID(), sub = randomUUID(), other = randomUUID();
  for (const id of [conv, sub, other]) mkdirSync(path.join(s.home, "brain", id));
  const env = { FAKE_AGY_LOG: s.log, FAKE_AGY_CONVERSATION: conv, FAKE_AGY_SUBAGENT: sub };
  try {
    const p = provider(s);
    const session = await p.openSession({ model: "gemini-x-low", cwd: s.cwd, permission: "full-access", env });
    assert.equal(session.effective.permissionMode, "always-proceed");
    assert.deepEqual(session.effective.deniedRules, ["mcp(*)"]);
    const r1 = await turn(session, "t1", "FIRST SUBAGENT");
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.modelUsed, "gemini-x-low");
    assert.deepEqual(r1.toolUsage, { shellCalls: 2, successfulShellCalls: 1 });
    assert.ok(r1.events.some(e => e.turnId === "t1" && e.type === "turn_completed"));
    const r2 = await turn(session, "t2", "SECOND", { jsonSchema: { type: "object" } });
    const out = JSON.parse(r2.text);
    assert.equal(out.memory.length, 2, "子プロセス側に文脈が残る");
    assert.match(out.memory[1], /JSON Schema/, "会話中の構造化出力は指示＋Runner側の検証");
    assert.equal(out.skip, true);
    assert.deepEqual(r2.toolUsage, { shellCalls: 2, successfulShellCalls: 1 }, "ターンごとに数える");
    assert.match((await turn(session, "t3", "X", { model: "gemini-x-high" })).error, /モデル変更に未対応/);
    assert.match((await turn(session, "t4", "X", { effort: "high" })).error, /effortは指定できません/);
    await session.close();
    const calls = s.calls();
    assert.deepEqual(calls[0].argv.slice(0, 2), ["-p", "/permissions"], "起動前に拒否規則を確認する");
    const clean = calls.find(c => c.argv[0] === "conversations");
    assert.deepEqual(clean.argv, ["conversations", "clean", "-y", conv], "本体だけをcleanへ渡す（サブエージェントは同時に削除される）");
    assert.equal(existsSync(path.join(s.home, "brain", conv)), false);
    assert.equal(existsSync(path.join(s.home, "brain", sub)), false);
    assert.equal(existsSync(path.join(s.home, "brain", other)), true, "他の会話には触れない");
  } finally { s.done(); }
});

test("agyアダプター: 実効モデル・権限・拒否規則が要求と違えば入力を送らずに停止する", async () => {
  const s = sandbox();
  try {
    const p = provider(s);
    const open = env => p.openSession({ model: "gemini-x-low", cwd: s.cwd, permission: "full-access", env: { FAKE_AGY_LOG: s.log, ...env } });
    await assert.rejects(open({ FAKE_MODEL_OVERRIDE: "other" }), /実効設定が要求と一致しません: model=other/);
    await assert.rejects(open({ FAKE_AGY_MODE: "request-review" }), /permission_mode=request-review/);
    await assert.rejects(open({ FAKE_AGY_DROP_DENY: "1" }), /必要な拒否がありません: mcp\(\*\)/);
    await assert.rejects(p.openSession({ model: "m", cwd: s.cwd, permission: "read-only" }), /full-access会話専用/);
    const launched = s.calls().filter(c => c.argv.includes("--input-format"));
    assert.equal(launched.length, 2, "拒否規則を確認できない場合は子を起動しない");
  } finally { s.done(); }
});

test("agyアダプター: 中断要求が無いため取消は子を終了し、その会話を継続不能にする", async () => {
  const s = sandbox();
  try {
    const session = await provider(s).openSession({ model: "gemini-x-low", cwd: s.cwd, permission: "full-access", env: {} });
    const ctrl = new AbortController();
    const hanging = turn(session, "t1", "HANG", { signal: ctrl.signal });
    await new Promise(r => setTimeout(r, 150));
    ctrl.abort();
    const r = await hanging;
    assert.equal(r.aborted, true);
    assert.match(r.broken, /中断に対応しない/);
    assert.ok(r.events.some(e => e.type === "turn_aborted"));
    const after = await turn(session, "t2", "AFTER");
    assert.ok(after.broken, "終了した子へは送らない");
    await session.close();
  } finally { s.done(); }
});

test("agy単発実行: read-onlyは拒否規則を付けてskipせず、Schemaはネイティブ、終了後に会話記録を削除する", async () => {
  const s = sandbox();
  const conv = randomUUID();
  mkdirSync(path.join(s.home, "brain", conv));
  try {
    const p = provider(s);
    assert.deepEqual((await p.listModels()).map(m => m.id), ["gemini-x-low", "gemini-x-high"]);
    const env = { FAKE_AGY_LOG: s.log, FAKE_AGY_CONVERSATION: conv };
    const r = await p.run({ model: "gemini-x-low", prompt: "READ", cwd: s.cwd, permission: "read-only", timeoutMs: 20000,
      jsonSchema: { type: "object", properties: { answer: { type: "string" } } }, env });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.structured, { answer: "blue" });
    const run = s.calls().find(c => c.argv.includes("--input-format"));
    assert.ok(!run.argv.includes("--dangerously-skip-permissions"));
    assert.deepEqual(JSON.parse(run.argv[run.argv.indexOf("--settings") + 1]).permissions.deny, [...READ_ONLY_DENY]);
    assert.equal(r.effective.permissionMode, "request-review");
    assert.equal(existsSync(path.join(s.home, "brain", conv)), false);
    assert.equal(r.warnings, undefined);
    const nonObject = await p.run({ model: "gemini-x-low", prompt: "ARRAY", cwd: s.cwd, permission: "read-only", timeoutMs: 20000,
      jsonSchema: { type: "array" }, env });
    assert.match(JSON.parse(nonObject.text).memory[0], /JSON Schema/, "agyが受け付けないSchemaは指示で扱う");
    const failed = await p.run({ model: "gemini-x-low", prompt: "FAIL", cwd: s.cwd, permission: "read-only", timeoutMs: 20000, env });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /model error/);
    const asked = await p.run({ model: "gemini-x-low", prompt: "ASK", cwd: s.cwd, permission: "read-only", timeoutMs: 20000, env });
    assert.match(asked.error, /承認が必要な操作で停止/);
    const ww = await p.run({ model: "gemini-x-low", prompt: "X", cwd: s.cwd, permission: "workspace-write", timeoutMs: 20000, env });
    assert.match(ww.error, /workspace-write/);
    const effort = await p.run({ model: "gemini-x-low", effort: "high", prompt: "X", cwd: s.cwd, permission: "read-only", timeoutMs: 20000, env });
    assert.match(effort.error, /effortは指定できません/);
    const cleanFail = await p.run({ model: "gemini-x-low", prompt: "READ", cwd: s.cwd, permission: "read-only", timeoutMs: 20000,
      env: { ...env, FAKE_AGY_CLEAN_FAIL: "1" } });
    assert.equal(cleanFail.ok, true);
    assert.match(cleanFail.warnings[0], /会話記録を削除できませんでした/, "削除失敗は結果を失わず警告で返す");
  } finally { s.done(); }
});

test("agy単発実行: 期限・取消で子を終了してtimeout/abortedを返す", async () => {
  const s = sandbox();
  try {
    const p = provider(s);
    const timed = await p.run({ model: "gemini-x-low", prompt: "HANG", cwd: s.cwd, permission: "read-only", timeoutMs: 1500, env: {} });
    assert.equal(timed.ok, false);
    assert.equal(timed.proc.timedOut, true);
    const ctrl = new AbortController();
    const running = p.run({ model: "gemini-x-low", prompt: "HANG", cwd: s.cwd, permission: "read-only", timeoutMs: 20000, env: {}, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 800);
    const cancelled = await running;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.proc.aborted, true);
  } finally { s.done(); }
});

test("agy既定設定: 全OSでfull-access継続とread-onlyを公開し、brokeredは対象外", () => {
  assert.deepEqual([...FULL_ACCESS_DENY], ["mcp(*)"]);
  const p = create("agy");
  assert.equal(p.capabilities.session.permissions.join(), "full-access");
  assert.equal(p.capabilities.executionControl, "provider-native");
});
