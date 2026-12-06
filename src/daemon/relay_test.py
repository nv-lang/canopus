"""Daemon relay: outbound hub connection, spliced TLS, restart and tamper refusal.

Run on a Linux x86-64 test host with a running systemd user manager.
Pass the Canopus and Caddy binaries. The default mode runs everything on
loopback: the daemon origin is the relay address, and the hub reaches its
HTTPS proxy through the relay only. --netns puts the hub, the relay and two
daemons into separate Linux network namespaces and needs `ip` and `sudo -n`.
"""
import argparse
from contextlib import ExitStack
import getpass
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading

from direct_test import certificates, configure_instance, install, post, quiet
from enroll_test import api, exchange, free_port, open_page, hub_test_env, stop_test_daemon
from hub_test import Lines, daemon_records, wait_for


class FlipProxy:
    """A stand-in for a malicious relay: splices bytes, corrupting them on demand."""

    def __init__(self, upstream):
        self.upstream = upstream
        self.corrupt = False
        self.captured = bytearray()
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.port = self.sock.getsockname()[1]
        self.alive = True
        threading.Thread(target=self._accept, daemon=True).start()

    def _pipe(self, source, target, outbound=False):
        try:
            while True:
                data = source.recv(65536)
                if not data:
                    break
                if outbound:
                    self.captured.extend(data)
                    if self.corrupt and len(data) > 5:
                        data = data[:5] + bytes([data[5] ^ 1]) + data[6:]
                target.sendall(data)
        except OSError:
            pass
        finally:
            try:
                target.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _accept(self):
        while self.alive:
            try:
                client, _ = self.sock.accept()
            except OSError:
                return
            try:
                upstream = socket.create_connection(self.upstream, timeout=5)
            except OSError:
                client.close()
                continue
            threading.Thread(target=self._pipe, args=(client, upstream, True), daemon=True).start()
            threading.Thread(target=self._pipe, args=(upstream, client), daemon=True).start()

    def close(self):
        self.alive = False
        self.sock.close()


def relay_probe(port, message, expected):
    with socket.create_connection(("127.0.0.1", port), timeout=5) as probe:
        probe.sendall(message)
        response = probe.recv(4096)
    assert response == expected, (response, expected)


def hub_setup(root, binary, relay_port, key_file, ingress, https, artifacts):
    config = root / "config.json"
    config.write_text(json.dumps(dict(port=free_port(), store="files", voice=False, agents=[{
        "id": "fixture", "label": "Fixture", "program": sys.executable,
        "args": [str(Path(__file__).with_name("hub_test.py").resolve()), "--agent"], "ask": "off",
    }])))
    artifacts.mkdir(exist_ok=True)
    repo = Path(__file__).resolve().parents[2]
    shutil.copyfile(repo / "scripts/daemon/install.sh", artifacts / "install.sh")
    supervisor = (repo / "scripts/daemon/service-linux.sh").read_bytes()
    (artifacts / "service-linux.sh").write_bytes(supervisor)
    (artifacts / "service-linux.sh.sha256").write_text(hashlib.sha256(supervisor).hexdigest() + "\n")
    shutil.copyfile(binary, artifacts / "canopus-linux-x86_64")
    (artifacts / "canopus-linux-x86_64.sha256").write_text(hashlib.sha256(Path(binary).read_bytes()).hexdigest() + "\n")
    (root / "daemon-ingress.json").write_text(json.dumps(dict(port=ingress, artifacts=str(artifacts))))
    (root / "daemon-relay.json").write_text(json.dumps(
        dict(address=f"127.0.0.1:{relay_port}", origin=f"https://localhost:{relay_port}", id="main", key_file=str(key_file), local=https)))
    return json.loads(config.read_text())["port"]


def main(binary, caddy):
    repo = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="canopus-relay-") as temp:
        root = Path(temp)
        relay_port, ingress, https = (free_port() for _ in range(3))
        relay_key = secrets.token_hex(32)
        key_file = root / "relay-hub.key"
        key_file.touch(mode=0o600)
        key_file.write_text(relay_key)
        relay_config = root / "relay.json"
        relay_config.write_text(json.dumps(
            dict(bind="127.0.0.1", port=relay_port,
                 hubs=[dict(id="main", name="localhost", key=relay_key)])))
        ca, cert, key = certificates(root)
        origin = f"https://localhost:{relay_port}"
        port = hub_setup(root, binary, relay_port, key_file, ingress, https, root / "artifacts")
        caddyfile = root / "Caddyfile"
        caddyfile.write_text(f"""{{
    admin off
    auto_https disable_redirects
}}
https://:{https} {{
    bind 127.0.0.1
    tls {cert} {key}
    @daemon path /daemon/v1/exchange /daemon/v1/artifacts/*
    handle @daemon {{
        reverse_proxy 127.0.0.1:{ingress}
    }}
    handle {{
        respond 404
    }}
}}
""")
        env = dict(os.environ, CURL_CA_BUNDLE=str(ca), XDG_DATA_HOME=str(root / "daemon-data"))

        with ExitStack() as stack:
            def spawn(command, **kwargs):
                proc = subprocess.Popen(command, cwd=repo, **kwargs)
                stack.callback(proc.wait, 10)
                stack.callback(proc.terminate)
                return proc

            def start_relay():
                proc = spawn([binary, "relay", "start", "--config", str(relay_config)], stdout=subprocess.PIPE)
                Lines(proc.stdout).until(lambda line: "listening" in line)
                return proc

            relay = start_relay()
            front_env = hub_test_env(root)
            front = spawn([binary, "hub", "start", "--config", str(root / "config.json")],
                          stderr=subprocess.PIPE, env=front_env)
            stack.callback(stop_test_daemon, binary, front_env)
            Lines(front.stderr).until(lambda line: "listening on http" in line)
            caddy_env = dict(os.environ, XDG_DATA_HOME=str(root / "proxy-data"), XDG_CONFIG_HOME=str(root / "proxy-config"))
            proxy = spawn([caddy, "run", "--config", str(caddyfile)], stderr=subprocess.PIPE, env=caddy_env)
            Lines(proxy.stderr).until(lambda line: "serving initial configuration" in line)

            def relay_row():
                return api(port, "/api/daemons").get("relay") or {}

            wait_for(lambda: relay_row().get("status") == "online", timeout=20)
            assert relay_row()["address"] == f"127.0.0.1:{relay_port}"
            with socket.create_connection(("127.0.0.1", relay_port), timeout=5) as tcp:
                try:
                    with ssl.create_default_context().wrap_socket(tcp, server_hostname="localhost"):
                        raise AssertionError("TLS accepted a hub outside the configured trust")
                except ssl.SSLCertVerificationError:
                    pass
            for path in ("/", "/api/daemons", "/api/projects"):
                assert post(origin, ca, path=path, status=404) == b""

            # A relay client with a wrong hub key is refused; junk is dropped.
            hello = json.dumps(dict(op="control", id="main", nonce=secrets.token_hex(32))).encode() + b"\n"
            with socket.create_connection(("127.0.0.1", relay_port), timeout=5) as probe:
                probe.sendall(hello)
                probe.recv(4096)
                probe.sendall(b'{"auth":"' + b"0" * 64 + b'"}\n')
                assert b'"error"' in probe.recv(4096)
            relay_probe(relay_port, b'{"op":"channel","token":"t","auth":"a"}\n',
                        b'{"error":"unknown relay channel"}\n')
            relay_probe(relay_port, b"\x00", b"")

            # A forged daemon frame does not pass the application key check.
            forged = dict(id="forged", op="exchange", protocol=2, build="probe", key=secrets.token_hex(32))
            assert post(origin, ca, forged, status=403)["code"] == "unauthorized"

            # A tampering middle box breaks TLS integrity and the exchange is refused.
            flip = FlipProxy(("127.0.0.1", relay_port))
            stack.callback(flip.close)
            tampered = f"https://localhost:{flip.port}"
            assert post(tampered, ca, forged, status=403)["code"] == "unauthorized"
            assert forged["key"].encode() not in flip.captured
            assert b"/daemon/v1/exchange" not in flip.captured
            context = ssl.create_default_context(cafile=str(ca))
            with socket.create_connection(("127.0.0.1", flip.port), timeout=5) as tcp:
                with context.wrap_socket(tcp, server_hostname="localhost") as tls:
                    flip.corrupt = True
                    body = json.dumps(forged).encode()
                    tls.sendall(b"POST /daemon/v1/exchange HTTP/1.1\r\nHost: localhost\r\n"
                                b"Content-Type: application/json\r\nContent-Length: " +
                                str(len(body)).encode() + b"\r\n\r\n" + body)
                    try:
                        assert not tls.recv(4096), "corrupt TLS record delivered an HTTP response"
                    except (ssl.SSLError, ConnectionResetError):
                        pass
            flip.corrupt = False
            assert post(tampered, ca, forged, status=403)["code"] == "unauthorized"

            instance_ids = ["test352-a-" + secrets.token_hex(4), "test352-b-" + secrets.token_hex(4)]
            work_dirs = {}

            def daemon_entry(id):
                return next(row for row in api(port, "/api/daemons")["daemon_details"] if row["id"] == id)

            def cleanup_service(unit):
                subprocess.run(["systemctl", "--user", "disable", "--now", unit], capture_output=True)
                config_home = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
                (config_home / "systemd/user" / unit).unlink(missing_ok=True)
                subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True)

            for id in instance_ids:
                unit = f"canopus-daemon-{id}.service"
                stack.callback(cleanup_service, unit)
                work = root / id
                work.mkdir()
                work_dirs[id] = work
                command = api(port, "/api/daemons/issue",
                              dict(id=id, hub=origin, platform="linux", cwd=str(work)))["install_command"]
                configure_instance(root / "daemon-data/canopus-daemon" / id, root / f"trees-{id}")
                install(command, env)
                wait_for(lambda: daemon_entry(id)["status"] == "online", timeout=20)
            first, second = instance_ids

            lines, send = open_page(spawn, port)

            def await_event(kind, trace, text="", timeout=30):
                wire, seen = lines.until(
                    lambda line: json.loads(line).get("kind") == kind and
                    json.loads(line).get("trace") == trace and text in line, timeout=timeout,
                )
                return json.loads(wire), [json.loads(line) for line in seen]

            send("session_created", trace="relay-session", name="relay-session", agent="fixture", daemon_id=first)
            await_event("session_created", "relay-session")
            send("user_message", trace="relay-session", turn="relay-turn", text="restart-probe")
            await_event("agent_chunk", "relay-session", "daemon-echo")
            journal = root / "data/threads/relay-session"
            before = daemon_records(journal)[-1]["state"]

            # The relay restarts in the middle of a turn; the hub reports it.
            relay.terminate()
            relay.wait(timeout=8)
            wait_for(lambda: relay_row().get("status") == "error", timeout=20)
            (work_dirs[first] / "continue-turn").touch()
            relay = start_relay()
            wait_for(lambda: relay_row().get("status") == "online", timeout=20)
            _, events = await_event("agent_done", "relay-session")
            chunks = [e["input"]["text"] for e in events if e["kind"] == "agent_chunk" and e["trace"] == "relay-session"]
            assert chunks == ["after-restart"], chunks
            after = daemon_records(journal)[-1]["state"]
            assert before["instance"] == after["instance"] and before["wire"] + 2 == after["wire"]
            prompts = (work_dirs[first] / "agent-prompts").read_text().splitlines()
            assert len(prompts) == 1, prompts

            send("session_created", trace="second-session", name="second-session", agent="fixture", daemon_id=second)
            await_event("session_created", "second-session")
            send("user_message", trace="second-session", turn="second-turn", text="interrupt-probe")
            await_event("agent_chunk", "second-session", "daemon-echo")
            send("cancel", trace="second-session")
            await_event("cancel", "second-session")
            wait_for(lambda: (work_dirs[second] / "cancelled-rpc").is_file())

            identity = json.loads((root / "daemon-data/canopus-daemon" / first / "identity.json").read_text())
            dispatch = json.loads((root / "state/daemon-local-dispatch.json").read_text())
            launch = dict(op="start", version=1, daemon_id=first, key=identity["key"],
                          command_id=secrets.token_hex(24), session=secrets.token_hex(24),
                          owner=secrets.token_hex(24), cwd=str(work_dirs[first]), agent="fixture", env=[])
            envelope = dict(op="dispatch", dispatch_key=dispatch["key"], command=launch)
            original = exchange("127.0.0.1", dispatch["port"], envelope)
            assert original["pid"] > 0 and original["instance"]
            assert exchange("127.0.0.1", dispatch["port"], envelope) == original
            api(port, "/api/daemons/revoke", dict(id=first))
            wait_for(lambda: daemon_entry(first)["status"] == "revoked", timeout=20)
            reconnect = dict(identity, op="exchange", protocol=2, build="acceptance")
            assert post(origin, ca, reconnect, status=403)["code"] == "daemon_revoked"
            assert daemon_entry(second)["status"] == "online"
            send("user_message", trace="second-session", turn="after-revoke", text="after revoke")
            await_event("agent_chunk", "second-session", "daemon-echo")
            await_event("agent_done", "second-session")
            wait_for(lambda: relay_row().get("status") == "online", timeout=20)
            assert relay_row()["address"] == f"127.0.0.1:{relay_port}"
            relay.terminate()
            relay.wait(timeout=8)
            wrong_route = json.loads(relay_config.read_text())
            wrong_route["hubs"][0]["key"] = secrets.token_hex(32)
            relay_config.write_text(json.dumps(wrong_route))
            start_relay()
            wait_for(lambda: "invalid relay hub credentials" in relay_row().get("reason", ""), timeout=20)
    print("relay install, TLS integrity and confidentiality, restart, cancellation, deduplication and selective revoke: OK")


def main_netns(binary, caddy):
    suffix = secrets.token_hex(4)
    repo = Path(__file__).resolve().parents[2]
    owner = getpass.getuser()
    with tempfile.TemporaryDirectory(prefix="canopus-relay-ns-") as temp, ExitStack() as stack:
        root = Path(temp)
        relay_ip = {"hub": "10.252.0.1", "a": "10.252.1.1", "b": "10.252.2.1"}
        peer_ip = {"hub": "10.252.0.2", "a": "10.252.1.2", "b": "10.252.2.2"}
        names = {kind: f"test352-{kind}-{suffix}" for kind in ("relay", "hub", "a", "b")}
        relay_port, ingress, https = 38443, 38242, 38443

        def ip(*args):
            quiet("sudo", "-n", "ip", *args)

        def net(kind, *args):
            ip("-n", names[kind], *args)

        def ns_run(kind, *args):
            return ["sudo", "-n", "ip", "netns", "exec", names[kind], "runuser", "-u", owner, "--", *args]

        def spawn(kind, *args, **kwargs):
            proc = subprocess.Popen(ns_run(kind, *args), cwd=repo, **kwargs)
            stack.callback(proc.wait, 10)
            stack.callback(proc.terminate)
            return proc

        for namespace in names.values():
            ip("netns", "add", namespace)
            stack.callback(ip, "netns", "delete", namespace)
            ip("-n", namespace, "link", "set", "lo", "up")
        for kind in ("hub", "a", "b"):
            link = f"to-{kind}"
            net("relay", "link", "add", link, "type", "veth", "peer", "name", "uplink", "netns", names[kind])
            net("relay", "address", "add", f"{relay_ip[kind]}/30", "dev", link)
            net(kind, "address", "add", f"{peer_ip[kind]}/30", "dev", "uplink")
            net("relay", "link", "set", link, "up")
            net(kind, "link", "set", "uplink", "up")

        public_ip = "198.51.100.18"
        net("relay", "address", "add", f"{public_ip}/32", "dev", "lo")
        for kind in ("a", "b"):
            net(kind, "route", "add", f"{public_ip}/32", "via", relay_ip[kind])
        origin = f"https://{public_ip}:{relay_port}"
        ca, cert, key = certificates(root, f"IP:{public_ip}")
        relay_key = secrets.token_hex(32)
        key_file = root / "relay-hub.key"
        key_file.touch(mode=0o600)
        key_file.write_text(relay_key)
        (root / "relay.json").write_text(json.dumps(
            dict(bind="0.0.0.0", port=relay_port, hubs=[dict(id="main", name=public_ip, key=relay_key)])))
        relay = spawn("relay", binary, "relay", "start", "--config", str(root / "relay.json"), stdout=subprocess.PIPE)
        Lines(relay.stdout).until(lambda line: "listening" in line)
        artifacts = root / "artifacts"
        port = hub_setup(root, binary, relay_port, key_file, ingress, https, artifacts)
        # The hub reaches the relay over its outbound link only.
        (root / "daemon-relay.json").write_text(json.dumps(
            dict(address=f"{relay_ip['hub']}:{relay_port}", origin=origin, id="main", key_file=str(key_file), local=https)))
        caddyfile = root / "Caddyfile"
        caddyfile.write_text(f"""{{
    admin off
    auto_https disable_redirects
    default_sni {public_ip}
}}
https://:{https} {{
    bind 127.0.0.1
    tls {cert} {key}
    @daemon path /daemon/v1/exchange /daemon/v1/artifacts/*
    handle @daemon {{
        reverse_proxy 127.0.0.1:{ingress}
    }}
    handle {{
        respond 404
    }}
}}
""")
        front_env = hub_test_env(root)
        front = spawn("hub", "env", f"HOME={front_env['HOME']}", binary, "hub", "start", "--config",
                      str(root / "config.json"), stderr=subprocess.PIPE)
        stack.callback(stop_test_daemon, binary, front_env, "local", ns_run("hub", "env", f"HOME={front_env['HOME']}"))
        Lines(front.stderr).until(lambda line: "listening on http" in line)
        caddy_env = dict(os.environ, XDG_DATA_HOME=str(root / "proxy-data"), XDG_CONFIG_HOME=str(root / "proxy-config"))
        proxy = spawn("hub", "env", f"XDG_DATA_HOME={root / 'proxy-data'}", f"XDG_CONFIG_HOME={root / 'proxy-config'}",
                      caddy, "run", "--config", str(caddyfile), stderr=subprocess.PIPE, env=caddy_env)
        Lines(proxy.stderr).until(lambda line: "serving initial configuration" in line)

        def curl(kind, url, *args, check=True):
            result = subprocess.run(ns_run(kind, "curl", "--silent", "--show-error", "--max-time", "8",
                                             "--cacert", str(ca), *args, url), capture_output=True)
            if check:
                assert result.returncode == 0, (kind, url, result.stderr)
            return result

        def api_hub(path, body=None):
            args = ["--fail"]
            if body is not None:
                args += ["--header", "Content-Type: application/json", "--data", json.dumps(body)]
            return json.loads(curl("hub", f"http://127.0.0.1:{port}{path}", *args).stdout)

        # Daemons cannot reach the hub: there is no route between the links.
        for kind in ("a", "b"):
            result = curl(kind, f"https://{peer_ip['hub']}:{https}/daemon/v1/exchange", check=False)
            assert result.returncode != 0

        env_prefix = ["env", f"CURL_CA_BUNDLE={ca}", f"XDG_DATA_HOME={root / 'daemon-data'}"]
        wait_for(lambda: (api_hub("/api/daemons").get("relay") or {}).get("status") == "online", timeout=20)
        work = {}
        for kind in ("a", "b"):
            work[kind] = root / f"work-{kind}"
            work[kind].mkdir()
            registered = api_hub("/api/daemons/issue",
                                 dict(id=kind, hub=origin, platform="linux", cwd=str(work[kind])))
            token = registered["install_command"].split("CANOPUS_DAEMON_ENROLL_KEY='", 1)[1].split("'", 1)[0]
            instance = root / kind
            configure_instance(instance, root / f"trees-{kind}")
            (instance / "hub-ca.pem").write_bytes(ca.read_bytes())
            bootstrap = instance / "enroll.key"
            bootstrap.touch(mode=0o600)
            bootstrap.write_text(token)
            subprocess.run(ns_run(kind, *env_prefix, binary, "daemon", "enroll", "--instance", str(instance),
                                  "--hub", origin, "--id", kind, "--enroll-key-file", str(bootstrap)),
                           check=True)
            bootstrap.unlink()
            spawn(kind, *env_prefix, binary, "daemon", "start", "--instance", str(instance),
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        def online():
            return {row["id"] for row in api_hub("/api/daemons")["daemon_details"] if row["status"] == "online"}

        wait_for(lambda: online() == {"a", "b", "local"}, timeout=20)
        def spawn_page(command, **kwargs):
            return spawn("hub", shutil.which("node"), *command[1:], **kwargs)

        lines, send = open_page(spawn_page, port)

        def await_event(kind, trace):
            wire, _ = lines.until(lambda line: json.loads(line).get("kind") == kind
                                  and json.loads(line).get("trace") == trace)
            return json.loads(wire)["input"]

        for kind in ("a", "b"):
            trace = f"relay-network-{kind}"
            send("session_created", trace=trace, name=trace, agent="fixture", daemon_id=kind)
            assert await_event("session_created", trace)["daemon_id"] == kind
            send("user_message", trace=trace, text=f"outbound from {kind}")
            assert await_event("agent_chunk", trace)["text"] == "daemon-echo"
            await_event("agent_done", trace)

        api_hub("/api/daemons/revoke", dict(id="b"))
        wait_for(lambda: online() == {"a", "local"}, timeout=20)
    print("relay across independent namespaces with an inbound-closed hub, selective revoke: OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("canopus", type=Path)
    parser.add_argument("caddy", type=Path)
    parser.add_argument("--netns", action="store_true", help="use Linux network namespaces")
    args = parser.parse_args()
    if args.netns:
        main_netns(str(args.canopus.resolve()), str(args.caddy.resolve()))
    else:
        main(str(args.canopus.resolve()), str(args.caddy.resolve()))
