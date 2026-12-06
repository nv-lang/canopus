"""Exercise a durable history fork with an ACP agent that only supports new sessions."""

from contextlib import ExitStack
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

from direct_test import open_page
from enroll_test import free_port, hub_test_env, stop_test_daemon
from hub_test import Lines, daemon_endpoint


def agent(root):
    identity = secrets.token_hex(8)
    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method == "initialize":
            result = dict(protocolVersion=1, agentInfo=dict(name="history-fixture", version="1"))
        elif method == "session/new":
            result = dict(sessionId=identity)
        elif method == "session/prompt":
            params = request["params"]
            assert params["sessionId"] == identity
            text = "\n".join(part["text"] for part in params["prompt"] if part["type"] == "text")
            with (root / "fork-prompts").open("a") as log:
                log.write(json.dumps(dict(session=identity, text=text), ensure_ascii=False) + "\n")

            def send_update(**update):
                print(json.dumps(dict(jsonrpc="2.0", method="session/update",
                                      params=dict(sessionId=identity, update=update))), flush=True)

            if text.endswith("\n\nearly input"):
                send_update(sessionUpdate="tool_call", toolCallId="old-tool", title="recorded-tool", status="completed")
                send_update(sessionUpdate="agent_message_chunk", content=dict(type="text", text="early "))
                send_update(sessionUpdate="agent_message_chunk", content=dict(type="text", text="response"))
            else:
                send_update(sessionUpdate="agent_message_chunk", content=dict(type="text", text="fixture reply"))
            result = dict(stopReason="end_turn")
        else:
            if "id" in request:
                print(json.dumps(dict(jsonrpc="2.0", id=request["id"], error=dict(code=-32601, message="method unavailable"))), flush=True)
            continue
        print(json.dumps(dict(jsonrpc="2.0", id=request["id"], result=result)), flush=True)


def check(binary, verify_cli=False):
    repo = Path(__file__).resolve().parents[2]
    daemon_id = "fixture-fork-daemon"
    with tempfile.TemporaryDirectory(prefix="canopus-fork-") as directory, ExitStack() as stack:
        root = Path(directory)
        state = root / "state"
        keys = state / "daemon-keys"
        keys.mkdir(parents=True)
        key = keys / (daemon_id + ".key")
        key.touch(mode=0o600)
        endpoint, _ = stack.enter_context(daemon_endpoint(binary, root, key, None, root, daemon_id=daemon_id))
        (state / "daemon.json").write_text(json.dumps(dict(daemons=[{**endpoint, "host": "127.0.0.1", "cwd": str(root)}])))
        port = free_port()
        config = root / "config.json"
        config.write_text(json.dumps(dict(port=port, store="files", voice=False, parent_notifications="off", agents=[
            dict(id="history-fixture", label="History fixture", program=sys.executable,
                 args=[str(Path(__file__).resolve()), "--agent", directory], ask="off")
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
            return json.loads(line)

        def create(trace, **values):
            send("session_created", trace=trace, agent="history-fixture", daemon_id=daemon_id,
                 name=trace, workspace_explicit=True, **values)

        def prompt(trace, text):
            send("user_message", trace=trace, text=text)
            return event("agent_done", trace)["step"]

        def history(trace):
            send("session_history_get", trace=trace)
            return event("session_history", trace)["entries"]

        def user_text(entries):
            return [row["input"]["text"] for row in entries if row["kind"] == "user_message"]

        create("source")
        event("session_created", "source")
        early = prompt("source", "early input")
        latest = prompt("source", "late input")

        create("early-copy", fork_from="source", source_seq_end=early)
        meta = event("session_created", "early-copy")["input"]
        assert meta["origin_kind"] == "fork" and meta["source_thread"] == "source"
        assert meta["source_seq_end"] == early and "parent" not in meta
        prompt("early-copy", "new early input")
        early_history = history("early-copy")
        assert user_text(early_history) == ["early input", "new early input"]
        assert [row["input"]["text"] for row in early_history if row["kind"] == "agent_chunk"][:2] == ["early ", "response"]
        assert sum(row["kind"] == "tool_call" for row in early_history) == 1

        create("latest-copy", fork_from="source")
        meta = event("session_created", "latest-copy")["input"]
        assert meta["source_seq_end"] == latest, meta
        prompt("latest-copy", "new latest input")
        assert user_text(history("latest-copy")) == ["early input", "late input", "new latest input"]
        create("early-copy", fork_from="source", source_seq_end=latest)
        assert user_text(history("early-copy")) == ["early input", "new early input"]

        records = [json.loads(line) for line in (root / "fork-prompts").read_text().splitlines()]
        assert len({record["session"] for record in records}) == 3
        early_request = next(row["text"] for row in records if row["text"].endswith("\n\nnew early input"))
        assert "early input" in early_request and "early response" in early_request and "recorded-tool" in early_request
        assert "late input" not in early_request
        late_request = next(row["text"] for row in records if row["text"].endswith("\n\nnew latest input"))
        assert "early input" in late_request and "late input" in late_request

        inherited_end = next(row["step"] for row in early_history
                             if row["kind"] == "agent_done" and row["id"].startswith("fork/"))
        send("session_archive", trace="early-copy", archived=True)
        assert event("session_archive_state", "early-copy")["input"]["archived"]
        create("inherited-copy", fork_from="early-copy", source_seq_end=-inherited_end)
        meta = event("session_created", "inherited-copy")["input"]
        assert meta["source_seq_end"] == -inherited_end, meta
        inherited_history = history("inherited-copy")
        assert user_text(inherited_history) == ["early input"], inherited_history
        assert [row["input"]["text"] for row in inherited_history if row["kind"] == "agent_chunk"] == ["early ", "response"]

        create("invalid", fork_from="source", source_seq_end=latest + 100000)
        assert event("error", "invalid")["input"]["code"] == "fork_unavailable"

        if verify_cli:
            def cli(*arguments, success=True):
                result = subprocess.run([binary, "--config", str(config), "--via", "fixture-fork-gateway", "--json",
                                         "thread", *arguments], cwd=repo, env=env, text=True, capture_output=True, timeout=30)
                assert (result.returncode == 0) == success, (result.returncode, result.stdout, result.stderr)
                return json.loads(result.stdout)

            arguments = ("fork", "source", "--source-seq-end", str(early),
                         "--prompt", "early CLI fork", "--request-id", "fixture-history-fork")
            accepted = cli(*arguments)
            assert cli(*arguments) == accepted
            assert accepted["thread_id"] != "source" and accepted["turn_id"]
            waited = cli("wait", accepted["thread_id"], "--turn", accepted["turn_id"], "--timeout", "20s")
            assert waited["turn_status"] == "completed", waited
            assert user_text(history(accepted["thread_id"])) == ["early input", "early CLI fork"]
            changed = list(arguments)
            changed[3] = str(latest)
            assert cli(*changed, success=False)["error"]["code"] == "request_id_conflict"

            prompt_file = root / "fork-prompt.txt"
            prompt_file.write_text("latest CLI fork")
            tail = cli("fork", "source", "--source-seq-end", str(latest), "--prompt-file", str(prompt_file))
            assert cli("wait", tail["thread_id"], "--turn", tail["turn_id"], "--timeout", "20s")["turn_status"] == "completed"
            assert user_text(history(tail["thread_id"])) == ["early input", "late input", "latest CLI fork"]

            detached = cli("fork", "source", "--request-id", "fixture-empty-fork")
            assert detached["turn_id"] is None, detached
            prompt("source", "recorded after acceptance")
            assert cli("fork", "source", "--request-id", "fixture-empty-fork") == detached
            assert user_text(history(detached["thread_id"])) == ["early input", "late input"]
            invalid = cli("fork", "source", "--source-seq-end", str(latest + 100000), success=False)
            assert invalid["error"]["code"] == "fork_unavailable", invalid
            denied = cli("fork", "source", "--from-thread", "early-copy", success=False)
            assert denied["error"]["code"] == "refused", denied

        for trace, links in [
            ("child", {"parent": "source"}),
            ("grandchild", {"lifecycle_owner": "child"}),
            ("already-archived", {"parent": "child"}),
        ]:
            create(trace, **links)
            events.until(lambda wire: (row := json.loads(wire))["trace"] == trace
                         and row["kind"] == "session_setup" and row["input"]["stage"] == "agent"
                         and row["input"]["status"] == "ready")
        send("session_archive", trace="already-archived", archived=True)
        event("session_archive_state", "already-archived")
        send("session_archive", trace="source", archived=True, confirmed_descendants=["child"])
        assert event("error", "source")["input"]["code"] == "thread_cascade_changed"
        send("session_archive", trace="source", archived=True, confirmed_descendants=["grandchild", "child"])
        archived = event("session_archive_state", "source")["input"]["archived_ids"]
        assert set(archived) == {"source", "child", "grandchild"}

        send("session_archive", trace="source", archived=False)
        assert event("session_archive_state", "source")["input"]["archived"] is False
        assert [row["input"]["archived"] for row in history("child") if row["kind"] == "session_archive_state"] == [True]
        send("session_delete", trace="source", confirmed_descendants=["child", "grandchild"])
        assert event("error", "source")["input"]["code"] == "thread_cascade_changed"
        send("session_delete", trace="source", confirmed_descendants=["child", "already-archived", "grandchild"])
        deleted = set()
        for _ in range(4):
            wire, _ = events.until(lambda wire: json.loads(wire)["kind"] == "session_deleted")
            deleted.add(json.loads(wire)["trace"])
        assert deleted == {"source", "child", "already-archived", "grandchild"}
        assert user_text(history("early-copy")) == ["early input", "new early input"]


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]))
    elif len(sys.argv) == 2 or (len(sys.argv) == 3 and sys.argv[2] == "--cli"):
        check(str(Path(sys.argv[1]).resolve()), verify_cli=len(sys.argv) == 3)
        print("History fork: early and latest boundaries, preserved context and provenance without native ACP fork")
    else:
        raise SystemExit("usage: thread_fork_test.py <Canopus binary> [--cli]")
