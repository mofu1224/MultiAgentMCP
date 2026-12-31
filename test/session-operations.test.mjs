// 会話の保存・再開・分岐、途中指示、ハーネスのコマンド実行、キャッシュを含む使用量の試験。
// 実アダプターを模擬CLIにつなぐ（モデル通信なし）。実物のCLIでの確認は test/cli-offline.mjs。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = mkdtempSync(path.join(tmpdir(), "mamcp-session-"));
process.env.MAMCP_ALLOWLIST = path.join(dir, "allow.json");
writeFileSync(process.env.MAMCP_ALLOWLIST, JSON.stringify({ providers: Object.fromEntries(["codex", "claude", "agy"].map(p =>
  [p, { models: { m1: { efforts: ["low", "high"] }, m2: { efforts: ["low"] } } }])) }));
const { Runner } = await import("../src/runner.mjs");
const { loadConfig } = await import("../src/config.mjs");
const { RunLog } = await import("../src/runlog.mjs");
const { Coordinator } = await import("../src/coordinator.mjs");
const { ChildControl } = await import("../src/child-control/control.mjs");
const { SessionStore } = await import("../src/child-control/session-store.mjs");
const { openCodexSession, deleteCodexThreads, reviewTarget, CODEX_COMMANDS } = await import("../src/adapters/codex-app-server.mjs");
const { openClaudeSession, buildClaudeStreamArgs, deleteClaudeSessions } = await import("../src/adapters/claude-stream.mjs");
const { normalizeUsage, addTokens, describeTokens, usageDelta } = await import("../src/usage.mjs");
const controls = [];
after(async () => {
  await Promise.allSettled(controls.map(c => c.shutdown()));
  for (const c of controls) c.runner.coordinator.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const fixture = name => path.resolve("test", "fixtures", name);
const wait = ms => new Promise(r => setTimeout(r, ms));
const newStore = () => mkdtempSync(path.join(dir, "store-"));
const claudeOpts = (store, extra = {}) => ({ command: process.execPath, prefixArgs: [fixture("fake-claude-stream.mjs")],
  model: "m1", effort: "low", cwd: dir, permission: "full-access", persist: true, ...extra, env: { FAKE_STORE: store, ...extra.env } });
const codexOpts = (store, extra = {}) => ({ command: process.execPath, prefixArgs: [fixture("fake-app-server.mjs")],
  model: "m1", effort: "low", cwd: dir, permission: "full-access", persist: true, ...extra, env: { FAKE_STORE: store, ...extra.env } });
const options = (turnId, extra = {}) => ({ turnId, model: "m1", effort: "low", signal: new AbortController().signal, interruptGraceMs: 300, onEvent() {}, ...extra });
const turn = (s, turnId, prompt, extra) => s.turn({ ...options(turnId, extra), prompt });
/** ターンの開始通知を待ってから操作する（遅い環境で、起動前に操作して試験が揺れないようにする）。 */
const started = (s, turnId, prompt, extra) => {
  let onStart;
  const begun = new Promise(resolve => { onStart = resolve; });
  const result = turn(s, turnId, prompt, { ...extra, onEvent: e => { if (e.type === "turn_started") onStart(); } });
  return Promise.race([begun, result]).then(() => ({ result }));
};
const command = (s, turnId, name, args, extra) => s.command({ ...options(turnId, extra), name, args });
const memory = r => JSON.parse(r.text).memory;

// ---- 使用量 ----
test("使用量: 実行先ごとの項目名を共通化し、報告の無いキャッシュを0と偽らない", () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 5 }),
    { inputTokens: 1000, cacheReadTokens: 900, cacheWriteTokens: 90, outputTokens: 5 });
  assert.deepEqual(normalizeUsage({ inputTokens: 1000, cachedInputTokens: 800, outputTokens: 5 }),
    { inputTokens: 1000, cacheReadTokens: 800, cacheWriteTokens: null, outputTokens: 5 });
  assert.equal(normalizeUsage({ prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 64 }, completion_tokens: 1 }).cacheReadTokens, 64);
  assert.equal(normalizeUsage({ input_tokens: 10, output_tokens: 1 }).cacheReadTokens, null);
  assert.equal(normalizeUsage({}), null);
  const sum = addTokens(addTokens(null, normalizeUsage({ inputTokens: 1000, cachedInputTokens: 500, outputTokens: 1 })), normalizeUsage({ input_tokens: 9000, output_tokens: 1 }));
  assert.equal(describeTokens(sum).cacheHitRate, 0.5, "キャッシュの報告が無い入力は割合の分母に入れない");
  assert.equal(describeTokens(normalizeUsage({ input_tokens: 10, output_tokens: 1 })).cacheHitRate, null);
  assert.deepEqual(usageDelta({ a: 30, b: 5 }, { a: 10, b: 8 }), { a: 20, b: 5 }, "累計が巻き戻ったら新しい累計を使う");
});

test("使用量: Codexの累計トークンとClaudeの累計費用を、ターンごとに二重計上しない（再開後も）", async () => {
  const store = newStore();
  const codex = await openCodexSession(codexOpts(store));
  const c1 = await turn(codex, "t1", "A"), c2 = await turn(codex, "t2", "B");
  assert.equal(c1.usage.inputTokens, 1000);
  assert.equal(c2.usage.inputTokens, 2000, "2ターン目は累計3000ではなくこのターンの分");
  assert.equal(c2.usage.cachedInputTokens, 1000);
  assert.deepEqual(c2.context, { usedTokens: 2010, windowTokens: 200000 });
  const { nativeId, usageBaseline } = codex;
  await codex.close();
  for (const baseline of [usageBaseline, null]) { // 前回の累計が不明でも「直近の分」から求める
    const again = await openCodexSession(codexOpts(store, { resume: { id: nativeId, fork: true }, usageBaseline: baseline }));
    assert.equal((await turn(again, "t3", "C")).usage.inputTokens, 3000);
    await again.close();
  }
  const claude = await openClaudeSession(claudeOpts(store));
  const d1 = await turn(claude, "t1", "A"), d2 = await turn(claude, "t2", "B");
  assert.equal(d1.usage.total_cost_usd_equivalent, 1);
  assert.equal(d2.usage.total_cost_usd_equivalent, 1);
  const saved = { id: claude.nativeId, baseline: claude.usageBaseline };
  await claude.close();
  const resumed = await openClaudeSession(claudeOpts(store, { resume: { id: saved.id }, usageBaseline: saved.baseline }));
  assert.equal((await turn(resumed, "t3", "C")).usage.total_cost_usd_equivalent, 1);
  await resumed.close();
  const unknown = await openClaudeSession(claudeOpts(store, { resume: { id: saved.id } }));
  assert.equal((await turn(unknown, "t4", "D")).usage.total_cost_usd_equivalent, undefined, "前回の累計が不明な最初の1回は費用を偽らない");
  await unknown.close();
});

test("キャッシュ: replay会話は前回のプロンプトを先頭にそのまま保ち、実行記録にキャッシュの割合を残す", async () => {
  const prompts = [];
  const { control, cwd } = setup({ override: { codex: { run: async ({ prompt }) => {
    prompts.push(prompt);
    return { ok: true, text: `R${prompts.length}`, usage: { input_tokens: 1000, cached_input_tokens: prompts.length > 1 ? 750 : 0, output_tokens: 1 } };
  } } } });
  const base = { provider: "codex", model: "m1", effort: "low", cwd, permission: "read-only" };
  const first = await control.run({ ...base, task: "ONE" });
  await control.run({ ...base, task: "TWO", context: "CTX", conversation_id: first.conversationId });
  await control.run({ ...base, task: "THREE", conversation_id: first.conversationId });
  assert.ok(prompts[1].startsWith(prompts[0]), "2回目は1回目のプロンプトで始まる");
  assert.ok(prompts[2].startsWith(prompts[1]), "3回目は2回目のプロンプトで始まる");
  assert.match(prompts[1], /過去の応答\nR1[\s\S]*# 新しい依頼[\s\S]*TWO/);
  assert.equal(prompts[2].match(/TWO/g).length, 1, "履歴を二重に入れない");
  const [summary] = control.runner.log.summary();
  assert.equal(summary.tokens.inputTokens, 3000);
  assert.equal(summary.tokens.cacheHitRate, 0.5);
  assert.equal(control.conversations()[0].tokens.cacheHitRate, 0.5);
  assert.equal(control.conversations()[0].turns, 3);
});

// ---- Claudeアダプター ----
test("Claude起動引数: 既定は保存せず、persist・再開・分岐だけ会話IDを指定する", () => {
  const base = { model: "m", effort: "low" };
  assert.ok(buildClaudeStreamArgs(base).includes("--no-session-persistence"));
  const fresh = buildClaudeStreamArgs({ ...base, persist: true, sessionId: "S" });
  assert.ok(!fresh.includes("--no-session-persistence"));
  assert.equal(fresh[fresh.indexOf("--session-id") + 1], "S");
  const resume = buildClaudeStreamArgs({ ...base, persist: true, resume: { id: "R" } });
  assert.equal(resume[resume.indexOf("--resume") + 1], "R");
  assert.ok(!resume.includes("--session-id") && !resume.includes("--fork-session"));
  const fork = buildClaudeStreamArgs({ ...base, persist: true, sessionId: "S", resume: { id: "R", fork: true } });
  assert.ok(fork.includes("--fork-session") && fork.includes("--session-id"));
});

test("Claude: 途中指示はツールの合間なら同じ応答に、生成中なら続きの応答に反映し、1つの結果にまとめる", async () => {
  const s = await openClaudeSession(claudeOpts(newStore()));
  try {
    const during = turn(s, "t1", "TOOL work");
    await s.steer({ turnId: "t1", text: "STEER1" });
    assert.deepEqual(memory(await during), ["STEER1", "TOOL work"]);
    const { result: text } = await started(s, "t2", "SLOW work");
    await s.steer({ turnId: "t2", text: "STEER2" });
    const merged = await text;
    assert.equal(merged.ok, true, merged.error);
    const parts = merged.text.split("\n\n").map(t => JSON.parse(t).memory.at(-1));
    assert.deepEqual(parts, ["SLOW work", "STEER2"], "元の依頼と途中指示の両方の応答を返す");
    assert.equal(merged.usage.total_cost_usd_equivalent, 2);
    await assert.rejects(s.steer({ turnId: "t2", text: "late" }), /実行中のターンがありません/);
    assert.equal(memory(await turn(s, "t3", "NEXT")).at(-1), "NEXT", "次のターンに途中指示の結果が混ざらない");
  } finally { await s.close(); }
});

test("Claude: 取消時は未処理の途中指示も取り消し、勝手に次のターンを始めさせない", async () => {
  const s = await openClaudeSession(claudeOpts(newStore()));
  try {
    const ctrl = new AbortController();
    const { result: hanging } = await started(s, "t1", "HANG", { signal: ctrl.signal });
    await s.steer({ turnId: "t1", text: "LEFTOVER" });
    ctrl.abort();
    const r = await hanging;
    assert.equal(r.aborted, true);
    assert.equal(r.broken, undefined);
    assert.deepEqual(memory(await turn(s, "t2", "NEXT")), ["NEXT"]);
  } finally { await s.close(); }
});

test("Claude: CLIが自発的に始めたターンの結果を、次の依頼の結果と取り違えない", async () => {
  const s = await openClaudeSession(claudeOpts(newStore()));
  try {
    await turn(s, "t1", "SPONTANEOUS");
    await wait(40); // 自発的なターンの開始後、結果の前に次の依頼を送る
    const r = await turn(s, "t2", "SLOW mine");
    assert.equal(memory(r).at(-1), "SLOW mine");
  } finally { await s.close(); }
});

test("Claude: コマンドを実行し、モデル・設定を変えるもの（別名を含む）と未知の名前を拒否する", async () => {
  const s = await openClaudeSession(claudeOpts(newStore()));
  try {
    assert.match((await command(s, "c0", "compact")).text, /Not enough messages/);
    await turn(s, "t1", "A"); await turn(s, "t2", "B");
    assert.equal((await command(s, "c1", "context")).text, "context 2");
    assert.match((await command(s, "c2", "compact", "要点だけ")).text, /2000 → 1000/);
    assert.deepEqual(memory(await turn(s, "t3", "C")), ["SUMMARY(2)", "C"]);
    const names = (await s.listCommands()).map(c => c.name);
    assert.deepEqual(names, ["compact", "context", "clear", "usage"]);
    for (const name of ["model", "speed", "fast", "effort", "login"]) assert.match((await command(s, "c3", name, "x")).error, /実行できません/, name);
    assert.match((await command(s, "c4", "nosuch")).error, /見つかりません/);
    const before = s.nativeId;
    assert.equal((await command(s, "c5", "clear")).ok, true);
    assert.notEqual(s.nativeId, before, "消去後の新しい会話IDを追跡する");
    assert.deepEqual(s.previousIds, [before]);
    assert.deepEqual(memory(await turn(s, "t4", "D")), ["D"]);
  } finally { await s.close(); }
});

test("Claude: 受領通知の無い古いCLIでも通常の依頼は動き、途中指示とコマンドだけを理由付きで拒否する", async () => {
  const s = await openClaudeSession(claudeOpts(newStore(), { env: { FAKE_LEGACY: "1", FAKE_SLOW_MS: "1000" } }));
  try {
    const { result: running } = await started(s, "t1", "SLOW A");
    await assert.rejects(s.steer({ turnId: "t1", text: "x" }), /受領を通知していない/);
    assert.equal((await running).ok, true);
    assert.match((await command(s, "c1", "context")).error, /一覧を取得できません/);
    assert.match((await turn(s, "t2", "B", { effort: "high" })).error, /Effortを切り替えられませんでした/);
    assert.equal((await turn(s, "t3", "C")).ok, true);
  } finally { await s.close(); }
});

test("Claude: 存在しない会話の再開は、入力を送る前にCLIの理由を付けて失敗する", async () => {
  await assert.rejects(openClaudeSession(claudeOpts(newStore(), { resume: { id: randomUUID() } })), /再開できません.*No conversation found.*保存前.*作業場所/s);
});

test("Claude: 会話記録の削除は完全一致のIDだけを消す", () => {
  const configDir = mkdtempSync(path.join(dir, "claude-")), project = path.join(configDir, "projects", "-work");
  const target = randomUUID(), other = randomUUID();
  mkdirSync(path.join(project, target, "subagents"), { recursive: true });
  for (const id of [target, other]) writeFileSync(path.join(project, `${id}.jsonl`), "{}");
  assert.equal(deleteClaudeSessions({ ids: [target, "../../x", ""], configDir }), null);
  assert.deepEqual(readdirSync(project), [`${other}.jsonl`]);
  assert.equal(deleteClaudeSessions({ ids: [target], configDir: path.join(configDir, "none") }), null);
});

// ---- Codexアダプター ----
test("Codex: 再開・分岐・途中指示を公式の要求で行い、分岐は元の会話を変えない", async () => {
  const store = newStore();
  const s = await openCodexSession(codexOpts(store));
  assert.equal(s.nativeId, null, "最初のターンまでは再開できるIDを報告しない");
  await turn(s, "t1", "A");
  const { result: running } = await started(s, "t2", "SLOW B");
  await s.steer({ turnId: "t2", text: "STEER" });
  assert.deepEqual(memory(await running), ["A", "SLOW B", "STEER"]);
  await assert.rejects(s.steer({ turnId: "t2", text: "late" }), /実行中のターンがありません/);
  const id = s.nativeId;
  await s.close();
  const fork = await openCodexSession(codexOpts(store, { resume: { id, fork: true } }));
  assert.deepEqual(memory(await turn(fork, "f1", "FORK")), ["A", "SLOW B", "STEER", "FORK"]);
  assert.notEqual(fork.nativeId, id);
  await fork.close();
  const resumed = await openCodexSession(codexOpts(store, { resume: { id }, model: "m2" }));
  assert.equal(resumed.nativeId, id);
  assert.deepEqual(memory(await turn(resumed, "t3", "C", { model: "m2" })), ["A", "SLOW B", "STEER", "C"]);
  await resumed.close();
  await assert.rejects(openCodexSession(codexOpts(store, { resume: { id: randomUUID() } })), /no rollout found/);
  assert.equal(await deleteCodexThreads({ ...codexOpts(store), ids: [id, randomUUID()] }), null, "既に無い記録は削除済みとして扱う");
  assert.ok(!existsSync(path.join(store, `${id}.json`)));
  for (const name of ["review-child", "parent-1"]) writeFileSync(path.join(store, `${name}.json`), "{}");
  assert.equal(await deleteCodexThreads({ ...codexOpts(store), ids: ["unrelated"] }), null);
  assert.ok(existsSync(path.join(store, "review-child.json")), "別の会話の子スレッドには触れない");
  assert.equal(await deleteCodexThreads({ ...codexOpts(store), ids: ["parent-1"] }), null);
  assert.ok(!existsSync(path.join(store, "review-child.json")), "レビュー用の子スレッドの記録も消す");
});

test("Codex: 圧縮・シェル・レビュー・スキル・状態・利用枠を実行し、シェルの失敗と取消を区別する", async () => {
  const s = await openCodexSession(codexOpts(newStore()));
  try {
    await turn(s, "t1", "A"); await turn(s, "t2", "B");
    const compact = await command(s, "c1", "compact");
    assert.equal(compact.ok, true, compact.error);
    assert.deepEqual(memory(await turn(s, "t3", "C")), ["SUMMARY(2)", "C"]);
    assert.equal((await command(s, "c2", "shell", "echo 1")).text, "ran:echo 1\n");
    const failed = await command(s, "c3", "shell", "fail");
    assert.equal(failed.ok, false);
    assert.match(failed.error, /終了コード3/);
    assert.equal(failed.text, "ran:fail\n");
    assert.match((await command(s, "c4", "shell", " ")).error, /必要/);
    const ctrl = new AbortController();
    const hanging = command(s, "c5", "shell", "hang", { signal: ctrl.signal });
    await wait(60);
    ctrl.abort();
    const stopped = await hanging;
    assert.equal(stopped.aborted, true);
    assert.equal(stopped.broken, undefined);
    assert.match((await command(s, "c6", "review", "base main")).text, /"baseBranch","branch":"main"/);
    assert.deepEqual(JSON.parse((await command(s, "c7", "skills")).text).map(x => x.name), ["deploy"]);
    const skill = await command(s, "c8", "skill", "deploy to staging");
    assert.equal(memory(skill).at(-1), "[skill:/skills/deploy/SKILL.md]$deploy to staging");
    assert.match((await command(s, "c9", "skill", "off")).error, /見つかりません/);
    assert.equal(JSON.parse((await command(s, "c10", "status")).text).status, "idle");
    const limits = (await command(s, "c11", "limits")).text;
    assert.match(limits, /usedPercent/);
    assert.doesNotMatch(limits, /SECRET-ACCOUNT/);
    assert.match((await command(s, "c12", "model", "x")).error, /未対応の操作/);
    assert.deepEqual((await s.listCommands()).map(c => c.name), CODEX_COMMANDS.map(c => c.name));
  } finally { await s.close(); }
  assert.deepEqual(reviewTarget("commit abc"), { type: "commit", sha: "abc", title: null });
  assert.deepEqual(reviewTarget("セキュリティを見て"), { type: "custom", instructions: "セキュリティを見て" });
});

// ---- 子制御（実アダプター＋模擬CLI） ----
function setup({ store = newStore(), dataDir = path.join(dir, `state-${randomUUID()}`), maxLiveSessions = 4, override = {}, ...rest } = {}) {
  const cfg = loadConfig();
  cfg.dataDir = dataDir;
  const session = { resume: true, fork: true, steer: true, interactive: true, images: true };
  const make = (open, opts, remove, commands) => ({ capabilities: { tools: true, fileAccess: true, executionControl: "provider-native", jsonSchema: true,
    permissions: ["full-access", "read-only"], session: { ...session, commands } },
    available: async () => ({ ok: true }), run: async () => ({ ok: true, text: "replayed" }),
    openSession: o => open({ ...opts(store), ...o, env: { ...opts(store).env, ...o.env }, persist: o.persist }), deleteSaved: remove });
  const providers = {
    codex: make(openCodexSession, codexOpts, o => deleteCodexThreads({ ...codexOpts(store), ...o }), CODEX_COMMANDS.map(c => c.name)),
    claude: make(openClaudeSession, claudeOpts, async ({ ids }) => { for (const id of ids) rmSync(path.join(store, `${id}.jsonl`), { force: true }); return null; }, "dynamic"),
    agy: { ...make(openClaudeSession, claudeOpts), capabilities: { tools: true, fileAccess: true, executionControl: "provider-native", permissions: ["full-access"], session: {} } },
  };
  for (const [id, fields] of Object.entries(override)) Object.assign(providers[id], fields);
  const registry = { get: id => providers[id], findModel: async (_p, id) => ({ model: { id, efforts: ["low", "high"] } }) };
  const runner = new Runner(cfg, registry, new RunLog(path.join(dir, `log-${randomUUID()}`)));
  const control = new ChildControl(runner, { maxLiveSessions, interruptGraceMs: 300, waitTimeouts: { minMs: 10, defaultMs: 1000, maxMs: 5000 }, ...rest });
  controls.push(control);
  return { control, store, dataDir, cwd: mkdtempSync(path.join(dir, "work-")) };
}
const until = async (fn, label) => { for (let i = 0; i < 400; i++) { if (fn()) return; await wait(5); } throw new Error(`${label}を満たしません`); };

test("画像添付: 許可ルート・通常ファイル・形式・サイズ・実行先を確認し、欠けたまま送らない", async () => {
  const { control, cwd } = setup();
  const base = { provider: "codex", model: "m1", effort: "low", cwd, task: "CHECK", images: ["invalid.png"] };
  const reject = async (extra, reason) => {
    const r = await control.run({ ...base, ...extra });
    assert.equal(r.status, "rejected", r.error);
    assert.match(r.error, reason);
  };
  writeFileSync(path.join(cwd, "invalid.png"), "text");
  await reject({}, /allowedCwdRoots/);
  const policy = control.runner.cfg.policy;
  policy.allowedCwdRoots = [cwd];
  await reject({ images: ["../allow.json"] }, /許可範囲外/);
  await reject({ images: ["."] }, /通常ファイル/);
  await reject({ permission: "read-only" }, /images/);
  await reject({ provider: "agy" }, /images/);
  await reject({}, /PNG/);
  policy.maxFileBytes = 2;
  await reject({}, /サイズ/);
  policy.maxFileBytes = 5 * 1024 * 1024;
  writeFileSync(path.join(cwd, "large.jpg"), Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.alloc(2 * 1024 * 1024)]));
  await reject({ images: ["large.jpg", "large.jpg"] }, /サイズ/);
  assert.equal(control.status().liveSessions, 0);
});

for (const provider of ["codex", "claude"]) {
  test(`画像添付（${provider}）: 指定順で渡し、継続時に自動で再添付しない`, async () => {
    const { control, cwd } = setup();
    control.runner.cfg.policy.allowedCwdRoots = [cwd];
    const base = { provider, model: "m1", effort: "low", cwd, task: "CHECK" };
    writeFileSync(path.join(cwd, "1.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    writeFileSync(path.join(cwd, "2.jpg"), Buffer.from("ffd8ff", "hex"));
    const first = await control.run({ ...base, images: ["1.png", "2.jpg"] });
    assert.equal(first.status, "succeeded", first.error);
    assert.match(JSON.parse(first.output).memory[0], /^data:image\/png;base64,iVBORw0KGgo=data:image\/jpeg;base64,\/9j\/# タスク/);
    const next = await control.run({ ...base, conversation_id: first.conversationId });
    assert.doesNotMatch(JSON.parse(next.output).memory[1], /base64/);
  });

  test(`対話（${provider}）: 明示時だけ受け付け、保存・再開と分岐に設定を引き継ぐ`, async () => {
    const { control, cwd } = setup();
    const base = { provider, model: "m1", effort: "low", cwd, task: "ASK_PARENT", timeout_ms: 5000 };
    assert.match((await control.run(base)).output, /deny|-32601/);
    const first = await control.run({ ...base, task: "START", interactive: true, persist: true });
    const id = first.conversationId;
    assert.throws(() => control.start({ ...base, conversation_id: id, interactive: false }), /interactive/);
    await control.close(id);
    const fork = control.fork(id);
    for (const conversation_id of [id, fork.conversationId]) {
      const turn = await control.run({ ...base, conversation_id });
      assert.ok(turn.inputRequest, turn.error);
      control.answer(turn.jobId, turn.inputRequest.requestId, { answers: ["CSV"] });
      assert.equal((await control.wait(turn.jobId)).status, "succeeded");
    }
  });

  test(`対話（${provider}）: 全件待機中でも質問で戻り、同じジョブで一度だけ回答する`, async () => {
    const { control, cwd } = setup();
    const base = { provider, model: "m1", effort: "low", cwd, task: "EARLY_ASK_PARENT", interactive: true };
    const job = control.start(base);
    const waited = await control.waitAny({ job_ids: [job.jobId], wait_for: "all", timeout_ms: 5000 });
    assert.equal(waited.timedOut, false);
    assert.deepEqual(waited.completed, []);
    const input = control.get(job.jobId).inputRequest;
    assert.deepEqual(waited.inputRequests, [{ jobId: job.jobId, ...input }]);
    assert.equal(input.questions[0].question, "Which format?");
    assert.ok(control.list()[0].needsInput);
    assert.ok(!JSON.stringify(control.list()).includes("Which format"));
    assert.throws(() => control.answer(job.jobId, randomUUID(), { answers: ["CSV"] }), /質問/);
    assert.throws(() => control.answer(job.jobId, input.requestId, { answers: [] }), /回答/);
    if (provider === "codex") assert.throws(() => control.answer(job.jobId, input.requestId, { answers: ["YAML"] }), /選択肢/);
    const answers = provider === "codex" ? ["CSV"] : [["CSV", "JSON"]];
    control.answer(job.jobId, input.requestId, { answers });
    assert.throws(() => control.answer(job.jobId, input.requestId, { answers }), /質問/);
    const result = await control.wait(job.jobId);
    assert.equal(result.status, "succeeded", result.error);
    const sent = JSON.parse(result.output);
    if (provider === "codex") assert.deepEqual(sent.answers.format.answers, ["CSV"]);
    else assert.equal(sent.updatedInput.answers["Which format?"], "CSV, JSON");
    assert.equal(control.get(job.jobId).inputRequest, undefined);
    assert.ok(!JSON.stringify(control.get(job.jobId).events).includes("CSV"));
    assert.equal((await control.waitAny()).completed[0].jobId, job.jobId);
  });

  test(`対話（${provider}）: 撤回と期限切れで古い質問を無効にする`, async () => {
    const { control, cwd } = setup();
    const base = { provider, model: "m1", effort: "low", cwd, interactive: true };
    const withdrawn = await control.run({ ...base, task: "ASK_PARENT WITHDRAW", timeout_ms: 5000 });
    await until(() => !control.get(withdrawn.jobId).inputRequest, "撤回の受信");
    assert.throws(() => control.answer(withdrawn.jobId, withdrawn.inputRequest.requestId, { decline: true }), /質問/);
    control.cancel(withdrawn.jobId);
    await control.wait(withdrawn.jobId);
    const timed = await control.run({ ...base, conversation_id: withdrawn.conversationId, task: "ASK_PARENT", timeout_ms: 1500 });
    assert.ok(timed.inputRequest, timed.error);
    assert.equal((await control.wait(timed.jobId)).status, "timeout");
    assert.equal(control.get(timed.jobId).inputRequest, undefined);
    assert.throws(() => control.answer(timed.jobId, timed.inputRequest.requestId, { decline: true }), /質問/);
  });

  test(`対話（${provider}）: 同期実行・辞退・取消と権限要求の拒否`, async () => {
    const { control, cwd } = setup();
    const base = { provider, model: "m1", effort: "low", cwd, task: "ASK_PARENT", interactive: true, timeout_ms: 5000 };
    const asked = await control.run(base);
    assert.equal(asked.status, "running", asked.error);
    assert.equal((await control.waitAny()).inputRequests[0].requestId, asked.inputRequest.requestId);
    control.answer(asked.jobId, asked.inputRequest.requestId, { decline: true });
    assert.match((await control.wait(asked.jobId)).output, /deny|"answers":\{\}/);
    const again = await control.run({ ...base, conversation_id: asked.conversationId });
    control.cancel(again.jobId);
    assert.throws(() => control.answer(again.jobId, again.inputRequest.requestId, { answers: ["CSV"] }), /質問/);
    assert.equal((await control.wait(again.jobId)).status, "cancelled");
    const denied = await control.run({ ...base, task: "ASK_PARENT APPROVAL" });
    assert.match(denied.output, /deny|-32601/);
    if (provider === "codex") assert.match((await control.run({ ...base, task: "ASK_PARENT SECRET" })).output, /-32601/);
    assert.throws(() => control.start({ ...base, permission: "read-only" }), /interactive/);
  });

  test(`保存した会話（${provider}）: 子の異常終了・自動解放の後も同じIDで続き、失敗したターンは自動で再実行しない`, async () => {
    const { control, cwd, store } = setup();
    const base = { provider, model: "m1", effort: "low", cwd };
    const first = await control.run({ ...base, task: "ONE", persist: true, label: "調査" });
    assert.equal(first.status, "succeeded", first.error);
    const id = first.conversationId, pid = JSON.parse(first.output).pid;
    // 待機中に落ちた場合: 次の依頼で新しい子に引き継ぐ
    await control.run({ ...base, task: "DIE_AFTER", conversation_id: id });
    await until(() => control.conversations()[0].liveSession === false, "待機中の子の終了");
    const second = await control.run({ ...base, task: "TWO", conversation_id: id });
    assert.equal(second.status, "succeeded", second.error);
    assert.equal(second.resumed, true);
    const out = JSON.parse(second.output);
    assert.notEqual(out.pid, pid);
    assert.equal(out.memory.length, 3);
    assert.match(out.memory[0], /ONE/);
    // 実行中に落ちた場合: そのターンは失敗として返し、続けられることを示す
    const died = await control.run({ ...base, task: "DIE_NOW", conversation_id: id });
    assert.equal(died.status, "failed");
    assert.equal(died.resumable, true);
    const state = control.conversations()[0];
    assert.equal(state.broken, undefined);
    assert.equal(state.resumable, true);
    assert.equal(state.label, "調査");
    const third = await control.run({ ...base, task: "THREE", conversation_id: id });
    assert.equal(third.status, "succeeded", third.error);
    assert.equal(JSON.parse(third.output).memory.filter(m => m.includes("DIE_NOW")).length, 1, "失敗したターンを再実行していない");
    // 自動解放の途中に届いた依頼も受け付け、停止を待ってから再開する
    const evicting = control.evictIdle(Date.now() + 1e9);
    const [four] = await Promise.all([control.run({ ...base, task: "FOUR", conversation_id: id }), evicting]);
    assert.equal(four.status, "succeeded", four.error);
    assert.equal(four.resumed, true);
    assert.equal(JSON.parse(four.output).memory.length, 6);
    assert.equal(control.status().liveSessions, 1);
    const closed = await control.close(id, { deleteSaved: true });
    assert.equal(closed.saved, false);
    assert.deepEqual(readdirSync(store), [], "実行先の会話記録も消す");
    assert.deepEqual(control.savedConversations(), []);
  });

  test(`保存した会話（${provider}）: サーバーを作り直しても再開でき、使用中の別サーバーからは開けない`, async () => {
    const a = setup();
    const base = { provider, model: "m1", effort: "low", cwd: a.cwd };
    const { conversationId: id } = await a.control.run({ ...base, task: "ONE", persist: true, label: "L" });
    const b = setup({ store: a.store, dataDir: a.dataDir });
    assert.equal(b.control.savedConversations()[0].inUse, true);
    assert.throws(() => b.control.start({ ...base, task: "X", conversation_id: id }), /別のMCPサーバーが使用中/);
    await a.control.shutdown();
    const [saved] = b.control.savedConversations();
    assert.equal(saved.conversationId, id);
    assert.equal(saved.resumable, true);
    assert.equal(saved.label, "L");
    assert.equal(JSON.stringify(saved).includes("ONE"), false, "依頼の本文を台帳に残さない");
    // 受付を拒否した要求で所有を握り続けない
    assert.throws(() => b.control.start({ ...base, cwd: dir, task: "X", conversation_id: id }), /provider\/cwd/);
    assert.equal(b.control.savedConversations()[0].inUse, false);
    const r = await b.control.run({ ...base, task: "TWO", conversation_id: id });
    assert.equal(r.status, "succeeded", r.error);
    assert.equal(r.resumed, true);
    assert.equal(JSON.parse(r.output).memory.length, 2);
    const kept = await b.control.close(id);
    assert.equal(kept.saved, true);
    assert.equal((await b.control.close(id)).session, "none");
    assert.equal(b.control.savedConversations().length, 1, "閉じても保存は残る");
  });

  test(`分岐（${provider}）: 同じ履歴から独立した会話を作り、元の会話も続けられる`, async () => {
    const { control, cwd } = setup();
    const base = { provider, model: "m1", effort: "low", cwd };
    const { conversationId: id } = await control.run({ ...base, task: "ONE", persist: true });
    const fork = control.fork(id, { label: "案B" });
    assert.equal(fork.forkedFrom, id);
    const early = control.fork(fork.conversationId); // 未実行の分岐からの分岐も、同じ分岐元から始まる
    const [x, y, z] = await Promise.all([
      control.run({ ...base, task: "B1", conversation_id: fork.conversationId }),
      control.run({ ...base, task: "C1", conversation_id: early.conversationId }),
      control.run({ ...base, task: "A2", conversation_id: id })]);
    for (const r of [x, y, z]) { assert.equal(r.status, "succeeded", r.error); assert.equal(JSON.parse(r.output).memory.length, 2); }
    const again = await control.run({ ...base, task: "B2", conversation_id: fork.conversationId });
    assert.deepEqual(JSON.parse(again.output).memory.map(m => m.match(/ONE|B1|B2/)?.[0]), ["ONE", "B1", "B2"]);
    const native = control.agents.get(id).native.id;
    const attached = await control.run({ ...base, task: "ATTACH", fork_session_id: native });
    assert.equal(attached.status, "succeeded", attached.error);
    assert.equal(JSON.parse(attached.output).memory.length, 3, "実行先の会話IDから分岐できる");
  });

  test(`途中指示とコマンド（${provider}）: 同じジョブへ反映し、コマンドは会話の設定・枠・記録を通す`, async () => {
    const { control, cwd } = setup();
    const base = { provider, model: "m1", effort: "low", cwd };
    const job = control.start({ ...base, task: "SLOW ONE" });
    await until(() => control.conversations()[0].status === "running", "実行開始");
    assert.equal((await control.steer(job.jobId, "STEER")).steered, true);
    const r = await control.wait(job.jobId);
    assert.equal(r.status, "succeeded", r.error);
    assert.match(r.output, /STEER/);
    await assert.rejects(control.steer(job.jobId, "x"), /終了しています/);
    const { req, command: cmd } = control.commandRequest({ conversation_id: job.conversationId, command: "/compact" });
    const compacted = await control.run(req, { command: cmd });
    assert.equal(compacted.status, "succeeded", compacted.error);
    assert.match(compacted.output, /圧縮しました/);
    assert.equal(control.runner.log.get(compacted.runId).operation, "command:compact");
    assert.ok((await control.listCommands(job.conversationId)).commands.some(c => c.name === "compact"));
    const fresh = control.commandRequest({ ...base, command: provider === "codex" ? "status" : "context" });
    assert.equal((await control.run(fresh.req, { command: fresh.command })).status, "succeeded", "新しい会話でも実行できる");
    assert.throws(() => control.commandRequest({ command: "compact" }), /指定が必要/);
  });
}

test("常駐上限より多い会話を同時に進めても、保存した会話は枠を譲り合って全て完了する", async () => {
  const { control, cwd } = setup({ maxLiveSessions: 3 });
  const base = { provider: "claude", model: "m1", effort: "low", cwd };
  const ids = [];
  for (let round = 1; round <= 3; round++) {
    const results = await Promise.all(Array.from({ length: 7 }, (_, i) =>
      control.run({ ...base, task: `C${i}R${round}`, ...(ids[i] ? { conversation_id: ids[i] } : { persist: true }) })));
    results.forEach((r, i) => {
      assert.equal(r.status, "succeeded", r.error);
      ids[i] = r.conversationId;
      const seen = JSON.parse(r.output).memory;
      assert.equal(seen.length, round, "会話ごとの履歴を失わない");
      assert.ok(seen.every(m => m.includes(`C${i}R`)), "別の会話と混ざらない");
    });
    assert.ok(control.status().liveSessions <= 3);
  }
});

test("保存・分岐・途中指示の指定が成り立たない場合は、黙って緩めず拒否する", async () => {
  const { control, cwd } = setup();
  const base = { provider: "codex", model: "m1", effort: "low", cwd, task: "T" };
  assert.throws(() => control.start({ ...base, permission: "read-only", persist: true }), /full-accessのnative会話だけ/);
  assert.throws(() => control.start({ ...base, provider: "agy", persist: true }), /未対応/);
  assert.throws(() => control.start({ ...base, provider: "agy", fork_session_id: randomUUID() }), /未対応/);
  assert.equal(control.agents.size, 0);
  const plain = await control.run(base);
  assert.throws(() => control.fork(plain.conversationId), /保存していない/);
  assert.throws(() => control.start({ ...base, conversation_id: plain.conversationId, persist: true }), /開始時だけ/);
  assert.throws(() => control.start({ ...base, conversation_id: randomUUID() }), /会話が存在しません/);
  assert.deepEqual(control.store.list(), [], "persist未指定の会話は台帳に残さない");
  // replay会話は履歴をメモリに持つため、保存なしでも分岐できる
  const replay = await control.run({ ...base, permission: "read-only" });
  const fork = control.fork(replay.conversationId);
  assert.equal(fork.mode, "replay");
  assert.equal(control.agents.get(fork.conversationId).history, control.agents.get(replay.conversationId).history);
  assert.throws(() => control.fork(replay.conversationId, { persist: true }), /native会話だけ/);
  const job = control.start({ ...base, permission: "read-only", conversation_id: replay.conversationId });
  await assert.rejects(control.steer(job.jobId, "x"), /途中指示に対応しません|終了しています/);
  await control.wait(job.jobId);
});

test("persistConversations: 利用者の設定で既定を保存に変えられ、非対応の実行先と制限権限では保存しないまま動く", async () => {
  const { control, cwd } = setup({ persistConversations: true });
  const base = { model: "m1", effort: "low", cwd, task: "T" };
  await control.run({ ...base, provider: "codex" });
  await control.run({ ...base, provider: "codex", persist: false });
  await control.run({ ...base, provider: "agy" });
  await control.run({ ...base, provider: "codex", permission: "read-only" });
  assert.deepEqual(control.conversations().map(c => !!c.persist), [true, false, false, false]);
});

test("保存した会話の削除が終わるまで、再開・分岐・二重削除を受け付けない", async () => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const { control, cwd } = setup({ override: { codex: { deleteSaved: () => { started.resolve(); return finish.promise; } } } });
  const base = { provider: "codex", model: "m1", effort: "low", cwd, task: "T" };
  const { conversationId } = await control.run({ ...base, persist: true });
  const closing = control.close(conversationId, { deleteSaved: true });
  await started.promise;
  try {
    assert.throws(() => control.start({ ...base, conversation_id: conversationId }), /終了処理中/);
    assert.throws(() => control.fork(conversationId), /終了処理中/);
    await assert.rejects(control.close(conversationId, { deleteSaved: true }), /終了処理中/);
  } finally { finish.resolve(null); await closing; }
  assert.throws(() => control.start({ ...base, conversation_id: conversationId }), /存在しません/);
});

test("実行先の会話記録を消せない場合は台帳を残し、理由を返す", async () => {
  const { control, cwd } = setup({ override: { codex: { deleteSaved: async () => "forked history still references it" } } });
  const { conversationId } = await control.run({ provider: "codex", model: "m1", effort: "low", cwd, task: "T", persist: true });
  const r = await control.close(conversationId, { deleteSaved: true });
  assert.equal(r.saved, true);
  assert.match(r.warnings[0], /references/);
  assert.equal(control.savedConversations().length, 1);
});

test("台帳: 消えた所有者は引き継ぎ、生きている所有者は守り、上限では使用中を残して古い順に消す", () => {
  const dataDir = path.join(dir, `ledger-${randomUUID()}`);
  let now = 1e12, alive = true;
  const coordinator = new Coordinator(dataDir, { clock: () => now, alive: () => alive, staleMs: 1000, heartbeatMs: 1e6 });
  coordinator.lastSeen = now;
  const a = new SessionStore(coordinator, { ownerId: "a", maxRecords: 2 }), b = new SessionStore(coordinator, { ownerId: "b", maxRecords: 2 });
  try {
    a.save("one", { provider: "p" });
    assert.throws(() => b.claim("one"), /使用中/);
    assert.throws(() => b.save("one", {}), /使用中/);
    now += 2000; // ハートビートの途絶
    assert.deepEqual(b.claim("one"), { provider: "p" });
    assert.equal(a.renew("one"), false);
    assert.equal(a.remove("one"), false, "引き継がれた後の古い所有者は記録を消せない");
    assert.equal(a.release("one"), true);
    assert.throws(() => a.claim("one"), /使用中/, "引き継がれた後の古い所有者の解放は効かない");
    b.save("two", {}); b.release("two");
    b.save("three", {});
    assert.deepEqual(b.list().map(r => r.conversationId).sort(), ["one", "three"], "使用中でない古い記録から消す");
    // 所有プロセスの消滅
    coordinator.db(db => db.prepare("UPDATE saved_sessions SET ownerPid=?, ownerId='x', heartbeat=? WHERE id='one'").run(process.pid + 1, now));
    assert.throws(() => a.claim("one"), /使用中/);
    alive = false;
    assert.ok(a.claim("one"));
    assert.equal(a.claim("missing"), null);
    // 台帳のDBが消えても、次の保存で作り直す
    coordinator.close();
    for (const f of readdirSync(dataDir)) rmSync(path.join(dataDir, f));
    a.save("four", { provider: "p" });
    assert.equal(a.peek("four").provider, "p");
  } finally { a.close(); b.close(); coordinator.close(); }
});

// ---- MCP経由 ----
test("MCP経由: サーバーが強制終了しても、保存した会話を一覧から見つけて再開し、子プロセスを残さない", async () => {
  const work = mkdtempSync(path.join(dir, "mcp-")), store = newStore(), config = path.join(work, "config.json"), allow = path.join(work, "allow.json");
  const providerFile = path.join(work, "provider.mjs");
  writeFileSync(providerFile, `import { openClaudeSession } from ${JSON.stringify(new URL("../src/adapters/claude-stream.mjs", import.meta.url).href)};
    export default id => ({ id, type: "fixture",
      capabilities: { tools: true, fileAccess: true, executionControl: "provider-native", permissions: ["full-access"], session: { resume: true, commands: "dynamic" } },
      available: async () => ({ ok: true }), listModels: async () => [{ id: "m1", efforts: ["low"] }], run: async () => ({ ok: false }),
      openSession: o => openClaudeSession({ command: process.execPath, prefixArgs: [${JSON.stringify(fixture("fake-claude-stream.mjs"))}], ...o, env: { ...o.env, FAKE_STORE: ${JSON.stringify(store)} } }) });`);
  writeFileSync(config, JSON.stringify({ providers: { codex: { enabled: false }, claude: { enabled: false }, agy: { enabled: false }, fx: { module: providerFile } }, dataDir: path.join(work, "data") }));
  writeFileSync(allow, JSON.stringify({ providers: { fx: { models: { m1: { efforts: ["low"] } } } } }));
  const connect = async () => {
    const client = new Client({ name: "session-test", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], env: { ...process.env, MAMCP_CONFIG: config, MAMCP_ALLOWLIST: allow } });
    await client.connect(transport);
    return { client, pid: transport.pid, call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
    } };
  };
  const base = { provider: "fx", model: "m1", effort: "low", cwd: work };
  const one = await connect();
  let two;
  try {
    const started = await one.call("start_agent", { ...base, task: "SLOW FIRST", persist: true, label: "再開の試験" });
    await until2(async () => (await one.call("list_agents")).conversations[0].status === "running");
    assert.equal((await one.call("steer_agent", { job_id: started.jobId, message: "MORE" })).steered, true);
    await one.call("wait_agents", { job_ids: [started.jobId], timeout_ms: 5000 });
    const first = (await one.call("get_agent", { job_id: started.jobId })).result;
    assert.equal(first.status, "succeeded", first.error);
    const childPid = JSON.parse(first.output.split("\n\n").at(-1)).pid;
    const context = await one.call("run_agent_command", { conversation_id: started.conversationId, command: "context" });
    assert.equal(context.output, "context 2");
    assert.match((await one.call("run_agent_command", { conversation_id: started.conversationId, command: "model", args: "other" })).error, /実行できません/);
    assert.ok((await one.call("run_agent_command", { conversation_id: started.conversationId, command: "bad name" })).error);
    const background = await one.call("run_agent_command", { conversation_id: started.conversationId, command: "/usage", background: true });
    assert.ok(background.jobId);
    await one.call("wait_agents", { job_ids: [background.jobId], timeout_ms: 5000 });
    assert.ok((await one.call("list_agent_commands", { conversation_id: started.conversationId })).commands.length);
    const live = (await one.call("list_agents")).conversations[0];
    assert.ok(live.tokens.cacheHitRate > 0);
    // 最初のターンの途中でサーバーごと落ちた会話も見失わず、途中で切れたことが分かる
    const unfinished = await one.call("start_agent", { ...base, task: "HANG UNFINISHED", persist: true, label: "途中で落ちる" });
    await until2(async () => (await one.call("list_agents")).conversations.find(c => c.conversationId === unfinished.conversationId)?.status === "running");
    process.kill(one.pid, "SIGKILL");
    two = await connect();
    await until2(async () => (await two.call("list_agents")).savedConversations.filter(s => s.resumable).length === 2);
    const listed = (await two.call("list_agents")).savedConversations;
    const saved = listed.find(s => s.label === "再開の試験"), cut = listed.find(s => s.label === "途中で落ちる");
    assert.equal(saved.interruptedTurn, undefined);
    assert.ok(Date.parse(cut.interruptedTurn.startedAt));
    assert.equal(cut.childPid, undefined, "PIDは返さない");
    await until2(async () => (await two.call("list_agents")).savedConversations.find(s => s.label === "途中で落ちる").interruptedTurn.childStillRunning === false);
    const next = await two.call("run_agent", { ...base, task: "SECOND", conversation_id: saved.conversationId });
    assert.equal(next.status, "succeeded", next.error);
    assert.equal(next.resumed, true);
    assert.match(next.output, /FIRST[\s\S]*MORE[\s\S]*SECOND/);
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await until2(async () => !alive(childPid));
    const fork = await two.call("fork_conversation", { conversation_id: saved.conversationId });
    assert.equal((await two.call("run_agent", { ...base, task: "FORKED", conversation_id: fork.conversationId })).status, "succeeded");
    assert.equal((await two.call("close_conversation", { conversation_id: saved.conversationId })).saved, true);
    // 本文は台帳・実行記録のどちらにも残さない
    const data = path.join(work, "data");
    for (const f of readdirSync(data)) assert.doesNotMatch(readFileSync(path.join(data, f), "latin1"), /FIRST|MORE|SECOND|FORKED|UNFINISHED/, f);
  } finally { await one.client.close().catch(() => {}); await two?.client.close(); }
});
async function until2(fn) { for (let i = 0; i < 100; i++) { if (await fn()) return; await wait(30); } throw new Error("条件を満たしません"); }
