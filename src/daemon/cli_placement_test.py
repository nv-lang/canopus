"""Exercise the CLI placement contract with a binary that contains task 360."""
from contextlib import ExitStack
from pathlib import Path
import json
import subprocess
import sys
import tempfile

from direct_test import open_page
from enroll_test import api, free_port, hub_test_env, stop_test_daemon
from hub_test import Lines, daemon_endpoint


def git(*args):
    return subprocess.check_output(["git", *map(str, args)], text=True, stderr=subprocess.PIPE).strip()


def main(binary):
    repo = Path(__file__).resolve().parents[2]
    worker = "fixture-worker"
    with tempfile.TemporaryDirectory(prefix="canopus-cli-placement-") as directory, ExitStack() as stack:
        root = Path(directory)
        source = root / "repo"
        git("init", "-b", "main", source)
        (source / "branch-content").write_text("main")
        git("-C", source, "add", "--", "branch-content")
        git("-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "main")
        git("-C", source, "switch", "-c", "alternate")
        (source / "branch-content").write_text("alternate")
        git("-C", source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-am", "alternate")
        git("-C", source, "switch", "main")
        (source / ".canopus").mkdir()
        (source / ".canopus/config.json").write_text(json.dumps(dict(daemon_sources={worker: str(source)}, default_daemon=worker)))
        state = root / "state"
        keys = state / "daemon-keys"
        keys.mkdir(parents=True)
        key = keys / (worker + ".key")
        key.touch(mode=0o600)
        endpoint, pid = stack.enter_context(daemon_endpoint(binary, root, key, None, root, daemon_id=worker))
        (state / "daemon.json").write_text(json.dumps(dict(daemons=[dict(id=worker, host="127.0.0.1", cwd=str(root), **endpoint)])))
        port = free_port()
        config = root / "config.json"
        config.write_text(json.dumps(dict(port=port, store="files", voice=False, parent_notifications="off", agents=[dict(
            id="fixture", label="Fixture", program=sys.executable, args=[str(repo / "src/daemon/hub_test.py"), "--agent"], ask="off")])))
        env = hub_test_env(root, "fixture-gateway")
        env.pop("CANOPUS_THREAD_TOKEN", None)
        env["CANOPUS_CLI_OWNER"] = "1"
        stack.callback(stop_test_daemon, binary, env, "fixture-gateway")
        hub = subprocess.Popen([binary, "hub", "start", "--config", str(config)], cwd=repo, env=env, stderr=subprocess.PIPE)
        stack.callback(hub.wait, 10)
        stack.callback(hub.terminate)
        Lines(hub.stderr).until(lambda line: "listening on http" in line)
        events, _ = open_page(stack, port)
        project = api(port, "/api/projects", dict(name="CLI placement 361", folders=[dict(path=str(source))]), status=201)["id"]

        def cli(*args):
            process = subprocess.run([binary, "--config", str(config), "--via", "fixture-gateway", "--json", "thread", *args],
                                     env=env, cwd=repo, capture_output=True, text=True, timeout=45)
            assert process.returncode == 0, (process.returncode, process.stderr, process.stdout)
            return json.loads(process.stdout)

        prompt = "361 placement CLI probe"
        request = ("spawn", "--agent", "fixture", "--project", project, "--daemon", worker, "--new-environment", "worktree",
                   "--base-branch", "refs/heads/alternate", "--prompt", prompt, "--request-id", "fixture-361-once")
        result = cli(*request)
        assert result == cli(*request)
        thread = result["thread_id"]
        assert cli("wait", thread, "--turn", result["turn_id"], "--timeout", "20s")["turn_status"] == "completed"
        worktrees = git("-C", source, "worktree", "list", "--porcelain").splitlines()
        paths = [Path(row.removeprefix("worktree ")) for row in worktrees if row.startswith("worktree ")]
        assert len(paths) == 2, worktrees
        tree = next(path for path in paths if path != source)
        assert (tree / "branch-content").read_text() == "alternate"
        assert (tree / "agent-prompts").read_text().count(prompt) == 1
        child_prompt = "361 child in reused environment"
        child = cli("spawn", "--agent", "fixture", "--project", project, "--daemon", worker, "--environment", str(tree),
                    "--parent-thread", thread, "--prompt", child_prompt, "--request-id", "fixture-361-child")
        assert cli("wait", child["thread_id"], "--turn", child["turn_id"], "--timeout", "20s")["turn_status"] == "completed"
        assert (tree / "agent-prompts").read_text().count(child_prompt) == 1
        def created(line):
            event = json.loads(line)
            return event.get("kind") == "session_created" and event.get("trace") == child["thread_id"]

        wire, _ = events.until(created)
        origin = json.loads(wire)["input"]
        assert origin["parent"] == thread and origin["parent_kind"] == "session" and origin["daemon_id"] == worker
        final = git("-C", source, "worktree", "list", "--porcelain").splitlines()
        assert {line for line in final if line.startswith("worktree ")} == {f"worktree {source}", f"worktree {tree}"}
        print("CLI 360: target daemon, alternate branch, prompt and idempotent retry, child and reused environment")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: cli_placement_test.py <Canopus binary with CLI contract 360>")
    main(str(Path(sys.argv[1]).resolve()))
