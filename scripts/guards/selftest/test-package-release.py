# -*- coding: utf-8 -*-
"""Самотест сборщика релизного комплекта scripts/package-release.sh.

Зачем: комплект — то, что владелец запускает; сборщик, который забыл файл машины, положил тесты,
    чат или чужие машины или не позвал стража, выдаёт комплект, который не стартует или несёт лишнее.
Проверяет: сбой движка Whisper или установки зависимостей — комплекта нет (задача 377); зелёные — из дерева с программами в target/ собирается комплект: программа,
    machines/product с dialog.*, work-mode.*, family-approval.*, journal.md и libs/, без tests/ и chat.*,
    страж комплекта зелёный; красные — нет target/canopus.exe; папка комплекта не пуста; машины
    дерева несогласованы (страж красный); без папки комплекта — отказ с кодом 2.
Не проверяет: сборку программ nova build (флаг --build), сам страж (его самотест test-check-release-kit.py).
Правило: задача 248.

Фикстуры собираются при прогоне.
"""
import sys

sys.dont_write_bytecode = True

import hashlib
import json
import os

import stlib

SCRIPT = os.path.join(stlib.SCRIPTS, "package-release.sh")
LOCK = '[[package]]\nname = "alula"\nsource = "git"\nversion = "0.28.0"\n'
LIB = "# Библиотека: Отмена\n\n- library: call_cancel\n- alula_version: 0.28\n\n## Общие события\n"


def dhash(text):
    lines = [line.rstrip(" \t") for line in text.split("\n")]
    while lines and lines[-1] == "":
        lines.pop()
    return hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8")).hexdigest()[:12]


def tree_files(lib_hash=None, executable=True):
    tree = {"kind": "machine", "alula_version": "0.28",
            "includes": [{"hash": lib_hash or dhash(LIB), "file": "libs/call_cancel.alula.md"}]}
    files = {"src/server/preparation-research.mjs": "// fixture read-only tools\n", "src/server/kimi-preparation.mjs": "// fixture restricted native backend\n", "src/server/kimi-preparation.md": "tools: []\n", "scripts/start-live.ps1": "# fixture launcher\n", "scripts/native-acp-catalog.mjs": "// fixture catalog\n", "scripts/hub-health-probe.mjs": "// fixture health probe\n", "scripts/zcode-acp/package.json": "{}", "scripts/zcode-acp/package-lock.json": "{}", "scripts/zai-acp.mjs": "// fixture Z.ai ACP\n", "scripts/acp-silence.mjs": "// fixture bridge silence\n", "scripts/hub-processes.ps1": "# fixture process registry\n", "nova.lock.toml": LOCK,
             "src/server/preparation-agent.mjs": "// fixture adapter\n",
             'scripts/task-store.mjs': "// fixture shared adapter\n",
             'scripts/task-store/shared-task-store.ts': "// fixture shared adapter\n",
             'scripts/task-store/shared-task-config.ts': "// fixture shared adapter\n", 'scripts/task-store/shared-task-snapshot.ts': "// fixture snapshot adapter\n",
             'scripts/task-store/task-assignment.ts': "// fixture task assignment\n", 'scripts/task-store/task-numbers.ts': "// fixture shared adapter\n",
             "machines/product/dialog.alula.json": json.dumps(tree),
             "machines/product/dialog.alula.md": "# Машина: Диалог\n\n- alula_version: 0.28\n",
             "machines/product/work-mode.alula.json": json.dumps({"alula_version": "0.28"}),
             "machines/product/work-mode.alula.md": "# Машина: Политика\n\n- alula_version: 0.28\n",
             "machines/product/family-approval.alula.json": json.dumps({"alula_version": "0.28"}),
             "machines/product/family-approval.alula.md": "# Машина: Родные режимы\n\n- alula_version: 0.28\n",
             "machines/product/chat.alula.json": json.dumps({"alula_version": "0.28"}),
             "machines/product/chat.alula.md": "# Машина: Чат\n\n- alula_version: 0.28\n",
             "machines/product/journal.md": "# Журнал\n",
             "machines/product/libs/call_cancel.alula.md": LIB,
             "machines/product/tests/dialog-x.alula.test.json": "{}\n",
             "machines/other/agent_step.alula.json": "{}\n"}
    for route in ("fast", "full", "interactive", "planning"):
        files["docs/routes/%s.md" % route] = "# Маршрут\n"
    files.update({
        "tools/stt/package-engine.sh": 'mkdir -p "$1/whisper"; echo fixture > "$1/whisper/$2"; echo license > "$1/whisper/LICENSE"\n',
        "tools/stt/manifest.json": '{"models": {}}',
        "src/server/stt-model-download.mjs": "// fixture model downloader",
        "src/web/package.json": '{"name":"fixture","version":"1.0.0"}',
        "src/web/package-lock.json": '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}',
        "src/web/terminal-runtime.json": "[]",
        "src/web/fonts/fixture.woff2": "font",
        "src/web/provider-icons/loading.svg": "<svg/>",
        "src/web/provider-icons/LICENSE": "license",
    })
    if executable:
        files["target/canopus.exe"] = "MZ"
    return files


def main():
    pr = stlib.Probes("package-release")
    base = pr.mkdtemp()
    env = stlib.isolated_env(base)
    counter = [0]

    def fresh(files):
        counter[0] += 1
        return stlib.make_repo(base, env, files, name="r%d" % counter[0])

    def package(repo, *args):
        return stlib.run(("sh", SCRIPT) + args, cwd=repo, env=env)

    def kit_path():
        counter[0] += 1
        return os.path.join(base, "kit%d" % counter[0]).replace(os.sep, "/")

    def legit():
        kit = kit_path()
        proc = package(fresh(tree_files()), kit)
        assert proc.returncode == 0, proc.out + proc.err
        listed = sorted(os.path.relpath(os.path.join(b, n), kit).replace("\\", "/")
                        for b, _, names in os.walk(kit) for n in names)
        assert listed == sorted([*['kimi-preparation.mjs', 'kimi-preparation.md', 'preparation-research.mjs', 'start.ps1', 'scripts/native-acp-catalog.mjs', 'scripts/hub-health-probe.mjs', 'scripts/zai-acp.mjs', 'scripts/acp-silence.mjs', 'scripts/hub-processes.ps1', 'scripts/zcode-acp/package.json', 'scripts/zcode-acp/package-lock.json', 'scripts/task-store.mjs', 'scripts/task-store/shared-task-store.ts', 'scripts/task-store/shared-task-config.ts', 'scripts/task-store/shared-task-snapshot.ts', 'scripts/task-store/task-numbers.ts', 'scripts/task-store/task-assignment.ts'], "canopus.exe", "machines/product/dialog.alula.json",
                          "machines/product/dialog.alula.md", "machines/product/family-approval.alula.json",
                          "machines/product/family-approval.alula.md", "machines/product/journal.md",
                           "machines/product/libs/call_cancel.alula.md", "machines/product/work-mode.alula.json",
                           "machines/product/work-mode.alula.md", "preparation-agent.mjs", "stt-model-download.mjs", "stt-manifest.json",
                           "whisper/whisper-server.exe", "whisper/LICENSE", "web/fonts/fixture.woff2",
                           "web/provider-icons/loading.svg", "web/provider-icons/LICENSE",
                           *("docs/routes/%s.md" % route for route in ("fast", "full", "interactive", "planning"))]), listed
        assert not os.path.exists(os.path.join(kit, "opencode-plugin"))
        assert stlib.has_line(proc, "ок: осмотрено"), proc.out

    def relative_kit():
        repo = fresh(tree_files())
        proc = package(repo, "relative-kit")
        assert proc.returncode == 0, proc.out + proc.err
        assert os.path.isfile(os.path.join(repo, "relative-kit", "canopus.exe"))

    def linux_kit():
        files = tree_files(executable=False)
        files["target/canopus"] = "ELF"
        kit = kit_path()
        proc = package(fresh(files), kit, "--linux")
        assert proc.returncode == 0, proc.out + proc.err
        assert os.path.isfile(os.path.join(kit, "canopus"))
        assert os.path.isfile(os.path.join(kit, "whisper", "whisper-server"))
        assert not os.path.exists(os.path.join(kit, "whisper", "models"))

    def no_executable():
        proc = package(fresh(tree_files(executable=False)), kit_path())
        assert proc.returncode == 1 and stlib.has_line(proc, "нет target/canopus.exe"), proc.out

    def engine_broken():
        # Задача 377: движок собирается одновременно с программой; его сбой — комплекта нет.
        files = tree_files()
        files["tools/stt/package-engine.sh"] = 'echo "fixture engine failure" >&2; exit 3\n'
        kit = kit_path()
        proc = package(fresh(files), kit)
        assert proc.returncode == 1 and stlib.has_line(proc, "движок Whisper не собран") and stlib.has_line(proc, "fixture engine failure"), proc.out + proc.err
        assert not os.path.exists(kit), proc.out + proc.err

    def not_empty():
        kit = kit_path()
        stlib.write_files(kit, {"old.txt": "x"})
        proc = package(fresh(tree_files()), kit)
        assert proc.returncode == 1 and stlib.has_line(proc, "не пуста"), proc.out

    def broken_hash():
        proc = package(fresh(tree_files(lib_hash="000000000000")), kit_path())
        assert proc.returncode == 1 and stlib.has_line(proc, "library-hash") and stlib.has_line(proc, "страж комплекта красный"), proc.out

    def no_kit():
        proc = package(fresh(tree_files()))
        assert proc.returncode == 2, proc.out

    def missing_policy(name):
        files = tree_files()
        files.pop("machines/product/" + name)
        proc = package(fresh(files), kit_path())
        assert proc.returncode == 1 and stlib.has_line(proc, name), proc.out

    pr.probe("законное", "комплект: программа и машины диалога, без tests/, чата и чужих машин", legit)
    pr.probe("законное", "Linux: движок в комплекте, модели загружаются отдельно", linux_kit)
    pr.probe("иной-синтаксис", "относительный путь комплекта разрешается от рабочего каталога", relative_kit)
    pr.probe("красная", "нет target/canopus.exe", no_executable)
    pr.probe("красная", "папка комплекта не пуста", not_empty)
    pr.probe("красная", "сбой движка Whisper — комплекта нет, причина показана", engine_broken)
    pr.probe("красная", "хеш подключения не равен хешу библиотеки — страж красный", broken_hash)
    for name in ("family-approval.alula.json", "family-approval.alula.md"):
        pr.probe("красная", "нет обязательной политики " + name, lambda name=name: missing_policy(name))
    pr.probe("мишень", "папка комплекта не названа — отказ", no_kit)
    return pr.done()


if __name__ == "__main__":
    sys.exit(main())
