#!/bin/sh
# Зачем: проверки кэша сгенерированного C компилятора Nova (target/.nova-cache) на сборке Канопуса — задача 363,
#     пункт карточки о сохранении результата и повторном запуске.
# Проверяет: (1) пустой кэш — сборка, повтор без изменений — попадание; (2) другая версия зависимости в
#     nova.lock.toml — промах и сборка; (3) прежняя версия — попадание; (4) флаг кодогенерации --no-field-cache —
#     попадание, хотя сгенерированный C отличается (дефект Nova: ключ кэша не включает флаги field-cache,
#     носитель — nova-carrier.md); (5) прежний флаг — попадание; (6) ошибка типов — сбой без записи в кэш и прежний
#     бинарник на месте; (7) после исправления — попадание (текст равен собранному в (1)), повтор — попадание;
#     (8) две параллельные сборки разных входов — обе собираются, каждая со своей меткой, затем попадание.
# Не проверяет: содержимое кэша других окон машины — каталог target/ этого дерева.
# Правило: задача 363. nova.lock.toml и src/canopus.nv возвращаются как были (trap).
#
# Использование: из корня рабочего дерева, с nova в PATH, после чистой рабочей копии:
#     sh docs/tasks/363-rebuild-speed/cache-checks.sh <папка для журналов>
# Кэш target/.nova-cache очищается в начале. Код 0 — все ожидания выполнены; иначе 1; каждая проверка печатает `<имя> rc=<код> wall=<с> OK|FAIL`.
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

# build <имя> <ожидание: hit|miss|fail> [аргументы nova…]
build() {
  name=$1; expect=$2; shift 2
  log=$out/$name.log
  before=$(md5sum target/canopus.exe 2>/dev/null | cut -c1-32)
  /usr/bin/time -f 'WALL %e' "$NOVA" build --mode dev "$src" -o target/canopus.exe "$@" > "$log" 2>&1
  rc=$?
  wall=$(sed -n 's/^WALL \([0-9.]*\)$/\1/p' "$log")
  hit=$(grep -c 'build cache hit' "$log")
  after=$(md5sum target/canopus.exe 2>/dev/null | cut -c1-32)
  case $expect in
    hit) ok=$([ "$rc" = 0 ] && [ "$hit" = 1 ] && echo 1 || echo 0) ;;
    miss) ok=$([ "$rc" = 0 ] && [ "$hit" = 0 ] && echo 1 || echo 0) ;;
    fail) ok=$([ "$rc" != 0 ] && [ "$hit" = 0 ] && [ "$before" = "$after" ] && echo 1 || echo 0) ;;
  esac
  [ "$ok" = 1 ] || failed=1
  echo "$name rc=$rc wall=${wall:-?} hit=$hit binary_changed=$([ "$before" != "$after" ] && echo yes || echo no) $([ "$ok" = 1 ] && echo OK || echo "FAIL (ожидалось $expect)")"
}

edit() { sed -i "${line}s/err.write(\"canopus: /err.write(\"canopus-363-$1: /" "$src"; }

# (1) пустой кэш.
rm -rf target/.nova-cache
build 01-empty-cache miss
build 01b-unchanged hit
# (2) зависимость: nova update без аргументов переписывает замок на новые версии из тех же диапазонов.
cp "$lock" "$out/lock.before-update"
"$NOVA" update > "$out/update.log" 2>&1 || { echo "nova update failed"; exit 1; }
cp "$lock" "$out/lock.new"
build 02-dependency-changed miss
cp "$out/lock.orig" "$lock"
build 03-dependency-restored hit
# (4) флаг кодогенерации: попадание — дефект, см. заголовок.
build 04-flag-no-field-cache hit --no-field-cache
build 05-flag-removed hit
# (6) сбой: строка с ошибкой типов в main.
cp "$src" "$out/src.clean"
printf '\nfn probe_363_broken() -> int { ro x int = "not a number"; x }\n' >> "$src"
build 06-type-error fail
cp "$out/src.clean" "$src"
build 07-after-fix hit
build 08-after-fix-unchanged hit
# (8) параллельный доступ: две точки входа-копии main с разными метками, одна и та же команда одновременно.
for v in p1 p2; do
  sed -e "s/^module canopus.canopus\$/module canopus.probe363_$v/" -e "${line}s/err.write(\"canopus: /err.write(\"canopus-363-$v: /" "$src" > "src/probe363_$v.nv"
done
for v in p1 p2; do
  ( "$NOVA" build --mode dev "src/probe363_$v.nv" -o "target/363-cache-$v" > "$out/09-parallel-$v.log" 2>&1; echo $? > "$out/09-parallel-$v.rc" ) &
done
wait
for v in p1 p2; do
  rc=$(cat "$out/09-parallel-$v.rc"); mk=$(grep -c "canopus-363-$v: " "target/363-cache-$v" 2>/dev/null)
  [ "$rc" = 0 ] && [ "$mk" -ge 1 ] || failed=1
  echo "09-parallel-$v rc=$rc marker=$mk $([ "$rc" = 0 ] && [ "$mk" -ge 1 ] && echo OK || echo FAIL)"
done
"$NOVA" build --mode dev src/probe363_p1.nv -o target/363-cache-p1 > "$out/10-parallel-p1-again.log" 2>&1
hit1=$(grep -c 'build cache hit' "$out/10-parallel-p1-again.log"); [ "$hit1" = 1 ] || failed=1
echo "10-parallel-p1-again hit=$hit1 $([ "$hit1" = 1 ] && echo OK || echo FAIL)"
rm -f src/probe363_p1.nv src/probe363_p2.nv target/363-cache-p1 target/363-cache-p2
restore
trap - EXIT
exit $failed
