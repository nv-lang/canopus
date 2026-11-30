"""Run the check-* guard entry points in one Python process."""

import argparse
from contextlib import redirect_stderr, redirect_stdout
import io
from pathlib import Path
import runpy
import sys
import traceback
from unittest.mock import patch

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

VERDICTS = {"ок: ": 0, "судить нечего: ": 1, "пропущено: ": 2, "FAIL": 3}


def run_guard(path, arguments):
    stdout = io.BytesIO()
    stderr = io.BytesIO()
    out_stream = io.TextIOWrapper(stdout, encoding="utf-8", newline="\n", write_through=True)
    err_stream = io.TextIOWrapper(stderr, encoding="utf-8", newline="\n", write_through=True)
    with redirect_stdout(out_stream), redirect_stderr(err_stream), patch.object(
        sys, "argv", [str(path), *arguments]
    ), patch.object(sys, "stdin", io.StringIO()):
        try:
            if path.suffix != ".py":
                raise ValueError("страж должен быть модулем Python")
            runpy.run_path(str(path), run_name="__main__")
            code = 0
        except SystemExit as exc:
            code = 0 if exc.code is None else exc.code
        except Exception:
            traceback.print_exc()
            code = 1

    out_stream.flush()
    err_stream.flush()
    lines = stdout.getvalue().decode("utf-8", errors="replace").splitlines()
    last = lines.pop() if lines else ""
    if lines:
        print(f"== {path.name}")
        print("\n".join(lines))
    if stderr.getvalue():
        print(f"== stderr {path.name}")
        print(stderr.getvalue().decode("utf-8", errors="replace"), end="")
    kind = next((kind for prefix, kind in VERDICTS.items() if last.startswith(prefix)), None)
    if kind is None:
        return 3, f"FAIL: вердикта нет (код {code})"
    if kind != 3 and code != 0:
        return 3, f"FAIL: код возврата {code} не совпал с вердиктом ({last})"
    if kind == 3 and code == 0:
        return 3, f"FAIL: код возврата 0 при вердикте FAIL ({last})"
    return kind, last


def main():
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, default=HERE)
    parser.add_argument("--root")
    parser.add_argument("--index", action="store_true")
    parser.add_argument("--ci", action="store_true")
    parser.add_argument("--with-secrets", action="store_true")
    parser.add_argument("--writing-base", metavar="REF")
    args = parser.parse_args()
    arguments = ["--root", args.root] if args.root else []
    if args.index:
        arguments.append("--index")
    if args.ci:
        arguments.append("--ci")
    paths = sorted(path.resolve() for path in args.dir.glob("check-*") if path.is_file())
    if not paths:
        print(f"FAIL: мишень потеряна: нет ни одного стража check-* в {args.dir.name}")
        return 1

    if args.with_secrets:
        paths.append(HERE / 'guard-secrets.py')

    totals = [0, 0, 0, 0]
    verdicts = []
    for path in paths:
        guard_arguments = arguments
        if path.name == "check-tech-writing.py" and args.writing_base:
            guard_arguments = [*arguments, "--base", args.writing_base]
        kind, verdict = run_guard(path, guard_arguments)
        totals[kind] += 1
        if kind == 2 and args.ci:
            verdict += " [в CI пропуск обязательного стража — красный]"
        verdicts.append(f"{path.name} -> {verdict}")

    print("страж -> вердикт")
    print("\n".join(verdicts))
    print("итого: ок {}, судить нечего {}, пропущено {}, FAIL {}".format(*totals))
    return int(bool(totals[3] or (args.ci and totals[2])))


if __name__ == "__main__":
    sys.exit(main())
