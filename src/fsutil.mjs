// 設定・許可リスト等の読み書きの共通処理。
import { readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";

/** UTF-8で読み、先頭のBOM（Windowsの一部エディター・PowerShell 5.1が付ける）を除く。 */
export function readTextFile(file) {
  return readFileSync(file, "utf8").replace(/^﻿/, "");
}

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * 一時ファイルへ書いてから置き換え、読み手に書きかけを見せない。Windowsではウイルス対策・同期ソフト・
 * エディターの監視が一時的にファイルを掴み置換が失敗することがあるため短く再試行し、失敗時は一時ファイルを残さない。
 */
export function writeFileAtomic(file, text, { attempts = 5, retryDelayMs = 50 } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { flush: true });
  for (let attempt = 1; ; attempt++) {
    try { renameSync(tmp, file); return; }
    catch (error) {
      if (attempt >= attempts || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) {
        try { rmSync(tmp, { force: true }); } catch { /* 残っても次回の書込みで上書きする */ }
        throw error;
      }
      sleepSync(retryDelayMs * attempt);
    }
  }
}
