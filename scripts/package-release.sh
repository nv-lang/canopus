#!/bin/sh
# Зачем: собрать релизный комплект продукта одной командой (задача 248): машины продукта не вшиты в
#     программу, сервер читает их из machines/product рядом с собой, поэтому комплект — это программа и
#     эта папка; руками её не собирают, а собранное проверяет страж.
# Проверяет: target/canopus.exe есть (с --build собирает его nova build);
#     папка комплекта пуста или её нет; кладёт программу и machines/product: dialog.alula.json,
#     dialog.alula.md, work-mode.*, family-approval.*, journal.md и libs/ (без tests/, без чата chat.*);
#     затем зовёт стража scripts/guards/check-release-kit.py --kit на собранной папке.
# Не проверяет: что программа собрана из этого дерева без --build, что nova в PATH (без --build не нужна).
# Правило: задача 248; AGENTS.md п.14 (не должно быть ручных команд там, где их может сделать программа).
#     Движок Whisper и зависимости веб-терминала собираются одновременно с nova build (задача 377):
#     эти работы от компилятора не зависят; при сбое любой из трёх работ комплект не выдаётся.
#     Программа собирается с NOVA_MULTI_TU=1 — раздельная компиляция по модулям Oracle 0.1.13
#     (задача 382, слово владельца 2026-12-06): чистая сборка ~52 с против ~166 с одним модулем.
#
# Использование: sh scripts/package-release.sh <папка комплекта> [--build] [--linux]
# Код 0 — комплект собран и страж зелёный; иначе — строка FAIL и код 1 (2 — неверные аргументы).
set -u

kit=""
build=0
platform=windows
for arg in "$@"; do
  case "$arg" in
    --build) build=1 ;;
    --linux) platform=linux ;;
    -*) echo "FAIL: предпосылка: неизвестный аргумент $arg"; exit 2 ;;
    *) if [ -n "$kit" ]; then echo "FAIL: предпосылка: папка комплекта названа дважды"; exit 2; fi; kit=$arg ;;
  esac
done
[ -n "$kit" ] || { echo "FAIL: предпосылка: назовите папку комплекта: sh scripts/package-release.sh <папка> [--build] [--linux]"; exit 2; }

root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "FAIL: предпосылка: запустите из рабочего дерева репозитория git"; exit 1; }
PYTHON=${PYTHON:-python}
here=$(cd "$(dirname "$0")" && pwd)
program=canopus.exe
engine=whisper-server.exe
if [ "$platform" = linux ]; then
  program=canopus
  engine=whisper-server
fi

if [ -e "$kit" ] && [ -n "$(ls -A "$kit" 2>/dev/null)" ]; then
  echo "FAIL: предпосылка: папка комплекта $kit не пуста"; exit 1
fi
work=$(mktemp -d) || { echo "FAIL: рабочая папка не создаётся"; exit 1; }
trap 'rm -rf -- "$work"; kill $engine_job $web_job 2>/dev/null' EXIT
engine_job=""; web_job=""
mkdir -p "$work/engine" || exit 1

# Независимые от программы работы стартуют первыми и идут, пока собирается программа.
sh "$root/tools/stt/package-engine.sh" "$work/engine" "$engine" > "$work/engine.log" 2>&1 &
engine_job=$!
for manifest in package.json package-lock.json; do
  cp "$root/src/web/$manifest" "$work/" || exit 1
done
npm ci --prefix "$work" --omit=dev --no-audit --no-fund > "$work/web.log" 2>&1 &
web_job=$!

if [ "$build" = 1 ]; then
  (cd "$root" && NOVA_MULTI_TU=1 nova build --mode release src/canopus.nv -o "target/$program") || { echo "FAIL: nova build canopus"; exit 1; }
fi
[ -f "$root/target/$program" ] || { echo "FAIL: предпосылка: нет target/canopus.exe; соберите (--build)"; exit 1; }
wait "$engine_job" || { cat "$work/engine.log"; echo "FAIL: движок Whisper не собран"; exit 1; }
engine_job=""
wait "$web_job" || { cat "$work/web.log"; echo "FAIL: зависимости веб-терминала не установлены"; exit 1; }
web_job=""

mkdir -p "$kit/machines/product/libs" || { echo "FAIL: папка $kit не создаётся"; exit 1; }
mkdir -p "$kit/docs/routes" || exit 1
for route in fast full interactive planning; do
  cp "$root/docs/routes/$route.md" "$kit/docs/routes/" || exit 1
done
cp "$root/target/$program" "$kit/" || { echo "FAIL: программа не скопирована"; exit 1; }
mv "$work/engine/whisper" "$kit/whisper" || { echo "FAIL: движок Whisper не собран"; exit 1; }
cp "$root/tools/stt/manifest.json" "$kit/stt-manifest.json" || exit 1
cp "$root/src/server/stt-model-download.mjs" "$kit/" || exit 1
for preparation_asset in kimi-preparation.mjs kimi-preparation.md preparation-research.mjs; do
  cp "$root/src/server/$preparation_asset" "$kit/$preparation_asset" || exit 1
done
cp "$root/src/server/preparation-agent.mjs" "$kit/preparation-agent.mjs" || { echo "FAIL: встроенный адаптер Подготовки не скопирован"; exit 1; }
# Shared task adapter has no dependency on the plugin host or native OpenCode.
mkdir -p "$kit/scripts/zcode-acp" "$kit/scripts/task-store" || exit 1
cp "$root/scripts/start-live.ps1" "$kit/start.ps1" || exit 1
for asset in scripts/native-acp-catalog.mjs scripts/hub-health-probe.mjs scripts/zai-acp.mjs scripts/acp-silence.mjs scripts/hub-processes.ps1 scripts/zcode-acp/package.json scripts/zcode-acp/package-lock.json scripts/task-store.mjs scripts/task-store/shared-task-store.ts scripts/task-store/shared-task-config.ts scripts/task-store/shared-task-snapshot.ts scripts/task-store/task-numbers.ts scripts/task-store/task-assignment.ts; do
  cp "$root/$asset" "$kit/$asset" || { echo "FAIL: shared task adapter not copied: $asset"; exit 1; }
done
mkdir -p "$kit/web/fonts" || exit 1
"$PYTHON" - "$root" "$kit" "$work" <<'PYTHON' || exit 1
import json
from pathlib import Path
from shutil import copy2
import sys

root, kit, build = map(Path, sys.argv[1:4])
web = root / "src/web"
manifest = json.loads((web / "terminal-runtime.json").read_text(encoding="utf-8"))

def copy(source_file, target_file):
    target_file.parent.mkdir(parents=True, exist_ok=True)
    copy2(source_file, target_file)

for name in manifest:
    copy(build / "node_modules" / name, kit / "web/node_modules" / name)
for item in web.iterdir():
    if item.is_file() and item.suffix in (".js", ".css", ".html", ".svg", ".png"):
        copy(item, kit / "web" / item.name)
for directory in ("fonts", "provider-icons"):
    for item in (web / directory).iterdir():
        if item.is_file():
            copy(item, kit / "web" / directory / item.name)
PYTHON
if [ -f "$root/scripts/checks.toml" ]; then
  for asset in checks.toml task-check.py task-check.Dockerfile; do
    cp "$root/scripts/$asset" "$kit/scripts/" || exit 1
  done
  policy=$("$PYTHON" -I "$root/scripts/task-check.py" --policy-paths) || exit 1
  # Windows Python writes CRLF even when the caller is Git Bash.
  cr=$(printf '\r')
  while IFS= read -r asset; do
    asset=${asset%"$cr"}
    mkdir -p "$(dirname "$kit/scripts/$asset")" || exit 1
    cp "$root/scripts/$asset" "$kit/scripts/$asset" || exit 1
  done <<EOF
$policy
EOF
fi
for name in dialog.alula.json dialog.alula.md work-mode.alula.json work-mode.alula.md family-approval.alula.json family-approval.alula.md journal.md; do
  cp "$root/machines/product/$name" "$kit/machines/product/" || { echo "FAIL: machines/product/$name не скопирован"; exit 1; }
done
for lib in "$root"/machines/product/libs/*.alula.md; do
  [ -f "$lib" ] || continue
  cp "$lib" "$kit/machines/product/libs/" || { echo "FAIL: $lib не скопирован"; exit 1; }
done

"$PYTHON" "$here/guards/check-release-kit.py" --root "$root" --kit "$kit" || { echo "FAIL: страж комплекта красный"; exit 1; }
echo "комплект: $kit"
