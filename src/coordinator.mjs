// 配置単位の同時実行枠と受付数。本文・認証情報は保存しない。
// 受付予算は既定で上限なし（2026-11-15 ユーザー判断）。config の maxCallsPerRoot を正の整数にした場合だけ上限として使う。
// 実行枠は所有プロセスのハートビートで生存を示し、所有者が消えた枠・更新が途絶えた枠は自動で回収する。
// POSIXでは接続をプロセス内で使い回し（毎操作の開閉と文の再準備を避ける）、DBファイルが削除・置換されたら開き直す。
// Windowsは開いているファイルを削除できず、常時接続がデータフォルダの削除・移動を妨げるため、操作ごとに閉じる。
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const HEARTBEAT_MS = 15000;
const STALE_MS = 120000;
const ACQUIRE_MIN_WAIT_MS = 20;
const ACQUIRE_MAX_WAIT_MS = 500;

/**
 * 共有実行枠が空くまで待って取得する。同じプロセス内の解放は即時に起こし、他プロセスの解放は
 * 指数バックオフ（揺らぎ付き）で確認する。固定50ms間隔の全待機者によるDBロック競合を避ける。
 */
export async function acquireShared(coordinator, id, signal, { minMs = ACQUIRE_MIN_WAIT_MS, maxMs = ACQUIRE_MAX_WAIT_MS } = {}) {
  for (let wait = minMs; !coordinator.tryAcquire(id); wait = Math.min(maxMs, wait * 2)) {
    signal?.throwIfAborted();
    const jittered = wait + Math.floor(Math.random() * (wait / 2));
    await (coordinator.nextRelease?.(jittered, signal) ?? delay(jittered, undefined, { signal }));
  }
}

/** 同じOSユーザーのプロセスが存在するか。権限不足（EPERM）は存在扱いにして誤回収しない。 */
export function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

export class Coordinator {
  constructor(dir, { maxConcurrent = 3, maxCalls = 0, staleMs = STALE_MS, heartbeatMs = HEARTBEAT_MS, alive = processAlive,
    persistent = process.platform !== "win32", clock = Date.now } = {}) {
    mkdirSync(dir, { recursive: true });
    this.persistent = persistent;
    this.file = path.join(dir, "control.sqlite");
    this.staleMs = staleMs;
    this.heartbeatMs = heartbeatMs;
    this.alive = alive;
    this.clock = clock;
    this.lastSeen = clock();
    this.awakeSince = -Infinity;
    const limit = Number.isSafeInteger(maxCalls) && maxCalls > 0 ? maxCalls : 0; // 0 = 上限なし
    this.settings = { maxConcurrent, maxCalls: limit };
    this.db(() => {}); // 起動時に表を作り、設定を反映する（#connection）
    this.timer = setInterval(() => this.heartbeat(), heartbeatMs);
    this.timer.unref?.();
  }
  #conn = null;
  #identity = null;
  #readyIdentity = null; // 表の準備を済ませたDBファイル（同じファイルへ毎回準備処理を繰り返さない）
  #statements = new Map();
  #releaseWaiters = new Set();
  #fileIdentity() {
    const st = statSync(this.file, { bigint: true, throwIfNoEntry: false });
    // inodeを持たないファイルシステム（ino=0）でも置換を検出できるよう作成時刻も使う。
    return st ? `${st.dev}:${st.ino}:${st.birthtimeNs}` : null;
  }
  #disconnect() {
    const conn = this.#conn;
    this.#conn = null; this.#identity = null; this.#statements.clear();
    try { conn?.close(); } catch { /* 既に閉じている */ }
  }
  #connection() {
    // 管理操作でDBファイルが削除・置換された場合、古い実体へ書き続けて他プロセスと分断しないよう開き直す。
    if (this.#conn && this.#fileIdentity() !== this.#identity) this.#disconnect();
    if (!this.#conn) {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const conn = new DatabaseSync(this.file);
      try { conn.exec("PRAGMA busy_timeout=5000;"); }
      catch (error) { try { conn.close(); } catch { /* 無視 */ } throw error; }
      this.#conn = conn;
      try {
        // 新しい・置換されたDBファイルだけ表を準備する（開いただけでは空ファイルが未作成の場合がある）。
        if (this.#fileIdentity() === null || this.#fileIdentity() !== this.#readyIdentity) {
          this.#setup(conn);
          this.#readyIdentity = this.#fileIdentity();
        }
      } catch (error) { this.#disconnect(); throw error; }
      this.#identity = this.#fileIdentity();
    }
    return this.#conn;
  }
  /** 接続ごとに表を用意する（削除後に開き直した場合も同じ状態から再開する）。 */
  #setup(conn) {
    conn.exec("BEGIN IMMEDIATE");
    try {
      conn.exec(`CREATE TABLE IF NOT EXISTS control (
        id INTEGER PRIMARY KEY CHECK(id=1), accepted INTEGER NOT NULL,
        maxConcurrent INTEGER NOT NULL, maxCalls INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS leases (
        id TEXT PRIMARY KEY, ownerPid INTEGER NOT NULL, state TEXT NOT NULL, createdAt TEXT NOT NULL);`);
      if (!conn.prepare("PRAGMA table_info(leases)").all().some(c => c.name === "heartbeat"))
        conn.exec("ALTER TABLE leases ADD COLUMN heartbeat TEXT");
      const { maxConcurrent, maxCalls } = this.settings;
      conn.prepare("INSERT OR IGNORE INTO control VALUES (1,0,?,?)").run(maxConcurrent, maxCalls);
      // 同じ配置は同じ設定を使う。起動した設定で上書きする（旧版の永続上限30を引き継がない）。
      conn.prepare("UPDATE control SET maxConcurrent=?, maxCalls=? WHERE id=1").run(maxConcurrent, maxCalls);
      conn.exec("COMMIT");
    } catch (error) {
      try { conn.exec("ROLLBACK"); } catch { /* 自動ロールバック済み */ }
      throw error;
    }
  }
  db(fn) {
    const conn = this.#connection();
    const prepare = sql => {
      let statement = this.#statements.get(sql);
      if (!statement) this.#statements.set(sql, statement = conn.prepare(sql));
      return statement;
    };
    const tx = { prepare, exec: sql => conn.exec(sql) };
    let began = false;
    try {
      conn.exec("BEGIN IMMEDIATE");
      began = true;
      const result = fn(tx);
      conn.exec("COMMIT");
      return result;
    } catch (error) {
      if (began) { try { conn.exec("ROLLBACK"); } catch { /* 自動ロールバック済み */ } }
      // ロック待ち以外の失敗は接続を作り直して次回へ持ち越さない。
      if (!/busy|locked/i.test(String(error?.message))) this.#disconnect();
      throw error;
    } finally {
      if (!this.persistent) this.#disconnect(); // Windows: ファイルを開いたままにしない
    }
  }
  /** 同じプロセス内で枠が解放されるか、ms経過か、取消まで待つ。 */
  nextRelease(ms, signal) {
    return new Promise((resolve, reject) => {
      let timer;
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); this.#releaseWaiters.delete(done); resolve(); };
      const onAbort = () => { clearTimeout(timer); this.#releaseWaiters.delete(done); reject(signal.reason ?? new Error("aborted")); };
      if (signal?.aborted) return onAbort();
      timer = setTimeout(done, ms);
      this.#releaseWaiters.add(done);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  #wakeReleaseWaiters() { for (const wake of [...this.#releaseWaiters]) wake(); }
  /**
   * 時計の飛び（スリープ・復帰など）を検出する。ハートビートは常に動くため、間隔の2倍を超えて
   * 観測が途切れた場合はこのプロセスも停止していた。復帰直後は他プロセスもハートビートを更新できていない。
   */
  #observe(now) {
    if (now - this.lastSeen > this.heartbeatMs * 2 || now < this.lastSeen) this.awakeSince = now;
    this.lastSeen = now;
  }
  /** 所有プロセスが存在しない枠と、ハートビートが途絶えた枠を回収する。回収数を返す。 */
  #reclaim(db) {
    const now = this.clock();
    this.#observe(now);
    // 復帰後、他プロセスがハートビートを更新できる期間（staleMs）が過ぎるまでは更新途絶で回収しない。
    const staleReclaim = now - this.awakeSince > this.staleMs;
    let n = 0;
    for (const l of db.prepare("SELECT id, ownerPid, createdAt, heartbeat FROM leases").all()) {
      const mine = l.ownerPid === process.pid;
      // このインスタンスが使用中の枠は生きている（このコードが動いている）ため、更新途絶で回収しない。
      if (mine && this.owned.has(l.id)) continue;
      const last = Date.parse(l.heartbeat || l.createdAt) || 0;
      const dead = !mine && !this.alive(l.ownerPid);
      if (dead || (staleReclaim && now - last > this.staleMs)) { db.prepare("DELETE FROM leases WHERE id=?").run(l.id); n++; }
    }
    return n;
  }
  #check(db) {
    const c = db.prepare("SELECT accepted,maxCalls FROM control WHERE id=1").get();
    if (c.maxCalls > 0 && c.accepted >= c.maxCalls) throw new Error(`共有の呼び出し上限 (${c.maxCalls}) に達しました`);
  }
  /** このプロセスが現在使っている枠だけを更新する。解放に失敗した枠は更新せず再解放を試み、更新途絶で回収されるようにする。 */
  heartbeat() {
    this.#observe(this.clock());
    try {
      this.db(db => {
        const del = db.prepare("DELETE FROM leases WHERE id=? AND ownerPid=?");
        for (const id of this.pendingRelease) del.run(id, process.pid);
        const beat = db.prepare("UPDATE leases SET heartbeat=? WHERE id=? AND ownerPid=?");
        const now = new Date().toISOString();
        for (const id of this.owned) beat.run(now, id, process.pid);
      });
      const released = this.pendingRelease.size > 0;
      this.pendingRelease.clear();
      if (released) this.#wakeReleaseWaiters();
    } catch { /* 一時的なロック競合は次回 */ }
  }
  owned = new Set();
  pendingRelease = new Set();
  reserve(id) {
    this.db(db => {
      this.#reclaim(db);
      this.#check(db);
      const now = new Date().toISOString();
      db.prepare("INSERT INTO leases (id, ownerPid, state, createdAt, heartbeat) VALUES (?,?,?,?,?)").run(id, process.pid, "waiting", now, now);
      db.prepare("UPDATE control SET accepted=accepted+1 WHERE id=1").run();
    });
    this.owned.add(id);
  }
  charge() {
    this.db(db => {
      this.#check(db);
      db.prepare("UPDATE control SET accepted=accepted+1 WHERE id=1").run();
    });
  }
  tryAcquire(id) {
    return this.db(db => {
      const c = db.prepare("SELECT * FROM control WHERE id=1").get();
      const own = db.prepare("SELECT * FROM leases WHERE id=?").get(id);
      if (!own || own.ownerPid !== process.pid) throw new Error("共有実行枠の所有者が不正です");
      db.prepare("UPDATE leases SET heartbeat=? WHERE id=?").run(new Date().toISOString(), id);
      if (own.state === "running") return true;
      this.#reclaim(db);
      const count = db.prepare("SELECT count(*) AS n FROM leases WHERE state='running'").get().n;
      if (count >= c.maxConcurrent) return false;
      db.prepare("UPDATE leases SET state='running' WHERE id=?").run(id);
      return true;
    });
  }
  /** 解放は例外を投げない。失敗した枠はハートビートを止めて次回再解放し、それでも残れば更新途絶で回収される。 */
  release(id) {
    this.owned.delete(id);
    try { this.db(db => db.prepare("DELETE FROM leases WHERE id=? AND ownerPid=?").run(id, process.pid)); }
    catch { this.pendingRelease.add(id); return false; }
    this.#wakeReleaseWaiters();
    return true;
  }
  status() {
    return this.db(db => {
      const reclaimed = this.#reclaim(db);
      const c = db.prepare("SELECT accepted,maxConcurrent,maxCalls FROM control WHERE id=1").get();
      const leases = db.prepare("SELECT id,ownerPid,state,createdAt,heartbeat FROM leases ORDER BY rowid").all();
      return { ...c, maxCalls: c.maxCalls || null, occupied: leases.filter(l => l.state === "running").length,
        queued: leases.filter(l => l.state === "waiting").length, leases, ...(reclaimed && { reclaimed }) };
    });
  }
  resetBudget() {
    this.db(db => {
      if (db.prepare("SELECT count(*) AS n FROM leases").get().n)
        throw new Error("待機・実行枠があるため受付数をリセットできません");
      db.prepare("UPDATE control SET accepted=0 WHERE id=1").run();
    });
  }
  close() {
    clearInterval(this.timer);
    this.#wakeReleaseWaiters();
    this.#disconnect();
  }
}
