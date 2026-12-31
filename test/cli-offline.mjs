// 実物のCodex / Claude Code CLIを、手元の模擬APIにつないで行う通し試験。ログイン・利用枠・外部通信を使わない。
// 使い方: node test/cli-offline.mjs [codex|claude ...]（省略時は導入済みのもの）
// ホーム・設定・認証は一時フォルダと偽のキーに置き換えるため、利用者の設定・会話記録には触れない。
// 確認できるのはCLIの操作と本MCPの組合せまで。実モデルの応答・実際のキャッシュの効きは確認できない。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveCommand, runProcess } from "../src/proc.mjs";
import { startMockApi } from "./fixtures/mock-model-api.mjs";

const wanted = process.argv.slice(2);
const providers = (wanted.length ? wanted : ["codex", "claude"]).filter(name => {
  if (!["codex", "claude"].includes(name)) throw new Error(`未対応: ${name}`);
  if (resolveCommand(name)) return true;
  if (wanted.length) throw new Error(`${name} が PATH にありません`);
  console.log(`- ${name}: 未導入のため省略`);
  return false;
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const value = await fn(); if (value) return value; if (Date.now() > end) throw new Error(`${label}を満たしません`); await wait(50); }
}
const step = text => console.log(`  ok ${text}`);

async function check(provider, api) {
  // Codexは一時フォルダ（/tmp）をCODEX_HOMEとして警告するため、ホーム直下の一時フォルダを使う。
  const dir = mkdtempSync(path.join(homedir(), ".mamcp-offline-"));
  const home = path.join(dir, "home"), cwd = path.join(dir, "work"), config = path.join(dir, "config.json"), allow = path.join(dir, "allow.json");
  const codexHome = path.join(home, ".codex"), claudeHome = path.join(home, ".claude");
  for (const d of [cwd, codexHome, claudeHome]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(codexHome, "config.toml"), `model_provider = "mock"\n[model_providers.mock]\nname = "mock"\nbase_url = "${api.url}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE|OPENAI|CODEX|MAMCP|AWS|GOOGLE)/i.test(k)));
  Object.assign(env, { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome,
    ANTHROPIC_API_KEY: "offline-test", ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", IS_SANDBOX: "1",
    MAMCP_CONFIG: config, MAMCP_ALLOWLIST: allow, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
  writeFileSync(config, JSON.stringify({ providers: Object.fromEntries(["codex", "claude", "agy"].filter(p => p !== provider).map(p => [p, { enabled: false }])),
    dataDir: path.join(dir, "data"), policy: { allowedCwdRoots: [cwd] } }));
  const connect = async () => {
    const client = new Client({ name: "cli-offline", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve(import.meta.dirname, "../src/server.mjs")], env, cwd });
    await client.connect(transport);
    return { client, pid: transport.pid, call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
      return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
    } };
  };
  let mcp;
  try {
    const version = (await runProcess({ command: provider, args: ["--version"], env, timeoutMs: 20000 })).stdout.trim();
    console.log(`${provider}（${version}）`);
    writeFileSync(allow, JSON.stringify({ providers: {} }));
    mcp = await connect();
    const listed = (await mcp.call("list_models", { provider, include_disallowed: true }))[provider];
    assert.ok(listed.models.length, listed.error || "モデル一覧が空");
    const model = listed.models.find(m => m.efforts?.includes("low") && m.efforts.includes("high"));
    const other = listed.models.find(m => m.id !== model.id && m.efforts?.includes("low"));
    writeFileSync(allow, JSON.stringify({ providers: { [provider]: { models: Object.fromEntries([model, other].filter(Boolean).map(m => [m.id, { efforts: "*" }])) } } }));
    const base = { provider, model: model.id, effort: "low", cwd };
    const asked = await mcp.call("run_agent", { ...base, task: "M42 ASK", interactive: true, timeout_ms: 20000 });
    assert.equal(asked.inputRequest?.questions[0].question, "Which format?", JSON.stringify(asked));
    const answer = await mcp.call("answer_agent", { job_id: asked.jobId, request_id: asked.inputRequest.requestId, answers: ["CSV"] });
    assert.equal(answer.answered, true, JSON.stringify(answer));
    const done = await mcp.call("wait_agents", { job_ids: [asked.jobId], include_results: true, timeout_ms: 20000 });
    assert.equal(done.results[0]?.status, "succeeded", JSON.stringify(done));
    assert.match(api.requests.at(-1).latest, /CSV/, "CLIが親の回答を同じターンへ反映する");
    step("子の質問を親が受け取り、回答後に同じジョブで完了");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    writeFileSync(path.join(cwd, "pixel.png"), Buffer.from(png, "base64"));
    const pic = await mcp.call("send_agent_message", { ...base, conversation_id: asked.conversationId, task: "M43", images: ["pixel.png"] });
    const sent = await mcp.call("wait_agents", { job_ids: [pic.jobId], include_results: true, timeout_ms: 20000 });
    assert.equal(sent.results[0]?.status, "succeeded", JSON.stringify(sent));
    assert.deepEqual(api.requests.at(-1).images, [png]);
    await mcp.call("close_conversation", { conversation_id: asked.conversationId });
    step("継続時に画像を添付し、モデルAPIまで届くことを確認");
    const run = async (task, extra = {}) => {
      const r = await mcp.call("run_agent", { ...base, task, include_details: true, ...extra });
      assert.equal(r.status, "succeeded", `${task}: ${r.error}`);
      return r;
    };
    const marks = r => r.output.match(/MARKS:([M\d,]*)/g).at(-1).slice(6);

    const first = await run("M1", { persist: true, label: "offline" });
    const id = first.conversationId, conversation = { conversation_id: id };
    const second = await run("M2", conversation);
    assert.equal(marks(second), "M1,M2");
    assert.ok(second.tokens.cacheHitRate > 0);
    assert.ok(second.tokens.inputTokens < 2 * first.tokens.inputTokens + 5000, "使用量は累計ではなくこのターンの分");
    step(`継続と使用量（キャッシュの割合 ${second.tokens.cacheHitRate}）`);

    const slow = await mcp.call("start_agent", { ...base, ...conversation, task: "M3 SLOW" });
    await until(() => api.requests.at(-1)?.latest.includes("M3"), "M3の生成開始");
    assert.equal((await mcp.call("steer_agent", { job_id: slow.jobId, message: "M4" })).steered, true);
    await mcp.call("wait_agents", { job_ids: [slow.jobId], timeout_ms: 20000 });
    const steered = (await mcp.call("get_agent", { job_id: slow.jobId })).result;
    assert.equal(marks(steered), "M1,M2,M3,M4", steered.error);
    step("実行中の途中指示");

    const hang = await mcp.call("start_agent", { ...base, ...conversation, task: "M5 HANG" });
    await until(() => api.requests.at(-1)?.latest.includes("HANG"), "HANGの生成開始");
    await mcp.call("cancel_agent", { job_id: hang.jobId });
    await mcp.call("wait_agents", { job_ids: [hang.jobId], timeout_ms: 20000 });
    assert.equal((await mcp.call("get_agent", { job_id: hang.jobId })).status, "cancelled");
    assert.match(marks(await run("M6", conversation)), /M1,M2,M3,M4,.*M6/);
    step("取消した後の継続");

    await run("M7", { ...conversation, effort: "high" });
    assert.equal(api.requests.at(-1).effort, "high");
    if (other) { await run("M8", { ...conversation, model: other.id }); assert.equal(api.requests.at(-1).model.replace(/\[.*/, ""), other.id.replace(/\[.*/, "")); }
    await run("M9", conversation);
    assert.equal(api.requests.at(-1).effort, "low");
    step(`会話中のEffort${other ? "・モデル" : ""}変更`);

    // サーバーの強制終了 → 作り直したサーバーから再開
    process.kill(mcp.pid, "SIGKILL");
    await mcp.client.close().catch(() => {});
    mcp = await connect();
    await until(async () => (await mcp.call("list_agents")).savedConversations[0]?.resumable, "保存した会話の引き継ぎ");
    const resumed = await run("M10", conversation);
    assert.equal(resumed.resumed, true);
    assert.match(marks(resumed), /^M1,M2,M3,M4,.*M9,M10$/);
    step("サーバー強制終了後の再開");

    // 分岐: 元の会話が先に進んでも、分岐した時点の履歴から始まる
    const fork = await mcp.call("fork_conversation", { conversation_id: id });
    assert.match(marks(await run("M11", conversation)), /M10,M11$/);
    assert.match(marks(await run("M12", { conversation_id: fork.conversationId })), /M10,M12$/);
    assert.match(marks(await run("M13", { conversation_id: fork.conversationId })), /M12,M13$/);
    step("分岐と、元の会話からの独立");

    const command = async (name, args) => {
      const r = await mcp.call("run_agent_command", { ...conversation, command: name, ...(args && { args }) });
      assert.equal(r.status, "succeeded", `${name}: ${r.error}`);
      return r;
    };
    const names = (await mcp.call("list_agent_commands", conversation)).commands.map(c => c.name);
    assert.ok(names.includes("compact") && !names.includes("model"));
    assert.match((await command("compact")).output, /圧縮しました/);
    assert.match(marks(await run("M14", conversation)), /M14$/);
    if (provider === "codex") {
      assert.match((await command("shell", "echo offline-shell")).output, /offline-shell/);
      assert.match((await mcp.call("run_agent_command", { ...conversation, command: "shell", args: "exit 3" })).error, /終了コード3/);
      assert.ok(JSON.parse((await command("skills")).output).length >= 0);
      assert.equal(JSON.parse((await command("status")).output).status, "idle");
      assert.match((await command("review", "M15 を確認")).output, /MARKS:/);
      const afterReview = await mcp.call("fork_conversation", { conversation_id: id });
      assert.match(marks(await run("M16", { conversation_id: afterReview.conversationId })), /M16$/);
    } else {
      assert.match((await command("context")).output, /Context/i);
      assert.match((await mcp.call("run_agent_command", { ...conversation, command: "model", args: "x" })).error, /実行できません/);
      assert.equal((await command("clear")).status, "succeeded");
      assert.equal(marks(await run("M15", conversation)), "M15");
    }
    step(`ハーネスのコマンド（一覧${names.length}件）`);

    // 最初のターンの途中でサーバーごと落ちた会話も、前の子が終わるのを待って続けられる
    const cut = await mcp.call("start_agent", { ...base, task: "M22 TOOL", persist: true });
    await until(async () => (await mcp.call("get_agent", { job_id: cut.jobId })).activity?.running, "最初のターンの実行");
    if (provider === "claude") {
      // Claudeはツール開始を通知した後に最初の入力をディスクへ書き出すことがある。
      // 未保存の入力は復元できない。保存後、まだ最初のターンの途中であることも確かめる。
      const projects = path.join(claudeHome, "projects");
      await until(() => readdirSync(projects, { recursive: true }).some(f =>
        f.endsWith(".jsonl") && readFileSync(path.join(projects, f), "utf8").includes("M22 TOOL")), "Claudeの最初の入力の保存");
      assert.ok((await mcp.call("get_agent", { job_id: cut.jobId })).activity?.running?.length, "保存した時点でツールが実行中");
    }
    process.kill(mcp.pid, "SIGKILL");
    await mcp.client.close().catch(() => {});
    mcp = await connect();
    const lost = async () => (await mcp.call("list_agents")).savedConversations.find(c => c.conversationId === cut.conversationId);
    await until(async () => (await lost())?.interruptedTurn?.childStillRunning === false, "前の子の終了");
    assert.match(marks(await run("M23", { conversation_id: cut.conversationId })), /M22,M23$/);
    step("最初のターンの途中で落ちた会話の再開");

    const working = await mcp.call("start_agent", { ...base, task: "M21 TOOL" });
    const activity = await until(async () => { const a = (await mcp.call("get_agent", { job_id: working.jobId })).activity; return a?.running && a; }, "道具の実行中の表示");
    assert.match(activity.running[0].detail, /^sleep 1; echo TOOL_DONE$/);
    await mcp.call("wait_agents", { job_ids: [working.jobId], timeout_ms: 20000 });
    assert.match(marks((await mcp.call("get_agent", { job_id: working.jobId })).result), /M21/);
    await mcp.call("close_conversation", { conversation_id: working.conversationId });
    step("実行中の様子（使っている道具）");

    const edited = await run(`M27 EDIT ${path.join(cwd, "edited.txt")}`);
    assert.equal(readFileSync(path.join(cwd, "edited.txt"), "utf8"), "EDITED\n");
    assert.deepEqual(edited.changedFiles, ["edited.txt"]);
    await mcp.call("close_conversation", { conversation_id: edited.conversationId });
    step("子が変更したファイル");

    if (provider === "claude") { // 背景で始めた作業の完了後に、子が自発的に返す報告を受け取る
      const started = await run("M24 BG");
      assert.equal(started.backgroundTasks?.length, 1);
      const later = await mcp.call("wait_agents", { timeout_ms: 20000, include_results: true });
      assert.match(later.results.at(-1).followUps[0].output, /MARKS:M24/);
      // 次の依頼の途中で背景の作業が終わっても、依頼の結果と取り違えない
      const overlapped = await run("M25 BG");
      assert.match(marks(await run("M26 SLOW", { conversation_id: overlapped.conversationId })), /^M25,M26$/);
      for (const c of [started, overlapped]) await mcp.call("close_conversation", { conversation_id: c.conversationId });
      step("背景の作業の完了後に届く報告");
    }

    // ログインしていない環境では、利用枠を読めない理由が返る（読めた場合の形は模擬CLIで試験する）。
    const { available, reason } = (await mcp.call("get_usage_limits", { provider })).limits[provider];
    assert.equal(available, false);
    assert.match(reason, provider === "codex" ? /authentication required/ : /契約の利用枠が無い接続/);
    step("利用枠の照会（未ログインの理由）");

    // 失敗の種類。Claudeは混雑・認証の失敗を数分かけて再試行するため、すぐに返る失敗だけを確かめる。
    const expected = { FAIL_CONTEXT: "context_full", FAIL_MODEL: "model_unavailable", ...(provider === "codex" && { FAIL_LIMIT: "usage_limit", FAIL_BUSY: "overloaded" }) };
    const failed = await Promise.all(Object.keys(expected).map(mode => mcp.call("run_agent", { ...base, task: `M30 ${mode}` })));
    assert.deepEqual(failed.map(r => r.errorKind), Object.values(expected), JSON.stringify(failed));
    if (provider === "codex") assert.equal(failed[2].retryAt, "2100-01-01T00:00:00.000Z");
    for (const r of failed) await mcp.call("close_conversation", { conversation_id: r.conversationId });
    step(`失敗の種類（${Object.values(expected).join("・")}）`);

    const records = () => [path.join(codexHome, "sessions"), path.join(claudeHome, "projects")].filter(existsSync)
      .flatMap(d => readdirSync(d, { recursive: true })).filter(f => /\.jsonl(\.zst)?$/.test(f)).length;
    const plain = records();
    const ephemeral = await run("M20");
    assert.equal(records(), plain, "persist未指定の会話はディスクに残らない");
    await mcp.call("close_conversation", { conversation_id: ephemeral.conversationId });
    // Codexは、分岐先が残っている分岐元を消させない。残ったものは、分岐先が消えた後にもう一度消す。
    let kept = [];
    for (let pass = 0; pass < 2; pass++) {
      const all = await mcp.call("list_agents");
      kept = [];
      for (const c of [...all.conversations.reverse(), ...all.savedConversations]) {
        const closed = await mcp.call("close_conversation", { conversation_id: c.conversationId, delete_saved: true });
        if (closed.saved) kept.push(...closed.warnings);
      }
    }
    if (kept.length) console.log(`  -- 実行先が残した記録: ${kept.join(" / ").slice(0, 300)}`);
    assert.equal((await mcp.call("list_agents")).savedConversations.length, kept.length);
    if (!kept.length) assert.equal(records(), 0, "削除後に会話記録が残らない");
    step("保存しない既定と、保存した会話の削除");
  } finally {
    await mcp?.client.close().catch(() => {});
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

const api = await startMockApi();
try { for (const provider of providers) await check(provider, api); }
finally { await api.close(); }
console.log(`完了: ${providers.join(", ") || "対象なし"}`);
