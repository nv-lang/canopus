"""Run the local transport probe against a `nova build src/canopus.nv` binary."""

import argparse
import base64
import json
import os
from pathlib import Path
import secrets
import selectors
import socket
import subprocess
import sys
import tempfile
import time


def agent():
    for line in sys.stdin.buffer:
        request = json.loads(line)
        if request["method"] == "burst":
            sys.stdout.buffer.write(b'{"jsonrpc":"2.0","method":"more"}\n' * 4100)
            sys.stdout.buffer.flush()
            Path("burst-done").touch()
            continue
        assert line.endswith(b"\r\n"), line
        assert os.environ["CANOPUS_PROBE"] == "set-by-daemon"
        for index, frame in enumerate((
            b'{"jsonrpc":"2.0","method":"session/update","params":{"text":"a"}}\r\n',
            b'{"jsonrpc":"2.0","method":"session/update","params":{"text":"b"}}\n',
            b'{"jsonrpc":"2.0","id":42,"result":{"stopReason":"end_turn"}}\r\n',
        )):
            sys.stdout.buffer.write(frame)
            sys.stdout.buffer.flush()
            if index == 0:
                wait_until(lambda: Path("continue-turn").exists())
        Path("turn-done").touch()


def wait_until(check, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.02)
    raise AssertionError("timed out waiting for daemon or agent")


def daemon_address(proc):
    with selectors.DefaultSelector() as selector:
        selector.register(proc.stdout, selectors.EVENT_READ)
        assert selector.select(15), "daemon did not announce its port"
        address = proc.stdout.readline().decode().strip().split()[-1]
    host, port = address.rsplit(":", 1)
    assert host == "127.0.0.1", address
    return host, int(port)


def daemon_call(address, token, op, /, **fields):
    msg = dict(op=op, version=1, key=token, session="test-agent", owner="hub-one")
    msg.update(fields)
    with socket.create_connection(address, timeout=8) as sock:
        sock.sendall(json.dumps(msg).encode() + b"\n")
        with sock.makefile("rb") as response:
            return json.loads(response.readline())


def git_head(path):
    return subprocess.check_output(["git", "-C", str(path), "rev-parse", "HEAD"], text=True).strip()


def probe_worktree_cleanup(call, checkout, head):
    def new_tree(session):
        reply = call("project_workspace", mode="worktree", session=session, cwd=str(checkout))
        return Path(reply["path"])

    def remove(session, path):
        return call("project_worktree_remove", session=session, cwd=str(checkout), tree=str(path), base=head)

    clean = new_tree("workspace-clean")
    assert remove("workspace-clean", clean).get("version") == 1 and not clean.exists()
    dirty = new_tree("workspace-dirty")
    (dirty / "changed.txt").write_text("keep me")
    refused = remove("workspace-dirty", dirty)
    assert "незакоммиченные изменения" in refused.get("message", "") and dirty.is_dir(), refused
    ahead = new_tree("workspace-ahead")
    subprocess.run(["git", "-C", str(ahead), "-c", "user.name=Test", "-c", "user.email=test@example.com",
                    "commit", "--allow-empty", "-m", "unpublished"], check=True, capture_output=True)
    refused = remove("workspace-ahead", ahead)
    assert "неопубликованные коммиты" in refused.get("message", "") and ahead.is_dir(), refused


def probe_shared_checkout(binary, key_file, key, call, checkout, alias, tree):
    with subprocess.Popen(
        [binary, "daemon", "start", "--port", "0", "--key-file", str(key_file)],
        stdout=subprocess.PIPE,
        start_new_session=True,
    ) as other:
        try:
            address = daemon_address(other)
            launch = dict(program=sys.executable, args=["-c", "import sys; sys.stdin.read()"])
            first = call("start", session="shared-checkout", cwd=str(checkout), **launch)
            assert first.get("pid"), first
            collision = daemon_call(address, key, "start", cwd=str(alias), **launch)
            assert "уже использует другой агент" in collision.get("message", ""), collision
            isolated = daemon_call(address, key, "start", session="isolated-tree", cwd=str(tree), exclusive_checkout=True, **launch)
            assert isolated.get("pid"), isolated
            busy_tree = call("start", session="linked-checkout-conflict", cwd=str(tree), **launch)
            assert "уже использует другой агент" in busy_tree.get("message", ""), busy_tree
            active = call("project_worktree_remove", session="workspace-fixture", cwd=str(checkout),
                          tree=str(tree), base=git_head(checkout))
            assert "работает агент" in active.get("message", "") and tree.is_dir(), active
            call("stop", session="shared-checkout", instance=first["instance"])

            def retry():
                result = daemon_call(address, key, "start", cwd=str(alias), **launch)
                return result if result.get("pid") else None

            released = wait_until(retry)
            daemon_call(address, key, "stop", instance=released["instance"])
            daemon_call(address, key, "stop", session="isolated-tree", instance=isolated["instance"])
        finally:
            other.terminate()
            other.wait(timeout=5)


def probe(binary, root):
    key = secrets.token_hex(32)
    key_file = root / "key"
    key_file.write_text(key)
    key_file.chmod(0o600)
    with subprocess.Popen(
        [binary, "daemon", "start", "--port", "0", "--key-file", str(key_file)],
        stdout=subprocess.PIPE,
        start_new_session=True,
    ) as daemon:
        instance = None
        owner = "hub-one"
        try:
            address = daemon_address(daemon)

            def call(op, **fields):
                return daemon_call(address, key, op, **fields)

            assert call("start", key="invalid")["error"] == "unauthorized"
            assert call("start", version=2)["error"] == "wrong_version"
            assert call("project_git", key="invalid", cwd=str(root))["error"] == "unauthorized"
            assert call("project_git", cwd=str(root / "missing"))["error"] == "missing_workspace"
            checkout = root / "checkout"
            checkout.mkdir()
            subprocess.run(["git", "init", "-b", "fixture", str(checkout)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(checkout), "-c", "user.name=Test", "-c", "user.email=test@example.com",
                            "commit", "--allow-empty", "-m", "fixture"], check=True, capture_output=True)
            alias = root / "checkout-alias"
            alias.symlink_to(checkout, target_is_directory=True)
            assert call("project_checkout", cwd=str(alias))["path"] == str(checkout.resolve())
            assert "абсолютный путь" in call("project_checkout", cwd="C:/work/checkout")["message"]
            child = checkout / "child"
            child.mkdir()
            assert call("project_checkout", cwd=str(child))["error"] == "workspace_failed"
            clone = root / "clone"
            assert call("project_checkout", cwd=str(clone), repository=str(checkout))["path"] == str(clone.resolve())
            assert call("project_checkout", cwd=str(clone), repository=str(checkout))["path"] == str(clone.resolve())
            occupied = root / "occupied"
            occupied.mkdir()
            refused = call("project_checkout", cwd=str(occupied), repository=str(checkout))
            assert refused["error"] == "workspace_failed" and "уже существует" in refused["message"], refused
            actual = call("project_git", cwd=str(checkout))
            assert actual["path"] == str(checkout) and actual["is_repo"], actual
            assert actual["branch"] == "fixture" and "refs/heads/fixture" in actual["sources"], actual
            head = git_head(checkout)
            selected = call("project_workspace", mode="checkout", cwd=str(checkout))
            assert selected["branch"] == "fixture" and selected["commit"] == head, selected
            prepared = call("project_workspace", mode="worktree", choice="refs/heads/fixture",
                            session="workspace-fixture", cwd=str(checkout))
            tree = Path(prepared["path"])
            assert tree.is_dir() and tree != checkout, prepared
            assert "branch" not in prepared and prepared["commit"] == prepared["base"] == head, prepared
            assert call("project_workspace", mode="worktree", choice="refs/heads/fixture",
                        session="workspace-fixture", cwd=str(checkout))["path"] == str(tree)
            assert call("project_workspace", mode="reuse", choice=str(tree), cwd=str(checkout))["path"] == str(tree)
            (tree / "new-file.txt").write_text("workspace change\n")
            old_tree = root / "old worktree"
            subprocess.run(["git", "-C", str(checkout), "worktree", "add", "-b", "old-branch", str(old_tree)],
                           check=True, capture_output=True)
            inventory = {item["path"]: item for item in call("project_git", cwd=str(checkout))["worktree_inventory"]}
            assert set(inventory) == {str(tree), str(old_tree)}, inventory
            assert inventory[str(tree)]["available"] and inventory[str(tree)]["commit"] == head, inventory
            assert inventory[str(old_tree)]["available"] and inventory[str(old_tree)]["branch"] == "old-branch", inventory
            assert all("dirty" not in item for item in inventory.values()), inventory
            assert call("project_git", cwd=str(checkout), choice=str(tree))["dirty"] is True
            assert call("project_git", cwd=str(checkout), choice=str(old_tree))["dirty"] is False
            patch = call("project_diff", cwd=str(tree))
            assert "+workspace change" in patch["patch"], patch
            assert not (checkout / "new-file.txt").exists()
            probe_shared_checkout(binary, key_file, key, call, checkout, alias, tree)
            probe_worktree_cleanup(call, checkout, head)
            started = call(
                "start",
                program=sys.executable,
                args=[str(Path(__file__).resolve()), "--agent"],
                cwd=str(root),
                env=[dict(key="CANOPUS_PROBE", value="set-by-daemon")],
            )
            instance = started["instance"]
            assert call("start")["pid"] == started["pid"]
            assert call("poll", instance="old", after=0)["error"] == "wrong_instance"
            assert call("poll", instance=instance, after=1)["error"] == "cursor_ahead"
            assert call("poll", instance=instance, after=-1)["error"] == "invalid_cursor"
            assert call("poll", instance=instance, after=0, owner="hub-two")["error"] == "busy"

            prompt = base64.b64encode(b'{"jsonrpc":"2.0","id":42,"method":"session/prompt"}\r\n').decode()
            assert call("send", instance=instance, data=prompt)["instance"] == instance
            first = wait_until(lambda: call("poll", instance=instance, after=0)["frames"])
            assert [f["seq"] for f in first] == [1], first
            assert base64.b64decode(first[0]["data"]).endswith(b"\r\n")
            (root / "continue-turn").touch()
            wait_until(lambda: (root / "turn-done").exists())

            def attach():
                response = call("poll", instance=instance, after=1, owner="hub-two")
                if response.get("error") == "busy":
                    return None
                return response

            caught_up = wait_until(attach)
            owner = "hub-two"
            assert caught_up["pid"] == started["pid"]
            assert caught_up["head"] == 3
            assert [f["seq"] for f in caught_up["frames"]] == [2, 3]
            final = base64.b64decode(caught_up["frames"][-1]["data"])
            assert final.endswith(b"\r\n")
            assert json.loads(final) == {"jsonrpc": "2.0", "id": 42, "result": {"stopReason": "end_turn"}}
            assert call("poll", instance=instance, after=3, owner="hub-two")["frames"] == []
            assert call("send", instance=instance, owner="hub-two", data="broken?")["error"] == "invalid_frame"

            burst = base64.b64encode(b'{"method":"burst"}\n').decode()
            assert call("send", instance=instance, owner="hub-two", data=burst)["instance"] == instance
            wait_until(lambda: (root / "burst-done").exists())
            wait_until(lambda: call("poll", instance=instance, after=4103, owner="hub-two").get("head") == 4103, timeout=30)
            assert call("poll", instance=instance, after=1, owner="hub-two")["error"] == "cursor_expired"
            assert call("stop", instance=instance, owner="hub-two")["instance"] == instance

            def stopped():
                response = call("poll", instance=instance, after=4103, owner="hub-two")
                return response if {f["kind"] for f in response.get("frames", [])} == {"exit", "eof"} else None

            wait_until(stopped)
            assert call("send", instance=instance, owner="hub-two", data=prompt)["error"] == "agent_closed"
        finally:
            if instance is not None and daemon.poll() is None:
                try:
                    call("stop", instance=instance, owner=owner)
                except (OSError, ValueError):
                    pass
            daemon.terminate()
            daemon.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", nargs="?", type=Path)
    parser.add_argument("--agent", action="store_true")
    options = parser.parse_args()
    if options.agent:
        agent()
    else:
        if options.binary is None:
            parser.error("the Canopus binary is required")
        with tempfile.TemporaryDirectory(prefix="canopus-daemon-") as tmp:
            probe(str(options.binary.resolve()), Path(tmp))
        print("local daemon transport: passed")
