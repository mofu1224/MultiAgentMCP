// 契約の利用枠（5時間・7日など）の残りを、実行先によらない形へそろえる。
// 親が「余裕のある実行先へ割り振る」「使い切る前に区切る」を判断するために使う。アカウント識別子・契約額は返さない。
import { isoTime } from "./failure.mjs";

const label = minutes => !minutes ? "" : minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
const window = (name, usedPercent, resetsAt) => typeof usedPercent !== "number" ? null
  : { name, usedPercent, remainingPercent: Math.max(0, 100 - usedPercent), ...(isoTime(resetsAt) && { resetsAt: isoTime(resetsAt) }) };

/** Codex app-server account/rateLimits/read の応答。 */
export function codexLimits(response) {
  const buckets = Object.entries(response?.rateLimitsByLimitId || {});
  if (!buckets.length && response?.rateLimits) buckets.push([response.rateLimits.limitId || "codex", response.rateLimits]);
  const windows = buckets.flatMap(([id, bucket]) => [bucket?.primary, bucket?.secondary].filter(Boolean)
    .map(w => window([id === "codex" ? "" : bucket.limitName || id, label(w.windowDurationMins)].filter(Boolean).join(" ") || id, w.usedPercent, w.resetsAt)))
    .filter(Boolean);
  if (!windows.length) return { available: false, reason: "Codexが利用枠を報告しませんでした" };
  // 実行できるかは割合から推測せず、実行先が明示した場合だけ示す。
  return { available: true, ...(typeof response.ordinaryUsageAllowed === "boolean" && { usable: response.ordinaryUsageAllowed }), windows };
}

/** Claude Code get_usage の応答。APIキー等、契約の枠が無い接続では rate_limits_available が false になる。 */
export function claudeLimits(response) {
  if (!response?.rate_limits_available || !response.rate_limits)
    return { available: false, reason: "契約の利用枠が無い接続（APIキー等）か、ログインしていません" };
  const { five_hour, seven_day, seven_day_opus, seven_day_sonnet, model_scoped } = response.rate_limits;
  const windows = [["5h", five_hour], ["7d", seven_day], ["7d opus", seven_day_opus], ["7d sonnet", seven_day_sonnet],
    ...(model_scoped || []).map(m => [`7d ${m?.display_name}`, m])]
    .map(([name, w]) => w && window(name, w.utilization, w.resets_at)).filter(Boolean);
  return windows.length ? { available: true, windows } : { available: false, reason: "Claudeが利用枠を報告しませんでした" };
}
