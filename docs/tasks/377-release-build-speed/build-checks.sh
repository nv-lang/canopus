#!/bin/sh
# Зачем: проверки результата сборки Канопуса в release — задача 377, пункт карточки о бинарнике: изменение
#     исходника и зависимости попадает в результат, сбой восстанавливается корректно, устаревших артефактов нет.
# Проверяет: (1) пустой кэш — сборка без попадания, повтор без изменений — попадание; (2) метка в исходнике —
#     без попадания, метка в бинарнике, после возврата исходника — попадание; (3) другая версия зависимости в
#     nova.lock.toml (nova update) — без попадания, прежний замок — попадание; (4) ошибка типов — сбой без
#     записи в кэш и прежний бинарник на месте, после исправления — попадание; (5) packaging со сбоем сборки не
#     выдаёт комплект и не подкладывает устаревшую программу.
# Не проверяет: содержимое кэша других окон машины — каталог target/ этого дерева; поведение программы
#     (его проверяет smoke, result.md).
# Правило: задача 377. nova.lock.toml и src/canopus.nv возвращаются как были (trap).
#
# Использование: из корня рабочего дерева, с nova в PATH:
#     sh docs/tasks/377-release-build-speed/build-checks.sh <папка для журналов>
# Кэш target/.nova-cache и target/canopus.exe очищаются в начале. Код 0 — все ожидания выполнены; иначе 1;
# каждая проверка печатает `<имя> rc=<код> wall=<с> OK|FAIL`.
set -u

out=${1:?папка журналов}
root=$(git rev-parse --show-toplevel) || exit 2
NOVA=${NOVA:-nova}
mkdir -p "$out" || exit 2
lock=nova.lock.toml
src=src/canopus.nv
git diff --quiet -- "$lock" "$src" || { echo "FAIL: $lock или $src изменены — нужны чистыми"; exit 2; }
cp "$lock" "$out/lock.orig" && cp "$src" "$out/src.orig" || exit 2
restore() { cp "$out/lock.orig" "$lock"; cp "$out/src.orig" "$src"; }
trap restore EXIT
line=$(grep -n 'err.write("canopus: ${reason}' "$src" | cut -d: -f1)
failed=0
verdict() { [ "$1" = 1 ] && echo OK || echo "FAIL (ожидалось $2)"; }

# build <имя> <ожидание: hit|miss|fail> [аргументы nova…]
build() {
  name=$1; expect=$2; shift 2
  log=$out/$name.log
  before=$(md5sum target/canopus.exe 2>/dev/null | cut -c1-32)
  /usr/bin/time -f 'WALL %e' "$NOVA" build --mode release "$src" -o target/canopus.exe --timeout 900 "$@" > "$log" 2>&1
  rc=$?
  wall=$(sed -n 's/^WALL \([0-9.]*\)$/\1/p' "$log")
  hit=$(grep -c 'build cache hit' "$log")
  after=$(md5sum target/canopus.exe 2>/dev/null | cut -c1-32)
  case $expect in
    hit) ok=$([ "$rc" = 0 ] && [ "$hit" = 1 ] && echo 1 || echo 0) ;;
    miss) ok=$([ "$rc" = 0 ] && [ "$hit" = 0 ] && echo 1 || echo 0) ;;
    fail) ok=$([ "$rc" != 0 ] && [ "$hit" = 0 ] && [ "$before" = "$after" ] && [ -n "$after" ] && echo 1 || echo 0) ;;
  esac
  [ "$ok" = 1 ] || failed=1
  echo "$name rc=$rc wall=${wall:-?} hit=$hit binary_changed=$([ "$before" != "$after" ] && echo yes || echo no) $(verdict $ok $expect)"
}

edit() { sed -i "${line}s/err.write(\"canopus: /err.write(\"canopus-377-$1: /" "$src"; }
marker() { grep -c "canopus-377-$1: " target/canopus.exe; }

# (1) пустой кэш.
rm -rf target/.nova-cache target/libuv-cache target/canopus.exe
build 01-empty-cache miss
build 01b-unchanged hit
# (2) изменение исходника.
edit src
build 02-source-changed miss
mk=$(marker src); [ "$mk" -ge 1 ] || failed=1
echo "02-marker-in-binary count=$mk $(verdict $([ "$mk" -ge 1 ] && echo 1 || echo 0) метка)"
restore
build 03-source-restored hit
# (3) зависимость: nova update переписывает замок на новые версии из тех же диапазонов.
"$NOVA" update > "$out/update.log" 2>&1 || { echo "nova update failed"; exit 1; }
if git diff --quiet -- "$lock"; then
  echo "03-dependency-changed пропуск: nova update не изменил замок"
else
  build 03-dependency-changed miss
  cp "$out/lock.orig" "$lock"
  build 04-dependency-restored hit
fi
# (4) сбой: строка с ошибкой типов в main.
cp "$src" "$out/src.clean"
printf '\nfn probe_377_broken() -> int { ro x int = "not a number"; x }\n' >> "$src"
build 05-type-error fail
cp "$out/src.clean" "$src"
build 06-after-fix hit
# (5) устаревшая программа: packaging с --build при ошибке типов не выдаёт комплект.
printf '\nfn probe_377_broken() -> int { ro x int = "not a number"; x }\n' >> "$src"
kit=$root/target/377-stale-kit
rm -rf "$kit"
sh scripts/package-release.sh "$kit" --build --linux > "$out/07-stale-kit.log" 2>&1
rc=$?
[ "$rc" = 1 ] && [ ! -e "$kit" ] && grep -q "FAIL: nova build canopus" "$out/07-stale-kit.log" && ok=1 || ok=0
[ "$ok" = 1 ] || failed=1
echo "07-stale-kit rc=$rc kit_exists=$([ -e "$kit" ] && echo yes || echo no) $(verdict $ok отказа без комплекта)"
cp "$out/src.clean" "$src"
restore
trap - EXIT
exit $failed
