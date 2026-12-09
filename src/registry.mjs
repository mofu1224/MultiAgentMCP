// プロバイダー登録とモデル一覧のキャッシュ。プロバイダー種別は src/providers/<type>.mjs を動的に読み込む。
import path from "node:path";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ROOT } from "./config.mjs";
import { isolationError } from "./control.mjs";

const ERROR_RETRY_MS = 5000;

export class Registry {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.providers = new Map();
    this.cache = new Map(); // providerId -> {at, models, error}
    this.inflight = new Map(); // providerId -> 取得中のPromise（同時要求で一覧取得のCLIを重複起動しない）
    this.forcedAt = new Map(); // providerId -> 未知モデルによる強制再取得の時刻
  }

  async init() {
    for (const [id, pc] of Object.entries(this.cfg.providers)) {
      if (pc.enabled === false) continue;
      const file = pc.module ? path.resolve(ROOT, pc.module) : path.join(ROOT, "src", "providers", `${pc.type}.mjs`);
      if (!existsSync(file)) { this.providers.set(id, { id, type: pc.type, broken: `プロバイダー種別 ${pc.type} の実装がありません` }); continue; }
      const mod = await import(pathToFileURL(file).href);
      this.providers.set(id, mod.default(id, pc));
    }
  }

  get(id) {
    const p = this.providers.get(id);
    if (!p) throw new Error(`未知のプロバイダー: ${id}（利用可能: ${[...this.providers.keys()].join(", ")}）`);
    if (p.broken) throw new Error(p.broken);
    return p;
  }

  async describeProviders() {
    // 各プロバイダーの確認は独立しているため並列に行う（順序は登録順のまま）。
    return Promise.all([...this.providers.values()].map(async p => {
      if (p.broken) return { id: p.id, type: p.type, available: false, reason: p.broken };
      const a = await Promise.resolve().then(() => p.available()).catch((e) => ({ ok: false, reason: e.message }));
      const blocked = isolationError(p);
      return { id: p.id, type: p.type, description: p.description, available: a.ok,
        executionAvailable: a.ok && !blocked, executionBlockedReason: blocked,
        reason: a.reason, capabilities: p.capabilities };
    }));
  }

  async models(providerId, { refresh = false } = {}) {
    const p = this.get(providerId);
    const c = this.cache.get(providerId);
    // 取得失敗は短時間だけ保持し、一時的な失敗で全実行を長時間止めない。
    const ttl = c?.error ? Math.min(ERROR_RETRY_MS, this.cfg.policy.modelCacheTtlMs) : this.cfg.policy.modelCacheTtlMs;
    if (!refresh && c && Date.now() - c.at < ttl) return c;
    // 取得中なら同じ結果を共有する（並列実行の検証ごとに一覧取得プロセスを起動しない）。
    const running = this.inflight.get(providerId);
    if (running) return running;
    const fetching = (async () => {
      await null; // 同期例外でも登録前にfinallyが走らないよう、必ず一度非同期へ移る
      try {
        const models = await p.listModels({ observed: this.log.observedModels(providerId) });
        const entry = { at: Date.now(), models, error: null };
        this.cache.set(providerId, entry);
        return entry;
      } catch (e) {
        const previous = this.cache.get(providerId);
        const entry = { at: Date.now(), models: previous?.models || [], error: e.message, stale: !!previous };
        this.cache.set(providerId, entry);
        return entry;
      } finally { if (this.inflight.get(providerId) === fetching) this.inflight.delete(providerId); }
    })();
    this.inflight.set(providerId, fetching);
    return fetching;
  }

  async findModel(providerId, modelId) {
    const { models, error, at } = await this.models(providerId);
    let m = models.find((x) => x.id === modelId);
    if (!m) { // 改名・追加直後の可能性があるので一度だけ強制再取得
      // 未知モデルの指定が続いても、取得直後・短時間内の再取得は繰り返さない。
      const now = Date.now();
      const fresh = !error && now - (at || 0) < ERROR_RETRY_MS;
      const forcedRecently = now - (this.forcedAt.get(providerId) || 0) < ERROR_RETRY_MS;
      if (fresh || forcedRecently) return { model: null, known: models.map((x) => x.id), error };
      this.forcedAt.set(providerId, Date.now());
      const r = await this.models(providerId, { refresh: true });
      m = r.models.find((x) => x.id === modelId);
      return { model: m || null, known: r.models.map((x) => x.id), error: r.error };
    }
    return { model: m, known: models.map((x) => x.id), error };
  }
}
