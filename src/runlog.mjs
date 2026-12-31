// 実行記録（JSONL）。モデル別の使用量集計と、観測したモデル名の取得に使う。
import { appendFileSync, readFileSync, mkdirSync, statSync, writeFileSync, renameSync, openSync, readSync, closeSync } from "node:fs";
import path from "node:path";
import { normalizeUsage, addTokens, describeTokens } from "./usage.mjs";

// 本運用で無制限に増えないよう、上限を超えたら新しい側の半分だけ残す（集計・観測モデルは残った範囲で行う）。
const MAX_BYTES = 4 * 1024 * 1024;

export class RunLog {
  constructor(dataDir, { maxBytes = MAX_BYTES } = {}) {
    mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "runs.jsonl");
    this.maxBytes = maxBytes;
    // 読取りキャッシュ。追記だけなら増えた部分だけを解析し、置換（圧縮・他プロセス）を検出したら全体を読み直す。
    this.cached = { identity: null, offset: 0, records: [] };
  }

  // inodeを持たないファイルシステム（ino=0）でも置換を検出できるよう作成時刻も使う。
  #identity(st) { return `${st.dev}:${st.ino}:${st.birthtimeNs}`; }
  #parse(text) {
    return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  }

  compact() {
    try {
      if (statSync(this.file).size <= this.maxBytes) return false;
      const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean);
      const kept = [];
      let size = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        const bytes = Buffer.byteLength(lines[i], "utf8") + 1;
        if (size + bytes > this.maxBytes / 2) break;
        kept.unshift(lines[i]); size += bytes;
      }
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, kept.map(l => `${l}\n`).join(""), { mode: 0o600 });
      renameSync(tmp, this.file); // 置換は一度に行う。同時に追記された数行が失われることはある（記録用途のため許容）
      return true;
    } catch { return false; } // 他プロセスと競合した場合は次回の追記で再試行
  }

  append(rec) {
    // 本文やエラーの部分文字列でも秘密が漏れるため、記録可能なメタデータだけを選ぶ。
    const fields = ["runId", "rootId", "parentRun", "depth", "provider",
      "modelRequested", "modelUsed", "modelsObserved", "effort", "permission", "isolation",
      "phase", "operation", "startedAt", "endedAt", "ok", "status", "timedOut", "errorKind", "durationMs"];
    const entry = Object.fromEntries(fields.filter(k => rec[k] !== undefined).map(k => [k, rec[k]]));
    if (rec.usage && typeof rec.usage === "object")
      entry.usage = Object.fromEntries(Object.entries(rec.usage).filter(([, v]) => typeof v === "number" && Number.isFinite(v)));
    const tokens = normalizeUsage(rec.usage);
    if (tokens) entry.tokens = tokens; // 実行先で項目名が違うため、比較用に共通化した値も残す
    // 記録の失敗（容量不足・権限・削除されたデータフォルダ等）で、実行済みの結果を失わせない。
    try {
      try { appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 }); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        mkdirSync(path.dirname(this.file), { recursive: true });
        appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
      }
    } catch (error) {
      this.failures = (this.failures || 0) + 1;
      try { process.stderr.write(`[multi-agent-mcp] 実行記録を書き込めません: ${error.message}\n`); } catch { /* 無視 */ }
      return false;
    }
    this.compact();
    return true;
  }

  read() {
    let st;
    try { st = statSync(this.file, { bigint: true }); }
    catch { this.cached = { identity: null, offset: 0, records: [] }; return []; }
    const identity = this.#identity(st), size = Number(st.size), c = this.cached;
    if (c.identity === identity && size >= c.offset) {
      if (size > c.offset) {
        // 追記分だけを読む。行の途中で終わる場合は次回へ持ち越す。
        const buffer = Buffer.alloc(size - c.offset);
        const fd = openSync(this.file, "r");
        let read = 0;
        try { while (read < buffer.length) { const n = readSync(fd, buffer, read, buffer.length - read, c.offset + read); if (!n) break; read += n; } }
        finally { closeSync(fd); }
        const end = buffer.lastIndexOf(0x0a, read - 1);
        if (end >= 0) {
          for (const record of this.#parse(buffer.subarray(0, end + 1).toString("utf8"))) c.records.push(record);
          c.offset += end + 1;
        }
      }
      return [...c.records];
    }
    const text = readFileSync(this.file, "utf8");
    const end = text.lastIndexOf("\n") + 1;
    this.cached = { identity, offset: Buffer.byteLength(text.slice(0, end), "utf8"), records: this.#parse(text.slice(0, end)) };
    return [...this.cached.records];
  }

  get(runId) { return this.read().find((r) => r.runId === runId) || null; }

  observedModels(providerId) {
    const s = new Set();
    for (const r of this.read()) if (r.provider === providerId) for (const m of r.modelsObserved || []) s.add(m);
    return [...s];
  }

  summary({ since, provider } = {}) {
    const t = since ? Date.parse(since) : 0;
    if (Number.isNaN(t)) throw new Error("since はISO日時で指定してください");
    const agg = {};
    for (const r of this.read()) {
      if (r.phase !== "end" || Date.parse(r.endedAt) < t || (provider && r.provider !== provider)) continue;
      const k = `${r.provider}/${r.modelUsed || r.modelRequested || "(default)"}`;
      const a = (agg[k] ||= { provider: r.provider, model: r.modelUsed || r.modelRequested || null, runs: 0, ok: 0, failed: 0, timedOut: 0, totalMs: 0, usage: {}, tokens: null });
      a.runs++; r.ok ? a.ok++ : a.failed++; if (r.timedOut) a.timedOut++;
      if (r.errorKind) (a.errorKinds ||= {})[r.errorKind] = (a.errorKinds[r.errorKind] || 0) + 1;
      a.totalMs += r.durationMs || 0;
      for (const [uk, uv] of Object.entries(r.usage || {})) if (typeof uv === "number") a.usage[uk] = (a.usage[uk] || 0) + uv;
      const tokens = r.tokens || normalizeUsage(r.usage); // 旧版の記録には共通化した値が無い
      if (tokens) a.tokens = addTokens(a.tokens, tokens);
    }
    return Object.values(agg).map(a => ({ ...a, tokens: describeTokens(a.tokens) }));
  }
}
