import { test } from "node:test";
import assert from "node:assert/strict";
import { agentResult, agentState, fitOutput } from "../src/agent-response.mjs";

test("最終結果は状態・本文・エラー・警告を保持し、内部メタデータを既定で返さない", () => {
  for (const status of ["succeeded", "failed", "cancelled", "timeout", "rejected"]) {
    const full = { runId: "r", jobId: "j", conversationId: "c", status, output: "x".repeat(20000),
      error: "検証失敗", warnings: ["未確認"], usage: { tokens: 300 }, brokerSteps: ["途中試行"],
      effective: { permission: "full-access" }, unknownFutureField: "internal" };
    const compact = agentResult(full);
    assert.deepEqual(compact, { runId: "r", jobId: "j", conversationId: "c", status,
      output: full.output, error: "検証失敗", warnings: ["未確認"] });
    assert.deepEqual(agentResult(full, { include_details: true }), full);
    assert.equal(full.usage.tokens, 300);
  }
});

test("成功した構造化結果は二重掲載せず、失敗時の生出力は診断証拠として保持する", () => {
  const full = { status: "succeeded", output: '{"ok":true}', structured: { ok: true } };
  assert.deepEqual(agentResult(full), { status: "succeeded", structured: { ok: true } });
  assert.deepEqual(agentResult({ ...full, status: "failed", error: "schema" }),
    { ...full, status: "failed", error: "schema" });
  assert.equal(agentResult({ status: "succeeded", structured: null, output: "null" }).output, undefined);
  assert.equal(full.output, '{"ok":true}', "内部結果を改変しない");
});

test("実行中はID・状態だけを返し、詳細とイベントの指定は互いに独立する", () => {
  const state = { jobId: "j", conversationId: "c", status: "running", mode: "native",
    agentStatus: "running", events: [{ sequence: 1, stage: "running" }], lastSequence: 1 };
  assert.deepEqual(agentState(state), { jobId: "j", conversationId: "c", status: "running" });
  assert.deepEqual(agentState(state, { include_details: true }), {
    jobId: "j", conversationId: "c", status: "running", mode: "native", agentStatus: "running",
  });
  const events = agentState(state, { include_events: true });
  assert.deepEqual(events.events, state.events);
  assert.equal(events.lastSequence, 1);
  assert.equal(events.mode, undefined);
});

test("大量の途中イベントを保持しても既定応答は増えず、詳細は要求時に取得できる", t => {
  const state = { jobId: "j", conversationId: "c", status: "succeeded", mode: "native", agentStatus: "completed",
    lastSequence: 300, events: Array.from({ length: 300 }, (_, i) =>
      ({ sequence: i + 1, at: "2026-11-15T00:00:00.000Z", stage: "adapter:item_completed", item: "commandExecution" })),
    result: { status: "succeeded", output: "結論と検証結果", usage: { tokens: 1000 } } };
  const compact = JSON.stringify(agentState(state));
  assert.equal(compact, JSON.stringify(agentState({ ...state, events: [], lastSequence: 0 })));
  const detailed = JSON.stringify(agentState(state, { include_details: true, include_events: true }));
  assert.ok(detailed.length > compact.length * 10);
  assert.equal(state.events.length, 300);
  t.diagnostic(`UTF-8応答サイズ: 既定${Buffer.byteLength(compact)}B / 詳細+イベント${Buffer.byteLength(detailed)}B（トークン数ではない）`);
});

test("長い本文: 全ての部分をつなぐと元に戻り、各部分は上限内に収まる", () => {
  const output = Array.from({ length: 5000 }, (_, i) => `行${i} "引用" 😀\n`).join("");
  let offset = 0, joined = "", parts = 0;
  for (;;) {
    const page = fitOutput({ status: "succeeded", output }, { maxBytes: 9000, offset });
    assert.ok(Buffer.byteLength(JSON.stringify(page.output)) <= 9000);
    assert.ok(page.output.isWellFormed(), "絵文字を途中で分けない");
    joined += page.output; parts++;
    if (page.outputRange.nextOffset === undefined) break;
    assert.ok(page.outputRange.nextOffset > offset);
    offset = page.outputRange.nextOffset;
  }
  assert.equal(joined, output);
  assert.ok(parts > 5);
  assert.deepEqual(fitOutput({ output: "short" }, { maxBytes: 9000 }), { output: "short" }, "収まる結果には何も足さない");
  assert.equal(fitOutput({ output: "short" }, { maxBytes: 9000, offset: 99 }).output, "");
});

test("長い構造化出力・続きの報告: 途中で壊れたJSONを渡さず、量を抑える", () => {
  const structured = { rows: Array.from({ length: 3000 }, (_, i) => ({ i })) };
  const first = fitOutput({ status: "succeeded", structured }, { maxBytes: 9000 });
  assert.equal(first.structured, undefined);
  assert.equal(first.structuredAsOutput, true);
  let text = first.output, next = first.outputRange.nextOffset;
  while (next !== undefined) { const page = fitOutput({ structured }, { maxBytes: 9000, offset: next }); text += page.output; next = page.outputRange.nextOffset; }
  assert.deepEqual(JSON.parse(text), structured);
  assert.deepEqual(fitOutput({ structured: { ok: true } }, { maxBytes: 9000 }), { structured: { ok: true } });
  const follow = fitOutput({ output: "x", followUps: [{ output: "y".repeat(50000) }, { output: "短い" }] }, { maxBytes: 9000 }).followUps;
  assert.equal(follow[0].totalChars, 50000);
  assert.ok(follow[0].output.length < 2000);
  assert.deepEqual(follow[1], { output: "短い" });
});
