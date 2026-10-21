#!/usr/bin/env bash
# 用 WSL 内原生 node/pnpm 构建 deb。
# 两个坑（都实测过）：
# 1. 必须用干净 PATH：Windows 的 PATH 会被 WSL 继承，其中 /mnt/e/.../npm 带 CRLF
#    会让 bash 报 "bad interpreter"，且会命中 Windows 侧 pnpm shim。
# 2. pnpm 必须用 npm 装到 node 前缀下的绝对路径，不能用 PATH 查找。
set -euo pipefail

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
NODE_DIR="$HOME/.local/node-v22.23.2-linux-x64"
export PATH="$NODE_DIR/bin:$HOME/.cargo/bin:$PATH"

DST="$HOME/ompdesktop"
cd "$DST"

echo "node: $(command -v node) -> $(node -v)"
echo "npm: $(command -v npm) -> $(npm -v)"

PNPM="$NODE_DIR/bin/pnpm"
if [ ! -x "$PNPM" ]; then
  echo "== 安装 pnpm 12.5.1 =="
  npm i -g pnpm@12.5.1 2>&1 | tail -3
fi
echo "pnpm: $PNPM -> $("$PNPM" -v)"

if [ "${1:-}" = "clean" ]; then
  echo "== 清理 node_modules =="
  rm -rf node_modules
fi

echo "== 安装依赖 =="
"$PNPM" install --frozen-lockfile 2>&1 | tail -10

echo "== 构建 deb =="
"$PNPM" tauri:build:linux 2>&1 | tail -30
