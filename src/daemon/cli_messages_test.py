"""Exercise the CLI projections of the durable inter-thread mailbox."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile

from cli_contract_test import agent
from cli_fixture import fixture_cli
from hub_test import wait_for
from managed_test import Hub, stop_daemon, stop_process


def run(binary):
    with tempfile.TemporaryDirectory(prefix="canopus-360-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), CANOPUS_CLI_OWNER="1")
        env.pop("CANOPUS_THREAD_TOKEN", None)
        env.pop("CANOPUS_DAEMON_ID", None)
        if os.name == "nt":
            env["PROGRAMDATA"] = str(root / "program-data")
        instance = "qa360-mail-" + secrets.token_hex(4)
        hub = Hub(binary, root / "hub", instance, env, instance)
        config = json.loads(hub.config.read_text())
        config["agents"][0]["args"] = [str(Path(__file__).resolve()), "--agent", str(hub.root), str(binary)]
        config["agents"][0]["ask"] = "mcp"
        hub.config.write_text(json.dumps(config))
        stack.callback(stop_daemon, binary, env, instance)

        def start(label):
            server = hub.launch(stack, label)
            hub.ready(server, label)
            return server

        def cli(*args, expected=0):
            proc = subprocess.run([binary, "--via", instance, "thread", *args, "--json"],
                                  env=env, text=True, capture_output=True, timeout=20)
            assert proc.returncode == expected, (args, proc.returncode, proc.stdout, proc.stderr)
            return json.loads(proc.stdout)

        def mail(caller, *args, expected=0):
            status, out, err = fixture_cli(hub.root, caller, "thread", "message", *args, "--json")
            assert status == expected, (status, out, err)
            return json.loads(out)

        server = start("first")
        sender = cli("spawn", "--agent", "fixture", "--prompt", "mail fixture ready")["thread_id"]
        target = cli("spawn", "--agent", "fixture", "--prompt", "hold mailbox")["thread_id"]
        log = hub.root / "prompts.jsonl"
        wait_for(lambda: log.exists() and "hold mailbox" in log.read_text(), 15)

        sent = mail(sender, "send", target, "A question", "--expect-reply")
        qid = sent["qid"]
        mid = sent["messages"][0]["message_id"]
        assert sent["messages"] == [dict(message_id=mid, recipient_thread_id=target, delivery_status="queued")]
        assert isinstance(mid, int) and isinstance(qid, str)
        assert mail(sender, "status", str(mid)) == sent["messages"][0]
        assert mail(sender, "wait", qid, "--seconds", "1", expected=3)["error"]["details"] == {"qid": qid}
        assert mail(target, "status", str(mid), expected=4)["ok"] is False
        assert mail(target, "wait", qid, "--seconds", "1", expected=4)["error"]["code"] == "question_not_found"

        stop_process(server)
        server = start("second")
        (hub.root / "hold mailbox").touch()

        def restored(caller, *args):
            status, out, err = fixture_cli(hub.root, caller, "thread", "message", *args, "--json")
            assert status in (0, 3), (args, out, err)
            return json.loads(out) if status == 0 else None

        def delivered():
            result = restored(sender, "status", str(mid))
            return result is not None and result["delivery_status"] == "delivered"

        wait_for(delivered, 15)
        assert mail(sender, "status", str(mid)) == dict(message_id=mid, recipient_thread_id=target, delivery_status="delivered")
        answer = mail(target, "reply", qid, "an answer", "--wake=false")
        rid = answer["messages"][0]["message_id"]
        got = mail(sender, "wait", qid, "--seconds", "10")
        assert got == dict(message_id=rid, recipient_thread_id=sender, sender_thread_id=target,
                           delivery_status="delivered", qid=qid, text="an answer")
        stop_process(server)
        start("third")
        wait_for(lambda: restored(sender, "wait", qid, "--seconds", "2") == got, 15)
        print("message queue, delivery, reply, caller scope and restart passed")


if __name__ == "__main__":
    if sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]), Path(sys.argv[3]), control=True)
    else:
        run(Path(sys.argv[1]).resolve())
