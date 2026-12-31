// 利用枠の照会の試験。実行先ごとの形をそろえ、読めない理由を返し、CLIを毎回起動しないことを確かめる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexLimits, claudeLimits } from "../src/limits.mjs";
import { readCodexLimits } from "../src/adapters/codex-app-server.mjs";
import { readClaudeLimits } from "../src/adapters/claude-stream.mjs";
import { Registry } from "../src/registry.mjs";
import { liveProcessCount } from "../src/proc.mjs";

const fixture = name => ({ command: process.execPath, prefixArgs: [path.resolve("test", "fixtures", name)], cwd: tmpdir() });

test("Codex: 複数の枠をそろえ、アカウント識別子と推測した可否を返さない", async () => {
  const response = { accountId: "SECRET", ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 1 } }, rateLimitsByLimitId: {
    codex: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 4102444800 }, secondary: { usedPercent: 120, windowDurationMins: 10080, resetsAt: null } },
    spark: { limitId: "spark", limitName: "Spark", primary: { usedPercent: 0, windowDurationMins: 90 }, secondary: null } } };
  assert.deepEqual(codexLimits(response), { available: true, usable: false, windows: [
    { name: "5h", usedPercent: 30, remainingPercent: 70, resetsAt: "2100-01-01T00:00:00.000Z" },
    { name: "7d", usedPercent: 120, remainingPercent: 0 }, { name: "Spark 90m", usedPercent: 0, remainingPercent: 100 }] });
  assert.equal(codexLimits({ rateLimits: { primary: null, secondary: null } }).available, false);
  const read = codexLimits(await readCodexLimits(fixture("fake-app-server.mjs")));
  assert.deepEqual(read, { available: true, usable: true, windows: [{ name: "codex", usedPercent: 12, remainingPercent: 88 }] });
  assert.ok(!JSON.stringify(read).includes("SECRET"));
});

test("Claude: 契約の枠を読み、APIキー接続では理由を返す。照会の子プロセスを残さない", async () => {
  assert.deepEqual(claudeLimits(await readClaudeLimits(fixture("fake-claude-stream.mjs"))), { available: true, windows: [
    { name: "5h", usedPercent: 42, remainingPercent: 58, resetsAt: "2100-01-01T00:00:00.000Z" },
    { name: "7d", usedPercent: 100, remainingPercent: 0, resetsAt: "2100-01-03T00:00:00.000Z" },
    { name: "7d Big", usedPercent: 5, remainingPercent: 95 }] });
  assert.equal(claudeLimits(await readClaudeLimits({ ...fixture("fake-claude-stream.mjs"), env: { FAKE_NO_PLAN: "1" } })).available, false);
  await assert.rejects(readClaudeLimits({ ...fixture("fake-claude-stream.mjs"), env: { FAKE_LEGACY: "1" } }), /Unsupported/);
  await assert.rejects(readClaudeLimits({ command: process.execPath, prefixArgs: ["-e", "process.exit(3)"], cwd: tmpdir() }), /終了しました/);
  assert.equal(liveProcessCount(), 0);
});

test("登録: 同時・短時間の照会は1回にまとめ、未対応・失敗は理由にする", async () => {
  const reg = new Registry({ providers: {}, policy: {} }, {});
  let calls = 0;
  reg.providers.set("a", { id: "a", available: async () => ({ ok: true }), limits: async () => { calls++; return { available: true, windows: [] }; } });
  reg.providers.set("b", { id: "b", available: async () => ({ ok: true }) });
  reg.providers.set("c", { id: "c", available: async () => ({ ok: true }), limits: async () => { throw new Error("login required"); } });
  const [one, two] = await Promise.all([reg.limits("a"), reg.limits("a")]);
  await reg.limits("a");
  assert.equal(calls, 1);
  assert.ok(one.checkedAt === two.checkedAt && one.available);
  assert.match((await reg.limits("b")).reason, /報告しません/);
  assert.deepEqual(await reg.limits("c"), { available: false, reason: "login required" });
});
