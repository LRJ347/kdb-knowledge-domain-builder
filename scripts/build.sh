#!/bin/bash
# KDB pbuilder build（DSH 插件构建声明 —— dev_build_plugin 通道入口）。
# 标准格式（dsh-super-injector 生成器同款）：DSH_CHECKOUT 探测（可选）→ 本地 node_modules tsc 编译 src/ → lib/。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# DSH_CHECKOUT 探测：环境变量 → 常见路径（仅当本地依赖缺失时用于 @types/node 兜底）
CHECKOUT="${DSH_CHECKOUT:-}"
if [ -z "$CHECKOUT" ]; then
  for candidate in "$HOME/dsh-harness" "$HOME/dsh" "$HOME/.dsh/dsh-harness" "/c/deepseek-harness" "/d/deepseek-harness"; do
    if [ -d "$candidate/packages" ]; then CHECKOUT="$candidate"; break; fi
  done
fi

# tsc 优先本地（已 pnpm install）；否则用 checkout 的
TSC="$(pwd)/node_modules/.bin/tsc"
if [ ! -x "$TSC" ] && [ ! -f "$TSC.cmd" ] && [ -n "$CHECKOUT" ]; then
  TSC="$CHECKOUT/node_modules/.bin/tsc"
fi
if [ ! -x "$TSC" ] && [ ! -f "$TSC.cmd" ]; then
  echo "build: tsc not found (local node_modules or DSH_CHECKOUT)" >&2
  exit 1
fi

echo "=== Building src → lib (tsc: $TSC) ==="
"$TSC" -p tsconfig.json
echo "=== Build complete (lib/ ready) ==="
