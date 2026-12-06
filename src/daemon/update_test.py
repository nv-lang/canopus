"""Exercise hub updates through HTTPS and isolated Linux user services.

Pass builds with distinct DIRECT_BUILD values, the older first, and Caddy.
With --acl, sudo must allow runuser to execute probes under a second UID.
"""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile

from direct_test import certificates, install, post
from enroll_test import api, free_port
from hub_test import wait_for
from urllib.error import URLError


def manifest(artifacts, binary, version, *, protocol=2, arch="x86_64", corrupt=False):
    data = Path(binary).read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    (artifacts / "updates" / digest).write_bytes(data[:-1] + bytes([data[-1] ^ 1]) if corrupt else data)
    release = dict(platform="linux", arch=arch, version=version, protocol=protocol,
                   supervisor=1, size=len(data), sha256=digest)
    pending = artifacts / "update-linux.next"
    pending.write_text(json.dumps(release), encoding="utf-8")
    pending.replace(artifacts / "update-linux.json")


def main(args):
    repo = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="canopus-update-") as temp, ExitStack() as stack:
        root = Path(temp)
        port, ingress, https = (free_port() for _ in range(3))
        origin = f"https://localhost:{https}"
        artifacts = root / "artifacts"
        subprocess.run(["sh", str(repo / "scripts/daemon/package.sh"), str(artifacts), args.old, args.old], check=True)
        config = root / "config.json"
        config.write_text(json.dumps(dict(port=port, store="files", voice=False, agents=[
            {"id": "fixture", "label": "Fixture", "program": "true", "ask": "off"},
        ])))
        (root / "daemon-ingress.json").write_text(json.dumps(dict(port=ingress, artifacts=str(artifacts))))
        ca, cert, key = certificates(root)
        caddyfile = root / "Caddyfile"
        caddyfile.write_text(f"""{{
    admin off
    auto_https disable_redirects
}}
{origin} {{
    bind 127.0.0.1
    tls {cert} {key}
    reverse_proxy 127.0.0.1:{ingress}
}}
""")
        env = dict(os.environ, CURL_CA_BUNDLE=str(ca), XDG_DATA_HOME=str(root / "daemon-data"),
                   XDG_CONFIG_HOME=str(root / "proxy-config"))
        logs = stack.enter_context((root / "process.log").open("w+"))

        def stop(process):
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=15)

        def spawn(command):
            process = subprocess.Popen(command, cwd=repo, env=env, stdout=logs, stderr=logs)
            stack.callback(stop, process)
            return process

        def reachable(check):
            try:
                return check()
            except (URLError, TimeoutError, AssertionError):
                return False

        def start_ready(command, check):
            process = spawn(command)

            def ready():
                if process.poll() is not None:
                    raise AssertionError((root / "process.log").read_text())
                return reachable(check)

            wait_for(ready, timeout=20)
            return process

        def hub():
            return start_ready([args.old, "hub", "start", "--config", str(config)], lambda: api(port, "/api/daemons"))

        def proxy():
            return start_ready([args.caddy, "run", "--config", caddyfile],
                               lambda: post(origin, ca, path="/daemon/v1/artifacts/install.sh"))

        def systemctl(*commands):
            return subprocess.check_output(["systemctl", "--user", *commands], text=True).strip()

        def cleanup(unit):
            subprocess.run(["systemctl", "--user", "disable", "--now", unit], capture_output=True)
            (config_home / "systemd/user" / unit).unlink(missing_ok=True)
            subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True)

        def request(version, status=200):
            return api(port, "/api/daemons/update", dict(id=first, version=version), status=status)

        def daemon_entry(id):
            inventory = api(port, "/api/daemons")
            return next((row for row in inventory.get("daemon_details", inventory.get("machines", [])) if row["id"] == id), {})

        def phase(name):
            wait_for(lambda: daemon_entry(first).get("update", {}).get("phase") == name, timeout=95)
            return daemon_entry(first)

        config_home = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
        front = hub()
        tls = proxy()
        first, second = ["test358-" + secrets.token_hex(6) for _ in range(2)]
        daemon_data = root / "daemon-data/canopus-daemon"
        # User-manager units resolve their real unit directory independently of the proxy config.
        service_env = env.copy()
        service_env.pop("XDG_CONFIG_HOME")
        if "XDG_CONFIG_HOME" in os.environ:
            service_env["XDG_CONFIG_HOME"] = os.environ["XDG_CONFIG_HOME"]
        for id in (first, second):
            stack.callback(cleanup, f"canopus-daemon-{id}.service")
            command = api(port, "/api/daemons/issue", dict(id=id, hub=origin, platform="linux"))["install_command"]
            install(command, service_env)
            wait_for(lambda: daemon_entry(id).get("update_mode") == "hub", timeout=20)

        bin_dir = daemon_data / first / "bin"
        key_file = daemon_data / first / "identity.json"
        identity = key_file.read_bytes()
        installed = (bin_dir / "canopus").read_bytes()
        unit = f"canopus-daemon-{first}.service"
        second_unit = f"canopus-daemon-{second}.service"
        old_pid = systemctl("show", "-p", "MainPID", "--value", unit)
        other_pid = systemctl("show", "-p", "MainPID", "--value", second_unit)
        old_version = daemon_entry(first)["build"]

        assert key_file.stat().st_mode & 0o777 == 0o600
        assert bin_dir.stat().st_mode & 0o777 == 0o700
        if args.acl:
            for parent in (root, root / "daemon-data", daemon_data):
                parent.chmod(0o711)
            for path, test in ((key_file, "-r"), (bin_dir, "-w"), (daemon_data / second / "bin", "-w")):
                denied = subprocess.run(["sudo", "-n", "runuser", "-u", "nobody", "--", "test", test, path])
                assert denied.returncode == 1, (path, denied.returncode)

        manifest(artifacts, args.new, args.version, arch="aarch64")
        assert "platform" in request(args.version, 409)["error"]
        assert phase("refused")["status"] == "online"
        manifest(artifacts, args.new, args.version, protocol=999)
        refused = request(args.version, 409)
        assert refused["code"] == "update_refused" and "incompatible" in refused["error"]
        assert phase("refused")["status"] == "online"

        manifest(artifacts, args.new, args.version, corrupt=True)
        request(args.version)
        failed = phase("failed")
        assert "SHA-256" in failed["update"]["reason"]
        assert failed["build"] == old_version and (bin_dir / "canopus").read_bytes() == installed
        assert systemctl("show", "-p", "MainPID", "--value", unit) == old_pid

        bad_code = root / "bad.c"
        bad_code.write_text("int main(void) { return 17; }\n")
        bad = root / "crash"
        subprocess.run(["cc", str(bad_code), "-o", str(bad)], check=True)
        manifest(artifacts, bad, args.version)
        request(args.version)
        rolled_back = phase("rolled_back")
        assert "exited" in rolled_back["update"]["reason"]
        assert rolled_back["build"] == old_version
        assert (bin_dir / "canopus").read_bytes() == installed

        hung_code = root / "hung.c"
        hung_code.write_text("#include <unistd.h>\nint main(void) { sleep(120); return 0; }\n")
        hung = root / "hung"
        subprocess.run(["cc", str(hung_code), "-o", str(hung)], check=True)
        manifest(artifacts, hung, args.version)
        request(args.version)
        assert "timed out" in phase("rolled_back")["update"]["reason"]
        assert (bin_dir / "canopus").read_bytes() == installed

        manifest(artifacts, args.new, args.version)
        operation = request(args.version)["id"]
        wait_for(lambda: daemon_entry(first).get("update", {}).get("phase") == "downloading", timeout=20)
        stop(tls)
        assert request(args.version)["id"] == operation
        assert daemon_entry(first)["update"]["phase"] == "downloading"
        stop(front)
        front = hub()
        assert daemon_entry(first)["update"]["id"] == operation
        proxy()
        completed = phase("succeeded")
        assert completed["id"] == first and completed["update"]["id"] == operation
        assert completed["build"] == args.version and completed["status"] == "online"
        assert (bin_dir / "canopus.previous").read_bytes() == installed
        assert key_file.read_bytes() == identity
        assert systemctl("show", "-p", "MainPID", "--value", unit) != old_pid
        assert systemctl("show", "-p", "MainPID", "--value", second_unit) == other_pid
        assert daemon_entry(second)["status"] == "online" and daemon_entry(second)["build"] == old_version
        print("Linux HTTPS update, compatibility refusal, SHA-256 failure, rollback through systemd,")
        print("resumed operation after link/hub restart, unchanged identity and neighbor: OK")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for binary in ("old", "new", "caddy"):
        cli.add_argument(binary, type=lambda path: str(Path(path).resolve(strict=True)))
    cli.add_argument("version")
    cli.add_argument("--acl", action="store_true")
    main(cli.parse_args())
