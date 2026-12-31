// プロセス実行の共通処理（Windows の .cmd/.ps1 解決・タイムアウト時のツリー終了）
import { spawn, execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, accessSync, statSync, rmSync, constants } from "node:fs";
import path from "node:path";

const cache = new Map();

// 子の終了後もstdioを握り続ける孫（バックグラウンド起動など）でcloseが永久に来ない場合、この猶予後にパイプを切り離して完了させる。
export const STDIO_GRACE_MS = 2000;
// 出力の進捗通知はチャンクごとではなく、この間隔でまとめる（イベント履歴・MCP通知の量を抑える）。
export const OUTPUT_PROGRESS_INTERVAL_MS = 1000;

// 起動中の子プロセス。サーバーが異常終了・強制終了した場合も子孫を残さないよう、exit時に同期で終了させる。
const live = new Set();
let exitHookInstalled = false;
function track(child) {
  live.add(child);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => { for (const c of live) killTree(c, { sync: true }); });
  }
  child.once("close", () => live.delete(child));
}
/** 診断用: 終了を確認していない子プロセス数。 */
export function liveProcessCount() { return live.size; }

function executable(file) {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/** PATH のディレクトリ順にコマンドを解決する。.cmd はシェル経由で起動する */
export function resolveCommand(name) {
  // PATHが変わった場合は再探索し、削除・移動されたCLIのキャッシュは使わない。
  const key = `${process.env.PATH || ""}\0${name}`;
  const hit = cache.get(key);
  if (hit && existsSync(hit.file)) return hit;
  cache.delete(key);
  let result = null;
  if (path.isAbsolute(name)) {
    if (existsSync(name)) result = { file: name, shell: /\.(cmd|bat)$/i.test(name) };
  } else if (process.platform === "win32") {
    const dirs = (process.env.PATH || "").split(";").filter(Boolean);
    // 拡張子付きの指定（codex.exe 等）はそのまま探し、拡張子なしは .exe → .cmd → .bat の順で探す。
    const exts = /\.(exe|cmd|bat)$/i.test(name) ? [""] : [".exe", ".cmd", ".bat"];
    outer: for (const d of dirs) {
      for (const ext of exts) {
        const f = path.join(d, name + ext);
        if (existsSync(f)) { result = { file: f, shell: !/\.exe$/i.test(f) }; break outer; }
      }
    }
  } else if (name.includes("/")) {
    // 相対パス指定は作業ディレクトリ基準（whichと同じ扱い）。
    const f = path.resolve(name);
    if (executable(f)) result = { file: f, shell: false };
  } else {
    // whichを同期起動せずPATHを直接走査する（イベントループを止めず、whichの無い環境でも動く）。
    for (const d of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
      const f = path.resolve(d, name);
      if (executable(f)) { result = { file: f, shell: false }; break; }
    }
  }
  if (result) cache.set(key, result); // 見つからない結果は保持せず、後から導入したCLIを再起動なしで検出する
  return result;
}

// cmd.exe経由の起動では引用符内でも % が展開され、改行でコマンドが分断される。安全に表現できない引数は拒否する。
const quoteWin = (a) => {
  const s = String(a);
  if (/[%!"&|<>^\r\n]/.test(s)) throw new Error("cmd.exe経由で安全に表現できない引数です。CLIの実体を直接指定してください");
  return /^[\w\-.:\\/=,@+]+$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`;
};

/** プロセスツリーを強制終了する。Windowsのtaskkillは既定で非同期に起動し、イベントループを止めない。 */
export function killTree(child, { sync = false } = {}) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const args = ["/pid", String(child.pid), "/T", "/F"];
    if (sync) { try { execFileSync("taskkill", args, { stdio: "ignore", windowsHide: true }); } catch { /* 終了済み */ } }
    else execFile("taskkill", args, { windowsHide: true }, () => { /* 終了済みでも失敗扱いにしない */ });
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* 終了済み */ } }
  }
}

/**
 * 一時フォルダを削除する。Windowsで子孫がまだ使用中の場合などに失敗しても例外を投げず、
 * finally節で実行結果を削除失敗の例外に置き換えない。削除できたかを返す。
 */
export function removeTempDir(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); return true; }
  catch (error) {
    try { process.stderr.write(`[multi-agent-mcp] 一時フォルダを削除できませんでした: ${dir} (${error?.code || error?.message})\n`); } catch { /* stderrも閉じている */ }
    return false;
  }
}

/** npmラッパーを実体へ解決する。cmd.exeによる%展開・引用符変形と8191文字制限を避ける。 */
export function resolveLaunch(command, args = []) {
  let resolved = resolveCommand(command);
  if (!resolved) throw new Error(`コマンドが見つかりません: ${command}`);
  if (resolved.shell && process.platform === "win32") {
    const wrapper = readFileSync(resolved.file, "utf8");
    // npmのラッパー（"%_prog%" "%dp0%\node_modules\…"）と、pnpm等のcmd-shim形式（"%~dp0\node.exe" "%~dp0\…\x.js"）。
    const match = wrapper.match(/"%_prog%"\s+"%dp0%\\(node_modules\\[^"\r\n]+\.(?:m?js|cjs))"\s+%\*/i)
      || wrapper.match(/"%~dp0\\?([^"%\r\n]+\.(?:m?js|cjs))"\s+%\*/i);
    const native = wrapper.match(/"%dp0%\\(node_modules\\[^"\r\n]+\.exe)"\s+%\*/i);
    if (match) {
      const script = path.resolve(path.dirname(resolved.file), match[1]);
      if (existsSync(script)) {
        const localNode = path.join(path.dirname(resolved.file), "node.exe");
        args = [script, ...args];
        resolved = { file: existsSync(localNode) ? localNode : process.execPath, shell: false };
      }
    } else if (native) {
      const file = path.resolve(path.dirname(resolved.file), native[1]);
      if (existsSync(file)) resolved = { file, shell: false };
    }
  }
  return { ...resolved, args };
}

function spawnResolved(resolved, opts) {
  if (resolved.shell && /[%"\r\n]/.test(resolved.file))
    throw new Error("cmd.exe経由で安全に表現できないコマンドパスです。CLIの実体を直接指定してください");
  const child = resolved.shell
    ? spawn(`"${resolved.file}" ${resolved.args.map(quoteWin).join(" ")}`, [], { ...opts, shell: true })
    : spawn(resolved.file, resolved.args, opts);
  track(child);
  return child;
}

/**
 * 子の終了（exit）後、stdioが閉じないまま猶予を過ぎたらパイプを切り離してcloseを発生させる。
 * 子孫がパイプを継承したまま残ると、Nodeのcloseは永久に来ず枠を返せなくなるため。戻り値は切り離したかの参照。
 */
function detachStdioAfterExit(child, graceMs) {
  const state = { detached: false };
  let timer;
  child.once("exit", () => {
    timer = setTimeout(() => {
      state.detached = true;
      // POSIXでは子が作ったプロセスグループに残る子孫を終了させ、切り離し後に追跡できない子孫を残さない
      // （独自にグループ・セッションを作った子孫は対象外）。Windowsは終了済みの親からツリーを辿れない。
      if (process.platform !== "win32") killTree(child);
      for (const stream of [child.stdin, child.stdout, child.stderr]) { try { stream?.destroy(); } catch { /* 閉鎖済み */ } }
    }, graceMs);
    timer.unref?.();
  });
  child.once("close", () => clearTimeout(timer));
  return state;
}

/**
 * 継続会話用の長寿命プロセス。stdin/stdoutは呼出し側が扱い、stop()はプロセスツリー終了を待つ。
 * 長いJSONは引数でなくstdinで渡す前提（cmd経由の8191文字問題を避ける）。
 */
export function spawnLongLived({ command, args = [], cwd, env, inheritEnv = true, stdioGraceMs = STDIO_GRACE_MS }) {
  const resolved = resolveLaunch(command, args);
  const child = spawnResolved(resolved, { cwd, env: { ...(inheritEnv ? process.env : {}), ...env },
    windowsHide: true, detached: process.platform !== "win32" });
  detachStdioAfterExit(child, stdioGraceMs);
  let ended = false;
  const exited = new Promise(resolve => {
    child.on("close", (code, sig) => { ended = true; resolve({ code, signal: sig }); });
    child.on("error", error => { ended = true; resolve({ code: null, error: error.message }); });
  });
  child.stdin.on("error", () => { /* 子が先に終了した場合 */ });
  return {
    child,
    exited,
    get alive() { return !ended && child.exitCode === null && child.signalCode === null; },
    async stop({ graceMs = 3000 } = {}) {
      if (ended || child.exitCode !== null || child.signalCode !== null) return exited;
      try { child.stdin.end(); } catch { /* 既に閉じている */ }
      const waitForExit = async ms => {
        let timer;
        try { return await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, ms, "timeout"); })]); }
        finally { clearTimeout(timer); }
      };
      if (await waitForExit(graceMs) !== "timeout") return exited;
      killTree(child);
      // 強制終了後も終了を確認できなければ呼出し側へ失敗を返す（枠・予約は保守的に保持される）。
      if (await waitForExit(10000) === "timeout") throw new Error("子プロセスの終了を確認できません");
      return exited;
    },
  };
}

/**
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, timedOut:boolean, aborted:boolean, durationMs:number}>}
 */
/** onLine: 標準出力を行ごとに、届いた時点で受け取る（JSON Linesを出すCLIの途中経過用。結果のstdoutには影響しない）。 */
export function runProcess({ command, args = [], stdin, cwd, env, inheritEnv = true, timeoutMs = 600000, signal, onProgress, onLine,
  maxOutputBytes = 20 * 1024 * 1024, stdioGraceMs = STDIO_GRACE_MS, progressIntervalMs = OUTPUT_PROGRESS_INTERVAL_MS }) {
  let resolved;
  try { resolved = resolveLaunch(command, args); } catch (error) { return Promise.reject(error); }
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const opts = { cwd, env: { ...(inheritEnv ? process.env : {}), ...env }, windowsHide: true, detached: process.platform !== "win32" };
    const child = spawnResolved(resolved, opts);
    const stdio = detachStdioAfterExit(child, stdioGraceMs);
    const progress = event => { try { onProgress?.(event); } catch { /* 通知失敗で子を再起動しない */ } };
    progress({ stage: "process-started", pid: child.pid });
    let stdout = "", stderr = "", timedOut = false, aborted = false, truncated = false;
    // 出力の進捗はストリーム別に累計し、一定間隔でまとめて通知する（終了時に残りを必ず通知）。
    const pendingBytes = { stdout: 0, stderr: 0 };
    let lastOutputAt = 0;
    const flushOutput = force => {
      if (!onProgress || (!force && Date.now() - lastOutputAt < progressIntervalMs)) return;
      lastOutputAt = Date.now();
      for (const stream of ["stdout", "stderr"]) {
        if (!pendingBytes[stream]) continue;
        progress({ stage: "output", stream, bytes: pendingBytes[stream] });
        pendingBytes[stream] = 0;
      }
    };
    // チャンク境界で分割された多バイト文字（日本語等）を壊さないよう、ストリーム側でUTF-8を復号する。
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let partial = "";
    const feedLines = chunk => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop();
      if (partial.length > 1024 * 1024) partial = ""; // 途中経過用のため、異常に長い行は追わない
      for (const line of lines) { try { if (line.trim()) onLine(line); } catch { /* 途中経過の処理失敗で実行を止めない */ } }
    };
    child.stdout.on("data", (d) => {
      if (onLine) feedLines(d);
      if (stdout.length < maxOutputBytes) stdout += d; else truncated = true;
      pendingBytes.stdout += d.length; flushOutput(false);
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < maxOutputBytes) stderr += d; else truncated = true;
      pendingBytes.stderr += d.length; flushOutput(false);
    });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => { aborted = true; killTree(child); };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on("error", (e) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(e); });
    child.on("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      flushOutput(true);
      resolve({ code, ...(exitSignal && { signal: exitSignal }), stdout, stderr, timedOut, aborted,
        ...(truncated && { truncated: true }), ...(stdio.detached && { stdioDetached: true }), durationMs: Date.now() - started });
    });
    child.stdin.on("error", () => { /* 子が先に終了した場合 */ });
    if (stdin != null) child.stdin.write(stdin);
    child.stdin.end();
  });
}
