// 内部の完全な結果・履歴は保持し、親へ渡す情報だけを絞る。
export function agentResult(result, { include_details = false } = {}) {
  if (include_details) return { ...result };
  const compact = {};
  if (result.inputRequest) compact.inputRequest = result.inputRequest;
  for (const key of ["runId", "jobId", "conversationId", "status", "error", "errorKind", "retryAt", "warnings", "knownModels", "supportedEfforts", "resumed", "resumable", "changedFiles", "changedFilesTotal", "backgroundTasks", "followUps", "activity", "message"])
    if (result[key] !== undefined) compact[key] = result[key];
  if (result.structured !== undefined) compact.structured = result.structured;
  if (result.structured === undefined || result.status !== "succeeded")
    // 実行先が失敗の説明を本文としても返す場合、同じ文を二重に渡さない。
    if (result.output !== undefined && !(result.status !== "succeeded" && result.output === result.error)) compact.output = result.output;
  return compact;
}

export function agentState(state, options = {}) {
  const compact = { jobId: state.jobId, conversationId: state.conversationId, status: state.status };
  if (options.include_details) {
    if (state.mode !== undefined) compact.mode = state.mode;
    if (state.agentStatus !== undefined) compact.agentStatus = state.agentStatus;
  }
  if (options.include_events) {
    compact.events = state.events;
    compact.lastSequence = state.lastSequence;
  }
  if (state.activity) compact.activity = state.activity;
  if (state.inputRequest) compact.inputRequest = state.inputRequest;
  if (state.result) compact.result = agentResult(state.result, options);
  return compact;
}

const encodedBytes = value => Buffer.byteLength(JSON.stringify(value));
/** JSONにした大きさがmaxBytes以下になる、offsetからの最長の部分の終わりの位置。サロゲートペアは分けない。 */
function endWithin(text, offset, maxBytes) {
  // 残りの文字数だけで上限を超える場合は、ページごとの全文変換を避ける。
  if (text.length - offset <= maxBytes && encodedBytes(text.slice(offset)) <= maxBytes) return text.length;
  let low = offset + 1, high = Math.min(text.length, offset + maxBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encodedBytes(text.slice(offset, middle)) <= maxBytes) low = middle; else high = middle - 1;
  }
  return low < text.length && low - 1 > offset && /[\uD800-\uDBFF]/.test(text[low - 1]) ? low - 1 : low;
}

/**
 * 長い本文を、親のホストが欠けずに受け取れる大きさへ区切る。続きの位置をoutputRangeで示し、get_agentのoutput_offsetで読める。
 * ホストに任せると、Codexは途中を捨て、Claude Codeは1行のJSONをファイルへ退避して読みにくくする。
 */
export function fitOutput(result, { maxBytes, offset = 0 }) {
  const out = { ...result };
  // 構造化出力は途中で切れないため、収まらない場合は同じ内容をJSONの文字列として区切って渡す。
  if (out.structured !== undefined && (offset || encodedBytes(out.structured) > maxBytes)) {
    out.output = JSON.stringify(out.structured);
    out.structuredAsOutput = true;
    delete out.structured;
  }
  if (out.followUps) {
    const each = Math.floor(maxBytes / 4 / out.followUps.length);
    out.followUps = out.followUps.map(f => {
      const end = endWithin(f.output, 0, each);
      return end === f.output.length ? f : { ...f, output: `${f.output.slice(0, end)}…`, totalChars: f.output.length };
    });
  }
  if (typeof out.output !== "string") return out;
  const start = Math.min(offset, out.output.length), end = endWithin(out.output, start, maxBytes), total = out.output.length;
  if (start || end < total) {
    out.output = out.output.slice(start, end);
    out.outputRange = { start, end, total, ...(end < total && { nextOffset: end }) };
  }
  return out;
}
