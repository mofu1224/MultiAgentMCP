// 実行中の子が今何をしているかの要約。親が、待つ・途中で指示を足す・取り消すを判断するために使う。
// アダプターの通知から最新の状態だけを保つ（履歴は積まない）。メモリ内だけに持ち、記録ファイルへは書かない。

const DETAIL_CHARS = 200, MESSAGE_CHARS = 400, MAX_RUNNING = 20, SHOWN_RUNNING = 5;
const clip = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const seconds = (from, now) => Math.max(0, Math.round((now - from) / 1000));

export class Activity {
  #createdAt; #startedAt = null; #touchedAt; #tools = new Map(); #toolCalls = 0; #message = ""; #plan = null; #retry = null; #clock;
  constructor(clock = Date.now) { this.#clock = clock; this.#createdAt = this.#touchedAt = clock(); }

  start() { this.#startedAt ??= this.#clock(); this.touch(); }
  touch() { this.#touchedAt = this.#clock(); }

  /**
   * アダプターの activity 通知を反映する。
   * tool: { id, name, detail } 開始 / done: ツールのid 終了 / message: 途中の本文 / plan: [{ step, status }] /
   * retry: { reason, attempt, maxAttempts, delayMs, resetsAt } 実行先がAPIへの要求を自動で再試行している
   */
  apply({ tool, done, message, plan, retry }) {
    this.touch();
    // 再試行の後に何か進んだら、再試行は終わっている。
    if (retry) this.#retry = { ...retry, at: this.#touchedAt };
    else if (tool || done || message || plan) this.#retry = null;
    if (tool) {
      this.#toolCalls++;
      // 終了の通知が欠けても増え続けないよう、古いものから捨てる。
      if (this.#tools.size >= MAX_RUNNING) this.#tools.delete(this.#tools.keys().next().value);
      this.#tools.set(tool.id, { name: String(tool.name), detail: clip(tool.detail, DETAIL_CHARS), at: this.#touchedAt });
    }
    if (done) this.#tools.delete(done);
    if (message) this.#message = clip(message, MESSAGE_CHARS);
    if (Array.isArray(plan)) this.#plan = plan;
  }

  describe() {
    const now = this.#clock();
    if (this.#startedAt === null) return { waitingSeconds: seconds(this.#createdAt, now) };
    const running = [...this.#tools.values()].slice(-SHOWN_RUNNING)
      .map(t => ({ tool: t.name, ...(t.detail && { detail: t.detail }), seconds: seconds(t.at, now) }));
    const { reason, attempt, maxAttempts, delayMs, resetsAt, at } = this.#retry || {};
    const completed = this.#plan?.filter(p => p.status === "completed").length;
    const doing = this.#plan?.find(p => p.status === "inProgress")?.step;
    return { elapsedSeconds: seconds(this.#startedAt, now), quietSeconds: seconds(this.#touchedAt, now), toolCalls: this.#toolCalls,
      ...(running.length && { running }), ...(this.#message && { lastMessage: this.#message }),
      ...(this.#plan?.length && { plan: `${completed}/${this.#plan.length}${doing ? `: ${clip(doing, DETAIL_CHARS)}` : ""}` }),
      ...(this.#retry && { retrying: { ...(reason && { reason }), ...(attempt && { attempt }), ...(maxAttempts && { maxAttempts }),
        ...(Number.isFinite(delayMs) && { nextAttemptInSeconds: Math.max(0, Math.round((at + delayMs - now) / 1000)) }), ...(resetsAt && { resetsAt }) } }) };
  }
}
