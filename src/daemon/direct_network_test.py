"""Two outbound daemons in separate Linux network namespaces, one over WireGuard."""

from contextlib import ExitStack
import getpass
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile

from direct_test import certificates, configure_instance, quiet
from enroll_test import hub_test_env, open_page, stop_test_daemon
from hub_test import Lines, wait_for


def main(binary, caddy):
    suffix = secrets.token_hex(4)
    repo = Path(__file__).resolve().parents[2]
    owner = getpass.getuser()
    with tempfile.TemporaryDirectory(prefix="canopus-wireguard-") as temp, ExitStack() as stack:
        root = Path(temp)
        ca, cert, key = certificates(root, "IP:192.0.2.1,IP:198.18.0.1")
        port, ingress, https = 38099, 38242, 38443
        sockets = {"plain": "192.0.2.1", "wg": "198.18.0.1"}
        origins = {kind: f"https://{host}:{https}" for kind, host in sockets.items()}
        namespaces = {kind: f"test351-{kind}-{suffix}" for kind in ("hub", "plain", "wg")}

        def ip(*args):
            quiet("sudo", "-n", "ip", *args)

        def net(kind, *args):
            ip("-n", namespaces[kind], *args)

        def ns_run(kind, *args, root=False):
            prefix = ["sudo", "-n", "ip", "netns", "exec", namespaces[kind]]
            if not root:
                prefix += ["runuser", "-u", owner, "--"]
            return [*prefix, *args]

        def spawn(kind, *args, **kwargs):
            proc = subprocess.Popen(ns_run(kind, *args), cwd=repo, **kwargs)
            stack.callback(proc.wait, 10)
            stack.callback(proc.terminate)
            return proc

        for namespace in namespaces.values():
            ip("netns", "add", namespace)
            stack.callback(ip, "netns", "delete", namespace)
            ip("-n", namespace, "link", "set", "lo", "up")
        for kind, host, client in (("plain", "192.0.2.1", "192.0.2.2"), ("wg", "192.0.2.5", "192.0.2.6")):
            hub_if = f"to-{kind}"
            net("hub", "link", "add", hub_if, "type", "veth", "peer", "name", "uplink", "netns", namespaces[kind])
            net("hub", "address", "add", f"{host}/30", "dev", hub_if)
            net(kind, "address", "add", f"{client}/30", "dev", "uplink")
            net("hub", "link", "set", hub_if, "up")
            net(kind, "link", "set", "uplink", "up")

        public_keys = {}
        for kind, addr in (("hub", "198.18.0.1"), ("wg", "198.18.0.2")):
            private = subprocess.check_output(["wg", "genkey"])
            key_path = root / f"{kind}.wgkey"
            key_path.touch(mode=0o600)
            key_path.write_bytes(private)
            public_keys[kind] = subprocess.check_output(["wg", "pubkey"], input=private).decode().strip()
            net(kind, "link", "add", "wg0", "type", "wireguard")
            net(kind, "address", "add", f"{addr}/30", "dev", "wg0")
            quiet(*ns_run(kind, "wg", "set", "wg0", "listen-port", "51936", "private-key", str(key_path), root=True))
            net(kind, "link", "set", "wg0", "up")
        quiet(*ns_run("hub", "wg", "set", "wg0", "peer", public_keys["wg"],
                      "allowed-ips", "198.18.0.2/32", root=True))
        quiet(*ns_run("wg", "wg", "set", "wg0", "peer", public_keys["hub"],
                      "allowed-ips", "198.18.0.1/32", "endpoint", "192.0.2.5:51936", root=True))

        (root / "config.json").write_text(json.dumps(dict(port=port, store="files", voice=False, agents=[{
            "id": "fixture", "label": "Fixture", "program": sys.executable,
            "args": [str(Path(__file__).with_name("hub_test.py").resolve()), "--agent"], "ask": "off",
        }])))
        (root / "daemon-ingress.json").write_text(json.dumps(dict(port=ingress, artifacts=str(root))))
        front_env = hub_test_env(root)
        front = spawn("hub", "env", f"HOME={front_env['HOME']}", binary, "hub", "start", "--config",
                      str(root / "config.json"), stderr=subprocess.PIPE)
        stack.callback(stop_test_daemon, binary, front_env, "local", ns_run("hub", "env", f"HOME={front_env['HOME']}"))
        Lines(front.stderr).until(lambda line: "listening on http" in line)
        caddyfile = root / "Caddyfile"
        caddyfile.write_text(f"""{{
    admin off
    auto_https disable_redirects
}}
{origins['plain']}, {origins['wg']} {{
    bind {sockets['plain']} {sockets['wg']}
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
        proxy = spawn("hub", "env", f"XDG_DATA_HOME={root / 'proxy-data'}", f"XDG_CONFIG_HOME={root / 'proxy-config'}",
                      caddy, "run", "--config", str(caddyfile), stderr=subprocess.PIPE)
        Lines(proxy.stderr).until(lambda line: "serving initial configuration" in line)

        def curl(kind, url, *args):
            return subprocess.check_output(ns_run(kind, "curl", "--silent", "--show-error", "--max-time", "8",
                                                  "--cacert", str(ca), *args, url))

        def api(path, body=None, method=None):
            args = ["--fail"]
            if method:
                args += ["--request", method]
            if body is not None:
                args += ["--header", "Content-Type: application/json", "--data", json.dumps(body)]
            return json.loads(curl("hub", f"http://127.0.0.1:{port}{path}", *args))

        def isolated_home(kind):
            return root / f"home-{kind}"

        project = api("/api/projects", dict(name="CLI fixture", folders=[dict(path=str(repo))]))["id"]
        for kind in sockets:
            isolated_home(kind).mkdir()
            status = curl(kind, origins[kind] + "/api/daemons", "-o", "/dev/null", "-w", "%{http_code}")
            assert status == b"404"
            work = root / f"work-{kind}"
            work.mkdir()
            quiet("git", "init", "-q", work)
            registered = api("/api/daemons/issue", dict(id=kind, hub=origins[kind], platform="linux", cwd=str(work)))
            command = registered["install_command"]
            token = command.split("CANOPUS_DAEMON_ENROLL_KEY='", 1)[1].split("'", 1)[0]
            instance = root / kind
            configure_instance(instance, root / f"trees-{kind}")
            (instance / "hub-ca.pem").write_bytes(ca.read_bytes())
            bootstrap = instance / "enroll.key"
            bootstrap.touch(mode=0o600)
            bootstrap.write_text(token)
            quiet(*ns_run(kind, binary, "daemon", "enroll", "--instance", str(instance), "--hub", origins[kind],
                          "--id", kind, "--enroll-key-file", str(bootstrap)))
            bootstrap.unlink()
            spawn(kind, "env", f"HOME={isolated_home(kind)}", binary, "daemon", "start", "--instance", str(instance),
                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        def online():
            return {row["id"] for row in api("/api/daemons")["daemon_details"] if row["status"] == "online"}

        wait_for(lambda: online() == {"local", *sockets}, timeout=20)
        for kind in sockets:
            work = root / f"work-{kind}"
            binding = api(f"/api/projects/{project}/daemons/{kind}/checkout", dict(path=str(work)), method="PUT")
            assert binding["path"] == str(work)
        handshakes = subprocess.check_output(ns_run("wg", "wg", "show", "wg0", "latest-handshakes", root=True))
        assert int(handshakes.split()[-1]) > 0
        node = shutil.which("node")
        assert node, "Node with a WebSocket client is required"

        def spawn_page(command, **kwargs):
            return spawn("hub", node, *command[1:], stderr=subprocess.PIPE, **kwargs)

        lines, send = open_page(spawn_page, port)

        def event(kind, trace):
            wire, _ = lines.until(
                lambda line: json.loads(line).get("kind") == kind and json.loads(line).get("trace") == trace,
            )
            return json.loads(wire)

        for kind in sockets:
            trace = f"network-{kind}"
            send("session_created", trace=trace, name=trace, agent="fixture", daemon_id=kind)
            assert event("session_created", trace)["input"]["daemon_id"] == kind
            send("user_message", trace=trace, turn=f"turn-{kind}", text=f"check {kind} transport")
            started = event("agent_chunk", trace)["input"]
            assert "daemon-echo" in started["text"]
            assert event("agent_done", trace)["input"]["turn"] == started["turn"]
            assert (root / f"work-{kind}" / "agent-prompts").exists()

        def cli(kind, *args):
            call = subprocess.run(ns_run(
                kind, "env", f"HOME={isolated_home(kind)}", binary, "--via", kind, "--json", *args,
            ), cwd=root / f"work-{kind}", timeout=40, capture_output=True, text=True)
            assert call.returncode == 0, (call.returncode, call.stdout, call.stderr)
            return json.loads(call.stdout)

        for kind in sockets:
            trace = f"network-{kind}"
            assert any(row["thread_id"] == trace for row in cli(kind, "thread", "list"))
            prompt = f"CLI prompt via {kind}"
            turn = cli(kind, "thread", "tell", trace, prompt)["turn_id"]
            assert cli(kind, "thread", "wait", trace, "--turn", turn, "--timeout", "20s")["turn_status"] == "completed"
            assert "daemon-echo" in cli(kind, "thread", "output", trace, "--turn", turn)["output"]
            assert prompt in (root / f"work-{kind}" / "agent-prompts").read_text()
            assert "345-daemon-workspaces" in cli(kind, "task", "show", "345")["directory"]

        api("/api/daemons/revoke", dict(id="wg"))
        wait_for(lambda: online() == {"local", "plain"})
        send("user_message", trace="network-plain", turn="after-revoke", text="other daemon still works")
        started = event("agent_chunk", "network-plain")["input"]
        assert event("agent_done", "network-plain")["input"]["turn"] == started["turn"]
    print("two independent networks, WireGuard, CLI list/tell/show, isolated HTTPS ingress and work after selective revoke: OK")


if __name__ == "__main__":
    main(*(str(Path(arg).resolve()) for arg in sys.argv[1:]))
