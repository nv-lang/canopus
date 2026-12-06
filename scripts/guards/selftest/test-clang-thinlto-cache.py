"""Самотест драйвера Clang с подменным компилятором и отдельным деревом."""

import os
from pathlib import Path
import shutil
import sys

sys.dont_write_bytecode = True

import stlib


def main():
    probes = stlib.Probes("clang-thinlto-cache")
    root = Path(probes.mkdtemp()) / "project with spaces"
    scripts = root / "scripts"
    scripts.mkdir(parents=True)
    wrapper = scripts / "clang-thinlto-cache.sh"
    shutil.copyfile(Path(stlib.SCRIPTS) / wrapper.name, wrapper)
    compiler = root / "clang"
    compiler.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\nexit "${CLANG_STATUS:-0}"\n')
    compiler.chmod(0o755)
    env = stlib.isolated_env(str(root))
    env["PATH"] = str(root) + os.pathsep + env["PATH"]
    cache_dir = "target/.nova-cache/thinlto"
    cache = root / cache_dir
    shell_root = stlib.run(("sh", "-c", "pwd"), cwd=root, env=env).out.strip()
    flags = ("-flto=thin", "-fuse-ld=lld")

    def invoke(args, **extra_env):
        return stlib.run(("sh", str(wrapper), *args), cwd=root.parent, env={**env, **extra_env})

    def compile_only():
        args = (*flags, "-c", "module.c")
        result = invoke(args)
        assert result.returncode == 0 and result.out.splitlines() == list(args), result.err
        assert not cache.exists(), "на этапе компиляции кэш LLD не нужен"

    def other_link():
        for args in (("-fuse-ld=lld", "module.o"), ("-flto=thin", "module.o")):
            result = invoke(args)
            assert result.returncode == 0 and result.out.splitlines() == list(args), result.err
        assert not cache.exists(), "кэш применим только к ThinLTO с LLD"

    def link_failure():
        result = invoke((*flags, "module.o"), CLANG_STATUS="17")
        assert result.returncode == 17, "код выхода Clang должен дойти до Nova"

    def cached_link():
        args = (*flags, "module with spaces.o")
        result = invoke(args)
        assert result.returncode == 0 and cache.is_dir(), result.err
        assert result.out.splitlines() == [
            *args,
            "-Xlinker", f"--thinlto-cache-dir={shell_root}/{cache_dir}",
            "-Xlinker", "--thinlto-cache-policy=cache_size_bytes=512m",
        ], result.out

    probes.probe("законное", "компиляция передаёт исходные аргументы", compile_only)
    probes.probe("иной-синтаксис", "другие режимы линковки идут без флагов кэша", other_link)
    probes.probe("красная", "код ошибки компилятора сохранён", link_failure)
    probes.probe("мишень", "ThinLTO добавляет кэш в дереве, включая путь с пробелами", cached_link)
    return probes.done()


if __name__ == "__main__":
    sys.exit(main())
