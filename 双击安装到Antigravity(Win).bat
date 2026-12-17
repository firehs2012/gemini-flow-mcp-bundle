@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [错误] 未检测到 Node.js，请先前往 https://nodejs.org 安装 Node.js v22 或更高版本并勾选 Add to PATH。
  pause
  exit /b 1
)

node "%~dp0install.mjs"
echo.
pause
