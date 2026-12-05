#!/bin/sh
# Зачем: воспроизводимые замеры чистой release-сборки Канопуса для задачи 377 — чистая сборка,
#     повторная без изменений, пересборка после маленького изменения исходника и упаковка комплекта.
# Проверяет: каждая сборка — та же команда, что в scripts/package-release.sh --build (nova build
#     --mode release src/canopus.nv -o target/canopus.exe --timeout 900); чистая сборка идёт с пустым
#     target (кэш сгенерированного C и собранные библиотеки Nova удалены); в пересборке строка
#     `canopus: ${reason}` в src/canopus.nv получает метку и метка находится в бинарнике; в журнал идёт
#     нагрузка машины, время, CPU, код возврата и фазы компилятора (NOVA_PERF_TIMER=1).
# Не проверяет: одинаковость нагрузки между запусками — её судят по колонке load журнала.
# Правило: задача 377; чужие окна машины не останавливаются, замеры идут по одной сборке за раз.
#
# Использование: из корня рабочего дерева:
#     NOVA=<исполняемый файл nova> sh docs/tasks/377-release-build-speed/measure.sh <метка> <заходы> [kit]
#     kit — дополнительно мерить упаковку sh scripts/package-release.sh <папка> --linux (без --build).
# Журнал: target/377-measure/<метка>.jsonl, строка JSON на запуск; сводка — на stdout; код 0, если все
#     сборки собрались и метки найдены, иначе 1.
set -u

label=${1:?метка}
rounds=${2:?число заходов}
want_kit=${3:-}
root=$(git rev-parse --show-toplevel) || exit 2
NOVA=${NOVA:?исполняемый файл nova}
out=$root/target/377-measure
mkdir -p "$out" || exit 2
src=src/canopus.nv
line=$(grep -n 'err.write("canopus: ${reason}' "$src" | cut -d: -f1)
[ -n "$line" ] || { echo "FAIL: строка изменения не найдена в $src"; exit 2; }
cp "$src" "$out/canopus.nv.orig" || exit 2
restore() { cp "$out/canopus.nv.orig" "$src"; }
trap restore EXIT
sha=$(git rev-parse HEAD)
version=$("$NOVA" --version 2>&1 | head -1)
loadavg() { cut -d' ' -f1 /proc/loadavg; }

# build <вид> <заход> <номер изменения или 0>
build() {
  kind=$1; round=$2; n=$3
  if [ "$n" != 0 ]; then
    sed -i "${line}s/err.write(\"canopus: /err.write(\"canopus-377-${label}-${n}: /" "$src"
  fi
  log=$out/$label-$kind$round.log
  load_before=$(loadavg)
  started=$(date '+%F %T')
  /usr/bin/time -f 'WALL %e USER %U SYS %S' env NOVA_PERF_TIMER=1 "$NOVA" build --mode release "$src" -o target/canopus.exe --timeout 900 > "$log" 2>&1
  rc=$?
  wall=$(sed -n 's/^WALL \([0-9.]*\) USER \([0-9.]*\) SYS \([0-9.]*\)$/\1 \2 \3/p' "$log")
  marker=0
  if [ "$n" != 0 ] && [ -f target/canopus.exe ]; then
    if grep -q "canopus-377-${label}-${n}: " target/canopus.exe; then marker=1; fi
  fi
  phases=$(grep '^__PERF__ ' "$log" | awk '{s[$2]+=$3} END{for(k in s) printf "%s=%.1f,", k, s[k]/1e9}')
  size=0
  [ -f target/canopus.exe ] && size=$(stat -c %s target/canopus.exe)
  printf '{"label":"%s","kind":"%s","round":%d,"change":%d,"at":"%s","sha":"%s","nova":"%s","rc":%d,"wall":%s,"user":%s,"sys":%s,"marker":%d,"size":%s,"load_before":%s,"load_after":%s,"phases":"%s"}\n' \
    "$label" "$kind" "$round" "$n" "$started" "$sha" "$version" "$rc" ${wall:-0 0 0} "$marker" "$size" "$load_before" "$(loadavg)" "$phases" >> "$out/$label.jsonl"
  echo "$kind$round change=$n rc=$rc wall=${wall%% *} load=$load_before"
  [ "$rc" = 0 ] || failed=1
}

kit_run() {
  round=$1
  kit=$root/target/377-measure/kit-$label-$round
  rm -rf "$kit"
  # Упаковка --linux ждёт target/canopus; программа та же, что собрала последняя сборка.
  cp "$root/target/canopus.exe" "$root/target/canopus" || exit 2
  log=$out/$label-kit$round.log
  load_before=$(loadavg)
  /usr/bin/time -f 'WALL %e USER %U SYS %S' env PYTHON=python3 sh scripts/package-release.sh "$kit" --linux > "$log" 2>&1
  rc=$?
  wall=$(sed -n 's/^WALL \([0-9.]*\) USER \([0-9.]*\) SYS \([0-9.]*\)$/\1 \2 \3/p' "$log")
  files=0; [ -d "$kit" ] && files=$(find "$kit" -type f | wc -l)
  bytes=0; [ -d "$kit" ] && bytes=$(du -sb "$kit" | cut -f1)
  printf '{"label":"%s","kind":"kit","round":%d,"change":0,"at":"%s","sha":"%s","nova":"%s","rc":%d,"wall":%s,"user":%s,"sys":%s,"marker":0,"files":%s,"bytes":%s,"load_before":%s,"load_after":%s,"phases":""}\n' \
    "$label" "$round" "$(date '+%F %T')" "$sha" "$version" "$rc" ${wall:-0 0 0} "$files" "$bytes" "$load_before" "$(loadavg)" >> "$out/$label.jsonl"
  echo "kit$round rc=$rc wall=${wall%% *} files=$files load=$load_before"
  [ "$rc" = 0 ] || failed=1
  rm -rf "$kit"
}

failed=0
i=1
while [ "$i" -le "$rounds" ]; do
  # Чистая сборка: пустой target (кэш сгенерированного C и собранные библиотеки Nova).
  rm -rf target/.nova-cache target/libuv-cache target/canopus.exe
  build clean "$i" 0
  build nochange "$i" 0
  if [ -n "$want_kit" ]; then kit_run "$i"; fi
  restore
  build change "$i" "$i"
  [ -f "$out/$label.jsonl" ] && grep -q "\"kind\":\"change\",\"round\":$i,\"change\":$i,.*\"marker\":1" "$out/$label.jsonl" || failed=1
  i=$((i + 1))
done
restore
trap - EXIT
python3 - "$out/$label.jsonl" <<'PYTHON'
import json, statistics, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
for kind in ("clean", "nochange", "change", "kit"):
    pick = [r for r in rows if r["kind"] == kind]
    if not pick:
        continue
    walls = [r["wall"] for r in pick]
    print(f"{kind}: median={statistics.median(walls):.1f}s n={len(walls)} runs={' '.join(f'{w:.1f}' for w in walls)}")
    for r in pick:
        load = f" load={r['load_before']}"
        print(f"  round={r['round']} wall={r['wall']:.1f} user={r['user']:.1f} rc={r['rc']}{load} {r['phases']}")
PYTHON
exit $failed
