"""Measure and verify a cold letter launch with lost direct start replies (Linux)."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import json
import os
import re
from pathlib import Path
import secrets
import signal
import socket
from socketserver import StreamRequestHandler, ThreadingTCPServer
import subprocess
import sys
import tempfile
from threading import Event, Thread
import time
from urllib.request import urlopen

from cli_contract_test import agent
from cli_fixture import fixture_cli
from direct_test import open_page
from hub_test import wait_for
from managed_test import Hub, record, stop_daemon, stop_process


def run(binary, baseline=False):
    with tempfile.TemporaryDirectory(prefix="canopus-cold-letter-") as directory, ExitStack() as stack:
        root = Path(directory)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), CANOPUS_CLI_OWNER="1")
        for key in ("CANOPUS_THREAD_TOKEN", "CANOPUS_DAEMON_ID"):
            env.pop(key, None)
        instance = "cold-letter-" + secrets.token_hex(4)
        hub = Hub(binary, root / "hub", instance, env, instance)
        config = json.loads(hub.config.read_text())
        config["agents"][0].update(ask="mcp", args=[str(Path(__file__).resolve()), "--agent", str(hub.root), str(binary)])
        hub.config.write_text(json.dumps(config))
        stack.callback(stop_daemon, binary, env, instance)

        def start(label):
            proc = hub.launch(stack, label)
            hub.ready(proc, label)
            return proc

        def cli(*args):
            call = subprocess.run([binary, "--via", instance, "thread", *args, "--json"],
                                  env=env, text=True, capture_output=True, timeout=20)
            assert call.returncode == 0, (args[0], call.returncode)
            return json.loads(call.stdout)

        initial = start("seed")
        recipient = cli("spawn", "--agent", "fixture", "--prompt", "prime recipient")
        target = recipient["thread_id"]
        cli("wait", target, "--turn", recipient["turn_id"], "--timeout", "15s")
        session, = list(hub.root.glob(f"**/{target}"))
        intent = session / "inbox.daemon-launch"
        assert not intent.exists()
        stop_process(initial)

        server = start("first")
        sender = cli("spawn", "--agent", "fixture", "--prompt", "mail sender")
        cli("wait", sender["thread_id"], "--turn", sender["turn_id"], "--timeout", "15s")
        active = cli("spawn", "--agent", "fixture", "--prompt", "cancel me")
        prompts = hub.root / "prompts.jsonl"
        wait_for(lambda: "cancel me" in prompts.read_text(), 15)

        dispatch = hub.root / "state" / "daemon-local-dispatch.json"
        endpoint = json.loads(dispatch.read_text())
        upstream = ("127.0.0.1", endpoint["port"])
        attempts, instances, operations, broker_expirations = [], [], [], []
        release, started, offline_rejection = Event(), Event(), Event()
        cached_catalog = None

        class Proxy(StreamRequestHandler):
            def handle(self):
                nonlocal cached_catalog
                wire = self.rfile.readline()
                request = json.loads(wire)
                command = request.get("command", {})
                cold = command.get("op") == "start" and command.get("cli_thread") == target
                if command.get("op") not in (None, "poll"):
                    operations.append((command["op"], cold))
                forwarded_at = time.monotonic()
                with socket.create_connection(upstream, timeout=10) as conn, conn.makefile("rwb") as stream:
                    stream.write(wire)
                    stream.flush()
                    response = stream.readline()
                    if request["op"] == "local_hello":
                        self.wfile.write(response)
                        stream.write(self.rfile.readline())
                        stream.flush()
                        response = stream.readline()
                if command.get("op") == "instance_info" and response:
                    if "worktree_root" in json.loads(response):
                        cached_catalog = response
                    elif cached_catalog is not None:
                        # Keep cwd discovery available so the real broker can
                        # reject start against its empty post-restart catalog.
                        response = cached_catalog
                if cold:
                    reply = json.loads(response)
                    if reply.get("error") == "agent_unavailable":
                        assert command["command_id"] == saved["command_id"]
                        offline_rejection.set()
                    elif reply.get("code") == "dispatch_timeout":
                        broker_expirations.append(time.monotonic() - forwarded_at)
                    else:
                        assert "instance" in reply and "error" not in reply
                        attempts.append((time.monotonic(), command["command_id"]))
                        instances.append(reply["instance"])
                        started.set()
                        if not release.is_set():
                            release.wait(25)
                            return
                try:
                    self.wfile.write(response)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        proxy = stack.enter_context(ThreadingTCPServer(("127.0.0.1", 0), Proxy))
        proxy.daemon_threads = True
        Thread(target=proxy.serve_forever, daemon=True).start()
        stack.callback(proxy.shutdown)
        def redirect():
            nonlocal upstream
            endpoint = json.loads(dispatch.read_text())
            upstream = ("127.0.0.1", endpoint["port"])
            scratch = dispatch.with_suffix(".tmp")
            scratch.write_text(json.dumps(dict(endpoint, port=proxy.server_address[1])))
            os.chmod(scratch, 0o600)
            scratch.replace(dispatch)

        redirect()
        events, send = open_page(stack, hub.port)
        mail_pool = stack.enter_context(ThreadPoolExecutor(max_workers=1))
        mail = mail_pool.submit(fixture_cli, hub.root, sender["thread_id"], "thread", "message", "send", target,
                                "cold letter probe", "--wake=true", "--json")
        if not started.wait(14):
            status, out, _ = mail.result()
            error = json.loads(out).get("error", {}).get("code") if out else ""
            queue = list(hub.root.glob("**/letter-queue.jsonl"))
            wake = any('"wake":true' in path.read_text() for path in queue)
            raise AssertionError(("cold start absent", status, error, wake, intent.exists(), operations))
        saved = json.loads(intent.read_text())
        assert saved["command_id"] == attempts[0][1]
        if not baseline:
            events.until(lambda wire: "Запускается агент для доставки письма" in wire, timeout=3)

        def http(path):
            with urlopen(f"http://127.0.0.1:{hub.port}{path}", timeout=5) as response:
                assert response.status == 200
                response.read()

        def cancel():
            send("cancel", trace=active["thread_id"])
            events.until(lambda wire: '"kind":"cancel"' in wire and active["thread_id"] in wire, timeout=18)

        def timed(name, call):
            began = time.monotonic()
            try:
                call()
                return name, round((time.monotonic() - began) * 1000), True
            except Exception:
                return name, round((time.monotonic() - began) * 1000), False

        with ThreadPoolExecutor() as pool:
            probes = [(name, pool.submit(timed, name, call)) for name, call in [
                ("health", lambda: http("/health")),
                ("index", lambda: http("/api/sessions-index")),
                ("cli", lambda: cli("list")),
                ("cancel", cancel),
            ]]
            measurements = [future.result() for _, future in probes]
        wait_for(lambda: len(attempts) >= 2, 18)
        print("probes (ms, success):", measurements, flush=True)
        gap = attempts[1][0] - attempts[0][0]
        print(f"start attempt spacing: {gap:.3f}s", flush=True)
        assert 5.5 < gap < 8.5
        assert len({cmd for _, cmd in attempts}) == len(set(instances)) == 1
        if not baseline:
            assert mail.result()[0] == 0
            assert all(ok and elapsed < 3000 for _, elapsed, ok in measurements)
            events.until(lambda wire: "daemon dispatch timed out" in wire, timeout=16)
            assert json.loads(intent.read_text()) == saved
            # Pause the real daemon. Leave the old hub running long enough for
            # its broker catalog to expire and refuse a retry without dispatch.
            daemon_pid = record(env, instance)["pid"]
            os.kill(daemon_pid, signal.SIGSTOP)
            release.set()
            try:
                assert offline_rejection.wait(40), "the offline broker did not refuse start"
                events.until(lambda wire: "daemon instance catalog is offline" in wire, timeout=8)
                assert json.loads(intent.read_text()) == saved
                assert broker_expirations and all(4 < delay < 6.5 for delay in broker_expirations)
                print("offline daemon preserved the launch intent. Broker expiration (s):",
                      [round(delay, 3) for delay in broker_expirations], flush=True)
                server.kill()
                server.wait(timeout=10)
            finally:
                # The launcher checks the independent CLI registry before opening
                # a new hub, so the daemon must be running by then.
                os.kill(daemon_pid, signal.SIGCONT)
            start("restart")
            wait_for(lambda: prompts.read_text().count("cold letter probe") == 1, 25)
            assert len({cmd for _, cmd in attempts}) == len(set(instances)) == 1
            wait_for(lambda: not intent.exists(), 5)
            checkpoints = [json.loads(line) for line in (session / "inbox").read_text().splitlines()]
            assert any((row.get("state") or {}).get("instance") == instances[0] for row in checkpoints)
            print("restart delivered the letter once using the existing daemon instance", flush=True)
        else:
            assert any(elapsed > 5000 or not ok for name, elapsed, ok in measurements if name in ("cli", "cancel"))
            release.set()
            stop_process(server)
        stages = (hub.root / "first.log").read_text(errors="replace")
        for line in stages.splitlines():
            if re.search(r"hub_slow_(routes|loop) |daemon_start_dispatch ", line):
                print(line[line.index("hub_slow_"):] if "hub_slow_" in line else line[line.index("daemon_start_dispatch "):])
        print("cold letter probe passed", flush=True)


if __name__ == "__main__":
    if sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]), Path(sys.argv[3]), control=True)
    else:
        run(Path(sys.argv[1]).resolve(), "--baseline" in sys.argv[2:])
