#!/bin/sh
# Зачем: повторно использовать результаты ThinLTO в release-сборке Oracle 0.1.13 на Linux.
# Проверяет: флаги ThinLTO и LLD на финальном вызове Clang.
# Не проверяет: пригодность объектов к повторному использованию. Это решает LLD.
# Правило: задача 383, кэш в target текущего рабочего дерева.
set -eu

thin=0
lld=0
for arg do
    case "$arg" in
        -c) exec clang "$@" ;;
        -flto=thin) thin=1 ;;
        -fuse-ld=lld) lld=1 ;;
    esac
done

if [ "$thin" -eq 1 ] && [ "$lld" -eq 1 ]; then
    root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
    cache="$root/target/.nova-cache/thinlto"
    mkdir -p "$cache"
    set -- "$@" -Xlinker "--thinlto-cache-dir=$cache" \
        -Xlinker "--thinlto-cache-policy=cache_size_bytes=512m"
fi

exec clang "$@"
