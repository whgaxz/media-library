#!/usr/bin/env bash
# 图档资料库 · 本地版启动脚本（macOS / Linux）
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "没有找到 node，请先安装 Node.js 18 或更高版本：https://nodejs.org"
  exit 1
fi

echo "正在启动图档资料库…"
exec node server.js