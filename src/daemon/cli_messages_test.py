"""Exercise the CLI projections of the durable inter-thread mailbox."""

from concurrent.futures import ThreadPoolExecutor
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
from direct_test import open_page
from hub_test import wait_for
from managed_test import Hub, stop_daemon, stop_process


def run(binary):
    with tempfile.TemporaryDirectory(prefix="canopus-360-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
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
                                  env=env, encoding="utf-8", capture_output=True, timeout=20)
            assert proc.returncode == expected, (args, proc.returncode, proc.stdout, proc.stderr)
            return json.loads(proc.stdout)

        def mail(caller, *args, expected=0):
            status, out, err = fixture_cli(hub.root, caller, "thread", *args, "--json")
            assert status == expected, (status, out, err)
            return json.loads(out)

        server = start("first")
        sender = cli("spawn", "--agent", "fixture", "--prompt", "mail fixture ready")["thread_id"]
        target = cli("spawn", "--agent", "fixture", "--prompt", "hold mailbox")["thread_id"]
        log = hub.root / "prompts.jsonl"
        wait_for(lambda: log.exists() and "hold mailbox" in log.read_text(), 15)

        sent = mail(sender, "tell", target, "A question", "--expect-reply")
        qid = sent["qid"]
        mid = sent["messages"][0]["message_id"]
        assert sent["messages"] == [dict(message_id=mid, to_thread_id=target, from_thread_id=sender, delivery_status="queued")]
        assert isinstance(mid, int) and isinstance(qid, str)
        assert mail(sender, "delivery", str(mid)) == sent["messages"][0]
        assert mail(sender, "wait", "--reply", qid, "--timeout", "1", expected=3)["error"]["details"] == {"qid": qid}
        assert mail(target, "delivery", str(mid), expected=4)["ok"] is False
        assert mail(target, "wait", "--reply", qid, "--timeout", "1", expected=4)["error"]["code"] == "question_not_found"

        stop_process(server)
        server = start("second")
        (hub.root / "hold mailbox").touch()

        def restored(caller, *args):
            status, out, err = fixture_cli(hub.root, caller, "thread", *args, "--json")
            assert status in (0, 3), (args, out, err)
            return json.loads(out) if status == 0 else None

        def delivered():
            result = restored(sender, "delivery", str(mid))
            return result is not None and result["delivery_status"] == "delivered"

        wait_for(delivered, 15)
        assert mail(sender, "delivery", str(mid)) == dict(message_id=mid, to_thread_id=target, from_thread_id=sender, delivery_status="delivered")
        answer = mail(target, "reply", qid, "an answer")
        rid = answer["messages"][0]["message_id"]
        got = mail(sender, "wait", "--reply", qid, "--timeout", "10")
        assert got == dict(message_id=rid, to_thread_id=sender, from_thread_id=target,
                           delivery_status="delivered", qid=qid, text="an answer")
        second = mail(sender, "tell", target, "A second question", "--expect-reply")
        second_qid = second["qid"]
        wait_for(lambda: mail(sender, "delivery", str(second["messages"][0]["message_id"]))["delivery_status"] == "delivered", 15)
        assert mail(target, "reply", qid + "-foreign", "bad answer", expected=4)["error"]["code"] == "question_not_found"
        mail(target, "reply", second_qid, "a second answer")
        assert mail(sender, "wait", "--reply", second_qid, "--timeout", "10s")["text"] == "a second answer"

        quiet = mail(sender, "tell", target, "A quiet letter", "--wake=false")
        incoming = mail(target, "wait", "--incoming", "--timeout", "10s")
        assert incoming["message_id"] == quiet["messages"][0]["message_id"]
        assert incoming["from_thread_id"] == sender and incoming["text"] == "A quiet letter"
        assert mail(sender, "delivery", str(incoming["message_id"]))["delivery_status"] == "delivered"

        explicit = mail(sender, "spawn", "--agent", "fixture", "--parent-thread", target)
        assert cli("list", "--parent-thread", target, "--thread", explicit["thread_id"])[0]["parent_thread_id"] == target
        child = mail(sender, "spawn", "--agent", "fixture", "--title", "Implicit parent")
        assert cli("list", "--parent-thread", sender, "--thread", child["thread_id"])[0]["parent_thread_id"] == sender
        notice = mail(sender, "tell", "children", "Mail to an ordinary child")
        assert notice["messages"][0]["to_thread_id"] == child["thread_id"]
        wait_for(lambda: mail(sender, "delivery", str(notice["messages"][0]["message_id"]))["delivery_status"] == "delivered", 15)
        assert mail(sender, "wait", child["thread_id"], "--status", "idle", "--timeout", "10s")["thread_status"] == "idle"
        assert mail(sender, "wait", "--ready", child["thread_id"], "--timeout", "10s")["children"] == [dict(thread_id=child["thread_id"], work_status="ready")]
        back = mail(child["thread_id"], "tell", "parent", "Mail back to the parent")
        assert back["messages"][0]["to_thread_id"] == sender

        active = cli("tell", target, "cancel me")
        wait_for(lambda: "cancel me" in log.read_text(), 15)
        events, _ = open_page(stack, hub.port)
        pool = stack.enter_context(ThreadPoolExecutor(max_workers=1))
        for disposition in ["answered", "skipped", "cancelled"]:
            question = pool.submit(mail, target, "question", "Choose an option", "--options", '["One","Two"]', "--timeout", "15s")
            wire, _ = events.until(lambda row: json.loads(row).get("kind") == "question_request" and
                                  json.loads(row).get("trace") == target)
            key = json.loads(wire)["input"]["request"]
            opened = cli("interactions", "list", "--thread", target)
            assert [row["interaction_id"] for row in opened] == [key]
            assert cli("interactions", "show", key, "--thread", target)["questions"][0]["question"] == "Choose an option"
            action = {"answered": "answer", "skipped": "skip", "cancelled": "cancel"}[disposition]
            answer = ["--answers", json.dumps([dict(index=0, selected=["One"], other="")])] if action == "answer" else []
            assert cli("interactions", action, key, "--thread", target, *answer)["interaction_status"] == disposition
            assert question.result()["interaction_status"] == disposition
            assert cli("interactions", "list", "--thread", target) == []

        assert cli("stop", target) == {"thread_id": target}
        assert cli("wait", target, "--turn", active["turn_id"], "--timeout", "15s")["turn_status"] == "cancelled"
        followup = cli("tell", target, "a new message after stop")
        assert cli("wait", target, "--turn", followup["turn_id"], "--timeout", "15s")["turn_status"] == "completed"

        foreign = cli("tell", target, "cancel me")
        wait_for(lambda: log.read_text().count('"cancel me"') == 2, 15)
        assert mail(sender, "stop", target) == {"thread_id": target}
        assert cli("wait", target, "--turn", foreign["turn_id"], "--timeout", "15s")["turn_status"] == "cancelled"

        own = cli("tell", sender, "cancel me")
        wait_for(lambda: log.read_text().count('"cancel me"') == 3, 15)
        assert mail(sender, "stop") == {"thread_id": sender}
        assert cli("wait", sender, "--turn", own["turn_id"], "--timeout", "15s")["turn_status"] == "cancelled"

        stop_process(server)
        start("third")
        wait_for(lambda: restored(sender, "wait", "--reply", qid, "--timeout", "2") == got, 15)
        print("mail, explicit replies, authorization, restart, spawn, questions and stop passed")


if __name__ == "__main__":
    if sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]), Path(sys.argv[3]), control=True)
    else:
        run(Path(sys.argv[1]).resolve())
