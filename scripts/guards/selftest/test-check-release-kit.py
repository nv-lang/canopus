# -*- coding: utf-8 -*-
"""Самотест стража машин продукта и релизного комплекта check-release-kit.py.

Зачем: хаб читает машины продукта с диска и при расхождении не стартует; страж, который пропускает
    чужую версию языка или библиотеку другой сборки, выпустит неработающий комплект, а страж,
    который краснит согласованные машины, будут обходить.
Проверяет: зелёные — согласованные machines/product дерева (tests/ не судятся), комплект из программ
    и машин диалога; красные — alula_version дерева, таблицы и библиотеки не та, что у пакета в
    nova.lock.toml; хеш подключения не равен definitions_hash библиотеки (в дереве и в таблице);
    подключённой библиотеки нет; в комплекте нет программы или файла машин, есть tests/, чат или
    чужая папка машин; мишень — нет machines/product.
Не проверяет: сборку программ (это scripts/package-release.sh и его самотест).
Правило: задача 248.

Фикстуры собираются при прогоне.
"""
import sys

sys.dont_write_bytecode = True

import hashlib
import json
import os

import stlib

LOCK = '[[package]]\nname = "alula"\nsource = "git"\nversion = "0.28.0"\n'
LIB = "# Библиотека: Отмена\n\n- library: call_cancel\n- alula_version: 0.28\n\n## Общие события\n\n| Событие | Куда |\n|---|---|\n"


def dhash(text):
    lines = [line.rstrip(" \t") for line in text.replace("\r\n", "\n").split("\n")]
    while lines and lines[-1] == "":
        lines.pop()
    return hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8")).hexdigest()[:12]


def machines(lib=LIB, tree_version="0.28", table_version="0.28", tree_hash=None, table_hash=None, with_lib=True):
    tree = {"kind": "machine", "alula_version": tree_version, "machine": "DialogSession",
            "includes": [{"name": "call_cancel", "hash": tree_hash or dhash(LIB), "file": "libs/call_cancel.alula.md"}]}
    table = ("# Машина: Диалог\n\n- machine: DialogSession\n- revision: 1\n- alula_version: %s\n\n## Подключения\n\n"
             "- Файл: libs/call_cancel.alula.md\n- Хеш: %s\n" % (table_version, table_hash or dhash(LIB)))
    files = {"machines/product/dialog.alula.json": json.dumps(tree, ensure_ascii=False),
             "machines/product/dialog.alula.md": table,
             "machines/product/work-mode.alula.json": json.dumps({"alula_version": "0.28"}),
             "machines/product/work-mode.alula.md": "# Машина: Политика\n\n- alula_version: 0.28\n",
             "machines/product/family-approval.alula.json": json.dumps({"alula_version": "0.28"}),
             "machines/product/family-approval.alula.md": "# Машина: Родные режимы\n\n- alula_version: 0.28\n",
             "machines/product/journal.md": "# Журнал продукта\n",
             "machines/product/tests/dialog-x.alula.test.json": "{}\n"}
    if with_lib:
        files["machines/product/libs/call_cancel.alula.md"] = lib
    return files


def main():
    pr = stlib.Probes("check-release-kit")
    base = pr.mkdtemp()
    env = stlib.isolated_env(base)
    counter = [0]

    def fresh(files):
        counter[0] += 1
        f = {"nova.lock.toml": LOCK}
        f.update(files)
        return stlib.make_repo(base, env, f, name="r%d" % counter[0])

    def check(repo, *args):
        return stlib.guard("check-release-kit.py", repo, env, *args)

    def kit(files):
        counter[0] += 1
        path = os.path.join(base, "kit%d" % counter[0])
        stlib.write_files(path, files)
        return path

    def kit_files(extra=None, drop=None):
        files = {"preparation-research.mjs": "// fixture read-only tools\n", "kimi-preparation.mjs": "// fixture restricted backend\n", "kimi-preparation.md": "tools: []\n", "start.ps1": "# fixture launcher\n", "scripts/native-acp-catalog.mjs": "// fixture catalog\n", "scripts/hub-health-probe.mjs": "// fixture health probe\n", "scripts/zcode-acp/package.json": "{}", "scripts/zcode-acp/package-lock.json": "{}", "scripts/zai-acp.mjs": "// fixture Z.ai ACP\n", "scripts/acp-silence.mjs": "// fixture bridge silence\n", "scripts/hub-processes.ps1": "# fixture registry\n", "canopus.exe": b"MZ", "preparation-agent.mjs": "// fixture adapter\n", 'scripts/task-store.mjs': "// fixture shared adapter\n", 'scripts/task-store/shared-task-store.ts': "// fixture shared adapter\n", 'scripts/task-store/shared-task-config.ts': "// fixture shared adapter\n", 'scripts/task-store/shared-task-snapshot.ts': "// fixture snapshot adapter\n", 'scripts/task-store/task-assignment.ts': "// fixture task assignment\n", 'scripts/task-store/task-numbers.ts': "// fixture shared adapter\n"}
        files.update({"whisper/whisper-server.exe": b"MZ", "whisper/LICENSE": "fixture",
                      "stt-model-download.mjs": "// fixture downloader", "stt-manifest.json": "{}"})
        for route in ("fast", "full", "interactive", "planning"):
            files["docs/routes/%s.md" % route] = "# Маршрут\n"
        for k, v in machines().items():
            if "/tests/" not in k:
                files[k] = v
        files.update(extra or {})
        for k in drop or ():
            files.pop(k)
        return files

    def red_tree(files, rule):
        def fn():
            proc = check(fresh(files))
            assert proc.returncode == 1, proc.out
            assert stlib.has_line(proc, ": %s:" % rule), proc.out
        return fn

    def red_kit(files, rule):
        def fn():
            proc = check(fresh(machines()), "--kit", kit(files))
            assert proc.returncode == 1, proc.out
            assert stlib.has_line(proc, ": %s:" % rule), proc.out
        return fn

    def criterion_kit():
        registry = 'assets = ["guards/fixture.py"]\n'
        repo = fresh({**machines(), "scripts/checks.toml": registry})
        assets = {"scripts/checks.toml": registry, "scripts/task-check.py": "# fixture\n",
                  "scripts/task-check.Dockerfile": "FROM scratch\n", "scripts/guards/fixture.py": "# fixture\n"}
        stlib.expect(check(repo, "--kit", kit(kit_files(assets))), 0, "ок: осмотрено")
        without_asset = kit_files(assets, drop=["scripts/guards/fixture.py"])
        result = check(repo, "--kit", kit(without_asset))
        assert result.returncode == 1 and stlib.has_line(result, "kit-program"), result.out

    def terminal_kit():
        asset = "web/node_modules/@xterm/xterm/lib/xterm.js"
        repo = fresh({
            **machines(),
            "src/web/terminal-runtime.json": json.dumps(["@xterm/xterm/lib/xterm.js"]),
            "src/web/index.html": "<html></html>",
            "src/web/fonts/font.woff2": b"font",
            "src/web/provider-icons/loading.svg": "<svg/>",
        })
        assets = {
            "web/index.html": "<html></html>",
            "web/fonts/font.woff2": b"font",
            "web/provider-icons/loading.svg": "<svg/>",
            asset: "// terminal",
        }
        stlib.expect(check(repo, "--kit", kit(kit_files(assets))), 0, "ок: осмотрено")
        for required in (asset, "web/provider-icons/loading.svg"):
            rejected = check(repo, "--kit", kit(kit_files(assets, drop=[required])))
            assert rejected.returncode == 1 and stlib.has_line(rejected, "kit-program"), rejected.out
        extra = kit_files({**assets, "scripts/terminal-auth/pty.mjs": "// obsolete PTY adapter"})
        rejected = check(repo, "--kit", kit(extra))
        assert rejected.returncode == 1 and stlib.has_line(rejected, "kit-extra"), rejected.out

    pr.probe("законное", "согласованные машины дерева, tests/ не судятся",
             lambda: stlib.expect(check(fresh(machines())), 0, "ок: осмотрено 8"))
    pr.probe("законное", "комплект: программы и машины диалога",
             lambda: stlib.expect(check(fresh(machines()), "--kit", kit(kit_files())), 0, "ок: осмотрено"))
    pr.probe("красная", "комплект проверки требует файлы из реестра", criterion_kit)
    pr.probe("красная", "комплект терминала требует браузерные файлы и отклоняет старый адаптер PTY", terminal_kit)
    pr.probe("красная", "в комплекте отсутствует ограниченный адаптер Подготовки",
             red_kit(kit_files(drop=["preparation-agent.mjs"]), "kit-program"))
    pr.probe("красная", "дерево чужой версии языка", red_tree(machines(tree_version="0.26"), "alula-version"))
    pr.probe("красная", "таблица чужой версии языка", red_tree(machines(table_version="0.26"), "alula-version"))
    pr.probe("красная", "библиотека чужой версии языка",
             red_tree(machines(lib=LIB.replace("0.28", "0.26"), tree_hash=dhash(LIB.replace("0.28", "0.26")),
                               table_hash=dhash(LIB.replace("0.28", "0.26"))), "alula-version"))
    pr.probe("красная", "хеш подключения в дереве — не хеш библиотеки", red_tree(machines(tree_hash="000000000000"), "library-hash"))
    pr.probe("красная", "хеш подключения в таблице — не хеш библиотеки", red_tree(machines(table_hash="000000000000"), "library-hash"))
    pr.probe("красная", "библиотека изменена после сборки машины",
             red_tree(machines(lib=LIB + "Лишняя строка.\n"), "library-hash"))
    pr.probe("красная", "подключённой библиотеки нет", red_tree(machines(with_lib=False), "library-missing"))
    pr.probe("красная", "в комплекте нет полного маршрута", red_kit(kit_files(drop=["docs/routes/full.md"]), "kit-route"))
    pr.probe("красная", "в комплекте нет canopus.exe", red_kit(kit_files(drop=["canopus.exe"]), "kit-program"))
    pr.probe("красная", "в комплекте нет движка Whisper",
             red_kit(kit_files(drop=["whisper/whisper-server.exe"]), "kit-program"))
    pr.probe("красная", "в комплекте нет journal.md", red_kit(kit_files(drop=["machines/product/journal.md"]), "kit-machine"))
    for name in ("family-approval.alula.json", "family-approval.alula.md"):
        pr.probe("красная", "в комплекте нет " + name, red_kit(kit_files(drop=["machines/product/" + name]), "kit-machine"))
    pr.probe("красная", "в комплекте tests/",
             red_kit(kit_files({"machines/product/tests/dialog-x.alula.test.json": "{}\n"}), "kit-extra"))
    pr.probe("красная", "в комплекте чат", red_kit(kit_files({"machines/product/chat.alula.json": "{}\n"}), "kit-extra"))
    pr.probe("красная", "в комплекте чужая папка машин",
             red_kit(kit_files({"machines/other/agent_step.alula.json": "{}\n"}), "kit-extra"))
    pr.probe("красная", "в комплекте битый хеш библиотеки",
             red_kit(kit_files({"machines/product/libs/call_cancel.alula.md": LIB + "Лишняя строка.\n"}), "library-hash"))
    pr.probe("иной-синтаксис", "концы строк CRLF и BOM не меняют хеш",
             lambda: stlib.expect(check(fresh(machines(lib="﻿" + LIB.replace("\n", "\r\n")))), 0, "ок: осмотрено"))
    pr.probe("мишень", "нет machines/product — мишень потеряна",
             lambda: stlib.expect(check(fresh({"a.txt": "x\n"})), 1, "FAIL: мишень потеряна"))
    return pr.done()


if __name__ == "__main__":
    sys.exit(main())
