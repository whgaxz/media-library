@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 没有找到 node，请先安装 Node.js 18 或更高版本：https://nodejs.org
  pause
  exit /b 1
)

echo 正在启动图档资料库...
start "" http://localhost:8090
node server.js
pause