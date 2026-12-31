// 子の失敗の種類。親が文面を読み解かずに「待つ・別の実行先へ移す・圧縮する・利用者に頼む」を選べるようにする。
// 実行先が構造化して報告した値（分類名・HTTP状態）だけから決め、文面からは推測しない。分からなければ付けない。

export const FAILURE_KINDS = Object.freeze(["usage_limit", "rate_limit", "overloaded", "network", "auth", "model_unavailable",
  "context_full", "refused", "invalid_output", "child_lost"]);

/** 秒・ミリ秒・ISO文字列の時刻をISO文字列へそろえる。読めなければundefined。 */
export function isoTime(value) {
  if (value === null || value === undefined || value === "") return undefined;
  const time = new Date(typeof value === "number" ? (value < 1e11 ? value * 1000 : value) : value);
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

export function kindFromStatus(status) {
  if (typeof status !== "number") return undefined;
  if (status === 401 || status === 403) return "auth";
  if (status === 413) return "context_full";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "overloaded" : undefined;
}

/** 種類と、分かる場合は再び使えるようになる時刻。どちらも不明ならundefined。 */
const failure = (kind, retryAt) => kind && { kind, ...(isoTime(retryAt) && { retryAt: isoTime(retryAt) }) };

const CODEX = { contextWindowExceeded: "context_full", sessionBudgetExceeded: "usage_limit", usageLimitExceeded: "usage_limit",
  apiKeySpendLimitExceeded: "usage_limit", projectSpendLimitExceeded: "usage_limit", organizationSpendLimitExceeded: "usage_limit",
  gatewaySpendLimitExceeded: "usage_limit", rateLimitExceeded: "rate_limit", flexUnavailable: "overloaded", serverOverloaded: "overloaded",
  policyCapacityUnavailable: "overloaded", internalServerError: "overloaded", modelNotFound: "model_unavailable", unauthorized: "auth",
  cyberPolicy: "refused", bioPolicy: "refused", misalignmentPolicyViolation: "refused", inferenceHookDenied: "refused", tooManyDenials: "refused" };

/** Codex app-serverの codexErrorInfo。文字列、または { 種別: { httpStatusCode } }。limitsは直近に通知された利用枠。 */
export function codexFailure(info, limits) {
  if (typeof info === "string") {
    const kind = CODEX[info];
    // 使い切った枠のうち、最後に空くものの時刻まで使えない。
    const resets = kind !== "usage_limit" ? [] : [limits?.primary, limits?.secondary].filter(w => w?.usedPercent >= 100 && w.resetsAt * 1000 > Date.now()).map(w => w.resetsAt);
    return failure(kind, resets.length ? Math.max(...resets) : undefined);
  }
  const [name, detail] = info && typeof info === "object" ? Object.entries(info)[0] || [] : [];
  if (!name) return undefined;
  return failure(kindFromStatus(detail?.httpStatusCode)
    || (/^(httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|responseTooManyFailedAttempts)$/.test(name) ? "network" : undefined));
}

const CLAUDE = { authentication_failed: "auth", oauth_org_not_allowed: "auth", account_on_hold: "auth", verification_required: "auth",
  cloud_credential_error: "auth", billing_error: "usage_limit", rate_limit: "rate_limit", overloaded: "overloaded", server_error: "overloaded",
  model_not_found: "model_unavailable" };

/** Claude Codeの応答。categoryは失敗したassistantメッセージのerror、rateLimitは直近のrate_limit_event。 */
export function claudeFailure({ category, status, terminalReason, rateLimit } = {}) {
  if (["prompt_too_long", "blocking_limit", "rapid_refill_breaker"].includes(terminalReason)) return failure("context_full");
  if (["five_hour_line_reached", "budget_exhausted"].includes(terminalReason)) return failure("usage_limit", rateLimit?.resetsAt);
  const kind = CLAUDE[category] || kindFromStatus(status);
  // 混雑（すぐ再試行できる429）と、契約の利用枠の使い切り（リセットまで待つ429）を分ける。
  // 会話が続くと通知は古くなる。もう戻った枠を理由にしない。
  if (kind === "rate_limit" && rateLimit?.status === "rejected" && !(rateLimit.resetsAt * 1000 <= Date.now())) return failure("usage_limit", rateLimit.resetsAt);
  // 接続できなかった失敗はHTTP状態を持たない。
  if (!kind && terminalReason === "api_error" && (status === null || status === undefined)) return failure("network");
  return failure(kind);
}

/** OpenAI互換API。HTTP状態と本文のerror.code/type。 */
export function httpFailure(status, body, retryAfter) {
  let error;
  try { error = JSON.parse(body)?.error; } catch { /* JSONでない本文 */ }
  const code = [error?.code, error?.type].filter(v => typeof v === "string");
  const kind = code.includes("context_length_exceeded") ? "context_full"
    : code.includes("insufficient_quota") || status === 402 ? "usage_limit"
    : code.includes("model_not_found") ? "model_unavailable" : kindFromStatus(status);
  const seconds = Number(retryAfter);
  return failure(kind, ["rate_limit", "overloaded"].includes(kind) && retryAfter
    ? Number.isFinite(seconds) ? Date.now() + seconds * 1000 : retryAfter : undefined);
}
