"""Run the CLI against an isolated hub, managed daemon and ACP fixture."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile

from hub_test import wait_for
from managed_test import Hub, record, stop_daemon, stop_process


def send_agent(**message):
    print(json.dumps(dict(jsonrpc="2.0", **message)), flush=True)


def agent(root):
    model, effort = "provider-a/model", "low"
    waiting = None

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
            result = dict(protocolVersion=1, agentInfo={"name": "cli-fixture", "version": "1"})
        elif method == "session/new":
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
            if prompt == "refuse":
                send_agent(id=request["id"], error={"code": -32603, "message": "fixture refused"})
                continue
            answer = f"{model}#{effort}" if prompt == "selection" else f"reply to {prompt}"
            send_agent(method="session/update", params={
                "sessionId": "cli-fixture",
                "update": {"sessionUpdate": "agent_message_chunk",
                           "content": {"type": "text", "text": answer}},
            })
            result = dict(stopReason="end_turn")
        else:
            raise AssertionError(method)
        send_agent(id=request["id"], result=result)


def run(binary):
    with tempfile.TemporaryDirectory(prefix="canopus-360-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
        env.pop("CANOPUS_DAEMON_ID", None)
        if os.name == "nt":
            env["PROGRAMDATA"] = str(root / "program-data")
        instance = "qa360-" + secrets.token_hex(4)
        hub = Hub(binary, root / "hub", instance, env, instance)
        config = json.loads(hub.config.read_text())
        config["agents"][0]["args"] = [str(Path(__file__).resolve()), "--agent", str(hub.root)]
        hub.config.write_text(json.dumps(config))
        presets = hub.root / "presets"
        presets.mkdir()
        (presets / "default.json").write_text(json.dumps({
            "roles": {},
            "pools": {"work": {"medium": [{"family": "fixture", "model": "provider-b/model", "effort": "high"}]}},
        }))
        stack.callback(stop_daemon, binary, env, instance)
        server = hub.launch(stack, "first")
        hub.ready(server, "first")

        def cli(*args, code=0, stdin=None):
            proc = subprocess.run([binary, "--via", instance, "thread", *args, "--json"],
                                  input=stdin, env=env, text=True, capture_output=True, timeout=30)
            assert proc.returncode == code, (args, proc.returncode, proc.stdout, proc.stderr)
            return json.loads(proc.stdout)

        def wait(turn):
            return cli("wait", turn["thread_id"], "--turn", turn["turn_id"], "--timeout", "15s")

        def output(turn, code=0):
            return cli("output", turn["thread_id"], "--turn", turn["turn_id"], code=code)

        def seen(prompt):
            log = hub.root / "prompts.jsonl"
            return log.exists() and prompt in [json.loads(line) for line in log.read_text().splitlines()]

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
        lose_reply("tell", id=thread, text="B", request_id="tell")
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
        (hub.root / "hold A").touch()
        assert wait(c)["turn_status"] == "completed"
        assert wait(b) == dict(b, turn_status="completed")
        assert output(b) == dict(b, turn_status="completed", output="reply to B")
        assert cli("output", thread) == dict(c, turn_status="completed", output="reply to C")
        rows = cli("list", "--thread", thread, "--thread", "missing")
        assert len(rows) == 1 and rows[0]["thread_id"] == thread and rows[0]["thread_status"] == "idle"
        assert cli("tell", thread, "B", "--request-id", "tell") == b
        assert [json.loads(line) for line in (hub.root / "prompts.jsonl").read_text().splitlines()] == ["hold A", "B", "C"]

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

        print("CLI acceptance, durable queue, exact output, selectors, cancellation and terminal passed")


if __name__ == "__main__":
    if sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]))
    else:
        run(Path(sys.argv[1]).resolve())
