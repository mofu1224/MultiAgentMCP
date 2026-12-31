// 保存する会話（persist）の台帳。サーバーの再起動・異常終了・自動解放の後に同じ会話を再開するため、
// 会話IDと実行先の会話ID・作業場所・モデル等だけを共有DBへ残す。依頼・応答の本文は保存しない
// （本文は実行先CLI自身の会話記録にある）。
// 1つの会話を同時に使えるのは1つのサーバーだけ。所有者はPIDとハートビートで生存を示し、消えた所有者の会話は引き継げる。

export class SessionStore {
  constructor(coordinator, { ownerId, maxRecords = 500, heartbeatMs = coordinator.heartbeatMs } = {}) {
    this.coordinator = coordinator;
    this.ownerId = ownerId;
    this.maxRecords = maxRecords;
    this.owned = new Set();
    this.timer = setInterval(() => this.heartbeat(), heartbeatMs);
    this.timer.unref?.();
  }

  #db(fn) {
    return this.coordinator.db(db => {
      // DBファイルが削除・置換された場合も、次の操作で表を作り直す。
      db.exec(`CREATE TABLE IF NOT EXISTS saved_sessions (
        id TEXT PRIMARY KEY, ownerPid INTEGER, ownerId TEXT, heartbeat INTEGER,
        updatedAt TEXT NOT NULL, data TEXT NOT NULL)`);
      return fn(db);
    });
  }

  /** 別の生きたサーバーが使用中か。PIDが消えたか、ハートビートが途絶えた所有者は使用中とみなさない。 */
  #inUse(row) {
    if (!row.ownerId || row.ownerId === this.ownerId) return false;
    const { alive, clock, staleMs, awakeSince } = this.coordinator;
    if (row.ownerPid !== process.pid && !alive(row.ownerPid)) return false;
    // スリープ復帰直後は、生きている所有者もハートビートを更新できていない。
    const now = clock();
    return !(now - awakeSince > staleMs && now - (row.heartbeat || 0) > staleMs);
  }
  #parse(row) {
    try { const data = JSON.parse(row.data); return data && typeof data === "object" ? data : null; } catch { return null; }
  }

  /** 会話を保存・更新し、このサーバーの所有にする。 */
  save(id, data) {
    this.#db(db => {
      const row = db.prepare("SELECT * FROM saved_sessions WHERE id=?").get(id);
      if (row && this.#inUse(row)) throw new Error("この会話は別のMCPサーバーが使用中です");
      db.prepare(`INSERT INTO saved_sessions (id, ownerPid, ownerId, heartbeat, updatedAt, data) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET ownerPid=excluded.ownerPid, ownerId=excluded.ownerId,
        heartbeat=excluded.heartbeat, updatedAt=excluded.updatedAt, data=excluded.data`)
        .run(id, process.pid, this.ownerId, this.coordinator.clock(), new Date().toISOString(), JSON.stringify(data));
      if (!row) this.#prune(db);
    });
    this.owned.add(id);
  }
  /** 上限を超えたら、使用中でない古い台帳から消す（実行先の会話記録には触れない）。 */
  #prune(db) {
    let excess = db.prepare("SELECT count(*) AS n FROM saved_sessions").get().n - this.maxRecords;
    if (excess <= 0) return;
    for (const row of db.prepare("SELECT * FROM saved_sessions ORDER BY updatedAt").all()) {
      if (excess <= 0) break;
      if (row.ownerId === this.ownerId || this.#inUse(row)) continue;
      db.prepare("DELETE FROM saved_sessions WHERE id=?").run(row.id);
      excess--;
    }
  }

  /** 会話を引き継ぐ。無ければnull、別の生きたサーバーが使用中なら例外。 */
  claim(id) {
    const data = this.#db(db => {
      const row = db.prepare("SELECT * FROM saved_sessions WHERE id=?").get(id);
      if (!row) return null;
      if (this.#inUse(row)) throw new Error("この会話は別のMCPサーバーが使用中です。そのサーバーで閉じてから再開してください");
      const parsed = this.#parse(row);
      if (!parsed) return null;
      db.prepare("UPDATE saved_sessions SET ownerPid=?, ownerId=?, heartbeat=? WHERE id=?")
        .run(process.pid, this.ownerId, this.coordinator.clock(), id);
      return parsed;
    });
    if (data) this.owned.add(id);
    return data;
  }

  /** 所有せずに読む（分岐元の参照用）。 */
  peek(id) {
    const row = this.#db(db => db.prepare("SELECT * FROM saved_sessions WHERE id=?").get(id));
    return row ? this.#parse(row) : null;
  }

  release(id) {
    this.owned.delete(id);
    // 解放に失敗しても、ハートビートの途絶かプロセス終了で引き継げるようになる。
    try { this.#db(db => db.prepare("UPDATE saved_sessions SET ownerPid=NULL, ownerId=NULL WHERE id=? AND ownerId=?").run(id, this.ownerId)); }
    catch { return false; }
    return true;
  }

  /** 実行先で削除する直前に、このサーバーが引き続き所有していることを確かめる。 */
  renew(id) {
    return this.#db(db => db.prepare("UPDATE saved_sessions SET heartbeat=? WHERE id=? AND ownerId=?")
      .run(this.coordinator.clock(), id, this.ownerId)).changes > 0;
  }

  remove(id) {
    this.owned.delete(id);
    return this.#db(db => db.prepare("DELETE FROM saved_sessions WHERE id=? AND ownerId=?").run(id, this.ownerId)).changes > 0;
  }

  list() {
    return this.#db(db => db.prepare("SELECT * FROM saved_sessions ORDER BY updatedAt DESC").all())
      .flatMap(row => {
        const data = this.#parse(row);
        return data ? [{ conversationId: row.id, ...data, updatedAt: row.updatedAt, inUse: this.#inUse(row) }] : [];
      });
  }

  heartbeat() {
    if (!this.owned.size) return;
    try {
      this.#db(db => {
        const beat = db.prepare("UPDATE saved_sessions SET heartbeat=? WHERE id=? AND ownerId=?");
        for (const id of this.owned) beat.run(this.coordinator.clock(), id, this.ownerId);
      });
    } catch { /* 一時的なロック競合は次回 */ }
  }

  close() {
    clearInterval(this.timer);
    for (const id of [...this.owned]) this.release(id);
  }
}
