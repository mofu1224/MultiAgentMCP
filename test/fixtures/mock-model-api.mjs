// 実物のCLIをモデル通信なしで動かすための、Anthropic Messages / OpenAI Responses の最小の模擬API（127.0.0.1だけで待ち受ける）。
// 応答は、受け取った会話に含まれる目印（M1・M2…）の一覧。履歴が引き継がれたかを目印で確かめられる。
// 目印の直後に HANG があれば応答を止め、SLOW なら少し遅らせる。キャッシュは2回目以降の入力が当たった形で報告する。
import http from "node:http";
import zlib from "node:zlib";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const textOf = message => typeof message?.content === "string" ? message.content
  : (message?.content || []).map(c => c.text || (typeof c.content === "string" ? c.content : "")).join("\n");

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
    // CLIは依頼の後にも環境情報のメッセージを足すため、直近の応答より後ろ全体を今回の依頼とみなす。
    const latest = messages.slice(messages.findLastIndex(m => m.role === "assistant") + 1).map(textOf).join("\n");
    const marks = [...new Set(messages.map(textOf).join("\n").match(/\bM\d+\b/g) || [])];
    const text = `MARKS:${marks.join(",")}`;
    // 取り消した依頼も履歴に残る（次の依頼と1つのメッセージにまとまることもある）ため、停止・遅延は最後の目印の直後の指定だけで判断する。
    const mode = messages.map(textOf).join("\n").match(/\bM\d+\b(?: (?:HANG|SLOW)\b)?/g)?.at(-1).split(" ")[1];
    const pause = async () => {
      if (mode === "HANG") await new Promise(resolve => res.on("close", resolve));
      else if (mode === "SLOW") await delay(1500);
    };
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    if (url === "/v1/messages/count_tokens") return json({ input_tokens: 100 });
    if (url === "/v1/messages") {
      requests.push({ api: "anthropic", model: body.model, effort: body.output_config?.effort ?? null, latest });
      const usage = { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 1000 * (users.length - 1), output_tokens: 5 };
      const base = { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, stop_sequence: null };
      if (!body.stream) return json({ ...base, content: [{ type: "text", text }], stop_reason: "end_turn", usage });
      res.writeHead(200, { "content-type": "text/event-stream" });
      event("message_start", { message: { ...base, content: [], stop_reason: null, usage } });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      await pause();
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      event("message_stop", {});
      return res.end();
    }
    if (url === "/v1/responses") {
      requests.push({ api: "openai", model: body.model, effort: body.reasoning?.effort ?? null, latest });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const id = `resp_${requests.length}`, itemId = `msg_${requests.length}`;
      const item = { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      event("response.created", { response: { id } });
      await pause();
      event("response.output_item.added", { output_index: 0, item: { ...item, content: [], status: "in_progress" } });
      event("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: text });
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
