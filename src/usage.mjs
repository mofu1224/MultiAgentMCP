// 実行先ごとに違う使用量の項目名を、比較できる共通のトークン数へそろえる。
// inputTokensはキャッシュ読取・書込を含む入力全体。報告が無い値は0にせずnullにする（「キャッシュ0」と「不明」を混同しない）。

const number = v => typeof v === "number" && Number.isFinite(v) ? v : null;

/** 使用量の生データ → { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }。入力・出力が無ければnull。 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  let input, read = null, write = null, output;
  if (number(usage.inputTokens) !== null) { // Codex app-server（inputTokensはキャッシュ分を含む）
    input = usage.inputTokens;
    read = number(usage.cachedInputTokens);
    write = number(usage.cacheWriteInputTokens);
    output = number(usage.outputTokens);
  } else if (number(usage.cache_read_input_tokens) !== null || number(usage.cache_creation_input_tokens) !== null) {
    // Claude（input_tokensはキャッシュ対象外の分だけ）
    read = number(usage.cache_read_input_tokens) ?? 0;
    write = number(usage.cache_creation_input_tokens) ?? 0;
    input = (number(usage.input_tokens) ?? 0) + read + write;
    output = number(usage.output_tokens);
  } else if (number(usage.prompt_tokens) !== null) { // OpenAI互換（Chat Completions）
    input = usage.prompt_tokens;
    read = number(usage.prompt_tokens_details?.cached_tokens);
    output = number(usage.completion_tokens);
  } else if (number(usage.input_tokens) !== null) { // codex exec / agy
    input = usage.input_tokens;
    read = number(usage.cached_input_tokens);
    output = number(usage.output_tokens);
  } else return null;
  return { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write, outputTokens: output };
}

/** 共通トークン数の加算。キャッシュ読取の報告があった入力だけを別に数え、割合の分母にする。 */
export function addTokens(sum, tokens) {
  const out = sum || { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, cacheReportedInputTokens: 0 };
  if (!tokens) return out;
  for (const key of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"]) out[key] += tokens[key] || 0;
  if (typeof tokens.cacheReadTokens === "number") out.cacheReportedInputTokens += tokens.inputTokens || 0;
  return out;
}

/** 親へ見せる形。cacheHitRateは「キャッシュの報告があった入力のうち、キャッシュから読めた割合」。報告が無ければnull。 */
export function describeTokens(sum) {
  if (!sum) return null;
  const { cacheReportedInputTokens: reported = typeof sum.cacheReadTokens === "number" ? sum.inputTokens : 0, ...tokens } = sum;
  if (!reported) return { ...tokens, cacheReadTokens: null, cacheWriteTokens: null, cacheHitRate: null };
  return { ...tokens, cacheHitRate: Math.round((tokens.cacheReadTokens / reported) * 1000) / 1000 };
}

/** 累計の使用量から、前回までの累計を引いてこのターンの分にする。累計が巻き戻った場合（履歴消去等）は新しい累計をそのまま使う。 */
export function usageDelta(total, base) {
  const delta = {};
  for (const [key, value] of Object.entries(total || {})) {
    if (number(value) === null) continue;
    const before = number(base?.[key]) ?? 0;
    delta[key] = value >= before ? value - before : value;
  }
  return delta;
}
