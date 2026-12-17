@echo off
rem Codex / Claude Code / OpenCode へユーザー単位で登録する（VS Code Copilotにも登録する場合は --vscode）。
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24以上が見つかりません。インストールしてから再実行してください。
  popd
  if "%~1"=="" pause
  exit /b 1
)
node "%~dp0src\register-hosts.mjs" %*
set "result=%errorlevel%"
popd
rem 引数付きの呼出し（エージェント・スクリプト）は待たずに終了コードを返す。
if not "%~1"=="" exit /b %result%
echo.
if not "%result%"=="0" echo Exit code: %result%
pause
exit /b %result%
