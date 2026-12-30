// プロバイダー登録とモデル一覧のキャッシュ。プロバイダー種別は src/providers/<type>.mjs を動的に読み込む。
import path from "node:path";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { ROOT } from "./config.mjs";
import { isolationError } from "./control.mjs";

const ERROR_RETRY_MS = 5000;
const LIMITS_TTL_MS = 60000; // 照会のたびにCLIを起動しない

export class Registry {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.providers = new Map();
    this.cache = new Map(); // providerId -> {at, models, error}
    this.inflight = new Map(); // providerId -> 取得中のPromise（同時要求で一覧取得のCLIを重複起動しない）
    this.limitsCache = new Map(); // providerId -> {at, promise}
    this.forcedAt = new Map(); // providerId -> 未知モデルによる強制再取得の時刻
  }

  async init() {
    for (const [id, pc] of Object.entries(this.cfg.providers)) {
      if (pc.enabled === false) continue;
      // 1件の設定・実装の不備でサーバー全体を起動不能にせず、そのプロバイダーだけを利用不可として報告する。
      const broken = reason => this.providers.set(id, { id, type: pc.type, broken: reason });
      if (!pc.module && !/^[A-Za-z0-9][\w-]*$/.test(String(pc.type))) { broken(`プロバイダー種別 ${pc.type} が不正です`); continue; }
      const file = pc.module ? path.resolve(ROOT, pc.module) : path.join(ROOT, "src", "providers", `${pc.type}.mjs`);
      if (!existsSync(file)) { broken(`プロバイダー種別 ${pc.type} の実装がありません`); continue; }
      try {
        const mod = await import(pathToFileURL(file).href);
        if (typeof mod.default !== "function") throw new Error("default exportがプロバイダー生成関数ではありません");
        const provider = mod.default(id, pc);
        if (!provider || typeof provider.available !== "function" || typeof provider.listModels !== "function")
          throw new Error("プロバイダー実装に必要なavailable/listModelsがありません");
        this.providers.set(id, provider);
      } catch (error) { broken(`プロバイダー ${id} を初期化できません: ${error.message}`); }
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
        const listed = await p.listModels({ observed: this.log.observedModels(providerId) });
        // 形の壊れた一覧で検証を内部例外にしない。配列でなければ取得失敗（以前の正常な一覧を保持）とし、
        // idの無い個別の項目は選択できないため除く（1件の不備で全モデルを使えなくしない）。
        if (!Array.isArray(listed)) throw new Error("モデル一覧の形式が不正です（配列が必要）");
        const models = listed.filter(m => m && typeof m === "object" && typeof m.id === "string" && m.id);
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

  /** 契約の利用枠。取得できない理由も含めて返し、例外は投げない。失敗は短時間だけ保持する。 */
  async limits(providerId) {
    const cached = this.limitsCache.get(providerId);
    if (cached && Date.now() - cached.at < cached.ttl) return cached.promise;
    const entry = { at: Date.now(), ttl: LIMITS_TTL_MS };
    entry.promise = (async () => {
      try {
        const provider = this.get(providerId);
        if (typeof provider.limits !== "function") return { available: false, reason: "この実行先は利用枠を報告しません" };
        const ready = await provider.available();
        if (!ready.ok) return { available: false, reason: ready.reason };
        return { ...(await provider.limits({ cwd: tmpdir() })), checkedAt: new Date().toISOString() };
      } catch (error) {
        entry.ttl = ERROR_RETRY_MS;
        return { available: false, reason: String(error.message).slice(0, 500) };
      }
    })();
    this.limitsCache.set(providerId, entry);
    return entry.promise;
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
