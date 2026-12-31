// 実行アダプター契約（共通の子制御 → 各実行先）。
//
// provider.openSession({ model, effort, cwd, permission, env, signal, persist?, resume?, usageBaseline? }) → Session
//   persist: 会話を実行先自身の会話記録へ残す（既定は残さない）。resume: { id, fork, at } で保存済みの会話を再開・分岐する。
// Session:
//   capabilities: { nativeContinuation, modelSwitch, effortSwitch, jsonSchema: "native"|"prompt-validated", persistence }
//   effective:    開始時に実行先が報告した実効値（未報告の値は "unreported" と明示し、検証済みと偽らない）
//   turn({ turnId, prompt, images?, model, effort, jsonSchema, signal, interruptGraceMs, onEvent }) →
//     images: [{ type: MIME, data: base64 }]（session.images対応先だけ）
//     { ok, text, structured?, usage, modelUsed, effective, error?, failure?, changedFiles?, aborted?, broken? }
//     ・changedFiles: 編集用の道具で変えたファイル（シェルのコマンドによる変更は分からない）
//     ・failure: { kind, retryAt? } 実行先が構造化して報告した失敗の種類（src/failure.mjs）
//     ・停止を確認してから解決する（解決まで共有枠を返さない）。
//     ・onEvent({ turnId, type: "turn_started"|"item_completed"|"turn_completed"|"turn_aborted"|"error", ... })
//       type: "activity" は今していること（tool・done・message・plan・retry。child-control/activity.mjs）。状態は変えない
//       interactiveの会話では "question"（key, items, respond）を親が受理したらtrueを返す。撤回は "question_withdrawn"（key）。
//     ・broken: 会話を継続できない理由（取消後に停止せず強制終了した、通信が壊れた等）
//   close() → 子プロセスの終了を待つ。
//   以下は対応する実行先だけが持つ（capabilities.sessionのresume・fork・steer・commandsで公開する）:
//   alive / pid / nativeId / usageBaseline / checkpoint / previousIds: 生存・再開に使う会話ID（未確定はnull）・累計使用量・
//     直近の応答の位置（分岐先の resume.at に使う。未観測はundefined）・消去等で離れた旧ID
//   backgroundTasks / onFollowUp: ターンが終わっても子が背景で続けている作業と、それが終わって子が自発的に返した応答
//     { turnId（直前のターン）, text, ok, usage } の受取り口
//   steer({ turnId, text }): 実行中のターンへ追加指示を渡す。受け付けられなければ例外。結果は同じターンにまとめる
//   command({ name, args, ...turnと同じ }): ハーネスのコマンドを1件実行する。戻り値はturnと同じ
//   listCommands(): 実行できるコマンドの一覧
//
// 実行先固有のCLI/APIはアダプター内に閉じ込め、子制御はモデル推論・認証・ツールに結合しない。

/** 入力を子へ送る前に取り消されたターンの結果（会話は壊れていないため継続できる）。 */
export const cancelledBeforeInput = () => ({ ok: false, aborted: true, error: "入力を送る前に取り消されました" });

/** 中断要求→猶予内に停止しなければ強制終了。どちらでも停止確認後に解決する。 */
export function awaitTurn(ended, { signal, interrupt, kill, graceMs = 5000 }) {
  return new Promise(resolve => {
    let timer, settled = false, killing = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      Promise.resolve().then(interrupt).catch(() => { /* 停止済み・未開始 */ });
      timer = setTimeout(async () => {
        killing = true; // 強制終了に伴う通信切断は、停止確認後の結果で上書きする
        try { await kill(); } catch { /* 停止済み */ }
        finish({ ok: false, aborted: true, error: "取消後に実行先が停止しなかったため子プロセスを終了しました",
          broken: "取消後の停止を確認できず子プロセスを強制終了しました" });
      }, graceMs);
    };
    ended.then(
      result => finish({ ...result, aborted: !!(result.aborted || signal?.aborted) }),
      error => killing || finish({ ok: false, aborted: !!signal?.aborted, error: error.message, broken: `実行先が異常終了しました: ${error.message}` }));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/**
 * 改行区切りJSONの読取り。壊れた行は無視せず呼出し側へ渡す。
 * 末尾に改行の無い最終行もストリーム終了時に渡す（結果行の取りこぼしでターンが終わらない状態を作らない）。
 * 1チャンクに多数の行があっても残りを毎行コピーしない。行処理の例外でサーバー全体を落とさない。
 * 改行の無い長い行も新しいチャンクだけを走査する（全体の再走査・連結で行長の2乗の時間をかけない）。
 * maxLineChars を超える行は捨てて診断を出す（文字列長の上限による例外でサーバー全体を落とさない）。
 */
export const MAX_LINE_CHARS = 64 * 1024 * 1024;
export function lineReader(stream, onLine, { maxLineChars = MAX_LINE_CHARS } = {}) {
  // 改行が来るまでのチャンクは連結せず配列に積む（連結した文字列の再走査・平坦化を毎チャンク行わない）。
  let pending = [], pendingChars = 0, skipping = false;
  stream.setEncoding("utf8");
  const diagnose = message => { try { process.stderr.write(`[multi-agent-mcp] ${message}\n`); } catch { /* stderrも閉じている */ } };
  const emit = raw => {
    const line = raw.trim();
    if (!line) return;
    try { onLine(line); }
    catch (error) { diagnose(`行の処理に失敗しました: ${error?.message || error}`); }
  };
  const hold = part => {
    if (skipping || !part) return;
    if (pendingChars + part.length > maxLineChars) {
      diagnose(`上限（${maxLineChars}文字）を超える行を読み捨てました`);
      pending = []; pendingChars = 0; skipping = true; // 次の改行まで読み捨てる
      return;
    }
    pending.push(part); pendingChars += part.length;
  };
  stream.on("data", chunk => {
    let start = 0, index;
    while ((index = chunk.indexOf("\n", start)) >= 0) {
      const part = chunk.slice(start, index);
      if (skipping) skipping = false;
      else if (pending.length) { pending.push(part); emit(pending.join("")); pending = []; pendingChars = 0; }
      else emit(part);
      start = index + 1;
    }
    hold(start ? chunk.slice(start) : chunk);
  });
  stream.on("end", () => {
    const rest = skipping ? "" : pending.join("");
    pending = []; pendingChars = 0;
    emit(rest);
  });
}
