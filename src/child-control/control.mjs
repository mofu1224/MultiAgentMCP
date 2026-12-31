// Codex由来の子実行制御（状態遷移の唯一の所有者）。
// 移植元: openai/codex@b1573f1 codex-rs/core/src/agent/control.rs・control/{api,interrupt,completion,spawn_guard}.rs、
// tools/handlers/multi_agents_v2/wait.rs（Apache-2.0）。対応表は ./README.md。
// 置換: CodexThread/ThreadManager → 実行アダプターのセッション、親provider継承 → 親が明示したprovider/model/effort、
// 実行枠 → 既存Runner/Coordinator（共有SQLite枠。原典の即時拒否ではなく待機）。
import { randomUUID } from "node:crypto";
import { AgentRegistry } from "./registry.mjs";
import { Mailboxes } from "./mailbox.mjs";
import { StatusChannel } from "./watch.mjs";
import { AgentRuntime, RuntimeShuttingDown } from "./runtime.mjs";
import { Activity } from "./activity.mjs";
import { Questions } from "./questions.mjs";
import { AgentStatus, statusFromEvent } from "./status.mjs";
import { SessionStore } from "./session-store.mjs";
import { normalizeUsage, addTokens, describeTokens } from "../usage.mjs";
import { effectivePermission } from "../control.mjs";

const ROOT = "root"; // MCPの親（原典のroot thread）宛ての受信箱
const MAX_EVENTS = 300;
const CONTEXT_LIMIT = 400000; // control.mjs の context スキーマ上限と同じ

/** 原典 spawn_guard.rs の PendingSpawn: 確定（disarm）前に失敗したら必ず子を停止する。 */
class PendingSpawn {
  #session = null;
  #armed = true;
  constructor(guard) { this.guard = guard; }
  hold(session) { this.#session = session; }
  disarm() { this.#armed = false; this.guard.complete(); return this.#session; }
  async cleanup() {
    if (!this.#armed) return;
    this.#armed = false;
    if (this.#session) {
      try { await this.#session.close(); }
      catch (error) {
        this.guard.recordFailure("stop_child", error.message);
        this.guard.complete();
        return { session: this.#session, error: error.message };
      }
    }
    this.guard.complete();
  }
}

export class ChildControl {
  constructor(runner, { maxLiveSessions = 6, maxJobs = 100, maxContextChars = 400000,
    waitTimeouts = { minMs: 100, defaultMs: 30000, maxMs: 300000 }, interruptGraceMs = 5000,
    idleSessionMs = 1800000, resolveProvider, persistConversations = false } = {}) {
    this.runner = runner;
    this.persistConversations = persistConversations; // persist省略時の既定（configの利用者設定）
    // 保存する会話の台帳。共有DBが無い構成では保存・再開を提供しない。
    this.store = typeof runner.coordinator?.db === "function"
      ? new SessionStore(runner.coordinator, { ownerId: runner.sessionId || randomUUID() }) : null;
    // 本運用で親が閉じ忘れても止まらないよう、常駐プロセスと保持ジョブは古い順に自動で空ける（原典のresidency相当を簡略化）。
    this.idleSessionMs = idleSessionMs;
    this.closingSessions = new Set();
    this.evictions = 0;
    this.idleTimer = setInterval(() => { void this.evictIdle(); }, Math.min(60000, Math.max(1000, idleSessionMs / 2)));
    this.idleTimer.unref?.();
    this.resolveProvider = resolveProvider || (id => runner.reg?.get(id));
    this.maxLiveSessions = maxLiveSessions;
    this.maxJobs = maxJobs;
    this.maxContextChars = maxContextChars;
    this.waitTimeouts = waitTimeouts;
    this.interruptGraceMs = interruptGraceMs;
    this.registry = new AgentRegistry();
    this.mailboxes = new Mailboxes();
    this.runtime = new AgentRuntime();
    this.agents = new Map();
    this.jobs = new Map();
  }

  // ---- 状態・イベント ----
  #event(job, data) {
    const event = { sequence: ++job.sequence, at: new Date().toISOString(), ...data };
    job.events.push(event);
    if (job.events.length > MAX_EVENTS) job.events.shift();
    try { job.onProgress?.(event); } catch { /* 通知失敗で実行を再試行しない */ }
  }
  #progress(agent, job, progress) {
    if (job.result) return;
    if (progress.stage === "activity") return job.activity.apply(progress);
    if (progress.stage === "waiting" && job.status === "accepted") job.status = "queued";
    if (progress.stage === "running" && ["accepted", "queued"].includes(job.status)) job.status = "running";
    if (progress.stage === "running") job.activity.start(); else job.activity.touch();
    this.#event(job, progress);
  }
  /** アダプター通知。現在のターン以外（遅延通知）は状態にも結果にも反映しない。 */
  #adapterEvent(agent, event) {
    if (!event || event.turnId !== agent.currentTurnId) { agent.droppedLateEvents++; return; }
    const next = statusFromEvent(event);
    if (next) agent.status.set(next);
    if (event.type === "turn_started") this.#saveRunning(agent);
    const job = this.jobs.get(agent.currentJobId);
    if (!job || job.result) return;
    if (event.type === "question") {
      if (!agent.interactive || job.ctrl.signal.aborted || !job.inputs.add(event)) return false;
      this.#event(job, { stage: "input-requested" });
      job.onInput?.();
      this.mailboxes.poke(ROOT);
      return true;
    }
    if (event.type === "question_withdrawn") return job.inputs.withdraw(event.key);
    if (event.type === "activity") return job.activity.apply(event); // 細かい通知で直近のイベントを押し流さない
    job.activity.touch();
    this.#event(job, { stage: `adapter:${event.type}`, ...(event.itemType && { item: event.itemType }) });
  }

  #mode(req) {
    if (req.isolation === "brokered") return "replay";
    const normalized = effectivePermission(req);
    if (normalized.error || normalized.permission !== "full-access") return "replay";
    let provider;
    try { provider = this.resolveProvider(req.provider); } catch { return "replay"; }
    return typeof provider?.openSession === "function" ? "native" : "replay";
  }

  // ---- 保存と再開（persist指定の会話） ----
  #sessionCapabilities(providerId) {
    try { return this.resolveProvider(providerId)?.capabilities?.session || {}; } catch { return {}; }
  }
  /** 子プロセスが無くなっても続けられる会話か。停止を確認できない子が残る間は、同じ会話を二重に開かない。 */
  #resumable(agent) { return !!agent.persist && !agent.failedSession && !agent.closing; }
  #newAgent({ id = randomUUID(), ...fields }) {
    const agent = { id, history: "", busy: false, executing: false, session: null, reservation: null, committed: false, broken: null,
      exhausted: false, closing: false, evicting: false, droppedLateEvents: 0, currentTurnId: null, currentJobId: null, activeSince: null, persist: false, label: null,
      native: { id: null, forkFrom: null, forkAt: null, checkpoint: null, baseline: null, previousIds: [] }, tokens: null, context: null, turns: 0,
      status: new StatusChannel({ status: AgentStatus.PendingInit }), createdAt: new Date().toISOString(), lastUsedAt: Date.now(), ...fields };
    this.agents.set(agent.id, agent);
    return agent;
  }
  /** 台帳へ保存する。失敗しても実行結果は失わせず、再開できない恐れを警告として返す。 */
  #save(agent) {
    if (!agent.persist || !this.store) return null;
    const { provider, model, effort, cwd, permission, label, native, createdAt, turns, activeSince } = agent;
    try { this.store.save(agent.id, { provider, model, effort: effort ?? null, cwd, permission, label, native, createdAt, turns,
      ...(agent.interactive && { interactive: true }),
      ...(activeSince && { activeSince, childPid: agent.session?.pid ?? null }) }); return null; }
    catch (error) { return `会話の保存情報を更新できませんでした（サーバー再起動後に再開できない場合があります）: ${error.message}`; }
  }
  /**
   * ターンの開始時点で会話IDと実行中の印を台帳へ残す。長いターンの途中（最初のターンを含む）でサーバーごと落ちても、
   * 会話を見失わず、途中で切れたターンがあることを再起動後の親へ伝えられるようにする。
   */
  #saveRunning(agent) {
    if (!agent.persist || agent.activeSince || !agent.session?.nativeId) return;
    agent.activeSince = new Date().toISOString();
    if (!agent.native.id) { agent.native.id = agent.session.nativeId; agent.native.forkFrom = agent.native.forkAt = null; }
    this.#save(agent); // 失敗しても実行は続ける（終了時の保存で再び試し、警告を返す）
  }
  /** このサーバーに無い会話を台帳から引き継ぐ。履歴の本文は実行先の会話記録にあり、次の入力時に再開する。 */
  #restore(id) {
    const saved = this.store?.claim(id);
    if (!saved) return null;
    return this.#newAgent({ id, mode: "native", provider: saved.provider, model: saved.model, effort: saved.effort ?? undefined,
      cwd: saved.cwd, isolation: undefined, permission: saved.permission ?? null, persist: true, label: saved.label ?? null,
      native: { id: null, forkFrom: null, forkAt: null, checkpoint: null, baseline: null, previousIds: [], ...saved.native }, turns: saved.turns || 0,
      interactive: !!saved.interactive, createdAt: saved.createdAt });
  }
  #forget(agent) {
    this.agents.delete(agent.id);
    if (agent.persist) this.store?.release(agent.id);
  }
  /** 再開前に、保存・分岐の指定がその実行先・権限で成り立つかを確かめる。黙って保存なしへ落とさない。 */
  #resolvePersistence(req, { persist, fork_session_id }) {
    const native = this.#mode(req) === "native", caps = this.#sessionCapabilities(req.provider);
    if (persist || fork_session_id) {
      if (!native) throw new Error("persist・fork_session_idはfull-accessのnative会話だけで使えます");
      if (!caps.resume) throw new Error(`${req.provider} は会話の保存・再開に未対応です`);
      if (persist && !this.store) throw new Error("共有DBが無いため会話を保存できません");
    }
    return persist ?? (this.persistConversations && native && !!caps.resume && !!this.store);
  }

  // ---- 自動で空ける（常駐プロセス・保持ジョブ・会話記録） ----
  /** 常駐プロセスだけを解放する。会話は残し、継続要求には明確な理由を返す。 */
  #evict(agent, reason) {
    agent.closing = agent.evicting = true;
    // 停止に失敗した子の再試行で、解放数を重ねて数えたり、先に記録した理由を上書きしたりしない。
    agent.broken ||= reason;
    if (!agent.evicted) { agent.evicted = true; this.evictions++; }
    return this.#trackClosing(this.#stopSession(agent, "evict").then(result => {
      // 停止を確認できない子は次の解放周期まで再試行しない（毎周期の強制終了と失敗記録を繰り返さない）。
      if (result === "failed") agent.lastUsedAt = Date.now();
      else agent.status.set({ status: AgentStatus.Shutdown });
      return result;
    }).finally(() => { agent.closing = agent.evicting = false; }));
  }
  /** 停止中の子をshutdownと常駐枠の確保で待てるよう登録する。 */
  #trackClosing(stopping) {
    const tracked = stopping.finally(() => this.closingSessions.delete(tracked));
    this.closingSessions.add(tracked);
    return tracked;
  }
  /**
   * 子プロセスを解放してよい会話を、長く使っていない順に返す。includeQueuedでは、実行枠を待っているだけの保存した会話も
   * 最後の候補に加える（順番が来たら再開できる）。保存していない会話は、解放すると受付済みの依頼を失うため加えない。
   */
  #idleSessions({ includeQueued = false } = {}) {
    return [...this.agents.values()].filter(a => (a.session || a.failedSession) && a.committed && !a.closing
        && (!a.busy || (includeQueued && !a.executing && this.#resumable(a))))
      // 背景で作業を続けている子は、止めるとその作業を失うため後回しにする。
      .sort((a, b) => a.busy - b.busy || !!a.session?.backgroundTasks?.length - !!b.session?.backgroundTasks?.length || a.lastUsedAt - b.lastUsedAt);
  }
  /** 一定時間使われていない常駐プロセスを解放する（定期実行）。 */
  async evictIdle(now = Date.now()) {
    const closing = [];
    for (const agent of this.#idleSessions())
      if (now - agent.lastUsedAt >= this.idleSessionMs)
        closing.push(this.#evict(agent, `${Math.round(this.idleSessionMs / 60000)}分以上使われなかったため子プロセスを解放しました`));
    await Promise.allSettled(closing);
  }
  /**
   * 常駐枠を予約する。上限に達していたら、最も長く使われていない会話の子プロセスを解放して枠を作る。
   * 空きの確認と予約の間に他の開始が割り込まないよう、確認した同じ処理の中で予約まで行う。
   */
  async #reserveSession(signal) {
    while (this.registry.total >= this.maxLiveSessions) {
      signal?.throwIfAborted();
      const oldest = this.#idleSessions({ includeQueued: true })[0];
      if (!oldest) {
        // 自動解放・closeで停止中の子があれば、その終了で枠が空くのを待って再確認する。
        if (!this.closingSessions.size) break; // 全て実行中なら空けない（上限エラーを返す）
        await Promise.race(this.closingSessions).catch(() => {});
        continue;
      }
      const stopped = await this.#evict(oldest, `常駐上限（${this.maxLiveSessions}）のため、最も長く使われていない会話の子プロセスを解放しました`);
      if (stopped === "failed") break; // 停止未確認の子を上限外へ追い出さない
    }
    return this.registry.reserveSpawnSlot(this.maxLiveSessions);
  }
  /** 終わったジョブを古い順に捨てる。実行中のジョブは捨てない。 */
  #pruneJobs() {
    const removed = new Set();
    for (const [id, job] of this.jobs) {
      if (this.jobs.size < this.maxJobs) break;
      if (job.result) { this.jobs.delete(id); removed.add(id); }
    }
    if (removed.size) this.mailboxes.take(ROOT, notice => removed.has(notice.jobId)); // 破棄したジョブの古い終了通知を残さない
    // ジョブも常駐プロセスも無い古い会話記録も上限内に保つ
    if (this.agents.size > this.maxJobs) {
      const referenced = new Set([...this.jobs.values()].map(j => j.conversationId));
      for (const [id, agent] of this.agents) {
        if (this.agents.size <= this.maxJobs) break;
        if (!agent.session && !agent.failedSession && !agent.committed && !agent.busy && !agent.closing && !agent.reservation?.active && !referenced.has(id)) this.#forget(agent);
      }
    }
  }

  // ---- 開始・継続（原典 api.rs の spawn / send） ----
  /** command: ハーネスのコマンド { name, args }。依頼文の代わりに実行し、許可・枠・期限・取消の扱いは通常の入力と同じ。 */
  start(input, { onProgress, notify = true, command } = {}) {
    if (this.runtime.closed) throw new RuntimeShuttingDown();
    this.#pruneJobs();
    if (this.jobs.size >= this.maxJobs) throw new Error(`実行中のジョブが保持上限（${this.maxJobs}）に達しています。完了を待ってください`);
    const { conversation_id, persist, interactive, label, fork_session_id, ...req } = structuredClone(input);
    if (conversation_id && !this.agents.has(conversation_id) && this.#restore(conversation_id)) {
      // 引き継いだ直後に受付を拒否する場合は、他のサーバーが使えるよう所有を返す。
      try { return this.start(input, { onProgress, notify, command }); }
      catch (error) { this.#forget(this.agents.get(conversation_id)); throw error; }
    }
    let agent = conversation_id ? this.agents.get(conversation_id) : null;
    const normalized = effectivePermission(req);
    const persistNew = conversation_id ? null : this.#resolvePersistence(req, { persist, fork_session_id });
    if (!conversation_id && interactive && (this.#mode(req) !== "native" || !this.#sessionCapabilities(req.provider).interactive))
      throw new Error("interactiveは質問に対応するfull-accessのnative会話だけで使えます");
    if (conversation_id) {
      if (!agent) throw new Error("会話が存在しません（persistで保存していない会話は、サーバーの再起動後に継続できません）");
      if (fork_session_id) throw new Error("fork_session_idは新しい会話の開始時だけ指定できます");
      if (persist !== undefined && persist !== agent.persist) throw new Error("persistは会話の開始時だけ指定できます");
      if (interactive !== undefined && interactive !== !!agent.interactive) throw new Error("interactiveは会話の開始時だけ指定できます");
      // 保存した会話の自動解放中なら受け付け、停止が確定してから再開する（#executeNative）。
      const evicting = agent.closing && agent.evicting && agent.persist;
      if (agent.closing && !evicting) throw new Error("この会話は終了処理中です");
      if (agent.busy) throw new Error("この会話は実行中です。完了または取消の確定を待ってください");
      if (agent.broken && !evicting && !this.#resumable(agent)) throw new Error(`この会話は継続できません（${agent.broken}）。新しい会話を開始してください`);
      if (agent.exhausted) throw new Error("会話履歴の上限です。要約を渡して新しい会話を開始してください");
      if (agent.provider !== req.provider || agent.cwd !== req.cwd)
        throw new Error("会話のprovider/cwdを変更できません。新しい会話を開始してください");
      if (agent.isolation !== req.isolation)
        throw new Error("会話の隔離方式を変更できません。brokered指定を省略して緩和しないでください");
      if (!normalized.error && agent.permission && normalized.permission !== agent.permission)
        throw new Error("会話の権限を変更できません。以前の権限で得た履歴を分離するため新しい会話を開始してください");
      const caps = agent.session?.capabilities;
      if (caps && req.model !== agent.model && !caps.modelSwitch)
        throw new Error("この実行先は会話中のモデル変更に未対応です。新しい会話を開始してください");
      // Effort非対応モデルの省略（undefined）と実行後の記録（null）は同じ「指定なし」として比べる。
      if (caps && (req.effort ?? null) !== (agent.effort ?? null) && !caps.effortSwitch)
        throw new Error("この実行先は会話中のEffort変更に未対応です。新しい会話を開始してください");
    }
    const history = agent?.history || "";
    if (command && (agent ? agent.mode : this.#mode(req)) !== "native") throw new Error("コマンド実行はfull-accessのnative会話だけで使えます");
    // replayでは履歴と新しいcontextを区切り（2文字）で連結し、入力スキーマの上限（CONTEXT_LIMIT）も超えない。
    const combined = history ? history.length + 2 + (req.context?.length || 0) : (req.context?.length || 0);
    if (combined > Math.min(this.maxContextChars, CONTEXT_LIMIT))
      throw new Error("会話コンテキストの上限です。必要な要約を渡して新しい会話を開始してください");
    if (!agent) {
      agent = this.#newAgent({ mode: this.#mode(req), provider: req.provider, cwd: req.cwd, isolation: req.isolation,
        permission: normalized.permission ?? null, model: req.model, effort: req.effort, persist: persistNew, interactive: !!interactive, label: label ?? null,
        native: { id: null, forkFrom: fork_session_id ?? null, forkAt: null, checkpoint: null, baseline: null, previousIds: [] } });
    } else if (label !== undefined) agent.label = label;
    agent.lastUsedAt = Date.now();
    // 常駐枠の予約（原典 reserve_spawn_slot）は、検証と実行枠の確保を通った後、子プロセスを起動する直前に行う（#executeNative）。
    // 拒否される要求のために使用中の会話を解放しないため。
    const membership = this.runtime.admitStart();
    const jobId = randomUUID(), turnId = randomUUID();
    const job = { jobId, conversationId: agent.id, turnId, status: "accepted", createdAt: new Date().toISOString(),
      sequence: 0, events: [], ctrl: new AbortController(), activity: new Activity(), inputs: new Questions(), onProgress, membership, notify, command };
    agent.busy = true;
    agent.currentTurnId = turnId;
    agent.currentJobId = jobId;
    this.jobs.set(jobId, job);
    this.#event(job, { stage: "accepted", mode: agent.mode });
    // 継続方式: nativeはアダプター会話へ新しい入力だけを渡す。replayは明示した履歴再送（制限権限・brokered・セッション非対応先）。
    // replayの履歴はRunnerがプロンプトの先頭に置く（前回と同じ先頭を保ち、実行先のプロンプトキャッシュを使えるようにする）。
    let prepared;
    let running;
    try {
      running = this.runner.run(req, { signal: job.ctrl.signal,
        ...(agent.mode === "replay" && history && { history }), ...(command && { operation: `command:${command.name}` }),
        onPrepared: prompt => { prepared = prompt; },
        onProgress: progress => this.#progress(agent, job, progress),
        ...(agent.mode === "native" && { execute: (execution, v) => this.#executeNative(agent, job, execution, v) }) });
    } catch (error) { running = Promise.reject(error); }
    job.promise = Promise.resolve(running)
      .catch(error => ({ status: "failed", error: error.message, output: "" }))
      .then(result => this.#finishTurn(agent, job, result, { prepared, input, history }))
      .catch(error => this.#finishFailed(agent, job, error));
    return { jobId, conversationId: agent.id, status: job.status, mode: agent.mode };
  }

  async #executeNative(agent, job, execution, v) {
    agent.executing = true; // ここから終わるまで、子プロセスを解放の対象にしない
    const clearInputs = () => job.inputs.clear();
    execution.signal.addEventListener("abort", clearInputs, { once: true });
    try {
      // 実行枠を待つ間に子を解放し始めていた場合は、停止が確定してから再開する（同じ会話を二重に開かない）。
      while (agent.closing) await Promise.race([...this.closingSessions]);
      return await this.#executeTurn(agent, job, execution, v);
    } finally {
      agent.executing = false;
      execution.signal.removeEventListener("abort", clearInputs);
      clearInputs();
    }
  }
  async #executeTurn(agent, job, execution, v) {
    // 保存した会話は、待機中に落ちた・自動解放された子の代わりを起動して続ける。失敗したターン自体は再実行しない。
    if (this.#resumable(agent) && agent.session?.alive === false && await this.#stopSession(agent, "dead_session") === "failed") {
      agent.broken = "終了した子プロセスの停止を確認できません";
      return { ok: false, error: agent.broken, proc: { aborted: false } };
    }
    // 停止を確認できない子が残る間は、別の子で同じ会話を開かない。
    if (agent.failedSession) return { ok: false, error: `この会話は継続できません（${agent.broken || agent.closeFailed}）`, proc: { aborted: false } };
    if (!agent.session) {
      if (agent.broken || agent.evicted) { agent.broken = null; agent.evicted = false; }
      const { native } = agent;
      const resume = native.id ? { id: native.id, fork: false } : native.forkFrom ? { id: native.forkFrom, fork: true, at: native.forkAt } : null;
      if (!agent.reservation?.active) {
        try { agent.reservation = await this.#reserveSession(execution.signal); } // 停止確認後にだけ新しい子の枠を予約する
        catch (error) { return { ok: false, error: error.message, proc: { aborted: execution.signal.aborted } }; }
      }
      let pending;
      try { pending = new PendingSpawn(this.runtime.admitStart().teardownGuard("open_session", agent.id)); }
      catch (error) { return { ok: false, error: error.message, proc: { aborted: true } }; }
      try {
        const session = await v.provider.openSession({ model: v.model, effort: v.effort, cwd: v.cwd,
          permission: v.permission, env: execution.env, signal: execution.signal,
          ...(agent.interactive && { interactive: true }), ...(agent.persist && { persist: true }), ...(resume && { resume, usageBaseline: native.baseline }) });
        pending.hold(session);
        execution.signal.throwIfAborted();
        agent.session = pending.disarm();
        session.onFollowUp = info => this.#followUp(agent, info);
        agent.reservation.commit({ agentId: agent.id, provider: agent.provider, mode: agent.mode, createdAt: agent.createdAt });
        agent.committed = true;
        if (native.id) { job.resumed = true; this.#event(job, { stage: "session-resumed" }); }
      } catch (error) {
        const failed = await pending.cleanup();
        if (failed) {
          agent.session = null;
          agent.failedSession = failed.session;
          agent.closeFailed = failed.error;
          agent.broken = "開始失敗後の子プロセスの停止を確認できません";
          agent.reservation.commit({ agentId: agent.id, provider: agent.provider, mode: agent.mode, createdAt: agent.createdAt });
          agent.committed = true;
        }
        return { ok: false, error: `子セッションを開始できません: ${error.message}`, proc: { aborted: execution.signal.aborted } };
      }
    }
    let res;
    try {
      const turn = { turnId: job.turnId, model: v.model, effort: v.effort, signal: execution.signal,
        interruptGraceMs: this.interruptGraceMs, onEvent: event => this.#adapterEvent(agent, event) };
      if (!job.command) res = await agent.session.turn({ ...turn, prompt: execution.prompt, images: execution.images, jsonSchema: execution.jsonSchema });
      else if (typeof agent.session.command !== "function") res = { ok: false, error: `${agent.provider} はコマンド実行に未対応です` };
      else res = await agent.session.command({ ...turn, name: job.command.name, args: job.command.args });
    } catch (error) {
      res = { ok: false, error: error.message, broken: `実行先との通信が失敗しました: ${error.message}` };
    }
    if (res.ok) { agent.model = v.model; agent.effort = v.effort; }
    agent.activeSince = null;
    this.#recordTurn(agent, res);
    const saveWarning = this.#save(agent);
    if (saveWarning) res = { ...res, warnings: [...(res.warnings || []), saveWarning] };
    if (res.broken) {
      // 実行器が壊れたら通常経路へ切り替えず、この会話だけを継続不能にする。
      agent.broken = res.broken;
      await this.#stopSession(agent, "broken_session");
    }
    return { ...res, proc: { aborted: !!res.aborted, timedOut: !!res.timedOut } };
  }

  /**
   * 結果を返した後に、子が背景の作業の完了などで自発的に返した応答。直前のジョブの結果へ足し、もう一度終了通知を積む
   * （「試験を背景で始めた。終わったら報告する」で終わったターンの、その報告を失わない）。
   */
  #followUp(agent, { turnId, text, ok, usage }) {
    agent.lastUsedAt = Date.now();
    const tokens = normalizeUsage(usage);
    if (tokens) agent.tokens = addTokens(agent.tokens, tokens);
    const job = [...this.jobs.values()].findLast(j => j.turnId === turnId);
    if (!job) return;
    job.followUps = [...(job.followUps || []), { at: new Date().toISOString(), ...(!ok && { ok: false }), output: text.slice(0, 100000) }].slice(-20);
    if (!job.result) return; // 結果の確定と同時に届いた分は、確定時に足す（#finishTurn）
    job.result.followUps = job.followUps;
    this.#currentBackground(agent, job);
    this.#event(job, { stage: "follow-up" });
    try { this.mailboxes.enqueue(ROOT, [{ jobId: job.jobId, conversationId: agent.id, status: job.status, followUp: true }]); } catch { /* 終了処理中 */ }
  }

  /** 結果の「背景の作業」を今の状態に合わせる。ターンの終わりから結果の確定までの間に、その作業が終わることもある。 */
  #currentBackground(agent, job) {
    delete job.result.backgroundTasks;
    const backgroundTasks = agent.session?.backgroundTasks;
    if (backgroundTasks?.length) job.result.backgroundTasks = backgroundTasks;
  }

  /** 再開に使う会話ID・累計使用量と、親に見せるトークン・文脈量を更新する。 */
  #recordTurn(agent, res) {
    const { session, native } = agent;
    agent.turns++;
    if (session.nativeId) {
      native.id = session.nativeId;
      if (session.checkpoint !== undefined) native.checkpoint = session.checkpoint;
      native.forkFrom = native.forkAt = null; // 分岐先が確定したので、以後は分岐元でなく自分の会話を再開する
      native.baseline = session.usageBaseline ?? null;
      native.previousIds = [...new Set([...native.previousIds, ...(session.previousIds || [])])].filter(id => id !== native.id).slice(-20);
    }
    const tokens = normalizeUsage(res.usage);
    if (tokens) agent.tokens = addTokens(agent.tokens, tokens);
    if (res.context) agent.context = res.context;
  }

  #finishTurn(agent, job, result, { prepared, input, history }) {
    if (!result || typeof result !== "object" || typeof result.status !== "string")
      result = { status: "failed", error: "実行結果の形式が不正です", output: "" };
    job.result = { ...result, jobId: job.jobId, conversationId: agent.id, mode: agent.mode, ...(job.resumed && { resumed: true }),
      ...(job.followUps && { followUps: job.followUps }),
      // 会話の子を失った失敗でも、保存した会話なら同じIDで続けられることを親へ伝える。
      ...(agent.broken && this.#resumable(agent) && { resumable: true }) };
    if (agent.session?.alive) this.#currentBackground(agent, job);
    job.status = result.status;
    if (agent.mode === "replay") {
      const tokens = normalizeUsage(result.usage);
      if (tokens) agent.tokens = addTokens(agent.tokens, tokens);
      if (result.status === "succeeded") agent.turns++;
      if (result.status === "succeeded") {
        const turn = prepared
          ? `${prepared}\n\n# 過去の応答\n${result.output || ""}`
          : `${history}\n\n${input.role ? `# 過去の役割\n${input.role}\n` : ""}${input.context ? `# 過去のコンテキスト\n${input.context}\n` : ""}# 過去の依頼\n${input.task}\n# 過去の応答\n${result.output || ""}`;
        if (turn.length <= Math.min(this.maxContextChars, CONTEXT_LIMIT)) agent.history = turn;
        else { agent.history = ""; agent.exhausted = true; } // 黙って一部だけ切り捨てた会話を続けない
      }
      agent.status.set(result.status === "succeeded" ? { status: AgentStatus.Completed }
        : result.status === "cancelled" ? { status: AgentStatus.Interrupted }
        : { status: AgentStatus.Errored, message: result.error || result.status });
    } else if (!agent.session) {
      agent.reservation?.abandon(); // 開始できなかった常駐枠を返す（原典 SpawnReservation の Drop）
      if (agent.status.value.status === AgentStatus.PendingInit && result.status !== "succeeded")
        agent.status.set({ status: AgentStatus.Errored, message: result.error || result.status });
    }
    if (agent.mode === "native" && job.result.status !== "succeeded" && agent.status.value.status === AgentStatus.Running)
      agent.status.set(result.status === "cancelled" || result.status === "timeout"
        ? { status: AgentStatus.Interrupted } : { status: AgentStatus.Errored, message: result.error || result.status });
    this.#event(job, { stage: result.status });
    // 原典 completion.rs: 終端結果を親の受信箱へキュー（本文は含めずジョブIDと状態のみ）。
    // 同期実行（run）は呼出し元が結果を直接受け取るため、wait_agents用の通知を積まない。
    if (job.notify) {
      try { this.mailboxes.enqueue(ROOT, [{ jobId: job.jobId, conversationId: agent.id, status: result.status }]); }
      catch { /* 終了処理中 */ }
    } else this.mailboxes.poke(ROOT); // job_ids指定の待機者は通知の有無に関わらず終了で起こす
    agent.busy = false;
    agent.lastUsedAt = Date.now();
    agent.currentTurnId = null; // 以降に届く当該ターンの通知は遅延通知として捨てる
    agent.currentJobId = null;
    job.onProgress = undefined;
    job.membership.release();
    return job.result;
  }

  /** 終了処理自体が失敗しても、ジョブを未完了・会話を実行中・終了待ちのままにしない（最後の保険）。 */
  #finishFailed(agent, job, error) {
    if (!job.result || typeof job.result.status !== "string" || job.status !== job.result.status) {
      job.result = { status: "failed", error: `終了処理に失敗しました: ${error?.message || error}`, output: "",
        jobId: job.jobId, conversationId: agent.id, mode: agent.mode };
      job.status = "failed";
    }
    agent.busy = false;
    agent.currentTurnId = null;
    agent.currentJobId = null;
    job.onProgress = undefined;
    job.membership.release();
    if (job.notify) { try { this.mailboxes.enqueue(ROOT, [{ jobId: job.jobId, conversationId: agent.id, status: job.status }]); } catch { /* 終了処理中 */ } }
    else this.mailboxes.poke(ROOT);
    return job.result;
  }

  // ---- 参照 ----
  require(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error("このサーバーにジョブが存在しません");
    return job;
  }
  get(jobId, after = 0) {
    const job = this.require(jobId);
    const agent = this.agents.get(job.conversationId);
    return { jobId, conversationId: job.conversationId, status: job.status,
      ...(job.inputs.first && { inputRequest: job.inputs.first }),
      ...(agent && { mode: agent.mode, agentStatus: agent.status.value.status }),
      events: job.events.filter(e => e.sequence > after), lastSequence: job.sequence,
      ...(job.result ? { result: job.result } : { activity: job.activity.describe() }) };
  }
  list() {
    return [...this.jobs.values()].map(j => ({
      jobId: j.jobId, conversationId: j.conversationId, status: j.status, createdAt: j.createdAt,
      ...(j.inputs.first && { needsInput: true }),
    }));
  }
  conversations() {
    return [...this.agents.values()].map(a => ({
      conversationId: a.id, provider: a.provider, mode: a.mode, permission: a.permission,
      ...(a.interactive && { interactive: true }),
      isolation: a.isolation || null, model: a.model, effort: a.effort ?? null, status: a.status.value.status,
      ...(a.label && { label: a.label }), ...(a.persist && { persist: true }), ...(a.forkedFrom && { forkedFrom: a.forkedFrom }),
      busy: a.busy, liveSession: !!(a.session || a.failedSession) && a.session?.alive !== false, ...(a.evicted && { evicted: true }),
      // 保存した会話は子が無くても続けられるため、継続不能（broken）ではなく停止中（suspended）と表す。
      ...(a.broken && (this.#resumable(a) ? { suspended: a.broken, resumable: true } : { broken: a.broken })),
      ...(a.session?.backgroundTasks?.length && { backgroundTasks: a.session.backgroundTasks }),
      turns: a.turns, ...(a.tokens && { tokens: describeTokens(a.tokens) }), ...(a.context && { context: a.context }),
      // 実行先のプロンプトキャッシュは時間で失効するため、最後に使ってからの秒数を示す。
      idleSeconds: a.busy ? 0 : Math.max(0, Math.round((Date.now() - a.lastUsedAt) / 1000)), createdAt: a.createdAt,
    }));
  }
  /** 台帳にあり、このサーバーがまだ開いていない会話（再起動前・別サーバーの会話）。 */
  savedConversations() {
    return (this.store?.list() || []).filter(s => !this.agents.has(s.conversationId))
      // 使用中でないのに実行中の印が残る会話は、ターンの途中でサーバーごと落ちたもの。
      // 子はサーバーが落ちても、始めたターンを終えるまで動き続けることがある。その間に再開すると同じ会話へ二重に書き込む。
      .map(({ native, activeSince, childPid, ...saved }) => ({ ...saved, resumable: !saved.inUse,
        ...(activeSince && !saved.inUse && { interruptedTurn: { startedAt: activeSince, childStillRunning: !!childPid && this.store.coordinator.alive(childPid) } }) }));
  }

  // ---- 会話の操作（途中指示・分岐・コマンド一覧） ----
  answer(jobId, requestId, options) {
    const job = this.require(jobId);
    if (job.result || job.ctrl.signal.aborted) throw new Error("終了・取消済みの質問には回答できません");
    job.inputs.answer(requestId, options);
    job.activity.touch();
    this.#event(job, { stage: options.decline ? "input-declined" : "input-answered" });
    this.mailboxes.poke(ROOT);
    return { jobId, requestId, answered: !options.decline, ...(options.decline && { declined: true }) };
  }
  /** 実行中のターンへ追加の指示を渡す。中断せず、結果は同じジョブにまとまる。 */
  async steer(jobId, message) {
    const job = this.require(jobId), agent = this.agents.get(job.conversationId);
    if (job.result) throw new Error("ジョブは終了しています。send_agent_messageで続けてください");
    if (job.ctrl.signal.aborted) throw new Error("取消中のジョブには指示できません");
    if (!agent?.session) throw new Error(agent?.mode === "replay" ? "この会話（mode=replay）は途中指示に対応しません" : "子がまだ開始していません。runningになってから送ってください");
    if (typeof agent.session.steer !== "function") throw new Error(`${agent.provider} は途中指示に未対応です`);
    if (message.length > this.maxContextChars) throw new Error("途中指示が長すぎます");
    await agent.session.steer({ turnId: job.turnId, text: message });
    this.#event(job, { stage: "steered" });
    return { jobId, conversationId: agent.id, steered: true };
  }

  /** 会話をその時点で分岐する。生成は行わず、次の入力から別の会話として続く。元の会話は変わらない。 */
  fork(conversationId, { label, persist } = {}) {
    if (this.runtime.closed) throw new RuntimeShuttingDown();
    this.#pruneJobs();
    const source = this.agents.get(conversationId);
    if (source?.busy) throw new Error("実行中の会話は分岐できません。完了または取消の確定を待ってください");
    if (source?.closing) throw new Error("この会話は終了処理中です");
    if (source?.exhausted) throw new Error("会話履歴の上限に達した会話は分岐できません");
    const common = a => ({ provider: a.provider, model: a.model, effort: a.effort ?? undefined, cwd: a.cwd, permission: a.permission ?? null });
    if (source?.mode === "replay") {
      if (persist) throw new Error("persistはfull-accessのnative会話だけで使えます");
      const forked = this.#newAgent({ ...common(source), mode: "replay", isolation: source.isolation, history: source.history,
        label: label ?? null, forkedFrom: conversationId });
      return { conversationId: forked.id, forkedFrom: conversationId, mode: "replay" };
    }
    const saved = source || this.store?.peek(conversationId);
    if (!saved) throw new Error("会話が存在しません");
    const from = saved.native?.id || saved.native?.forkFrom;
    if (source && !source.persist) throw new Error("保存していないnative会話は分岐できません。start_agentでpersist:trueを指定した会話を使ってください");
    if (!from) throw new Error("まだ一度も実行していない会話は分岐できません");
    // 分岐は次の入力時に実行先で行う。それまでに元の会話が進んでも、いまの位置から分岐するよう位置も記録する。
    const at = saved.native.id ? saved.native.checkpoint ?? null : saved.native.forkAt ?? null;
    const forked = this.#newAgent({ ...common(saved), mode: "native", isolation: undefined, persist: persist ?? true, label: label ?? null,
      interactive: !!saved.interactive,
      forkedFrom: conversationId, native: { id: null, forkFrom: from, forkAt: at, checkpoint: null, baseline: saved.native.baseline ?? null, previousIds: [] } });
    const warning = this.#save(forked);
    return { conversationId: forked.id, forkedFrom: conversationId, mode: "native", persist: forked.persist, ...(warning && { warnings: [warning] }) };
  }

  /** 会話で使えるハーネスのコマンド。固定の一覧を持つ実行先は、子が無くても返す。 */
  async listCommands(conversationId) {
    const agent = this.agents.get(conversationId) || this.store?.peek(conversationId);
    if (!agent) throw new Error("会話が存在しません");
    if (agent.session?.listCommands && agent.session.alive !== false) return { conversationId, provider: agent.provider, commands: await agent.session.listCommands() };
    const { commands } = this.#sessionCapabilities(agent.provider);
    if (!commands) throw new Error(`${agent.provider} はコマンド実行に未対応です`);
    if (Array.isArray(commands)) return { conversationId, provider: agent.provider, commands: commands.map(name => ({ name })) };
    throw new Error("子プロセスが動いていないため一覧を取得できません。会話を1ターン実行した後に取得してください");
  }

  /**
   * 継続の入力で省略した、会話に固定の設定（provider/cwd/権限）を記録から補う。指定された値は通常どおり照合する。
   * モデル・Effortは毎回の明示を求める規則のため補わない。隔離方式も、省略を緩和とみなして拒否する規則のため補わない。
   */
  continueRequest(input) {
    const known = this.agents.get(input.conversation_id) || this.store?.peek(input.conversation_id);
    if (!known) return input; // 会話が無い理由は、通常の受付で返す
    return { provider: known.provider, ...(known.cwd && { cwd: known.cwd }), ...(known.permission && { permission: known.permission }), ...input };
  }

  /** コマンド実行の入力を、会話に記録した設定で補う（省略時だけ。指定された値は通常どおり照合する）。 */
  commandRequest({ command, args, ...input }) {
    const known = input.conversation_id && (this.agents.get(input.conversation_id) || this.store?.peek(input.conversation_id));
    const req = { ...(known && { provider: known.provider, model: known.model, cwd: known.cwd,
      ...(known.effort != null && { effort: known.effort }), ...(known.permission && { permission: known.permission }) }), ...input };
    const name = command.replace(/^\//, "");
    if (!req.provider || !req.model) throw new Error("新しい会話でコマンドを実行する場合はprovider・model・effort・cwdの指定が必要です");
    return { req: { ...req, task: `/${name}${args ? ` ${args}` : ""}` }, command: { name, args: args ?? "" } };
  }
  status() {
    return { liveSessions: this.registry.total, maxLiveSessions: this.maxLiveSessions,
      conversations: this.agents.size, jobs: this.jobs.size, maxJobs: this.maxJobs,
      idleSessionMinutes: Math.round(this.idleSessionMs / 60000), evictions: this.evictions, shuttingDown: this.runtime.closed };
  }
  async wait(jobId) { return this.require(jobId).promise; }

  // ---- 取消（原典 interrupt.rs: 事前状態を返す。終了済みへの取消は成功扱いで何もしない） ----
  cancel(jobId) {
    const job = this.require(jobId);
    const agent = this.agents.get(job.conversationId);
    const previousStatus = job.status;
    const requested = !job.result;
    if (requested && !job.ctrl.signal.aborted) {
      job.status = "cancelling";
      job.inputs.clear();
      this.#event(job, { stage: "cancelling" });
      job.ctrl.abort();
    }
    return { jobId, requested, previousStatus, ...(agent && { agentStatus: agent.status.value.status }) };
  }

  // ---- 待機（原典 multi_agents_v2/wait.rs: min/max補正・受信箱の変化かtimeoutで戻る） ----
  /** wait_for: "any"=どれか1件の終了で戻る（既定）、"all"=対象が全て終わるまで待つ。 */
  async waitAny({ job_ids, timeout_ms, wait_for = "any" } = {}, { signal, hostLimitMs = Infinity } = {}) {
    const { minMs, defaultMs, maxMs } = this.waitTimeouts;
    if (timeout_ms !== undefined && timeout_ms > maxMs) throw new Error(`timeout_msは${maxMs}以下で指定してください`);
    // ホストが応答を打ち切る前に戻る（打ち切られると、待った結果が親に届かない）。
    const timeout = Math.min(hostLimitMs, timeout_ms === undefined ? defaultMs : Math.max(timeout_ms, minMs));
    const ids = job_ids?.length ? job_ids : null;
    ids?.forEach(id => this.require(id));
    const accept = notice => !ids || ids.includes(notice.jobId);
    // 指定ジョブが会話の破棄等で消えた場合も終了扱いにし、期限まで待たない。
    const ended = id => { const job = this.jobs.get(id); return !job || !!job.result; };
    // 指定なしの待機で、終了通知を積むジョブが1件も動いていなければ待っても何も届かない。
    // 子が背景で続けている作業は、終わると続きの応答が届くため待つ対象に含める。
    const running = () => [...this.jobs.values()].some(job => !job.result && job.notify);
    const nothingPending = () => !ids && !running() && ![...this.agents.values()].some(a => a.session?.alive && a.session.backgroundTasks?.length);
    // 質問は終了通知と別に扱う。全件待機中も、親の回答を待っている子がいればすぐ戻る。
    const asking = () => [...this.jobs.values()].filter(j => j.inputs.first && accept(j) && (ids || j.notify));
    const ready = () => asking().length > 0 || (wait_for === "all" ? (ids ? ids.every(ended) : !running() && this.mailboxes.hasMail(ROOT, accept))
      : ids ? ids.some(ended) : this.mailboxes.hasMail(ROOT, accept));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const combined = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
    let idle = false;
    try {
      while (!ready() && !combined.aborted && !this.runtime.closed) {
        if (nothingPending()) { idle = true; break; }
        await this.mailboxes.changed(ROOT, { signal: combined });
      }
    } finally { clearTimeout(timer); }
    const done = ready();
    // 呼出し側が待機をやめた場合、応答は届かない。通知を取り出さず、次の待機で受け取れるよう残す。
    const notices = signal?.aborted ? [] : this.mailboxes.take(ROOT, accept);
    const inputRequests = asking().map(j => ({ jobId: j.jobId, ...j.inputs.first }));
    let message = done ? "待機が完了しました" : idle ? "実行中のバックグラウンドジョブと未読の終了通知がないため、待たずに戻りました" : "待機がタイムアウトしました";
    if (timeout_ms !== undefined && timeout_ms < timeout) message += `（要求timeout ${timeout_ms}msを最小値${timeout}msへ補正）`;
    const background = ids || done ? [] : [...this.agents.values()].filter(a => a.session?.alive && a.session.backgroundTasks?.length)
      .map(a => ({ conversationId: a.id, backgroundTasks: a.session.backgroundTasks }));
    return { timedOut: !done, ...(idle && !done && { idle: true }), message, completed: notices, ...(background.length && { background }),
      ...(inputRequests.length && { inputRequests, message: "子が回答を待っています。answer_agentで回答または辞退し、再び待ってください" }),
      ...((ids || (!done && !idle)) && { jobs: (ids || [...this.jobs.values()].filter(j => !j.result && j.notify).map(j => j.jobId))
        .map(id => ({ jobId: id, status: this.jobs.get(id)?.status ?? "not_found", ...(this.jobs.get(id)?.result === undefined && this.jobs.has(id) && { activity: this.jobs.get(id).activity.describe() }) })) }) };
  }

  // ---- 終了 ----
  /** 停止に失敗したセッションは参照を残し（failedSession）、後のclose・shutdownで再停止できるようにする。 */
  async #stopSession(agent, operation) {
    const session = agent.session || agent.failedSession;
    agent.session = null;
    agent.failedSession = null;
    if (!session) {
      if (agent.committed) { this.registry.releaseSpawnedThread(agent.id); agent.committed = false; }
      return "none";
    }
    try {
      await session.close();
      agent.closeFailed = null;
      return "terminated";
    } catch (error) {
      this.runtime.recordFailure({ operation, agentId: agent.id, reason: "operation_failed", phase: "close_session", errorKind: error.message });
      agent.closeFailed = error.message;
      agent.failedSession = session;
      return "failed";
    } finally {
      if (agent.committed && !agent.closeFailed) { this.registry.releaseSpawnedThread(agent.id); agent.committed = false; }
    }
  }

  /** 保存した会話は、既定では子プロセスだけを閉じて後から再開できる。deleteSavedで台帳と実行先の会話記録も消す。 */
  async close(conversationId, { deleteSaved = false } = {}) {
    const agent = this.agents.get(conversationId) || (deleteSaved ? this.#restore(conversationId) : null);
    if (!agent && this.store?.peek(conversationId))
      return { conversationId, closed: true, session: "none", saved: true, history: "子プロセスはありません。保存した会話はそのまま残ります（消すにはdelete_saved:true）" };
    if (!agent) throw new Error("会話が存在しません");
    if (agent.busy) throw new Error("実行中の会話は破棄できません。cancel_agentの後、終了確認してから閉じてください");
    if (agent.closing) throw new Error("この会話は終了処理中です");
    agent.closing = true;
    // 実行先の削除が終わるまで、shutdownで台帳の所有を返したり、同じIDで再開したりしない。
    return this.#trackClosing(this.#closeAgent(agent, deleteSaved));
  }
  async #closeAgent(agent, deleteSaved) {
    const conversationId = agent.id;
    const session = await this.#stopSession(agent, "close_conversation");
    if (session === "failed") {
      agent.closing = false;
      agent.broken = "子プロセスの停止を確認できません";
      return { conversationId, closed: false, session, error: agent.closeFailed };
    }
    agent.reservation?.abandon();
    agent.status.set({ status: AgentStatus.Shutdown });
    agent.status.close();
    for (const [id, job] of this.jobs) if (job.conversationId === conversationId) this.jobs.delete(id);
    this.mailboxes.take(ROOT, notice => notice.conversationId === conversationId);
    this.mailboxes.poke(ROOT); // 破棄したジョブを待っている待機者を期限まで待たせない
    if (agent.persist && deleteSaved) {
      const ids = [...agent.native.previousIds, agent.native.id].filter(Boolean);
      let warning = null;
      try {
        if (ids.length && !this.store.renew(conversationId)) throw new Error("台帳の所有を確認できません");
        if (ids.length) warning = await this.resolveProvider(agent.provider).deleteSaved({ ids, cwd: agent.cwd });
        if (!warning && !this.store.remove(conversationId) && this.store.peek(conversationId))
          warning = "別のサーバーに引き継がれたため台帳を残しました";
      } catch (error) { warning = `会話記録を削除できませんでした: ${error.message}`; }
      this.agents.delete(conversationId);
      if (warning) { this.store.release(conversationId); return { conversationId, closed: true, session, saved: true, warnings: [warning] }; }
      return { conversationId, closed: true, session, saved: false, history: "保存した会話を削除しました" };
    }
    this.#forget(agent);
    if (agent.persist) return { conversationId, closed: true, session, saved: true, history: "会話は保存済み。同じconversation_idで再開できます" };
    return { conversationId, closed: true, session,
      history: agent.mode === "native" ? "子プロセス内の会話をプロセス終了で破棄（ディスクへ保存しない設定）" : "メモリ内の履歴を破棄" };
  }

  /**
   * 同期実行。呼出しの取消は子の取消として扱う。ただし、親のホストが応答待ちの期限切れで打ち切った場合は、
   * 途中まで進んだ作業を捨てず、バックグラウンドのジョブとして続ける（結果はwait_agents・get_agentで受け取れる）。
   * detachAfterMs: ホストの期限が分かっている場合に、打ち切られる前にこちらから背景へ移してjobIdを返す。
   */
  async run(req, { signal, onProgress, command, detachAfterMs = Infinity, group } = {}) {
    const job = this.start(req, { onProgress, notify: false, command });
    const abort = () => {
      if (/time(d)?[\s_-]*out/i.test(String(signal.reason?.message ?? signal.reason))) this.#detach(job.jobId);
      else this.cancel(job.jobId);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const state = this.require(job.jobId);
    let timer, handOver;
    const handedOver = new Promise(resolve => {
      handOver = () => {
        if (state.result) return;
        this.#detach(job.jobId);
        const { status, activity, inputRequest } = this.get(job.jobId);
        resolve({ jobId: job.jobId, conversationId: job.conversationId, status, activity, ...(inputRequest && { inputRequest }),
          message: inputRequest ? "answer_agentで回答または辞退し、wait_agentsで待ってください"
            : "まだ実行中です。背景へ移しました。同じ依頼を送らず、wait_agentsで待ってください" });
      };
      if (detachAfterMs !== Infinity) timer = setTimeout(handOver, detachAfterMs);
      // 並列実行では1件でも質問が届いたら、他の子を止めずに親へ制御を返す。
      state.onInput = group ? () => group.abort() : handOver;
      group?.signal.addEventListener("abort", handOver, { once: true });
      if (group?.signal.aborted || state.inputs.first) state.onInput();
    });
    try { return await Promise.race([this.wait(job.jobId), handedOver]); }
    finally {
      state.onInput = undefined;
      group?.signal.removeEventListener("abort", handOver);
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  #detach(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || job.result) return;
    job.notify = true; // 終了通知を積み、job_ids省略の待機でも見つかるようにする
    job.onProgress = undefined; // 進捗の宛先（元の呼出し）はもう無い
    this.#event(job, { stage: "detached" });
  }

  /** 原典 request_shutdown: 新規受付を遮断→実行中を取消→停止確認→全セッション終了→報告。 */
  async shutdown() {
    this.runtime.requestShutdown();
    clearInterval(this.idleTimer);
    for (const job of this.jobs.values()) if (!job.result) job.ctrl.abort();
    await Promise.allSettled([...this.jobs.values()].map(j => j.promise));
    // 停止処理中（自動解放・close）の会話はその処理が枠の返却まで受け持つため、ここでは触れずに終了を待つ。
    await Promise.allSettled([...this.agents.values()].filter(agent => !agent.closing)
      .map(agent => this.#stopSession(agent, "shutdown")));
    await Promise.allSettled([...this.closingSessions]); // 自動解放・close中の子プロセスの終了も待つ
    // 一時的な停止失敗（自動解放中の失敗を含む）は一度だけ再停止し、停止未確認の子を残しにくくする。
    await Promise.allSettled([...this.agents.values()].filter(agent => agent.failedSession)
      .map(agent => this.#stopSession(agent, "shutdown_retry")));
    this.mailboxes.close();
    this.store?.close(); // 保存した会話の所有を返し、次のサーバーがすぐ引き継げるようにする
    return this.runtime.wait();
  }
}
