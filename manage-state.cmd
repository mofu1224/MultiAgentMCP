@echo off
setlocal
chcp 65001 >nul
rem --no-warnings: node:sqliteの実験的機能の警告で表示が埋もれないようにする
node --no-warnings "%~dp0src\manage-state.mjs" %*
set "result=%errorlevel%"
rem 引数付きの呼出し（エージェント・スクリプト）は待たずに終了コードを返す。
if not "%~1"=="" exit /b %result%
echo.
if not "%result%"=="0" echo Exit code: %result%
pause
exit /b %result%
