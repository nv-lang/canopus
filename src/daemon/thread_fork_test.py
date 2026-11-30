"""Check the real hub's provider fork with a deterministic ACP conversation store."""

import json
from contextlib import ExitStack
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

from direct_test import open_page
from enroll_test import free_port, hub_test_env, stop_test_daemon
from hub_test import Lines, daemon_endpoint


def agent(root, supported):
    history_dir = root / "provider-sessions"
    history_dir.mkdir(exist_ok=True)
    identity = ""
    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        params = request.get("params", {})
        result = {}
        error = None
        if method == "initialize":
            result = dict(protocolVersion=1, agentInfo=dict(name="fork-probe", version="1"))
            if supported:
                result["agentCapabilities"] = {"sessionCapabilities": {"fork": {}, "resume": {}}}
        elif method in ("session/new", "session/fork"):
            history = []
            if method == "session/fork":
                history = json.loads((history_dir / params["sessionId"]).read_text())
                if any(message.endswith("\n\nrefuse-fork") for message in history):
                    error = dict(code=-32602, message="the provider declined this source")
            if error is None:
                identity = secrets.token_hex(8)
                (history_dir / identity).write_text(json.dumps(history))
                result = dict(sessionId=identity)
        elif method == "session/resume":
            identity = params["sessionId"]
        elif method == "session/prompt":
            assert params["sessionId"] == identity
            history = json.loads((history_dir / identity).read_text())
            history.extend(block["text"] for block in params["prompt"] if block["type"] == "text")
            (history_dir / identity).write_text(json.dumps(history))
            result = dict(stopReason="end_turn")
        else:
            error = dict(code=-32601, message="method not found")
        call = request.get("id")
        if call is not None:
            output = {"jsonrpc": "2.0", "id": call}
            output["result" if error is None else "error"] = result if error is None else error
            print(json.dumps(output), flush=True)


def check(binary):
    repo = Path(__file__).resolve().parents[2]
    machine = "fixture-fork-daemon"
    with tempfile.TemporaryDirectory(prefix="canopus-fork-") as directory, ExitStack() as stack:
        root = Path(directory)
        state = root / "state"
        keys = state / "daemon-keys"
        keys.mkdir(parents=True)
        key = keys / (machine + ".key")
        key.touch(mode=0o600)
        endpoint, _ = stack.enter_context(daemon_endpoint(binary, root, key, None, root, daemon_id=machine))
        (state / "daemon.json").write_text(json.dumps(dict(daemons=[dict(id=machine, host="127.0.0.1", cwd=str(root), **endpoint)])))
        port = free_port()
        config = root / "config.json"
        config.write_text(json.dumps(dict(port=port, store="files", voice=False, parent_notifications="off", agents=[
            dict(id=name, label=name, program=sys.executable, args=[str(Path(__file__).resolve()), "--agent", directory, name], ask="off")
            for name in ("fork-probe", "no-fork-probe")
        ])))
        env = hub_test_env(root, "fixture-fork-gateway")
        stack.callback(stop_test_daemon, binary, env, "fixture-fork-gateway")
        hub = subprocess.Popen([binary, "hub", "start", "--config", str(config)], cwd=repo, env=env, stderr=subprocess.PIPE)
        stack.callback(hub.wait, 10)
        stack.callback(hub.terminate)
        Lines(hub.stderr).until(lambda line: "listening on http" in line)
        events, send = open_page(stack, port)

        def event(kind, trace):
            line, _ = events.until(lambda wire: (item := json.loads(wire))["kind"] == kind and item["trace"] == trace)
            return json.loads(line)["input"]

        def create(trace, family="fork-probe", **values):
            send("session_created", trace=trace, agent=family, daemon_id=machine,
                 name=trace, workspace_explicit=True, **values)

        def prompt(trace, text):
            send("user_message", trace=trace, text=text)
            event("agent_done", trace)

        create("source")
        event("session_created", "source")
        prompt("source", "original conversation")
        create("copy", fork_from="source")
        meta = event("session_created", "copy")
        assert meta["origin_kind"] == "fork" and meta["source_thread"] == "source" and "parent" not in meta
        prompt("copy", "first request in copy")
        records = sorted((json.loads(path.read_text()) for path in (root / "provider-sessions").iterdir()), key=len)
        assert [len(history) for history in records] == [1, 2]
        assert records[0][0] == records[1][0] and records[1][0].endswith("\n\noriginal conversation")
        assert records[1][1].endswith("\n\nfirst request in copy") and "original conversation" not in records[1][1]
        send("session_history_get", trace="copy")
        response, _ = events.until(lambda wire: (item := json.loads(wire))["kind"] == "session_history" and item["trace"] == "copy")
        messages = [row["input"]["text"] for row in json.loads(response)["entries"] if row["kind"] == "user_message"]
        assert messages == ["original conversation", "first request in copy"], messages
        create("copy", fork_from="source")
        assert len(list((root / "provider-sessions").iterdir())) == 2

        create("payload-checkpoint", fork_from="source", source_seq_end=10)
        assert event("error", "payload-checkpoint")["code"] == "fork_unavailable"
        create("unsupported", "no-fork-probe")
        event("session_created", "unsupported")
        prompt("unsupported", "no native copy")
        create("unsupported-copy", "no-fork-probe", fork_from="unsupported")
        assert event("error", "unsupported-copy")["code"] == "fork_unavailable"
        create("refusing")
        event("session_created", "refusing")
        prompt("refusing", "refuse-fork")
        create("refused", fork_from="refusing")
        event("session_created", "refused")
        send("user_message", trace="refused", text="must not reach a new conversation")
        outcome = event("error", "refused")
        assert "session/fork failed" in outcome["message"], outcome
        assert len(list((root / "provider-sessions").iterdir())) == 4


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]), sys.argv[3] == "fork-probe")
    elif len(sys.argv) == 2:
        check(str(Path(sys.argv[1]).resolve()))
        print("ACP fork: copied provider state on the same daemon, idempotency, unsupported provider and provider refusal")
    else:
        raise SystemExit("usage: thread_fork_test.py <Canopus binary>")
