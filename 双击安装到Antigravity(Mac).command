#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

# 兼容 Finder 双击启动时未加载 Homebrew / nvm / fnm / Volta PATH 的情况
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.fnm:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先前往 https://nodejs.org 安装 Node.js v22 或更高版本。"
  read -n 1 -s -r -p "按任意键关闭窗口..."
  echo ""
  exit 1
fi

node "./install.mjs"

echo ""
read -n 1 -s -r -p "按任意键关闭窗口..."
echo ""
