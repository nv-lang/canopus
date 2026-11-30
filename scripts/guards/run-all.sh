#!/bin/sh
# Зачем: предоставить штатную точку входа из хуков и CI.
# Проверяет: доступность Python и передаёт аргументы общему раннеру.
# Не проверяет: документы и код проекта. Это делают модули Python.
# Правило: docs/canon/guards.md, один процесс на прогон.
set -u
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
. "$here/lib/find-python.sh"
find_python || exit 1
exec $PYTHON "$here/run-all.py" "$@"
