// Antigravity CLI（agy、Googleアカウントのログイン）プロバイダー。公式CLIのヘッドレスprint modeだけで呼び出す。
// モデル一覧は `agy models` から実行時取得する。モデルIDがEffortを含む（例: <model>-high）ため、Effortは指定しない。
import { runProcess, resolveCommand } from "../proc.mjs";
import { openAgyProcess, openAgySession, AGY_HOME } from "../adapters/agy-stream.mjs";

export function parseAgyModels(stdout) {
  const models = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9][A-Za-z0-9._:-]*)\t(.+)$/);
    if (m && !models.some(x => x.id === m[1]))
      models.push({ id: m[1], displayName: m[2].trim(), efforts: [], defaultEffort: null, extra: { effortInModelId: true } });
  }
  if (!models.length) throw new Error("agy models の出力からモデルを取得できません");
  return models;
}

export default function create(id, cfg = {}) {
  if (cfg.extraArgs != null && (!Array.isArray(cfg.extraArgs) || cfg.extraArgs.length))
    throw new Error("agy-cliのextraArgsは固定制御を上書きできるため使用できません");
  return createAgyProvider(id, { command: cfg.command || "agy" });
}

/** 試験用の起動前置引数（node＋模擬CLI）とagyの保存先は、config.jsonからは指定できない。 */
export function createAgyProvider(id, { command = "agy", prefixArgs = [], home = AGY_HOME } = {}) {
  return {
    id,
    type: "agy-cli",
    description: "Google Antigravity CLI（agy。Google アカウントのログインを使用）。ヘッドレスのprint modeで呼び出すツール実行可能なエージェント。",
    // read-onlyはagyの権限規則（deny）で編集・コマンド・MCP・ブラウザ操作を拒否する。workspace-writeは表現できないため非対応。
    capabilities: { tools: true, fileAccess: true, executionControl: "provider-native", brokered: false,
      jsonSchema: true, permissions: ["full-access", "read-only"],
      session: { adapter: "agy print stream-json", permissions: ["full-access"], nativeContinuation: true,
        modelSwitch: false, effortSwitch: false, persistence: "deleted-on-close", jsonSchema: "prompt-validated" } },
    openSession: opts => openAgySession({ ...opts, command, prefixArgs, home }),

    async available() {
      return resolveCommand(command) ? { ok: true } : { ok: false, reason: `${command} が PATH にありません` };
    },

    async listModels() {
      const r = await runProcess({ command, args: [...prefixArgs, "models"], timeoutMs: 60000 });
      if (r.code !== 0 || r.timedOut) throw new Error(`agy models 失敗: ${r.stderr.slice(0, 500) || `exit=${r.code}`}`);
      return parseAgyModels(r.stdout);
    },

    /** 単発実行（制限権限・replay継続）。起動→initで照合→1ターン→終了→会話記録の削除。 */
    async run({ model, effort, prompt, cwd, permission, timeoutMs, jsonSchema, env, signal, onProgress }) {
      const deadline = AbortSignal.timeout(timeoutMs || 600000);
      const runSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      // agyの--json-schemaはルートがobjectのSchemaだけを受け付ける。それ以外は指示＋Runner側の検証で扱う。
      const nativeSchema = jsonSchema?.type === "object" ? jsonSchema : undefined;
      let session;
      try {
        session = await openAgyProcess({ command, prefixArgs, home, model, effort, cwd, permission, env, signal: runSignal, jsonSchema: nativeSchema });
      } catch (error) {
        return { ok: false, error: error.message, proc: { aborted: !!signal?.aborted, timedOut: deadline.aborted } };
      }
      onProgress?.({ stage: "process-started" });
      let res, warning;
      try {
        res = await session.turn({ turnId: "run", prompt, model, jsonSchema: nativeSchema ? undefined : jsonSchema,
          signal: runSignal, interruptGraceMs: 5000 });
      } catch (error) {
        res = { ok: false, error: error.message };
      } finally {
        warning = await session.close().catch(error => `agyの終了を確認できません: ${error.message}`);
      }
      return { ok: !!res.ok, text: res.text ?? "", structured: res.structured, usage: res.usage || {},
        toolUsage: res.toolUsage || {}, modelUsed: res.modelUsed || null, effective: res.effective,
        ...(res.error && { error: res.error }), ...(warning && { warnings: [warning] }),
        proc: { aborted: !!signal?.aborted, timedOut: deadline.aborted } };
    },
  };
}
