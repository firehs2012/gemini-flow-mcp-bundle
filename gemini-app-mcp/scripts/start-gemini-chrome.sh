#!/usr/bin/env bash
set -euo pipefail

PORT="${GEMINI_CDP_PORT:-9222}"
PROFILE_DIR="${GEMINI_CHROME_PROFILE:-$HOME/.gemini-app-mcp-chrome}"
CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
CDP_ENDPOINT="http://127.0.0.1:${PORT}/json/version"

if [[ ! -x "${CHROME_BIN}" ]]; then
  echo "未找到 Google Chrome: ${CHROME_BIN}" >&2
  exit 1
fi

if curl -sf "${CDP_ENDPOINT}" >/dev/null 2>&1; then
  echo "调试版 Chrome 已在运行 (CDP: http://127.0.0.1:${PORT})。"
  echo "Profile 目录: ${PROFILE_DIR}"
  exit 0
fi

mkdir -p "${PROFILE_DIR}"

nohup "${CHROME_BIN}" \
  --remote-debugging-port="${PORT}" \
  --remote-debugging-address=127.0.0.1 \
  --user-data-dir="${PROFILE_DIR}" \
  --no-first-run \
  "https://gemini.google.com/app" >/dev/null 2>&1 &

for _ in $(seq 1 16); do
  if curl -sf "${CDP_ENDPOINT}" >/dev/null 2>&1; then
    echo "调试版 Chrome 启动成功！"
    echo "CDP 地址: http://127.0.0.1:${PORT}"
    echo "Profile 目录: ${PROFILE_DIR}"
    echo "请在打开的 Chrome 窗口中确认已登录你的 Google 账号（仅需首次登录，后续会自动保留登录态）。"
    exit 0
  fi
  sleep 0.5
done

echo "Chrome 已尝试启动，但 8 秒内未检测到 ${CDP_ENDPOINT} 响应。" >&2
echo "请检查是否被系统弹窗阻拦，或确认端口 ${PORT} 未被其他程序占用。" >&2
exit 1
