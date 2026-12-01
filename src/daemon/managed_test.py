"""Isolated hub-managed daemon lifecycle and CLI routing on Linux and Windows."""

import argparse
from contextlib import ExitStack
import ctypes
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
from urllib.request import Request, urlopen

from hub_test import Lines, wait_for


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def live(pid):
    if os.name == "nt":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x100000, False, pid)
        if not handle:
            return False
        handle = ctypes.c_void_p(handle)
        running = kernel.WaitForSingleObject(handle, 0) == 258
        kernel.CloseHandle(handle)
        return running
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


def process_image(pid):
    if os.name != "nt":
        return Path(f"/proc/{pid}/exe").resolve(strict=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = ctypes.c_void_p
    handle = kernel.OpenProcess(0x1000, False, pid)
    assert handle, ctypes.WinError(ctypes.get_last_error())
    handle = ctypes.c_void_p(handle)
    try:
        size = ctypes.c_ulong(32768)
        buffer = ctypes.create_unicode_buffer(size.value)
        assert kernel.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)), ctypes.WinError(ctypes.get_last_error())
        return Path(buffer.value)
    finally:
        kernel.CloseHandle(handle)


def fixture_agent(directory, binary, gateway_b):
    def send(**message):
        print(json.dumps(dict(jsonrpc="2.0", **message)), flush=True)

    def chunk(text):
        send(method="session/update", params={
            "sessionId": "managed-fixture",
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}},
        })

    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method == "initialize":
            result = dict(protocolVersion=1, agentInfo={"name": "managed-fixture", "version": "1"})
        elif method == "session/new":
            result = dict(sessionId="managed-fixture")
        elif method == "session/prompt":
            prompt = json.dumps(request["params"]["prompt"])
            with (directory / "prompts.jsonl").open("a") as out:
                out.write(json.dumps(dict(pid=os.getpid(), parent=os.getppid(),
                                          daemon=os.environ.get("CANOPUS_DAEMON_ID"), prompt=prompt)) + "\n")
            if "restart-probe" in prompt:
                wait_for(lambda: (directory / "release-turn").exists(), 45)
                chunk("managed-fixture-after-restart")
            if "gateway-probe" in prompt:
                results = []
                for via, override in (([], None), (["--via", gateway_b], None), ([], "absent-359")):
                    env = dict(os.environ)
                    if override is not None:
                        env["CANOPUS_DAEMON_ID"] = override
                    call = subprocess.run([binary, *via, "thread", "list", "--json"], env=env,
                                          capture_output=True, text=True, timeout=20)
                    results.append(dict(code=call.returncode, output=call.stdout, error=call.stderr))
                (directory / "gateways.json").write_text(json.dumps(results))
            chunk("managed-fixture-result")
            result = dict(stopReason="end_turn")
        else:
            raise AssertionError(method)
        send(id=request["id"], result=result)


def stop_process(process):
    if process.poll() is None:
        process.terminate()
    process.wait(timeout=15)


class Hub:
    def __init__(self, binary, root, instance, env, gateway_b, ingress=0):
        self.binary, self.root, self.id, self.env = binary, root, instance, env
        self.port = port()
        root.mkdir()
        self.config = root / "config.json"
        self.config.write_text(json.dumps(dict(port=self.port, store="files", voice=False, agents=[dict(
            id="fixture", label="Fixture", program=sys.executable, ask="off",
            args=[str(Path(__file__).resolve()), "--agent", str(root), str(binary), gateway_b],
        )])))
        (root / "local-daemon.json").write_text(json.dumps(dict(id=instance)))
        if ingress:
            (root / "daemon-ingress.json").write_text(json.dumps(dict(port=ingress, artifacts=str(root))))

    def launch(self, stack, label):
        log = stack.enter_context((self.root / f"{label}.log").open("wb"))
        process = subprocess.Popen([self.binary, "hub", "start", "--config", self.config],
                                   env=self.env, cwd=self.root, stdout=log, stderr=log)
        stack.callback(stop_process, process)
        return process

    def ready(self, process, label):
        log = self.root / f"{label}.log"

        def ready():
            output = log.read_text(encoding="utf-8", errors="replace")
            assert process.poll() is None, output
            return "listening on http" in output and "thread(s) resumed" in output

        try:
            wait_for(ready, 25)
        except AssertionError as error:
            daemon_log = registry(self.env).parent / "managed-daemons" / self.id / "daemon.log"
            raise AssertionError(log.read_text(errors="replace"),
                                 daemon_log.read_text(errors="replace") if daemon_log.exists() else "") from error

    def api(self, route, body=None):
        request = Request(f"http://127.0.0.1:{self.port}/api/{route}",
                          data=None if body is None else json.dumps(body).encode(),
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=3) as response:
            return response.read().decode()


def https_proxy(stack, root, ingress):
    cert, key = root / "ca.pem", root / "https.key"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
                    "/CN=Canopus 359 fixture", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
                    "-out", cert, "-keyout", key], check=True, capture_output=True)

    class Exchange(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != "/daemon/v1/exchange":
                self.send_error(404)
                return
            connection = HTTPConnection("127.0.0.1", ingress, timeout=8)
            try:
                body = self.rfile.read(int(self.headers["Content-Length"]))
                connection.request("POST", self.path, body,
                                   headers={"Content-Type": "application/json",
                                            "X-Forwarded-Proto": "https"})
                response = connection.getresponse()
                payload = response.read()
                self.send_response(response.status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            finally:
                connection.close()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Exchange)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    stack.callback(server.server_close)
    stack.callback(server.shutdown)
    return f"https://127.0.0.1:{server.server_port}", cert


def enroll_fixture(stack, hub, ingress, directory, instance, relay=None):
    directory.mkdir()
    origin, cert = relay if relay else https_proxy(stack, directory, ingress)
    issued = json.loads(hub.api("daemons/issue", dict(id=instance, hub=origin, platform="linux")))
    token = re.search(r"CANOPUS_DAEMON_ENROLL_KEY='([0-9a-f]{64})'", issued["install_command"])[1]
    (directory / "hub-ca.pem").write_bytes(cert.read_bytes())
    (directory / "token").write_text(token)
    (directory / "instance.json").write_text(json.dumps(dict(
        worktree_root=str(directory), agents=[dict(
            id="fixture", label="Fixture", program=sys.executable,
            args=[str(Path(__file__).resolve()), "--agent", str(directory), str(hub.binary), instance],
        )],
    )))
    command(hub.binary, hub.env, "daemon", "enroll", "--instance", directory, "--hub", origin,
            "--id", instance, "--enroll-key-file", directory / "token")
    (directory / "token").unlink()

def registry(env):
    return Path(env["USERPROFILE" if os.name == "nt" else "HOME"]) / ".canopus" / "daemon-instances"


def command(binary, env, *args, expected=0):
    result = subprocess.run([binary, *args], env=env, capture_output=True, text=True, timeout=40)
    if expected is None:
        assert result.returncode != 0, result.stdout
    else:
        assert result.returncode == expected, (args, result.stdout, result.stderr)
    return result.stdout + result.stderr


def record(env, instance):
    return json.loads((registry(env) / f"{instance}.json").read_text())


def stop_daemon(binary, env, instance):
    path = registry(env) / f"{instance}.json"
    if path.exists() and live(record(env, instance)["pid"]):
        command(binary, env, "daemon", "stop", "--id", instance)


def crash(pid):
    os.kill(pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)
    wait_for(lambda: not live(pid), 10)


def run(binary, use_relay=False):
    tag = "qa359-" + secrets.token_hex(4)
    a, b = f"{tag}-a", f"{tag}-b"
    with tempfile.TemporaryDirectory(prefix="canopus-359-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), CANOPUS_CLI_OWNER="1")
        env.pop("CANOPUS_THREAD_TOKEN", None)
        env.pop("CANOPUS_DAEMON_ID", None)
        if os.name == "nt":
            # Test the user registry in isolation. SCM is tested separately on Windows.
            env["PROGRAMDATA"] = str(root / "program-data")
        ingress = port()
        ha = Hub(binary, root / "hub-a", a, env, b, ingress=ingress)
        hb = Hub(binary, root / "hub-b", b, env, b)
        relay = None
        if use_relay:
            reverse_url, cert = https_proxy(stack, root, ingress)
            reverse_port = int(reverse_url.rsplit(":", 1)[1])
            relay_port = port()
            origin = f"https://localhost:{relay_port}"
            relay_key = secrets.token_hex(32)
            key_file = root / "relay-hub.key"
            key_file.touch(mode=0o600)
            key_file.write_text(relay_key)
            relay_config = root / "relay.json"
            relay_config.write_text(json.dumps(dict(bind="127.0.0.1", port=relay_port,
                                                   hubs=[dict(id="fixture", name="localhost", key=relay_key)])))
            (ha.root / "daemon-relay.json").write_text(json.dumps(dict(address=f"127.0.0.1:{relay_port}",
                origin=origin, id="fixture", key_file=str(key_file), local=reverse_port)))
            worker = subprocess.Popen([binary, "relay", "start", "--config", relay_config],
                                      env=env, stdout=subprocess.PIPE)
            stack.callback(stop_process, worker)
            Lines(worker.stdout).until(lambda line: "listening" in line)
            relay = (origin, cert)
        stack.callback(stop_daemon, binary, env, a)
        stack.callback(stop_daemon, binary, env, b)

        # An abandoned registry record and a persistent lock file from a dead
        # instance are handled without deleting/replacing the lock inode.
        first = ha.launch(stack, "first")
        ha.ready(first, "first")
        stale = record(env, a)
        assert process_image(stale["pid"]).samefile(binary)
        identity = registry(env).parent / "managed-daemons" / a / "identity.json"
        assert identity.is_file()
        stop_process(first)
        crash(stale["pid"])
        lock = registry(env) / f"{a}.lock"
        marker = lock.stat().st_ino
        assert record(env, a) == stale
        command(binary, env, "thread", "list", expected=None)
        one = ha.launch(stack, "race-one")
        two = ha.launch(stack, "race-two")
        wait_for(lambda: (one.poll() is None) != (two.poll() is None), 20)
        winner, loser, label = (one, two, "race-one") if one.poll() is None else (two, one, "race-two")
        assert loser.returncode != 0
        ha.ready(winner, label)
        current = record(env, a)
        assert current["pid"] != stale["pid"] and current["generation"] != stale["generation"]
        assert current["managed"] and current["birth"] > 0 and marker == lock.stat().st_ino
        print("stale registry and concurrent startup: one new daemon", flush=True)

        output = command(binary, env, "thread", "spawn", "--agent", "fixture", "--title", "thread-a", "--json")
        thread = json.loads(output)["thread_id"]
        assert "thread-a" in command(binary, env, "thread", "list", "--json")
        first_turn = json.loads(command(binary, env, "thread", "tell", thread, "first turn", "--json"))["turn_id"]
        command(binary, env, "thread", "wait", thread, "--turn", first_turn, "--timeout", "20s")
        assert "managed-fixture-result" in command(binary, env, "thread", "output", thread, "--turn", first_turn)
        pending = subprocess.Popen([binary, "thread", "tell", thread, "restart-probe", "--json"], env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stack.callback(stop_process, pending)
        prompts = ha.root / "prompts.jsonl"
        wait_for(lambda: "restart-probe" in prompts.read_text())
        agent = json.loads(prompts.read_text().splitlines()[-1])
        assert agent["daemon"] == a and live(agent["pid"])
        stop_process(winner)
        assert live(current["pid"]) and live(agent["pid"])
        newer = ha.launch(stack, "restart")
        ha.ready(newer, "restart")
        assert record(env, a) == current and live(agent["pid"]) and marker == lock.stat().st_ino
        contender = Hub(binary, root / "contender", a, env, b)
        refused = contender.launch(stack, "live-lock")
        assert refused.wait(timeout=20) != 0
        assert record(env, a) == current and lock.stat().st_ino == marker
        (ha.root / "release-turn").touch()
        wait_for(lambda: "managed-fixture-after-restart" in ha.api(f"session-history/{thread}"), 20)
        print("restart: original daemon, original ACP PID and durable completed turn", flush=True)

        other = hb.launch(stack, "second")
        hb.ready(other, "second")
        command(binary, env, "--via", b, "thread", "spawn", "--agent", "fixture", "--title", "thread-b", "--json")
        both = command(binary, env, "thread", "list", expected=None)
        assert a in both and b in both and "--via" in both
        old = command(binary, env, "--daemon", a, "thread", "list", expected=None)
        assert "unknown" in old.lower(), old
        command(binary, env, "--via", a, "thread", "tell", thread, "gateway-probe", "--json")
        wait_for(lambda: (ha.root / "gateways.json").exists(), 25)
        default, override, absent = json.loads((ha.root / "gateways.json").read_text())
        assert default["code"] == 0 and "thread-a" in default["output"] and "thread-b" not in default["output"], default
        assert override["code"] == 4 and "different daemon instance" in override["output"], override
        assert absent["code"] != 0 and "absent-359" in absent["output"] + absent["error"], absent
        print("agent gateway defaults to its daemon; another gateway never receives the credential; unknown env fails", flush=True)

        stop_process(other)
        stop_daemon(binary, env, b)

        # Re-enroll B as an outbound daemon of A so A can schedule work on B.
        remote = root / "outbound-b"
        if use_relay:
            wait_for(lambda: (json.loads(ha.api("daemons")).get("relay") or {}).get("status") == "online", 20)
        enroll_fixture(stack, ha, ingress, remote, b, relay=relay)
        with (remote / "process.log").open("wb") as log:
            worker = subprocess.Popen([binary, "daemon", "start", "--instance", remote],
                                      env=env, stdout=log, stderr=log)
            try:
                wait_for(lambda: any(row["id"] == b and row["status"] == "online"
                                     for row in json.loads(ha.api("daemons"))["machines"]), 20)
                spawned = command(binary, env, "--via", a, "thread", "spawn", "--daemon", b,
                                  "--agent", "fixture", "--title", "remote-target", "--json")
                target = json.loads(spawned)["thread_id"]
                turn = json.loads(command(binary, env, "--via", a, "thread", "tell",
                                          target, "gateway-probe", "--json"))["turn_id"]
                command(binary, env, "--via", a, "thread", "wait", target, "--turn", turn, "--timeout", "20s")
                assert "managed-fixture-result" in command(binary, env, "--via", a, "thread", "output",
                                                           target, "--turn", turn, "--json")
                placement = json.loads((remote / "prompts.jsonl").read_text().splitlines()[-1])
                assert placement["daemon"] == b and placement["parent"] == worker.pid, placement
                results = json.loads((remote / "gateways.json").read_text())
                assert results[0]["code"] == 0 and "remote-target" in results[0]["output"], results[0]
                print("remote agent CLI over " + ("relay" if use_relay else "direct HTTPS"), flush=True)
                ha.api("daemons/revoke", dict(id=b))
                assert worker.wait(timeout=12) == 0
            finally:
                stop_process(worker)
        print("spawn --via A --daemon B: A receives the call and B owns the agent", flush=True)

        stop_process(newer)
        stop_daemon(binary, env, a)
        assert not live(current["pid"]) and not live(agent["pid"])
        assert not (registry(env) / f"{a}.json").exists()
        command(binary, env, "thread", "list", expected=None)
        print("explicit daemon stop drains agents and clears the live registry", flush=True)


def elevated_scm(action, instance, binary, directory):
    script = Path(__file__).resolve().parents[2] / "scripts" / "daemon" / "test-managed-scm.ps1"
    arguments = subprocess.list2cmdline(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script),
                                         "-Action", action, "-Id", instance,
                                         "-Binary", str(binary), "-Fixture", str(directory)])
    quoted = arguments.replace("'", "''")
    invoke = f"$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '{quoted}'; exit $p.ExitCode"
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", invoke], check=True, timeout=180)


def scm_probe(binary):
    if os.name != "nt" or ctypes.windll.shell32.IsUserAnAdmin():
        raise SystemExit("Run --scm from a non-elevated Windows terminal in a disposable VM.")
    tag = "qa359-" + secrets.token_hex(4)
    instance, bootstrap = f"{tag}-scm", f"{tag}-bootstrap"
    with tempfile.TemporaryDirectory(prefix="canopus-scm-359-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "profile"
        home.mkdir()
        env = dict(os.environ, USERPROFILE=str(home), HOME=str(home))
        env.pop("CANOPUS_DAEMON_ID", None)
        ingress = port()
        hub = Hub(binary, root / "hub", bootstrap, env, bootstrap, ingress=ingress)
        stack.callback(stop_daemon, binary, env, bootstrap)
        first = hub.launch(stack, "bootstrap")
        hub.ready(first, "bootstrap")
        directory = root / "service-fixture"
        enroll_fixture(stack, hub, ingress, directory, instance)
        stop_process(first)
        stop_daemon(binary, env, bootstrap)
        (hub.root / "local-daemon.json").write_text(json.dumps(dict(id=instance)))
        elevated_scm("install", instance, binary, directory)
        stack.callback(elevated_scm, "remove", instance, binary, directory)
        global_record = Path(env["PROGRAMDATA"]) / "CanopusDaemon" / "daemon-instances" / f"{instance}.json"
        wait_for(global_record.exists, 20)
        service_record = json.loads(global_record.read_text())
        reused = hub.launch(stack, "service-running")
        hub.ready(reused, "service-running")
        assert json.loads(global_record.read_text()) == service_record
        assert not (registry(env) / f"{instance}.json").exists()
        assert not (registry(env).parent / "managed-daemons" / instance).exists()
        command(binary, env, "--via", instance, "thread", "list", "--json", expected=4)
        stop_process(reused)
        assert json.loads(global_record.read_text()) == service_record
        elevated_scm("stop", instance, binary, directory)
        refused = hub.launch(stack, "service-stopped")
        assert refused.wait(timeout=20) != 0
        assert f"CanopusDaemon_{instance}: stopped" in (hub.root / "service-stopped.log").read_text()
        assert not (registry(env) / f"{instance}.json").exists()
        assert not (registry(env).parent / "managed-daemons" / instance).exists()
        print("SCM: running service PID reused; stopped service diagnosed; no user daemon spawned", flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--agent"]:
        fixture_agent(Path(sys.argv[2]), sys.argv[3], sys.argv[4])
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("binary", type=Path)
        mode = parser.add_mutually_exclusive_group()
        mode.add_argument("--scm", action="store_true")
        mode.add_argument("--relay", action="store_true")
        options = parser.parse_args()
        if os.name != "nt" and os.geteuid() == 0:
            parser.error("run as an ordinary user")
        binary = options.binary.resolve(strict=True)
        if options.scm:
            scm_probe(binary)
        else:
            run(binary, use_relay=options.relay)
