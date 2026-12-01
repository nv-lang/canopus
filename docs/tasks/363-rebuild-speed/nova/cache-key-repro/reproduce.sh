#!/bin/sh
# Зачем: носитель дефекта ключа кэша Nova oracle-v0.1.9 — nova build --no-field-cache после обычной сборки того же
#     исходника попадает в кэш сгенерированного C и собирает бинарник без действия флага.
# Ожидание: шаг 2 — промах кэша и C, равный C шага 3. Факт: попадание, C другой.
# Использование: sh reproduce.sh <пустая папка>; nova в PATH. Код 0 всегда: программа печатает факт.
set -u
w=${1:?папка}; mkdir -p "$w/src" || exit 2
here=$(cd "$(dirname "$0")" && pwd)
cp "$here/nova.toml" "$w/" && cp "$here/src/main.nv" "$w/src/" || exit 2
cd "$w" || exit 2
echo "nova: $(nova --version 2>&1)"
echo "== 1. nova build --mode dev src/main.nv -o a"
nova build --mode dev src/main.nv -o a --timeout 120 2>&1 | sed "s/\\x1b\[[0-9;]*m//g" | tail -2
echo "== 2. nova build --mode dev --no-field-cache src/main.nv -o b   (ожидался промах)"
nova build --mode dev --no-field-cache src/main.nv -o b --timeout 120 2>&1 | sed "s/\\x1b\[[0-9;]*m//g" | tail -2
echo "== 3. NOVA_CACHE=0 nova build --mode dev --no-field-cache --keep-artifacts src/main.nv -o c"
NOVA_CACHE=0 nova build --mode dev --no-field-cache --keep-artifacts src/main.nv -o c --timeout 120 2>&1 | sed "s/\\x1b\[[0-9;]*m//g" | tail -2
kept=$(find "$w" /tmp -maxdepth 4 -path '*build-*' -name main.c -newer "$w/b" 2>/dev/null | head -1)
echo "== C шага 2 (из кэша): $(cat target/.nova-cache/*.c | wc -c) байт; C шага 3: $(wc -c < "$kept") байт"
echo "== различающихся строк C: $(diff "$kept" target/.nova-cache/*.c | grep -c '^[<>]')"
cmp -s b c && echo "== бинарники b и c одинаковы" || echo "== бинарники b и c разные: шаг 2 собран из чужого C"
rm -f a b c
