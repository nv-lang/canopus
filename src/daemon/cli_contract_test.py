"""Run the CLI against an isolated hub, managed daemon and ACP fixture."""

from base64 import b64decode
from contextlib import ExitStack
import json
import os
import re
from pathlib import Path
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
from urllib.request import Request, urlopen

from cli_fixture import serve_fixture_cli
from hub_test import wait_for
from managed_test import Hub, record, stop_daemon, stop_process


def send_agent(**message):
    print(json.dumps(dict(jsonrpc="2.0", **message)), flush=True)


def agent(root, binary, control=False):
    model, effort = "provider-a/model", "low"
    waiting = None
    mcp = None

    def expect_cli(code, *args):
        actual = subprocess.run([binary, *args, "--json"], capture_output=True, timeout=20).returncode
        assert actual == code, (args, actual, code)

    def mcp_call(tool):
        body = dict(jsonrpc="2.0", id=1, method="tools/call",
                    params=dict(name=tool, arguments={}))
        headers = {row["name"]: row["value"] for row in mcp["headers"]}
        headers["Content-Type"] = "application/json"
        request = Request(mcp["url"], json.dumps(body).encode(), headers=headers)
        with urlopen(request, timeout=10) as response:
            result = json.load(response)["result"]
        assert not result.get("isError", False), result
        return result["content"][0]["text"]

    def options():
        def select(name, category, current, values):
            return dict(id=name, category=category, type="select", currentValue=current,
                        options=[dict(value=value, name=value) for value in values])

        return [select("model", "model", model, ["provider-a/model", "provider-b/model", "unique"]),
                select("effort", "thought_level", effort, ["low", "high"])]

    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method == "initialize":
            result = dict(protocolVersion=1, agentInfo={"name": "cli-fixture", "version": "1"},
                          agentCapabilities={"mcpCapabilities": {"http": True}})
        elif method == "session/new":
            mcp = next((server for server in request["params"]["mcpServers"] if server["name"] == "canopus"), None)
            if control:
                serve_fixture_cli(binary, root, mcp["url"])
            result = dict(sessionId="cli-fixture", configOptions=options())
        elif method == "session/set_config_option":
            option = request["params"]["configId"]
            if option == "model":
                model = request["params"]["value"]
            elif option == "effort":
                effort = request["params"]["value"]
            result = dict(configOptions=options())
        elif method == "session/cancel":
            assert waiting is not None
            send_agent(id=waiting, result=dict(stopReason="cancelled"))
            waiting = None
            continue
        elif method == "session/prompt":
            prompt = request["params"]["prompt"][-1]["text"].splitlines()[-1]
            with (root / "prompts.jsonl").open("a") as log:
                log.write(json.dumps(prompt) + "\n")
            if prompt == "cancel me":
                waiting = request["id"]
                continue
            if prompt.startswith("hold "):
                wait_for(lambda: (root / prompt).exists(), 45)
            if prompt == "fixture process id":
                send_agent(method="session/update", params={
                    "sessionId": "cli-fixture",
                    "update": {"sessionUpdate": "agent_message_chunk",
                               "content": {"type": "text", "text": str(os.getpid())}},
                })
                send_agent(id=request["id"], result=dict(stopReason="end_turn"))
                continue
            if prompt == "exit fixture process":
                return
            if prompt == "refuse":
                send_agent(id=request["id"], error={"code": -32603, "message": "fixture refused"})
                continue
            answer = f"{model}#{effort}" if prompt == "selection" else f"reply to {prompt}"
            if prompt.startswith("check CLI credential "):
                other = prompt.split()[-1]
                token = os.environ.get("CANOPUS_THREAD_TOKEN", "")
                assert token
                expect_cli(0, "thread", "inbox")
                expect_cli(2, "thread", "role")
                expect_cli(4, "thread", "inbox", "--from-thread", other)
                expect_cli(0, "thread", "output", other)
                expect_cli(0, "daemon", "list")
                expect_cli(4, "config", "set", "port", "1")
                assert mcp_call("inbox")
                guidance = subprocess.run([binary, "thread", "tools", "help"], capture_output=True,
                                          encoding="utf-8", timeout=20, check=True)
                assert guidance.stdout.strip() == mcp_call("help").strip(), "CLI and MCP help differ"
                # Exercise the production redaction path using the ephemeral fixture token.
                print(token, file=sys.stderr, flush=True)
                answer = "credential probe " + token
            send_agent(method="session/update", params={
                "sessionId": "cli-fixture",
                "update": {"sessionUpdate": "agent_message_chunk",
                           "content": {"type": "text", "text": answer}},
            })
            result = dict(stopReason="end_turn")
        else:
            raise AssertionError(method)
        send_agent(id=request["id"], result=result)


def fixture_clock(root, env):
    """Advance the clock of the disposable Linux processes only."""
    marker = root / "expire-credential"
    source = root / "fixture-clock.c"
    source.write_text(r"""
#define _GNU_SOURCE
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <unistd.h>

int gettimeofday(struct timeval *value, void *zone) {
    int result = syscall(SYS_gettimeofday, value, zone);
    const char *marker = getenv("CANOPUS_FIXTURE_CLOCK_MARKER");
    if (result == 0 && marker && access(marker, F_OK) == 0) {
        value->tv_sec += 2 * 24 * 60 * 60;
    }
    return result;
}
""")
    library = root / "fixture-clock.so"
    subprocess.run(["cc", "-shared", "-fPIC", source, "-o", library], check=True, capture_output=True)
    env["LD_PRELOAD"] = str(library)
    env["CANOPUS_FIXTURE_CLOCK_MARKER"] = str(marker)
    return marker


def fixture_process_token(pid):
    # This reads only the fixture's environment, exercising the documented same-UID boundary.
    block = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    prefix = b"CANOPUS_THREAD_TOKEN="
    return next(field[len(prefix):] for field in block if field.startswith(prefix))


def run(binary):
    with tempfile.TemporaryDirectory(prefix="canopus-360-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
        env.pop("CANOPUS_THREAD_TOKEN", None)
        env.pop("CANOPUS_DAEMON_ID", None)
        clock_marker = fixture_clock(root, env) if sys.platform.startswith("linux") else None
        if os.name == "nt":
            env["PROGRAMDATA"] = str(root / "program-data")
        instance = "qa360-" + secrets.token_hex(4)
        hub = Hub(binary, root / "hub", instance, env, instance)
        config = json.loads(hub.config.read_text())
        config["agents"][0]["args"] = [str(Path(__file__).resolve()), "--agent", str(hub.root), str(binary)]
        hub.config.write_text(json.dumps(config))
        (hub.root / "pools.json").write_text(json.dumps({
            "work": {"medium": [{"family": "fixture", "model": "provider-b/model", "effort": "high"}]},
        }))
        stack.callback(stop_daemon, binary, env, instance)
        server = hub.launch(stack, "first")
        hub.ready(server, "first")

        def cli_process(*args, stdin=None, environment=None):
            return subprocess.run([binary, "--via", instance, "thread", *args, "--json"],
                                  input=stdin, env=env if environment is None else environment, encoding="utf-8",
                                  capture_output=True, timeout=30)

        def cli(*args, code=0, stdin=None, environment=None):
            proc = cli_process(*args, stdin=stdin, environment=environment)
            assert proc.returncode == code, (args, proc.returncode, proc.stdout, proc.stderr)
            return json.loads(proc.stdout)

        def wait(turn):
            return cli("wait", turn["thread_id"], "--turn", turn["turn_id"], "--timeout", "15s")

        def output(turn, code=0):
            return cli("output", turn["thread_id"], "--turn", turn["turn_id"], code=code)

        def seen(prompt):
            log = hub.root / "prompts.jsonl"
            return log.exists() and prompt in [json.loads(line) for line in log.read_text().splitlines()]

        identity = Path(env["HOME"]) / ".canopus" / "managed-daemons" / instance / "identity.json"
        saved_identity = identity.with_suffix(".offline")
        identity.rename(saved_identity)
        try:
            assert isinstance(cli("list"), list), "local CLI must work without the daemon identity file"
        finally:
            saved_identity.rename(identity)
        forged = dict(env, CANOPUS_THREAD_TOKEN=".".join((instance, record(env, instance)["generation"], secrets.token_hex(32))))
        assert cli("list", code=4, environment=forged)["error"]["code"] == "invalid_credential"
        assert cli("list", "--from-thread", "unknown", code=4)["error"]["code"] == "wrong_caller"

        def lose_reply(command, **arguments):
            gateway = record(env, instance)
            body = json.dumps(dict(op="thread", command=f"thread {command}", **arguments)).encode()
            headers = (f"POST /api/cli HTTP/1.1\r\nHost: 127.0.0.1:{gateway['port']}\r\n"
                       f"X-Canopus-Daemon-Generation: {gateway['generation']}\r\n"
                       f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                       "Connection: close\r\n\r\n").encode()
            with socket.create_connection(("127.0.0.1", gateway["port"]), timeout=5) as conn:
                conn.sendall(headers + body)
                conn.shutdown(socket.SHUT_WR)
                # The caller relinquishes the socket without consuming a response.
                import select
                assert select.select([conn], [], [], 10)[0], "the hub did not answer the original request"

        lose_reply("spawn", agent="fixture", title="probe", text="hold A", request_id="spawn")
        wait_for(lambda: seen("hold A"), 15)
        a = cli("spawn", "--agent", "fixture", "--title", "probe", "--prompt", "hold A", "--request-id", "spawn")
        assert set(a) == {"thread_id", "turn_id"}
        thread = a["thread_id"]
        assert cli("spawn", "--prompt", "hold A", "--title", "probe", "--agent", "fixture", "--request-id", "spawn") == a
        assert cli("spawn", "--agent", "fixture", "--title", "probe", "--prompt", "changed", "--request-id", "spawn",
                   code=2)["error"]["code"] == "request_id_conflict"
        lose_reply("tell", to_thread_id=thread, text="B", request_id="tell")
        b = cli("tell", thread, "--message-file", "-", "--request-id", "tell", stdin="B")
        c = cli("tell", thread, "C")
        assert cli("tell", thread, "B", "--request-id", "tell") == b
        assert cli("tell", thread, "different", "--request-id", "tell", code=2)["error"]["code"] == "request_id_conflict"
        timeout = cli("wait", thread, "--turn", b["turn_id"], "--timeout", "100ms", code=3)
        assert timeout["error"]["code"] == "turn_wait_timeout"
        assert timeout["error"]["details"] == b
        assert not seen("B")

        stop_process(server)
        resumed = hub.launch(stack, "second")
        hub.ready(resumed, "second")
        wait_for(lambda: cli_process("list").returncode == 0, 10)
        (hub.root / "hold A").touch()
        assert wait(c)["turn_status"] == "completed"
        assert wait(b) == dict(b, turn_status="completed")
        assert output(b) == dict(b, turn_status="completed", output="reply to B")
        assert cli("output", thread) == dict(c, turn_status="completed", output="reply to C")
        rows = cli("list", "--thread", thread, "--thread", "missing")
        assert len(rows) == 1 and rows[0]["thread_id"] == thread and rows[0]["thread_status"] == "idle"
        assert cli("tell", thread, "B", "--request-id", "tell") == b
        assert [json.loads(line) for line in (hub.root / "prompts.jsonl").read_text().splitlines()] == ["hold A", "B", "C"]

        probe_thread = cli("spawn", "--agent", "fixture", "--title", "credential probe")["thread_id"]
        probe = cli("tell", probe_thread, f"check CLI credential {thread}")
        completed_probe = wait(probe)
        assert completed_probe["turn_status"] == "completed", completed_probe
        answer = output(probe)["output"]
        sanitized = re.sub(r"[a-z0-9_-]+\.[a-f0-9]{48}\.[a-f0-9]{64}", "<unredacted>", answer)
        assert answer.endswith("credential probe [redacted]") and answer == sanitized, sanitized

        fail = cli("tell", thread, "refuse")
        assert wait(fail)["turn_status"] == "failed"
        problem = output(fail, 5)["error"]
        assert problem["code"] == "turn_failed"
        assert problem["details"]["turn_id"] == fail["turn_id"]
        result = cli("ask", "--agent", "fixture/provider-b/model#high", "--prompt", "selection", "--timeout", "15s")
        assert result["output"] == "provider-b/model#high", result
        result = cli("ask", "--agent", "unique#low", "--prompt", "selection", "--timeout", "15s")
        assert result["output"] == "unique#low", result
        prompt_file = root / "prompt.txt"
        prompt_file.write_text("selection", encoding="utf-8")
        result = cli("ask", "--pool", "work", "--prompt-file", prompt_file, "--timeout", "15s")
        assert result["output"] == "provider-b/model#high", result
        problem = cli("spawn", "--agent", "fixture/model", code=2)["error"]
        assert "fixture/provider-a/model" in problem["message"] and "fixture/provider-b/model" in problem["message"]
        assert cli("spawn", "--agent", "fixture#unavailable", code=2)["error"]["code"] == "invalid_agent_selector"
        assert cli("spawn", "--agent", "fixture", "--pool", "work", code=2)["error"]["code"] == "invalid_arguments"

        if shutil.which("script") and os.name != "nt":
            def terminal(*args):
                command = shlex.join([str(binary), "--via", instance, "thread", *args])
                call = subprocess.run(["script", "-qec", command, "/dev/null"], env=env, text=True,
                                      stdin=subprocess.DEVNULL, capture_output=True, timeout=25)
                assert call.returncode == 0, (call.stdout, call.stderr)
                return call.stdout.strip()

            tty = terminal("spawn", "--agent", "fixture", "--prompt", "PTY first")
            turn = terminal("tell", tty, "PTY second")
            assert terminal("wait", tty, "--turn", turn, "--timeout", "15s").endswith("completed")
            assert terminal("output", tty, "--turn", turn) == "reply to PTY second"

        if os.name != "nt":
            from direct_test import open_page

            _, send = open_page(stack, hub.port)
            cancelled = cli("tell", thread, "cancel me")
            wait_for(lambda: seen("cancel me"), 15)
            send("cancel", trace=thread)
            assert wait(cancelled)["turn_status"] == "cancelled"
            assert output(cancelled, 5)["error"]["code"] == "turn_cancelled"

        if sys.platform.startswith("linux"):
            identity = cli("tell", probe_thread, "fixture process id")
            assert wait(identity)["turn_status"] == "completed"
            pid = int(output(identity)["output"])
            token = fixture_process_token(pid)
            old = dict(env, CANOPUS_THREAD_TOKEN=token.decode())
            assert cli("inbox", environment=old)
            exiting = cli("tell", probe_thread, "exit fixture process")
            assert wait(exiting)["turn_status"] == "failed"
            assert cli("inbox", code=4, environment=old)["error"]["code"] == "invalid_credential"
            fresh = cli("tell", probe_thread, "fixture process id")
            assert wait(fresh)["turn_status"] == "completed"
            fresh_pid = int(output(fresh)["output"])
            assert fresh_pid != pid
            fresh_token = fixture_process_token(fresh_pid)
            assert fresh_token != token
            current = dict(env, CANOPUS_THREAD_TOKEN=fresh_token.decode())
            assert cli("inbox", environment=current)
            assert cli("inbox", code=4, environment=old)["error"]["code"] == "invalid_credential"
            for item in (home, hub.root):
                for file in item.rglob("*"):
                    if not file.is_file():
                        continue
                    data = file.read_bytes()
                    assert token not in data and fresh_token not in data, file.name
                    for frame in re.findall(rb'"data":"((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)"', data):
                        assert token not in b64decode(frame, validate=True), file.name
            print("exited and replaced ACP credentials refused; fixture files contain no old credential")
            clock_marker.touch()
            assert cli("inbox", code=4, environment=current)["error"]["code"] == "invalid_credential"
            assert cli("list")
            print("expired credential refused while fixture process is alive; owner remains authorized")
            clock_marker.unlink()
            generation = record(env, instance)["generation"]
            stop_process(resumed)
            stop_daemon(binary, env, instance)
            third = hub.launch(stack, "after-daemon-restart")
            hub.ready(third, "after-daemon-restart")
            wait_for(lambda: cli_process("list").returncode == 0, 10)
            assert record(env, instance)["generation"] != generation
            assert cli("inbox", code=4, environment=current)
            assert cli("list")
            print("daemon restart rejects the old generation; owner remains authorized")

        print("CLI acceptance, durable queue, exact output, selectors, cancellation and terminal passed")


if __name__ == "__main__":
    if sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        run(Path(sys.argv[1]).resolve())
