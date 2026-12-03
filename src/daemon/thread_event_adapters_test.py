"""Run normalized BB event sources through the registered program and an isolated Canopus gateway."""

import json
from pathlib import Path
import sqlite3
import subprocess
import sys


def probe(binary, gateway, env, root, source, worktree, project, daemon, events, send, cli, earlier_owned):
    adapter = Path(__file__).resolve().parents[2] / "plugins/thread-events/dispatch.py"
    database = root / "github-links.db"
    repository = "example/fixture"

    def event(kind, trace):
        wire, _ = events.until(
            lambda line: (row := json.loads(line)).get("kind") == kind and row.get("trace") == trace,
            timeout=30,
        )
        return json.loads(wire)

    def history(trace):
        send("session_history_get", trace=trace)
        return event("session_history", trace)["entries"]

    def prompts(trace):
        return [row["input"]["text"] for row in history(trace) if row["kind"] == "user_message"]

    def completed(result):
        turn = cli("thread", "wait", result["thread_id"], "--turn", result["turn_id"], "--timeout", "20s")
        assert turn["turn_status"] == "completed", turn

    def dispatch(command, payload, expected=0, repo=repository):
        args = [sys.executable, str(adapter), "--binary", str(binary),
                "--via", gateway, "--from-thread", source]
        if command == "github-item":
            args += ["--repository", repo, "--link-db", str(database)]
        proc = subprocess.run([*args, command], env=env, input=json.dumps(payload),
                              text=True, capture_output=True, timeout=35)
        assert proc.returncode == expected, (proc.returncode, proc.stdout, proc.stderr)
        return json.loads(proc.stdout)

    def spawned(command, payload, expected_prompt, owned=False, new_tree=False):
        first = dispatch(command, payload)
        target = first["thread_id"]
        assert dispatch(command, payload) == first
        meta = event("session_created", target)["input"]
        assert meta["origin_plugin"] == "thread-events" and meta["origin_plugin_command"] == command, meta
        assert meta["parent"] == source and meta["daemon_id"] == daemon and meta["project_id"] == project, meta
        assert meta.get("lifecycle_owner") == (source if owned else None), meta
        path = Path(event("session_workspace_prepared", target)["input"]["path"])
        assert path.is_dir() and (path != worktree if new_tree else path == worktree), path
        completed(first)
        assert prompts(target) == [expected_prompt], target
        return target

    schedule = dict(automation_id="daily-review", run_id="run-001", name="Daily review", prompt="Check fixture")
    declined = cli("plugin", "thread-events", "automation-due", "--event", json.dumps(schedule), expected=4)
    assert declined["ok"] is False
    auto = spawned("automation-due", schedule, "[automation due:daily-review]\n\nCheck fixture")
    changed = dispatch("automation-due", dict(schedule, prompt="Changed due payload"), expected=2)
    assert changed["error"]["code"] == "request_id_conflict"
    fresh = dict(schedule, run_id="run-new-tree", environment="new-worktree")
    fresh_auto = spawned("automation-due", fresh, "[automation due:daily-review]\n\nCheck fixture", new_tree=True)
    assert fresh_auto != auto
    changed_place = dispatch("automation-due", dict(schedule, environment="new-worktree"), expected=2)
    assert changed_place["error"]["code"] == "request_id_conflict"

    reused = dict(schedule, target_thread_id=source, run_id="run-002", prompt="Continue this fixture")
    run = dispatch("automation-reuse", reused)
    assert run["thread_id"] == source and run == dispatch("automation-reuse", reused)
    completed(run)
    assert prompts(source).count("[automation due:daily-review]\n\nContinue this fixture") == 1
    assert dispatch("automation-reuse", dict(reused, target_thread_id=auto), expected=2)["ok"] is False

    work = dict(run_id="flow-001", call_id="call-001", title="Workflow call", prompt="Answer this workflow call")
    worker = spawned("workflow-call", work, work["prompt"], owned=True)
    another = spawned("workflow-call", dict(work, call_id="call-002", prompt="Second workflow call"),
                      "Second workflow call", owned=True)
    assert another != worker

    issue = dict(event_id="github-issue-001", repository=repository, kind="issue", number=17,
                 title="Fixture issue", body="The issue body.")
    pull = dict(event_id="github-pr-001", repository=repository, kind="pull-request", number=17,
                title="Fixture review", body="The pull request body.", environment="new-worktree")
    assert dispatch("github-item", issue, expected=2, repo="example/elsewhere")["ok"] is False
    issue_thread = spawned(
        "github-item", issue,
        "Work on this GitHub issue.\n\nexample/fixture#17: Fixture issue\n"
        "https://github.com/example/fixture/issues/17\n\nGitHub item description:\nThe issue body.",
    )
    pull_thread = spawned(
        "github-item", pull,
        "Review this GitHub pull request and report findings with file and line references.\n\n"
        "example/fixture#17: Fixture review\nhttps://github.com/example/fixture/pull/17\n"
        "\nGitHub item description:\nThe pull request body.", new_tree=True,
    )
    with sqlite3.connect(database) as db:
        links = set(db.execute("SELECT repository, kind, number, thread_id FROM github_links"))
    assert links == {(repository, "issue", 17, issue_thread), (repository, "pull-request", 17, pull_thread)}

    send("user_message", trace=source, text="Before Conductor anchor")
    boundary = event("agent_done", source)["step"]
    send("user_message", trace=source, text="After Conductor anchor")
    event("agent_done", source)
    selection = dict(action_id="select-001", source_seq_end=boundary, title="Selected fork")
    forked = dispatch("conductor-fork", selection)
    fork = forked["thread_id"]
    assert forked["turn_id"] is None and dispatch("conductor-fork", selection) == forked
    meta = event("session_created", fork)["input"]
    assert meta["origin_plugin_command"] == "conductor-fork" and meta["source_thread"] == source
    assert meta["source_seq_end"] == boundary and meta["daemon_id"] == daemon and "parent" not in meta
    fork_path = Path(event("session_workspace_prepared", fork)["input"]["path"])
    assert fork_path != worktree and fork_path.is_dir()
    assert "Before Conductor anchor" in prompts(fork) and "After Conductor anchor" not in prompts(fork)
    invalid = dispatch("conductor-fork", dict(selection, action_id="missing", source_seq_end=boundary + 100000),
                       expected=5)
    assert invalid["error"]["code"] == "fork_unavailable"
    forged = dispatch("conductor-fork", dict(selection, source_thread="somebody-elses-thread"), expected=4)
    assert forged["ok"] is False
    registry = subprocess.run(["git", "-C", str(worktree), "worktree", "list", "--porcelain"],
                              capture_output=True, text=True, check=True).stdout
    assert registry.splitlines().count(f"worktree {fork_path}") == 1

    descendants = {worker, another, earlier_owned, auto, fresh_auto, issue_thread, pull_thread}
    send("session_archive", trace=source, archived=True, confirmed_descendants=sorted(descendants))
    archived = set()
    for _ in range(len(descendants) + 1):
        wire, _ = events.until(lambda line: '"kind":"session_archive_state"' in line, timeout=30)
        row = json.loads(wire)
        assert row["input"]["archived"], row
        archived.add(row["trace"])
    assert archived == descendants | {source}, archived
    assert set(row["input"]["archived_ids"]) == archived, row
    print("Automations spawn and reuse, Workflow-owned calls, GitHub issue and PR links, Conductor selected fork: passed")
