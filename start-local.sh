#!/usr/bin/env bash
# 本地图档资料库 · Linux/macOS 一键启动（离线可用）
cd "$(dirname "$0")" || exit 1
export PORT="${PORT:-18190}"
export HOST="${HOST:-127.0.0.1}"
export DATA_DIR="$PWD/data"
export MEDIA_DIR="$PWD/media"
export BACKUP_DIR="$PWD/backups"
export AUTH_MODE="off"
export MEDIA_SERVE="node"
export MAX_UPLOAD_MB="${MAX_UPLOAD_MB:-200}"
export DEDUP_MODE="reuse"
export BACKUP_KEEP="3"
exec node server.js
