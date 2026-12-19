#!/usr/bin/env bash
# Сборка одного исполняемого файла (SEA) — так был собран TwitchGrowth.exe в репозитории.
#
# Использование:
#   bash scripts/build-sea.sh [выходной_файл] [путь_к_node_бинарнику_цели]
#
# Примеры:
#   # exe для текущей ОС из установленного Node:
#   bash scripts/build-sea.sh TwitchGrowth.exe
#   # Windows exe из-под Linux/macOS: сначала скачайте node.exe для Windows
#   # (например, npm pack node-win-x64@22.23.5) и укажите его третьим аргументом:
#   bash scripts/build-sea.sh TwitchGrowth.exe /tmp/node.exe
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${1:-TwitchGrowth.exe}"
TARGET_NODE="${2:-$(command -v node)}"

echo "==> Бандаж приложения в один файл (esbuild)..."
npx -y esbuild server.js --bundle --platform=node --target=node22 --format=cjs --outfile=sea-bundle.cjs

echo "==> Генерация SEA blob..."
node --experimental-sea-config sea-config.json

echo "==> Копирую бинарник Node: $TARGET_NODE -> $OUT"
cp "$TARGET_NODE" "$OUT"
chmod +x "$OUT" 2>/dev/null || true

echo "==> Инжект блоба (postject)..."
EXTRA=""
if [ "$(uname -s)" = "Darwin" ]; then EXTRA="--macho-segment-name NODE_SEA"; fi
npx -y postject "$OUT" NODE_SEA_BLOB sea-prep.blob \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 $EXTRA

echo "==> Готово: $OUT"
echo "    Запуск: ./$OUT   (откроется браузер на http://localhost:3100, PORT меняет порт)"
