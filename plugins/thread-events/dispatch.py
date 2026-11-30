"""Deliver an event already bound to a calling thread by the source integration."""

import argparse
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys


NATIVE = ("automation-due", "workflow-call", "github-item", "conductor-fork")


def reuse_automation(event, caller):
    required = {"automation_id", "run_id", "name", "prompt", "target_thread_id"}
    if event.keys() != required or event["target_thread_id"] != caller:
        raise ValueError("the existing automation target must be the configured calling thread")
    for field in ("automation_id", "run_id"):
        if not isinstance(event[field], str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,60}", event[field]):
            raise ValueError(f"invalid {field}")
    name, prompt = event["name"], event["prompt"]
    if not isinstance(name, str) or not name.strip() or len(name.encode()) > 400:
        raise ValueError("invalid automation name")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode()) > 20000:
        raise ValueError("invalid automation prompt")
    automation, run = event["automation_id"], event["run_id"]
    text = f"[automation due:{automation}]\n\n{prompt}"
    return ["thread", "tell", caller, text, "--request-id", f"automation-reuse:{automation}/{run}"]


def record_github_link(database, caller, event, thread):
    link = (event["repository"], event["kind"], event["number"], thread)
    with sqlite3.connect(database) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS github_links (
            caller TEXT NOT NULL, event_id TEXT NOT NULL,
            repository TEXT NOT NULL, kind TEXT NOT NULL, number INTEGER NOT NULL,
            thread_id TEXT NOT NULL, PRIMARY KEY (caller, event_id)
        )""")
        identity = (caller, event["event_id"])
        db.execute("""INSERT INTO github_links VALUES (?, ?, ?, ?, ?, ?)
                      ON CONFLICT(caller, event_id) DO NOTHING""", identity + link)
        stored = db.execute("""SELECT repository, kind, number, thread_id FROM github_links
                               WHERE caller = ? AND event_id = ?""", identity).fetchone()
        if stored != link:
            raise ValueError("the GitHub delivery already has a different thread link")


def deliver(args, event):
    if not isinstance(event, dict):
        raise ValueError("event must be a JSON object")
    if args.command == "automation-reuse":
        command = reuse_automation(event, args.from_thread)
    else:
        if args.command == "github-item":
            repository = event.get("repository")
            if not isinstance(repository, str) or not args.repository or (
                args.repository.lower() != repository.lower()
            ) or not args.link_db:
                raise ValueError("a matching configured repository and link database are required")
            event = dict(event, repository=args.repository)
        command = ["plugin", "thread-events", args.command, "--event", json.dumps(event, ensure_ascii=False)]
    response = subprocess.run(
        [args.binary, "--via", args.via, "--json", *command, "--from-thread", args.from_thread],
        capture_output=True, text=True, timeout=30,
    )
    if response.returncode:
        sys.stdout.write(response.stdout)
        sys.stderr.write(response.stderr)
        return response.returncode
    result = json.loads(response.stdout)
    if args.command == "github-item":
        record_github_link(args.link_db, args.from_thread, event, result["thread_id"])
    print(json.dumps(result, ensure_ascii=False))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", default="canopus")
    parser.add_argument("--via", required=True, help="Local Canopus gateway")
    parser.add_argument("--from-thread", required=True, help="Caller configured by the event source")
    parser.add_argument("--repository", help="Repository configured for this GitHub binding")
    parser.add_argument("--link-db", type=Path, help="Local database for GitHub item links")
    parser.add_argument("command", choices=(*NATIVE, "automation-reuse"))
    args = parser.parse_args()
    try:
        body = sys.stdin.buffer.read(128 * 1024 + 1)
        if len(body) > 128 * 1024:
            raise ValueError("event exceeds 128 KiB")
        return deliver(args, json.loads(body))
    except (ValueError, KeyError, OSError, sqlite3.Error, subprocess.TimeoutExpired) as error:
        print(json.dumps({"ok": False, "error": {"code": "event_delivery", "message": str(error)}}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
