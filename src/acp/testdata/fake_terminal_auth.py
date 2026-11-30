"""ACP provider fixture with interactive terminal authentication."""
import getpass
import json
import os
from pathlib import Path
import sys
import time

fixture = Path(sys.argv[1])
scenario = sys.argv[2]
state = fixture / "authorized"
accepted = fixture / "accepted"
account = {"uid": os.getuid() if hasattr(os, "getuid") else getpass.getuser(), "cwd": os.getcwd()}
sentinel = "terminal-fixture-" + "one-time-data"
method = {
    "id": "fixture", "name": "Fixture login", "type": "terminal",
    "description": sentinel, "args": ["--terminal-login", sentinel],
    "env": {"FIXTURE_AUTH": sentinel},
}


def terminal():
    if (not sys.stdin.isatty() or not sys.stdout.isatty() or
            sys.argv[4] != sentinel or os.environ.get("FIXTURE_AUTH") != sentinel):
        return 3
    (fixture / "terminal-account").write_text(json.dumps(account), encoding="utf-8")
    (fixture / "terminal-pid").write_text(str(os.getpid()), encoding="utf-8")
    if os.name == "nt":
        import msvcrt
        read = msvcrt.getwch
    else:
        import tty
        tty.setraw(sys.stdin.fileno())

        def read():
            return os.read(sys.stdin.fileno(), 1).decode("ascii")

    print(f"\x1b[32mLOGIN-INPUT\x1b[0m {sentinel}", end="\r\n", flush=True)
    if scenario == "resize":
        # Force a multibyte character across separate PTY reads.
        marker = "Ж".encode()
        os.write(1, marker[:1])
        time.sleep(0.15)
        os.write(1, marker[1:])
    data = ""
    while True:
        char = read()
        if char == "\x14":
            size = os.get_terminal_size()
            print(f"SIZE-{size.columns}x{size.lines}", end="\r\n", flush=True)
        elif char == "\r":
            if scenario == "error" or data.strip() != sentinel:
                return 7
            if scenario != "unconfirmed":
                state.write_text("fixture authenticated", encoding="utf-8")
            return 0
        else:
            data += char


def send(**event):
    print(json.dumps(dict(jsonrpc="2.0", **event)), flush=True)


def auth_error(id):
    send(id=id, error={"code": -32000, "message": f"Login required: {sentinel}", "data": {"challenge": sentinel}})


def acp():
    for line in sys.stdin:
        call = json.loads(line)
        if "id" not in call:
            continue
        id, verb, params = (call.get(key) for key in ("id", "method", "params"))
        if verb == "initialize":
            (fixture / "acp-account").write_text(json.dumps(account), encoding="utf-8")
            methods = [method] if params.get("clientCapabilities", {}).get("auth", {}).get("terminal") else []
            send(id=id, result={"protocolVersion": 1, "agentInfo": {"name": "Terminal fixture"}, "authMethods": methods})
        elif verb == "session/new":
            if not state.exists() and scenario != "prompt":
                auth_error(id)
            else:
                send(id=id, result={"sessionId": "fixture-acp-session"})
        elif verb == "session/prompt":
            if not state.exists():
                auth_error(id)
                continue
            with accepted.open("a", encoding="utf-8") as output:
                print(json.dumps(params["prompt"]), file=output)
            send(method="session/update", params={"sessionId": params["sessionId"], "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Fixture answer"},
            }})
            send(id=id, result={"stopReason": "end_turn"})
        else:
            send(id=id, error={"code": -32601, "message": "Unexpected fixture method"})


if len(sys.argv) > 3 and sys.argv[3] == "--terminal-login":
    sys.exit(terminal())
acp()
