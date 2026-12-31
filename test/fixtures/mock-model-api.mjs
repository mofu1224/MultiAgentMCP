// 実物のCLIをモデル通信なしで動かすための、Anthropic Messages / OpenAI Responses の最小の模擬API（127.0.0.1だけで待ち受ける）。
// 応答は、受け取った会話に含まれる目印（M1・M2…）の一覧。履歴が引き継がれたかを目印で確かめられる。
// 目印の直後に HANG があれば応答を止め、SLOW なら少し遅らせ、TOOL ならシェルを1回使わせ、BG なら背景で1回使わせ、EDIT <パス> ならそのファイルを編集用の道具で作らせ、FAIL_* なら実際のAPIと同じ形の失敗を返す。キャッシュは2回目以降の入力が当たった形で報告する。
import http from "node:http";
import zlib from "node:zlib";

// 実際のAPIが返す失敗の形（状態コード・種別・文面）。CLIがどう分類して伝えるかを確かめるために使う。
const FAILURES = {
  anthropic: { FAIL_AUTH: [401, "authentication_error", "invalid x-api-key"], FAIL_LIMIT: [429, "rate_limit_error", "This request would exceed your account's rate limit."],
    FAIL_BUSY: [529, "overloaded_error", "Overloaded"], FAIL_CONTEXT: [400, "invalid_request_error", "prompt is too long: 250000 tokens > 200000 maximum"],
    FAIL_MODEL: [404, "not_found_error", "model: unknown-model"] },
  openai: { FAIL_AUTH: [401, "invalid_request_error", "Incorrect API key provided", { code: "invalid_api_key" }],
    FAIL_LIMIT: [429, "usage_limit_reached", "The usage limit has been reached", { plan_type: "pro", resets_at: 4102444800 }],
    FAIL_BUSY: [503, "server_error", "Our servers are currently overloaded", { code: "server_is_overloaded" }],
    FAIL_CONTEXT: [400, "invalid_request_error", "Your input exceeds the context window of this model.", { code: "context_length_exceeded" }],
    FAIL_MODEL: [404, "invalid_request_error", "The model does not exist", { code: "model_not_found" }] },
};

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const textOf = message => typeof message?.content === "string" ? message.content : typeof message?.output === "string" ? message.output
  : (message?.content || message?.output || []).map(c => c.text || (typeof c.content === "string" ? c.content : textOf(c))).join("\n");
// 目印TOOLで子に使わせるシェルのコマンド。少し待つので、実行中の様子（activity）を外から見られる。
const TOOL_COMMAND = "sleep 1; echo TOOL_DONE";

export async function startMockApi() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let raw = Buffer.concat(chunks);
    const encoding = req.headers["content-encoding"];
    if (encoding === "gzip") raw = zlib.gunzipSync(raw);
    if (encoding === "zstd") raw = zlib.zstdDecompressSync(raw);
    let body = {};
    try { body = JSON.parse(raw.toString()); } catch { /* 本文なし */ }
    const json = value => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
    const url = req.url.split("?")[0];
    const messages = body.messages || body.input || [];
    const users = messages.filter(m => m.role === "user");
    const images = users.flatMap(m => Array.isArray(m.content) ? m.content.flatMap(c =>
      c.type === "image" ? [c.source?.data] : c.type === "input_image" ? [c.image_url?.split(",")[1]] : []) : []);
    // CLIは依頼の後にも環境情報のメッセージを足すため、直近の応答より後ろ全体を今回の依頼とみなす。
    const latest = messages.slice(messages.findLastIndex(m => m.role === "assistant") + 1).map(textOf).join("\n");
    const marks = [...new Set(messages.map(textOf).join("\n").match(/\bM\d+\b/g) || [])];
    const text = `MARKS:${marks.join(",")}`;
    // 取り消した依頼も履歴に残る（次の依頼と1つのメッセージにまとまることもある）ため、停止・遅延は最後の目印の直後の指定だけで判断する。
    const mode = messages.map(textOf).join("\n").match(/\bM\d+\b(?: (?:HANG|SLOW|TOOL|BG|EDIT|ASK|FAIL_[A-Z]+)\b)?/g)?.at(-1).split(" ")[1];
    const ask = mode === "ASK" && !messages.some(m => m.type === "function_call_output" || m.type === "custom_tool_call_output" ||
      (Array.isArray(m.content) && m.content.some(c => c.type === "tool_result")));
    const question = { header: "Format", question: "Which format?", options: [
      { label: "CSV", description: "Table" }, { label: "JSON", description: "Object" }] };
    const reject = api => {
      const [status, type, message, extra] = FAILURES[api][mode];
      requests.push({ api, model: body.model, latest, failed: mode });
      res.statusCode = status;
      if (api === "openai" && mode === "FAIL_LIMIT") for (const [k, v] of Object.entries({ "used-percent": 100, "window-minutes": 300, "reset-at": 4102444800 })) res.setHeader(`x-codex-primary-${k}`, v);
      return json({ type: "error", error: { type, message, ...extra } });
    };
    const useTool = mode === "TOOL" && !/TOOL_DONE/.test(latest);
    const everything = messages.map(textOf).join("\n");
    const editing = mode === "EDIT" && !/EDIT_DONE|created successfully|Success\. Updated/i.test(everything) && everything.match(/EDIT (\S+)/)?.[1];
    const background = mode === "BG" && !/running in background/i.test(messages.map(textOf).join("\n"));
    const pause = async () => {
      if (mode === "HANG") await new Promise(resolve => res.on("close", resolve));
      else if (mode === "SLOW") await delay(1500);
    };
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    if (url === "/v1/messages/count_tokens") return json({ input_tokens: 100 });
    if (url === "/v1/messages") {
      if (mode?.startsWith("FAIL_")) return reject("anthropic");
      requests.push({ api: "anthropic", model: body.model, effort: body.output_config?.effort ?? null, latest, images });
      const usage = { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000 * (users.length - 1), output_tokens: 5 };
      const base = { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, stop_sequence: null };
      if (!body.stream) return json({ ...base, content: [{ type: "text", text }], stop_reason: "end_turn", usage });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const toolCall = (name, input) => {
        event("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_${requests.length}`, name, input: {} } });
        event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
        event("content_block_stop", { index: 0 });
        event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } });
        event("message_stop", {});
      };
      event("message_start", { message: { ...base, content: [], stop_reason: null, usage } });
      if (ask) {
        toolCall("AskUserQuestion", { questions: [{ ...question, multiSelect: false }] });
        return res.end();
      }
      if (editing && body.tools?.some(t => t.name === "Write")) {
        toolCall("Write", { file_path: editing, content: "EDITED\n" });
        return res.end();
      }
      if ((useTool || background) && body.tools?.some(t => t.name === "Bash")) {
        toolCall("Bash", { command: TOOL_COMMAND, description: "wait", ...(background && { run_in_background: true }) });
        return res.end();
      }
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      await pause();
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      event("message_stop", {});
      return res.end();
    }
    if (url === "/v1/responses") {
      if (mode?.startsWith("FAIL_")) return reject("openai");
      requests.push({ api: "openai", model: body.model, effort: body.reasoning?.effort ?? null, latest, images });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = `resp_${requests.length}`, itemId = `msg_${requests.length}`;
      // 新しいモデルは、道具を名前空間つきのJavaScript実行（exec）1つにまとめて受け取る。
      const code = (useTool || editing) && messages.some(m => m.type === "additional_tools" && m.tools?.some(t => t.name === "functions" && t.tools?.some(n => n.name === "exec")));
      const shell = useTool && body.tools?.find(t => ["exec_command", "shell_command"].includes(t.name))?.name;
      const item = code ? { type: "custom_tool_call", id: itemId, call_id: `call_${requests.length}`, name: "exec", namespace: "functions", status: "completed",
        input: editing ? `await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Add File: ${editing}\n+EDITED\n*** End Patch\n`)}); text("EDIT_DONE");`
          : `const r = await tools.exec_command({ cmd: ${JSON.stringify(TOOL_COMMAND)} }); text(JSON.stringify(r));` } : shell ? { type: "function_call", id: itemId, call_id: `call_${requests.length}`, name: shell, status: "completed",
        arguments: JSON.stringify({ [shell === "exec_command" ? "cmd" : "command"]: TOOL_COMMAND }) } : { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      event("response.created", { response: { id } });
      if (ask) {
        const item = { type: "function_call", id: itemId, call_id: `call_${requests.length}`, name: "request_user_input", status: "completed",
          arguments: JSON.stringify({ questions: [{ ...question, id: "format" }] }) };
        event("response.output_item.done", { output_index: 0, item });
        event("response.completed", { response: { id, status: "completed", output: [item] } });
        return res.end();
      }
      await pause();
      if (!shell && !code) {
        event("response.output_item.added", { output_index: 0, item: { ...item, content: [], status: "in_progress" } });
        event("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: text });
      }
      event("response.output_item.done", { output_index: 0, item });
      const input = 1000 * users.length;
      event("response.completed", { response: { id, status: "completed", output: [item], usage: { input_tokens: input,
        input_tokens_details: { cached_tokens: input - 1000 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + 5 } } });
      return res.end();
    }
    res.statusCode = 404;
    json({});
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); } };
}
