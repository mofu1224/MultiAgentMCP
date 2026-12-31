#!/usr/bin/env node
// MultiAgentMCP: モデルを固定しないサブエージェント実行基盤（stdio MCP サーバー）
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.mjs";
import { Registry } from "./registry.mjs";
import { RunLog } from "./runlog.mjs";
import { Runner } from "./runner.mjs";
import { loadAllowlist, allowedEntry } from "./allowlist.mjs";
import { CONTROL, runShape, runRequest, brokeredRequest, conversationShape, commandRequest } from "./control.mjs";
import { ChildControl } from "./child-control/control.mjs";
import { Sandbox } from "./sandbox.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "./config.mjs";
import { platformFeatures, parentInstructions } from "./platform.mjs";
import { agentResult, agentState, fitOutput } from "./agent-response.mjs";

const cfg = loadConfig();
const log = new RunLog(cfg.dataDir);
const reg = new Registry(cfg, log);
await reg.init();
const runner = new Runner(cfg, reg, log);
const agents = new ChildControl(runner, { maxContextChars: cfg.policy.maxPromptChars,
  maxLiveSessions: cfg.policy.maxLiveSessions, maxJobs: cfg.policy.maxRetainedJobs, waitTimeouts: cfg.policy.waitTimeouts,
  idleSessionMs: cfg.policy.liveSessionIdleMs, persistConversations: cfg.policy.persistConversations });
const sandbox = new Sandbox({ ...cfg.sandbox, coordinator: runner.coordinator });
const conversationField = { conversation_id: z.string().uuid().optional().describe("継続する会話のID（このサーバーの完了した会話、または保存した会話）") };
const agentRequest = runRequest.extend({ ...conversationField, ...conversationShape });

const features = platformFeatures(process.platform, cfg.sandbox);
// 版はクローン先のpackage.jsonが正本。
const VERSION = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const server = new McpServer({ name: "multi-agent-mcp", version: VERSION }, {
  instructions: parentInstructions(readFileSync(path.join(ROOT, "PARENT_GUIDE.md"), "utf8"), features),
});
// 応答は親の文脈にそのまま積まれるため、字下げで量を増やさない（実測で3〜4割を占めていた）。
const reply = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const fail = (msg) => ({ content: [{ type: "text", text: JSON.stringify({ error: msg }) }], isError: true });
// 要求ごとの進捗通知。応答より前に送った通知を書き出し終えてから応答する。
// SDKのクライアントは通知を1マイクロタスク遅れて処理する一方で応答は即時に処理し、応答で進捗ハンドラを消すため、
// 同じ読取りに通知と応答が入ると直前の通知が捨てられる。書出し完了と1回の待機で応答を後の読取りへ分ける。
const notifiers = new WeakMap();
const progress = extra => {
  let notifier = notifiers.get(extra);
  if (notifier) return notifier;
  let sequence = 0;
  const pending = new Set();
  notifier = event => {
    if (extra?._meta?.progressToken === undefined) return;
    const sent = Promise.resolve().then(() => extra.sendNotification({ method: "notifications/progress", params: {
      progressToken: extra._meta.progressToken, progress: ++sequence, message: event.stage,
    } })).catch(() => {}).finally(() => pending.delete(sent));
    pending.add(sent);
  };
  notifier.flush = async () => {
    if (!sequence) return;
    while (pending.size) await Promise.allSettled([...pending]);
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  if (extra && typeof extra === "object") notifiers.set(extra, notifier);
  return notifier;
};
// Codexは1回のツール呼出しを既定で300秒で打ち切り、理由は利用者の取消と区別できない（0.180.0で確認）。
// 打ち切られると子の作業や待った結果を失うため、Codexが親のときは、その前に実行中のまま応答を返す。
const CODEX_CALL_LIMIT_MS = 285000;
const hostLimitMs = () => /codex/i.test(server.server.getClientVersion()?.name || "") ? CODEX_CALL_LIMIT_MS : Infinity;
// 1回の応答で欠けずに届く量の目安（本文のバイト数）。Codex 0.180.0は約48KBを超えると途中を捨て、Claude Code 2.1.358は2.5万トークンを超えるとファイルへ退避する。
const outputBudget = (count = 1) => Math.floor((hostLimitMs() === Infinity ? 60000 : 36000) / count);
const safe = (fn) => async (args, extra) => {
  let response;
  try { response = await fn(args, extra); } catch (e) { response = fail(e.message); }
  if (extra && typeof extra === "object") await notifiers.get(extra)?.flush().catch(() => {});
  return response;
};

server.registerTool("list_providers", {
  description: "登録済みプロバイダーと利用可否・機能（ツール実行・権限範囲など）を返す",
  inputSchema: {},
}, safe(async () => reply({ providers: await reg.describeProviders() })));

server.registerTool("list_models", {
  description: "実行時に取得したモデル一覧（ID・対応Effort・既定Effortなど）を返す。モデル名はハードコードされていない",
  inputSchema: {
    provider: z.string().optional().describe("省略時は全プロバイダー"),
    refresh: z.boolean().optional().describe("キャッシュを無視して再取得"),
    include_hidden: z.boolean().optional(),
    include_disallowed: z.boolean().optional().describe("ユーザー未許可のモデルも含める（実行は不可）"),
  },
}, safe(async ({ provider, refresh, include_hidden, include_disallowed }) => {
  const ids = provider ? [provider] : [...reg.providers.keys()];
  const al = loadAllowlist();
  const out = {};
  // 一覧取得（CLI起動・API通信）はプロバイダーごとに独立しているため並列に行い、結果は指定順で返す。
  const entries = await Promise.all(ids.map(async id => {
    try {
      const r = await reg.models(id, { refresh });
      const reviewed = new Set(al.providers?.[id]?.reviewed || []);
      const models = r.models.map((m) => {
        const a = allowedEntry(al, id, m.id);
        const allowedEfforts = !a.allowed ? [] : a.efforts === "*" ? m.efforts : (m.efforts || a.efforts).filter((e) => a.efforts.includes(e));
        return { ...m, allowed: a.allowed, allowedEfforts, ...(!reviewed.has(m.id) && { unreviewed: true }) };
      });
      const newModels = models.filter((m) => m.unreviewed && !m.hidden).map((m) => m.id);
      return [id, {
        fetchedAt: new Date(r.at).toISOString(),
        ...(r.error && { error: r.error, stale: r.stale }),
        ...(newModels.length && { notice: `ユーザー未確認のモデルがあります: ${newModels.join(", ")}（許可はユーザーが select-models（Windowsは.cmd、macOSは.command）で行う）` }),
        models: models.filter((m) => (include_hidden || !m.hidden) && (include_disallowed || m.allowed)),
      }];
    } catch (e) { return [id, { error: e.message, models: [] }]; }
  }));
  for (const [id, entry] of entries) out[id] = entry;
  return reply(out);
}));

server.registerTool("get_usage_limits", {
  description: "契約の利用枠（5時間・7日など）の使用率と、枠が戻る時刻を実行先ごとに返す（モデル生成なし。1分間は同じ結果を返す）。大きい仕事を割り振る前に、余裕のある実行先を選ぶために使う。報告しない実行先・APIキー接続はavailable=false",
  inputSchema: { provider: z.string().optional().describe("省略時は全プロバイダー") },
}, safe(async ({ provider }) => {
  const ids = provider ? [reg.get(provider).id] : [...reg.providers.keys()];
  const limits = await Promise.all(ids.map(id => reg.limits(id)));
  return reply({ limits: Object.fromEntries(ids.map((id, i) => [id, limits[i]])) });
}));

server.registerTool("run_agent", {
  description: `子を1件実行し完了を待つ。permission省略はfull-access（信頼する子向け・OSユーザー権限の範囲）。制限はread-only/workspace-write（実行先が対応する場合）${features.brokered ? "、敵対的な子にはrun_brokered_agent" : "。このOSにbrokeredは無い"}。指定モデル・Effort・権限を検証する`,
  inputSchema: agentRequest,
}, safe(async (args, extra) => reply(fitOutput(agentResult(await agents.run(args, {
  signal: extra?.signal, detachAfterMs: hostLimitMs(), ...(args.notify_progress && { onProgress: progress(extra) }),
}), args), { maxBytes: outputBudget() }))));

if (features.brokered) server.registerTool("run_brokered_agent", {
  description: "敵対的な子向け。認証をホスト推論ブローカーに保持し、全操作を認証/通信なしMXCで実行する。permission（read-only/workspace-write）は必須でfull-accessは不可。毎推論に許可・共有予算を適用し、通常CLI実行へ切替しない",
  inputSchema: brokeredRequest.extend(conversationField),
}, safe(async (args, extra) => reply(fitOutput(agentResult(await agents.run({ ...args, isolation: "brokered" }, {
  signal: extra?.signal, detachAfterMs: hostLimitMs(), ...(args.notify_progress && { onProgress: progress(extra) }),
}), args), { maxBytes: outputBudget() }))));

server.registerTool("run_agents_parallel", {
  description: "複数のサブエージェントを並列実行する（同時実行数はポリシー maxConcurrent で制限）。比較・分担・相互レビューに使う",
  inputSchema: z.object({ runs: z.array(agentRequest).min(1).max(10) }).strict(),
}, safe(async ({ runs }, extra) => {
  const onProgress = progress(extra);
  const group = new AbortController();
  // 1件の受付失敗で他の実行結果を失わないよう、全件の結果またはエラーを順に返す。
  const settled = await Promise.allSettled(runs.map(async r => agentResult(
    await agents.run(r, { group, signal: extra?.signal, detachAfterMs: hostLimitMs(), ...(r.notify_progress && { onProgress }) }), r,
  )));
  return reply({ results: settled.map(s => s.status === "fulfilled" ? fitOutput(s.value, { maxBytes: outputBudget(runs.length) }) : { status: "rejected", error: s.reason?.message || String(s.reason) }) });
}));

server.registerTool("start_agent", {
  description: "子をバックグラウンド実行しjobId/conversationIdを即返す。通常の委譲に推奨。provider/model/effortはlist_modelsの許可済み（allowed=true）から選ぶ。完了待ちはwait_agents、最終結果はget_agent（途中イベントは明示要求時のみ）。full-accessは会話ごとの子プロセスで継続（mode=native）",
  inputSchema: agentRequest,
}, safe(async args => reply(agents.start(args))));

server.registerTool("send_agent_message", {
  description: "完了した会話へ追加入力して新しいジョブを開始する。native会話は新しい入力だけを同じ子へ送る（過去入力を再送しない）。provider/cwd/権限は会話に固定で、省略すれば会話のものを使う。モデル・Effortは毎回明示し再検証する。同時ターンは不可（実行中の子への追加指示はsteer_agent）。persistの会話は子が落ちた後やサーバー再起動後も再開する",
  inputSchema: runRequest.extend({ conversation_id: z.string().uuid(), label: conversationShape.label,
    provider: runShape.provider.optional().describe("省略時は会話のもの（変更不可）") }),
}, safe(async args => reply(agents.start(agents.continueRequest(args)))));

server.registerTool("answer_agent", {
  description: "子の質問（inputRequest）に回答し、同じジョブを続ける。回答は質問順に1件ずつ。辞退はdecline:true。権限や操作の承認には使えない。秘密を送らず、依頼の範囲を超える判断は利用者に確認する。",
  inputSchema: z.object({
    job_id: z.string().uuid(), request_id: z.string().uuid().describe("現在の質問のrequestId。回答は1回だけ"),
    answers: z.array(z.union([z.string().min(1).max(4000), z.array(z.string().min(1).max(4000)).min(1).max(20)])).min(1).max(8)
      .optional().describe("各質問に選択肢のラベルか自由記述。複数選択はその質問の位置にラベルの配列を指定する"),
    decline: z.boolean().optional().describe("trueならanswersを省略して質問を辞退する。ジョブの中止はcancel_agent"),
  }).strict(),
}, safe(async ({ job_id, request_id, ...options }) => reply(agents.answer(job_id, request_id, options))));

server.registerTool("steer_agent", {
  description: "実行中の子へ、中断せずに追加の指示を渡す（方針の修正・情報の追加）。結果は同じjobIdにまとまる。Codex/Claudeのfull-access会話だけ対応。終わったジョブにはsend_agent_messageを使う",
  inputSchema: { job_id: z.string().uuid(), message: z.string().min(1).max(400000) },
}, safe(async ({ job_id, message }) => reply(await agents.steer(job_id, message))));

server.registerTool("fork_conversation", {
  description: "完了した会話をその時点で分岐し、新しいconversationIdを返す（生成はしない）。同じ前提から別の案を試す・並列に進める場合に使い、共通の履歴を再送しない。native会話はpersist:trueの会話だけ分岐できる",
  inputSchema: { conversation_id: z.string().uuid(), label: conversationShape.label,
    persist: z.boolean().optional().describe("分岐先も保存するか。native会話の既定はtrue") },
}, safe(async ({ conversation_id, ...options }) => reply(agents.fork(conversation_id, options))));

server.registerTool("list_agent_commands", {
  description: "会話で実行できるハーネスのコマンド一覧（Codexは圧縮・レビュー・シェル・スキル等、Claudeはスラッシュコマンドとスキル）を返す",
  inputSchema: { conversation_id: z.string().uuid() },
}, safe(async ({ conversation_id }) => reply(await agents.listCommands(conversation_id))));

server.registerTool("run_agent_command", {
  description: "子のハーネスのコマンドを実行する（例: 長い会話の圧縮はcompact、CodexのレビューはreviewやClaudeのcode-review、文脈量の確認はClaudeのcontext・Codexのstatus）。設定は会話のものを使う。許可リスト・権限・認証を変えるコマンドは拒否する。通常の依頼はstart_agent/send_agent_messageを使う",
  inputSchema: commandRequest,
}, safe(async ({ background, ...input }, extra) => {
  const { req, command } = agents.commandRequest(input);
  if (background) return reply(agents.start(req, { command }));
  return reply(fitOutput(agentResult(await agents.run(req, { command, signal: extra?.signal, detachAfterMs: hostLimitMs(), ...(input.notify_progress && { onProgress: progress(extra) }) }), input), { maxBytes: outputBudget() }));
}));

server.registerTool("wait_agents", {
  description: "指定ジョブ（省略時は任意）の完了または質問を待つ。inputRequestsがあればanswer_agentで回答し、同じジョブを再び待つ。timeout_msは最小値未満を最小値へ補正し、最大値超過は拒否する。期限到達時はtimedOut=trueとjobs[].activityを返す。job_ids省略時に実行中のバックグラウンドジョブも未読通知も無ければidle=trueで戻る。まとめて待つ場合はwait_for:all、結果も受け取る場合はinclude_results:true",
  inputSchema: {
    job_ids: z.array(z.string().uuid()).max(20).optional(),
    timeout_ms: z.number().int().positive().optional(),
    wait_for: z.enum(["any", "all"]).optional().describe("any=どれか1件が終わったら戻る（既定）。all=全て終わるまで待つ。どちらも回答待ちの質問が届くとinputRequestsを返す"),
    include_results: z.boolean().optional().describe("終わったジョブの最終結果もresultsで返す（get_agentの呼出しを省ける）。既定false"),
  },
}, safe(async ({ include_results, ...args }, extra) => {
  const waited = await agents.waitAny(args, { signal: extra?.signal, hostLimitMs: hostLimitMs() });
  // 終了通知は1回だけ届くため、結果も同じ待機で1回だけ返す（繰り返し待っても、受け取り済みの本文を重ねて返さない）。
  const results = include_results && waited.completed.filter(({ jobId }) => agents.jobs.has(jobId)).map(({ jobId }, _i, all) => fitOutput(agentResult(agents.get(jobId).result), { maxBytes: outputBudget(all.length) }));
  return reply({ ...waited, ...(results && { results }) });
}));

server.registerTool("get_agent", {
  description: "開始した子の状態と最終結果を取得する。実行中は今していること（activity: 使っている道具・途中の本文・最後に動いてからの秒数・APIの再試行）も返す。途中イベントはinclude_events、使用量等はinclude_detailsを明示した場合だけ返す。長い本文は区切って返し、続きはoutput_offsetで読む（どのジョブの結果でも同じ）。本文は開始したサーバーのメモリに保持",
  inputSchema: { job_id: z.string().uuid(), after_event: z.number().int().nonnegative().optional(),
    include_events: z.boolean().optional().describe("進捗イベントとlastSequenceを返す。既定false"),
    include_details: z.boolean().optional().describe("使用量・実行メタデータを返す。既定false"),
    output_offset: z.number().int().nonnegative().optional().describe("長い本文の続きを読む位置（前回のoutputRange.nextOffset）") },
}, safe(async ({ job_id, after_event, output_offset, ...options }) => {
  if (after_event !== undefined && !options.include_events) throw new Error("after_eventにはinclude_events:trueが必要です");
  const state = agentState(agents.get(job_id, after_event), options);
  if (state.result) state.result = fitOutput(state.result, { maxBytes: outputBudget(), offset: output_offset });
  return reply(state);
}));

server.registerTool("list_agents", {
  description: "このMCPサーバーが所有するジョブと会話ID・状態を返す（依頼・応答本文は含まない）。会話ごとの累計トークン（キャッシュの割合cacheHitRateを含む）・文脈量・最後に使ってからの秒数と、再開できる保存済みの会話（savedConversations）も返す",
  inputSchema: {},
}, safe(async () => reply({ agents: agents.list(), conversations: agents.conversations(), savedConversations: agents.savedConversations(), control: agents.status() })));

server.registerTool("cancel_agent", {
  description: "実行・待機中の子へ取消を要求する。取消要求だけで枠を返さず、終了後にget_agentで確定を確認する",
  inputSchema: { job_id: z.string().uuid() },
}, safe(async ({ job_id }) => reply(agents.cancel(job_id))));

server.registerTool("close_conversation", {
  description: "完了した会話を閉じる。native会話は子プロセスの終了を待って常駐枠を返し、履歴とジョブ結果を破棄する。persistの会話は保存したまま閉じ、後から再開できる。実行中は取消と終了確認が先に必要",
  inputSchema: { conversation_id: z.string().uuid(),
    delete_saved: z.boolean().optional().describe("persistの会話の保存情報と、実行先CLIの会話記録も削除する。元に戻せない") },
}, safe(async ({ conversation_id, delete_saved }) => reply(await agents.close(conversation_id, { deleteSaved: !!delete_saved }))));

// 隔離実行はWindows MXC、またはconfigでDockerを明示した場合だけ公開する。
if (features.isolatedCode) server.registerTool("sandbox_status", {
  description: "ネットワーク・ホストファイル・認証情報を渡さないJavaScript隔離実行環境の準備状態を確認する",
  inputSchema: {},
}, safe(async () => reply(await sandbox.available())));

if (features.isolatedCode) server.registerTool("run_isolated_code", {
  description: "非信頼JavaScriptを使い捨て隔離環境で実行する。Windows既定はMXC、明示設定したDockerも対応。CLI自体の隔離ではない。未準備なら拒否し自動切替しない",
  inputSchema: {
    code: z.string().min(1).max(100000),
    timeout_ms: z.number().int().positive().max(60000).optional(),
  },
}, safe(async (args, extra) => reply(await sandbox.run(args, { signal: extra?.signal, onProgress: progress(extra) }))));

server.registerTool("get_run", {
  description: "実行IDの記録（開始・終了）を返す",
  inputSchema: { run_id: z.string() },
}, safe(async ({ run_id }) => reply(log.read().filter((r) => r.runId === run_id))));

server.registerTool("usage_summary", {
  description: "プロバイダー/モデル別の実行回数・成否・所要時間・トークン等の使用量と、共通化したトークン数・キャッシュの割合（tokens）を集計する",
  inputSchema: { since: z.string().refine(s => !Number.isNaN(Date.parse(s)), "ISO日時で指定してください").optional().describe("ISO日時"), provider: z.string().optional() },
}, safe(async (a) => reply({ summary: log.summary(a), active: [...runner.active.values()] })));

server.registerTool("get_policy", {
  description: "現在の実行ポリシー（再帰上限・権限・タイムアウト・未指定時の挙動など）と呼び出し連鎖の状態を返す",
  inputSchema: {},
}, safe(async () => reply({ version: VERSION, release: "ソースクローン", root: ROOT, policy: cfg.policy, fixedControl: CONTROL, platform: features, configFile: cfg.configFile,
  session: { id: runner.sessionId, accepted: runner.accepted, occupied: runner.occupied },
  shared: runner.coordinator.status(),
  childControl: agents.status(),
  inherited: runner.inherited })));

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  // 停止処理が応答しない場合もサーバー自体は終了する。残った子プロセスはproc.mjsのexit処理で強制終了する。
  setTimeout(() => process.exit(), 30000).unref();
  void Promise.allSettled([agents.shutdown(), sandbox.shutdown()])
    .finally(() => { try { runner.coordinator.close(); } catch { /* 終了時 */ } process.exit(); });
};
// 想定外の例外で子プロセスを残したまま落ちない。stdoutはMCP通信専用のため、診断はstderrへ出す。
const diagnose = (kind, error) => {
  try { process.stderr.write(`[multi-agent-mcp] ${kind}: ${error?.stack || error}\n`); } catch { /* stderrも閉じている */ }
};
process.on("unhandledRejection", reason => diagnose("unhandledRejection", reason));
process.on("uncaughtException", error => {
  diagnose("uncaughtException", error);
  process.exitCode = 1;
  shutdown();
});
// ホストが先に終了してstdoutへ書けなくなった場合（EPIPE等）も停止処理へ進む。
process.stdout.on("error", () => shutdown());
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGHUP", shutdown);
server.server.onclose = shutdown;
// ホストが終了してstdinが閉じた場合も子プロセスを残さず終了する（SDKのstdio transportはstdin終了を検知しない）。
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
await server.connect(new StdioServerTransport());
