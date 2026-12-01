#!/bin/sh
# Зачем: воспроизводимые замеры сборки Канопуса для задачи 363 — чистая сборка, сборка без изменений и
#     пересборки после одинакового маленького изменения исходника, по режимам dev и release.
# Проверяет: каждая сборка — та же команда, что в README (nova build --mode <режим> src/canopus.nv
#     -o target/canopus.exe --timeout 900); в пересборке строка `canopus: ${reason}` в src/canopus.nv
#     получает режим и номер захода, и метка находится в бинарнике (кэш C компилятора не зависит от
#     режима, поэтому одна и та же правка в dev и release дала бы в release попадание в кэш dev); в журнал идёт нагрузка машины, время,
#     CPU, код возврата и фазы компилятора (NOVA_PERF_TIMER=1).
# Не проверяет: одинаковость нагрузки между запусками — её судят по колонке load журнала.
# Правило: задача 363; чужие окна машины не останавливаются, замеры идут по одной сборке за раз.
#
# Использование: из корня рабочего дерева, с nova в PATH:
#     sh docs/tasks/363-rebuild-speed/measure.sh <метка> <режимы: dev,release> <число пересборок>
#     NOVA=<путь к nova> — другой исполняемый файл компилятора (по умолчанию — из PATH).
# Журнал: target/363-measure/<метка>-<режим>.jsonl, сводка — на stdout; код 0, если все сборки
#     собрались и метки найдены, иначе 1.
set -u

label=${1:?метка}
modes=${2:?режимы, например dev,release}
changes=${3:?число пересборок}
root=$(git rev-parse --show-toplevel) || exit 2
NOVA=${NOVA:-nova}
out=$root/target/363-measure
mkdir -p "$out" || exit 2
src=src/canopus.nv
line=$(grep -n 'err.write("canopus: ${reason}' "$src" | cut -d: -f1)
[ -n "$line" ] || { echo "FAIL: строка изменения не найдена в $src"; exit 2; }
cp "$src" "$out/canopus.nv.orig" || exit 2
restore() { cp "$out/canopus.nv.orig" "$src"; }
trap restore EXIT
sha=$(git rev-parse HEAD)
version=$("$NOVA" --version 2>&1 | head -1)

# build <режим> <вид> <номер изменения или 0>
build() {
  mode=$1; kind=$2; n=$3
  if [ "$n" != 0 ]; then
    sed -i "${line}s/err.write(\"canopus: /err.write(\"canopus-363-${mode}-${n}: /" "$src"
  fi
  log=$out/$label-$mode-$kind$n.log
  load_before=$(cut -d' ' -f1 /proc/loadavg)
  started=$(date '+%F %T')
  /usr/bin/time -f 'WALL %e USER %U SYS %S' env NOVA_PERF_TIMER=1 "$NOVA" build --mode "$mode" "$src" -o target/canopus.exe --timeout 900 > "$log" 2>&1
  rc=$?
  wall=$(sed -n 's/^WALL \([0-9.]*\) USER \([0-9.]*\) SYS \([0-9.]*\)$/\1 \2 \3/p' "$log")
  marker=0
  if [ "$n" != 0 ] && [ -f target/canopus.exe ]; then
    if grep -q "canopus-363-${mode}-${n}: " target/canopus.exe; then marker=1; fi
  fi
  phases=$(grep '^__PERF__ ' "$log" | awk '{s[$2]+=$3} END{for(k in s) printf "%s=%.1f,", k, s[k]/1e9}')
  printf '{"label":"%s","mode":"%s","kind":"%s","change":%d,"at":"%s","sha":"%s","nova":"%s","rc":%d,"wall":%s,"user":%s,"sys":%s,"marker":%d,"load_before":%s,"load_after":%s,"phases":"%s"}\n' \
    "$label" "$mode" "$kind" "$n" "$started" "$sha" "$version" "$rc" ${wall:-0 0 0} "$marker" "$load_before" "$(cut -d' ' -f1 /proc/loadavg)" "$phases" >> "$out/$label-$mode.jsonl"
  echo "$mode $kind$n rc=$rc wall=${wall%% *}"
  [ "$rc" = 0 ] || failed=1
}

failed=0
for mode in $(echo "$modes" | tr ',' ' '); do
  # Чистая сборка: пустой target (кэш сгенерированного C и собранные библиотеки Nova).
  rm -rf target/.nova-cache target/libuv-cache target/canopus.exe
  build "$mode" clean 0
  build "$mode" nochange 0
  i=1
  while [ "$i" -le "$changes" ]; do
    restore
    build "$mode" change "$i"
    [ -f "$out/$label-$mode.jsonl" ] && grep -q "\"kind\":\"change\",\"change\":$i,.*\"marker\":1" "$out/$label-$mode.jsonl" || failed=1
    i=$((i + 1))
  done
done
restore
trap - EXIT
python3 - "$out" "$label" "$modes" "$changes" <<'PYTHON'
import json, sys, statistics
out, label, modes, changes = sys.argv[1], sys.argv[2], sys.argv[3].split(","), int(sys.argv[4])
for mode in modes:
    rows = [json.loads(l) for l in open(f"{out}/{label}-{mode}.jsonl")]
    pick = lambda kind: [r for r in rows if r["kind"] == kind]
    med = lambda kind: statistics.median(r["wall"] for r in pick(kind))
    print(f"{label} {mode}: clean={med('clean'):.1f}s nochange={med('nochange'):.1f}s "
          f"change median={med('change'):.1f}s (n={len(pick('change'))}: {' '.join(f"{r['wall']:.1f}" for r in pick('change'))})")
    for r in rows:
        print(f"  {r['kind']}{r['change']} wall={r['wall']:.1f} user={r['user']:.1f} rc={r['rc']} marker={r['marker']} load={r['load_before']} {r['phases']}")
PYTHON
exit $failed
