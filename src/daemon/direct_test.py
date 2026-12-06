"""Direct enrollment through the released installers, ingress and session front.

Run on a Linux x86-64 test host with a running systemd user manager.
Pass the Canopus and Caddy binaries. The test uses unique user services
and an isolated hub, HTTPS proxy, CA, state directories and ACP fixture.
"""
import argparse
import base64
from collections import deque
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import ssl
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from enroll_test import api, exchange, free_port, hub_test_env, stop_test_daemon
from hub_test import Lines, daemon_records, wait_for


def quiet(*words, **kwargs):
    return subprocess.run(words, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kwargs)


def certificates(root, names="DNS:localhost,IP:127.0.0.1"):
    ca, ca_key = root / "root.pem", root / "root.key"
    cert, key = root / "server.pem", root / "server.key"
    csr, extensions = root / "server.csr", root / "server.ext"
    extensions.write_text(f"subjectAltName={names}\nextendedKeyUsage=serverAuth\n")
    quiet("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
          "-subj", "/CN=Canopus daemon test CA", "-keyout", ca_key, "-out", ca)
    quiet("openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes",
          "-subj", "/CN=localhost", "-keyout", key, "-out", csr)
    quiet("openssl", "x509", "-req", "-days", "1", "-in", csr, "-CA", ca, "-CAkey", ca_key,
          "-CAcreateserial", "-extfile", extensions, "-out", cert)
    return ca, cert, key


def install(command, env, expected_error=None):
    result = subprocess.run(["bash", "-c", command], env=env, timeout=90, capture_output=True, text=True)
    if expected_error:
        assert result.returncode != 0 and expected_error in result.stderr, result.stderr
    else:
        assert result.returncode == 0, result.stderr


def open_page(stack, port):
    # The simulated browser also runs on the host without Node or npm.
    import websocket

    page = websocket.create_connection(f"ws://127.0.0.1:{port}/ws", timeout=5)
    stack.callback(page.close)
    pending = deque()

    class Events:
        def until(self, predicate, timeout=10):
            deadline = time.monotonic() + timeout
            seen = []
            while (remaining := deadline - time.monotonic()) > 0:
                if not pending:
                    page.settimeout(remaining)
                    try:
                        message = json.loads(page.recv())
                    except websocket.WebSocketTimeoutException:
                        break
                    pending.extend(message if isinstance(message, list) else [message])
                    continue
                wire = json.dumps(pending.popleft(), ensure_ascii=False, separators=(",", ":"))
                seen.append(wire)
                if predicate(wire):
                    return wire, seen
            raise AssertionError(f"missing response from the hub: {seen[-8:]}")

    def send(kind, **fields):
        trace = fields.pop("trace", "enroll-session")
        page.send(json.dumps(dict(id=secrets.token_hex(8), trace=trace, step=0, kind=kind,
                                  input=fields, time=int(time.time() * 1000))))

    return Events(), send


def configure_instance(instance, worktree_root, agents=None, env=""):
    instance.mkdir(mode=0o700, parents=True, exist_ok=True)
    worktree_root.mkdir(mode=0o700, exist_ok=True)
    if agents is None:
        agents = [{
            "id": "fixture", "label": "Fixture", "program": sys.executable,
            "args": [str(Path(__file__).with_name("hub_test.py").resolve()), "--agent"],
        }]
    (instance / "instance.json").write_text(json.dumps(dict(
        worktree_root=str(worktree_root), agents=agents, env=env,
    )))


def post(origin, ca, fields=None, path="/daemon/v1/exchange", status=200):
    body = None if fields is None else json.dumps(fields).encode()
    request = Request(origin + path, body, {"Content-Type": "application/json"})
    try:
        response = urlopen(request, context=ssl.create_default_context(cafile=str(ca)), timeout=8)
    except HTTPError as error:
        response = error
    with response:
        assert response.status == status, (response.status, status)
        payload = response.read()
        return json.loads(payload) if response.headers.get_content_type() == "application/json" else payload


def probe_project_workspaces(root, port, instance_ids, worktree_roots, daemon_data, daemon_entry, open_front, open_ws):
    lines, send = open_ws()

    def event(kind, trace, status=None):
        wire, _ = lines.until(
            lambda line: (message := json.loads(line)).get("kind") == kind
            and message.get("trace") == trace
            and (status is None or message.get("input", {}).get("status") == status),
            timeout=35,
        )
        return json.loads(wire)["input"]

    def checkout(project, daemon, path, repository="", status=200):
        endpoint = f"http://127.0.0.1:{port}/api/projects/{project}/daemons/{daemon}/checkout"
        request = Request(endpoint, json.dumps(dict(path=str(path), repository=str(repository))).encode(),
                          {"Content-Type": "application/json"}, method="PUT")
        try:
            response = urlopen(request, timeout=30)
        except HTTPError as error:
            response = error
        with response:
            assert response.status == status
            body = json.load(response)
            if status == 200:
                assert body["path"] == str(path.resolve())
            return body

    def prepare(trace, daemon, project, folder, mode, existing=None, branch="refs/heads/fixture", parent=None):
        fields = dict(trace=trace, name=trace, agent="fixture", daemon_id=daemon, project_id=project,
                      folder=str(folder), environment_mode=mode, worktree=mode == "worktree")
        if mode == "worktree":
            fields["source_branch"] = branch
        if existing is not None:
            fields["environment_path"] = str(existing)
        if parent is not None:
            fields["parent"] = parent
        send("session_created", **fields)
        created = event("session_created", trace)
        assert created["daemon_id"] == daemon
        if parent is not None:
            assert created["parent"] == parent and created["parent_kind"] == "session"

    def run(trace, path):
        send("user_message", trace=trace, text=f"Run in workspace {trace}")
        event("agent_done", trace)
        assert trace in (path / "agent-prompts").read_text()

    def delete(trace):
        send("session_delete", trace=trace)
        event("session_deleted", trace)

    sites = []
    for number in range(2):
        source = root / f"site-{number}"
        quiet("git", "init", "-b", "fixture", source)
        (source / "tracked.txt").write_text(f"source {number}\n")
        quiet("git", "-C", source, "add", "--", "tracked.txt")
        quiet("git", "-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial")
        quiet("git", "-C", source, "switch", "-c", "topic")
        (source / "tracked.txt").write_text(f"topic {number}\n")
        quiet("git", "-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-am", "topic")
        quiet("git", "-C", source, "switch", "fixture")
        project_dir = source / ".canopus"
        project_dir.mkdir()
        inherited = {instance_ids[0]: str(source)}
        alternative = root / f"second-copy-{number}"
        if number == 0:
            alternative.symlink_to(source, target_is_directory=True)
            inherited[instance_ids[1]] = str(alternative)
        (project_dir / "config.json").write_text(json.dumps({"daemon_sources": inherited}))
        project = api(port, "/api/projects", dict(name=f"Workspace {number}", folders=[dict(path=str(source))]), status=201)["id"]
        if number == 1:
            quiet("git", "-C", source, "remote", "add", "origin", "https://example.test/fixture.git")
            endpoint = f"/api/projects/{project}/daemons/{instance_ids[1]}/checkout"
            setup = api(port, endpoint + "?setup=1")
            assert setup["repository"] == "https://example.test/fixture.git" and Path(setup["last"]).is_absolute()
            assert setup["entries"]
            assert api(port, endpoint, status=403, headers={"Origin": "https://example.test"})["code"] == "forbidden_origin"
            listing = api(port, endpoint + "?" + urlencode(dict(path=str(root))))
            assert listing["path"] == str(root) and dict(name=source.name, dir=True) in listing["entries"]
            assert api(port, endpoint + "?" + urlencode(dict(path=str(root / "missing"))),
                       status=409)["code"] == "checkout_browse_failed"
            assert checkout(project, instance_ids[1], root, status=409)["code"] == "checkout_failed"
            assert checkout(project, instance_ids[1], alternative, root / "missing.git",
                            status=409)["code"] == "checkout_failed"
            checkout(project, instance_ids[0], source)
            checkout(project, instance_ids[1], alternative, repository=source)
            checkout(project, instance_ids[1], alternative, repository=source)
            assert checkout(project, instance_ids[1], alternative, root / "another.git",
                            status=409)["code"] == "checkout_failed"
        sites.append((project, source, [source, alternative.resolve()]))

    old = None
    for number, (project, folder, checkouts) in enumerate(sites):
        for daemon_index, daemon in enumerate(instance_ids):
            key = f"work-{number}-{daemon_index}"
            path = Path(worktree_roots[daemon]) / project / key
            source_branch = "refs/remotes/origin/topic" if number == 1 and daemon_index == 1 else "refs/heads/topic"
            prepare(key, daemon, project, folder, "worktree", branch=source_branch)
            assert event("session_workspace_prepared", key)["path"] == str(path)
            run(key, path)
            assert (path / "tracked.txt").read_text() == f"topic {number}\n"
            assert (checkouts[daemon_index] / "tracked.txt").read_text() == f"source {number}\n"
            assert not (checkouts[daemon_index] / "agent-prompts").exists()
            reuse = f"reuse-{number}-{daemon_index}"
            prepare(reuse, daemon, project, folder, "reuse", existing=path, parent=key)
            assert event("session_workspace_prepared", reuse)["path"] == str(path)
            run(reuse, path)
            tree_list = api(port, f"/api/projects/{project}/daemons/{daemon}/git")["worktree_inventory"]
            assert any(row["path"] == str(path) and row["dirty"] for row in tree_list), tree_list
            if old is None:
                old = key, path, project, folder
                side = "side-chat-shared-tree"
                send("user_message", trace=key, text="interrupt-probe")
                event("agent_chunk", key)
                send("side_chat_open", trace=side, source_thread=key, quote="workspace quote")
                created = event("session_created", side)
                assert created["source_thread"] == key and created["lifecycle_owner"] == key
                assert event("session_workspace_prepared", side)["path"] == str(path)
                event("session_setup", side, "ready")
                send("user_message", trace=side, text="side workspace question")
                answer = event("agent_done", side)
                assert "workspace quote" in (path / "agent-prompts").read_text()
                send("side_chat_forward", trace=side, turn=answer["turn"])
                event("side_chat_forwarded", side)
                send("side_chat_forward", trace=side, turn=answer["turn"])
                event("side_chat_forwarded", side)
                transcript = path / "agent-prompts"

                def forwarded_count():
                    return sum("Письмо от Боковой чат" in json.loads(line)["prompt"]
                               for line in transcript.read_text().splitlines())

                assert forwarded_count() == 0
                send("cancel", trace=key)
                event("cancel", key)
                mail = event("user_message", key)
                assert "Письмо от Боковой чат" in mail["text"]
                wait_for(lambda: forwarded_count() > 0)
                event("agent_done", key)
                assert forwarded_count() == 1
                assert not (Path(worktree_roots[daemon]) / project / side).exists()
                delete(side)

    for number, (project, folder, checkouts) in enumerate(sites):
        for daemon_index, daemon in enumerate(instance_ids):
            key = f"checkout-{number}-{daemon_index}"
            if number == 0 and daemon_index == 1:
                prepare("checkout-conflict", daemon, project, folder, "checkout")
                send("user_message", trace="checkout-conflict", text="Preserve the checkout request")
                details = event("session_setup", "checkout-conflict", "blocked")
                assert "уже использует другой агент" in details["reason"], details
                # The request is journalled separately from provider dispatch.
                journal = root / "data/threads/checkout-conflict/journal"
                wait_for(lambda: journal.exists() and "Preserve the checkout request" in journal.read_text())
                send("side_chat_open", trace="side-exclusive-checkout", source_thread="checkout-0-0")
                assert event("error", "side-exclusive-checkout")["code"] == "side_chat_unavailable"
                delete("checkout-0-0")

                def released():
                    import fcntl

                    lock_file = folder / ".git/canopus-agent-checkout.lock"
                    with lock_file.open() as lock:
                        try:
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            return False
                    return True

                wait_for(released)
                assert details["retryable"]
                open_front()
                lines, send = open_ws()
                send("session_retry_setup", trace="checkout-conflict")
                send("session_retry_setup", trace="checkout-conflict")
                assert event("session_workspace_prepared", "checkout-conflict")["path"] == str(folder)
                event("agent_done", "checkout-conflict")
                assert (folder / "agent-prompts").read_text().count("Preserve the checkout request") == 1
                delete("checkout-conflict")
                wait_for(released)
            prepare(key, daemon, project, folder, "checkout")
            assert event("session_workspace_prepared", key)["path"] == str(checkouts[daemon_index])
            run(key, checkouts[daemon_index])

    linked_project, linked_source, _ = sites[1]
    linked = root / "linked-checkout"
    quiet("git", "-C", linked_source, "worktree", "add", "--detach", linked, "refs/heads/fixture")
    for daemon in instance_ids:
        checkout(linked_project, daemon, linked)
    prepare("linked-holder", instance_ids[0], linked_project, linked_source, "checkout")
    assert event("session_workspace_prepared", "linked-holder")["path"] == str(linked)
    run("linked-holder", linked)
    prepare("linked-conflict", instance_ids[1], linked_project, linked_source, "checkout")
    assert "уже использует другой агент" in event("session_setup", "linked-conflict", "blocked")["reason"]

    key, path, project, folder = old
    clean = "cleanup-untouched"
    prepare(clean, instance_ids[0], project, folder, "worktree")
    created = Path(event("session_workspace_prepared", clean)["path"])
    delete(clean)
    assert not created.exists(), created

    for protected in ("dirty", "unpublished"):
        trace = f"cleanup-{protected}"
        prepare(trace, instance_ids[0], project, folder, "worktree")
        protected_path = Path(event("session_workspace_prepared", trace)["path"])
        if protected == "dirty":
            (protected_path / "uncommitted.txt").write_text("keep")
        else:
            quiet("git", "-C", protected_path, "-c", "user.name=Test", "-c", "user.email=test@example.com",
                  "commit", "--allow-empty", "-m", "keep unpublished commit")
        delete(trace)
        assert protected_path.exists(), protected_path

    active = "cleanup-occupied"
    prepare(active, instance_ids[0], project, folder, "worktree")
    occupied = Path(event("session_workspace_prepared", active)["path"])
    prepare("cleanup-user", instance_ids[1], project, folder, "reuse", existing=occupied)
    event("session_workspace_prepared", "cleanup-user")
    run("cleanup-user", occupied)
    delete(active)
    assert occupied.is_dir()

    changed_root = root / "worktrees-after-restart"
    changed_root.mkdir()
    config = daemon_data / instance_ids[0] / "instance.json"
    identity = config.with_name("identity.json")
    identity_before = identity.read_bytes()
    instance = json.loads(config.read_text())
    instance["worktree_root"] = str(changed_root)
    config.write_text(json.dumps(instance))
    quiet("systemctl", "--user", "restart", f"canopus-daemon-{instance_ids[0]}.service")
    wait_for(lambda: daemon_entry(instance_ids[0]).get("worktree_root") == str(changed_root), timeout=20)
    assert identity.read_bytes() == identity_before
    open_front()
    lines, send = open_ws()
    run(key, path)
    fresh = "work-after-root-change"
    prepare(fresh, instance_ids[0], project, folder, "worktree")
    assert event("session_workspace_prepared", fresh)["path"] == str(changed_root / project / fresh)
    inventory = api(port, f"/api/projects/{project}/daemons/{instance_ids[0]}/git")["worktree_inventory"]
    assert {str(path), str(changed_root / project / fresh)} <= {row["path"] for row in inventory}
    print("checkout bindings, two projects and instances, persisted old path, alias exclusion and cleanup: OK")


def main(binary, caddy, expiry_only=False, workspace_only=False):
    repo = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="canopus-direct-") as temp, ExitStack() as stack:
        root = Path(temp)
        port, ingress, https = (free_port() for _ in range(3))
        origin = f"https://localhost:{https}"
        state, config, artifacts = root / "state", root / "config.json", root / "artifacts"
        auth_fixture = root / "auth-fixture"
        auth_fixture.mkdir()
        auth_provider = repo / "src/acp/testdata/fake_terminal_auth.py"
        config.write_text(json.dumps(dict(port=port, store="files", voice=False, parent_notifications="off", agents=[{
            "id": "fixture", "label": "Fixture", "program": sys.executable,
            "args": [str(Path(__file__).with_name("hub_test.py").resolve()), "--agent"], "ask": "off",
        }, {
            "id": "auth-fixture", "label": "Auth Fixture", "program": sys.executable,
            "args": [str(auth_provider), str(auth_fixture), "resize"],
            "ask": "off",
        }])))
        artifacts.mkdir()
        shutil.copyfile(repo / "scripts/daemon/install.sh", artifacts / "install.sh")
        supervisor = (repo / "scripts/daemon/service-linux.sh").read_bytes()
        (artifacts / "service-linux.sh").write_bytes(supervisor)
        (artifacts / "service-linux.sh.sha256").write_text(hashlib.sha256(supervisor).hexdigest() + "\n")
        shutil.copyfile(binary, artifacts / "canopus-linux-x86_64")
        (artifacts / "canopus-linux-x86_64.sha256").write_text(hashlib.sha256(Path(binary).read_bytes()).hexdigest() + "\n")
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

        def spawn(command, **kwargs):
            proc = subprocess.Popen(command, cwd=repo, **kwargs)
            stack.callback(proc.wait, 10)
            stack.callback(proc.terminate)
            return proc

        front_env = hub_test_env(root, "test-hub")
        stack.callback(stop_test_daemon, binary, front_env, "test-hub")

        def start_front():
            proc = spawn([binary, "hub", "start", "--config", str(config)], stderr=subprocess.PIPE, env=front_env)
            Lines(proc.stderr).until(lambda line: "listening on http" in line)
            return proc

        front = start_front()
        legacy_key = state / "daemon.key"
        legacy_key.write_text(secrets.token_hex(32))
        legacy_key.chmod(0o600)
        legacy = spawn([binary, "daemon", "start", "--port", "0", "--key-file", str(legacy_key)], stdout=subprocess.PIPE)
        message, _ = Lines(legacy.stdout).until(lambda line: "listening on" in line)
        (state / "daemon.json").write_text(json.dumps(dict(port=int(message.rsplit(":", 1)[1]))))
        assert api(port, "/api/daemons")["daemons"] == ["local", "test-hub"]

        def start_proxy():
            caddy_env = dict(os.environ, XDG_DATA_HOME=str(root / "proxy-data"), XDG_CONFIG_HOME=str(root / "proxy-config"))
            proc = spawn([caddy, "run", "--config", str(caddyfile)], stderr=subprocess.PIPE, env=caddy_env)
            Lines(proc.stderr).until(lambda line: "serving initial configuration" in line)
            return proc

        proxy = start_proxy()
        for path in ("/", "/api/daemons", "/api/projects", "/ws"):
            assert post(origin, ca, path=path, status=404) == b""
        assert api(port, "/api/daemons")["daemons"] == ["local", "test-hub"]
        assert api(ingress, "/api/daemons", status=404)["code"] == "not_found"
        assert post(origin, ca, {"id": "local"}, "/api/daemons/revoke", status=404) == b""

        def issue(id, cwd="", platform="linux"):
            return api(port, "/api/daemons/issue", dict(id=id, hub=origin, platform=platform, cwd=str(cwd)))

        def payload(id, command, **fields):
            token = re.search(r"'([0-9a-f]{64})'", command).group(1)
            return dict(id=id, op="register", protocol=2, build="acceptance", key=secrets.token_hex(32),
                        enroll_key=token, **fields)

        assert "Invoke-WebRequest" in issue("win-probe", platform="windows")["install_command"]
        if expiry_only:
            expiring = issue("expired")
            print("Waiting for the issued key to reach its real expiry", flush=True)
            time.sleep(max(0, expiring["expires_at"] / 1000 - time.time()) + 0.1)
            expired = payload("expired", expiring["install_command"])
            assert post(origin, ca, expired, status=403)["code"] == "expired_enroll_key"
            print("15-minute enrollment expiry: OK")
            return

        revoked = issue("revoked")["install_command"]
        api(port, "/api/daemons/revoke", dict(id="revoked"))
        assert post(origin, ca, payload("revoked", revoked), status=403)["code"] == "daemon_revoked"

        id = "version-probe"
        wrong_version = payload(id, issue(id)["install_command"])
        wrong_version["protocol"] = 99
        assert post(origin, ca, wrong_version, status=409)["code"] == "wrong_version"
        row = next(row for row in api(port, "/api/daemons")["daemon_details"] if row["id"] == id)
        assert row["status"] == "refused" and row["build"] == "acceptance" and "protocol" in row["reason"]
        post(origin, ca, dict(wrong_version, protocol=2))
        assert post(origin, ca, dict(wrong_version, op="exchange", protocol=1), status=409)["code"] == "wrong_version"
        assert next(row for row in api(port, "/api/daemons")["daemon_details"] if row["id"] == id)["status"] == "refused"
        api(port, "/api/daemons/revoke", dict(id=id))

        instance_ids = ["test351-a-" + secrets.token_hex(4), "test351-b-" + secrets.token_hex(4)]
        work_dirs = {}
        identities = {}
        catalogs = {}
        daemon_data = root / "daemon-data/canopus-daemon"
        provider_secret = secrets.token_hex(32)
        credentials = root / "provider-credentials"
        credentials.touch(mode=0o600)
        credentials.write_text(provider_secret)
        probe = root / "record-environment.py"
        probe.write_text(
            "import json, os, pathlib, sys\n"
            "credentials, target, fixture = sys.argv[1:]\n"
            "print(pathlib.Path(credentials).read_text(), file=sys.stderr, flush=True)\n"
            "names = ('INSTANCE_MARKER', 'PROJECT_MARKER', 'CANOPUS_DAEMON_ID', 'CANOPUS_WORKTREE_ROOT')\n"
            "target = pathlib.Path(target)\n"
            "record = target.with_name(f'{target.name}.{os.getpid()}')\n"
            "record.write_text(json.dumps(dict(uid=os.getuid(), **{name: os.getenv(name) for name in names})))\n"
            "record.replace(target)\n"
            "os.execv(sys.executable, [sys.executable, fixture, '--agent'])\n"
        )
        fixture = str(Path(__file__).with_name("hub_test.py").resolve())

        def cleanup_service(unit):
            subprocess.run(["systemctl", "--user", "disable", "--now", unit], capture_output=True)
            config_home = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
            (config_home / "systemd/user" / unit).unlink(missing_ok=True)
            subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True)

        def daemon_entry(id):
            return next(row for row in api(port, "/api/daemons")["daemon_details"] if row["id"] == id)

        for id in instance_ids:
            unit = f"canopus-daemon-{id}.service"
            stack.callback(cleanup_service, unit)
            work = root / id
            work.mkdir()
            work_dirs[id] = work
            instance = daemon_data / id
            worktree_root = work if id == instance_ids[1] else root / f"trees-{id}"
            agents = [{"id": "fixture", "label": "Fixture", "program": sys.executable,
                       "args": [str(probe), str(credentials), str(work / "agent-env.json"), fixture]}]
            if id == instance_ids[1]:
                agents.append({"id": "auth-fixture", "label": "Auth Fixture", "program": sys.executable,
                               "args": [str(auth_provider), str(auth_fixture), "resize"]})
            agents.append({"id": "absent", "label": "Absent", "program": str(root / "no-such-executable")})
            configure_instance(instance, worktree_root, agents, env=f"INSTANCE_MARKER={id}\nPROJECT_MARKER=instance\n")
            command = issue(id, "" if id == instance_ids[1] else work)["install_command"]
            install(command, env)
            wait_for(lambda: daemon_entry(id)["status"] == "online", timeout=20)
            identity = root / "daemon-data/canopus-daemon" / id / "identity.json"
            assert identity.stat().st_mode & 0o777 == 0o600
            identities[id] = json.loads(identity.read_text())
            assert identities[id]["id"] == id and daemon_entry(id)["build"]
            catalog = daemon_entry(id)
            assert catalog["worktree_root"] == str(worktree_root)
            assert catalog["update_mode"] == "hub"
            assert [(a["id"], a["available"]) for a in catalog["agents"]] == [
                (a["id"], a["id"] != "absent") for a in agents
            ]
            catalogs[id] = catalog
            assert post(origin, ca, payload(id, command), status=403)["code"] == "invalid_enroll_key"
        assert set(api(port, "/api/daemons")["daemons"]) == {"local", "test-hub", *instance_ids}

        if workspace_only:
            def restart_front():
                nonlocal front
                front.terminate()
                front.wait(timeout=8)
                front = start_front()

            try:
                probe_project_workspaces(root, port, instance_ids, {id: catalogs[id]["worktree_root"] for id in instance_ids},
                                         daemon_data, daemon_entry, restart_front, lambda: open_page(stack, port))
            except Exception:
                if front.poll() is not None:
                    print(f"Fixture hub exited with {front.returncode}", file=sys.stderr)
                    print(front.stderr.read().decode(errors="replace"), file=sys.stderr)
                raise
            return

        def await_event(lines, kind, trace, text="", timeout=25):
            wire, seen = lines.until(
                lambda line: json.loads(line).get("kind") == kind and
                json.loads(line).get("trace") == trace and text in line, timeout=timeout,
            )
            assert all(provider_secret not in line for line in [*seen, wire])
            return json.loads(wire), [json.loads(line) for line in seen]

        def track(lines, send, id, trace, agent="fixture"):
            send("session_created", trace=trace, name=trace, agent=agent, daemon_id=id)
            event, _ = await_event(lines, "session_created", trace)
            assert event["input"]["daemon_id"] == id

        first, second = instance_ids
        assert identities[first]["key"] != identities[second]["key"]
        second_pid = subprocess.check_output(
            ["systemctl", "--user", "show", f"canopus-daemon-{second}.service", "-p", "MainPID", "--value"]
        )
        quiet("systemctl", "--user", "restart", f"canopus-daemon-{first}.service")
        wait_for(lambda: daemon_entry(first)["last_contact"] > catalogs[first]["last_contact"])
        for id in instance_ids:
            assert json.loads((daemon_data / id / "identity.json").read_text()) == identities[id]
            current = daemon_entry(id)
            assert current["status"] == "online"
            assert all(current[key] == catalogs[id][key] for key in ("worktree_root", "agents", "update_mode"))
        assert subprocess.check_output(
            ["systemctl", "--user", "show", f"canopus-daemon-{second}.service", "-p", "MainPID", "--value"]
        ) == second_pid
        lines, send = open_page(stack, port)
        track(lines, send, "local", "legacy-session")
        send("user_message", trace="legacy-session", turn="legacy-turn", text="legacy transport")
        await_event(lines, "agent_done", "legacy-session")
        project_dir = work_dirs[first] / ".canopus"
        project_dir.mkdir()
        (project_dir / "config.json").write_text(json.dumps({
            "daemon_sources": {first: str(work_dirs[first])}, "default_daemon": first,
        }))
        project = api(port, "/api/projects", dict(name="Fixture project", folders=[dict(path=str(work_dirs[first]))],
                      env="PROJECT_MARKER=through-hub\n"), status=201)["id"]
        send("session_created", trace="project-session", name="project-session", agent="fixture",
             daemon_id=first, project_id=project, folder=str(work_dirs[first]), worktree=False)
        await_event(lines, "session_created", "project-session")
        send("user_message", trace="project-session", text="use projected environment")
        await_event(lines, "agent_done", "project-session")
        assert json.loads((work_dirs[first] / "agent-env.json").read_text())["PROJECT_MARKER"] == "through-hub"
        (work_dirs[first] / "agent-prompts").unlink()
        track(lines, send, first, "restart-session")
        send("user_message", trace="restart-session", turn="restart-turn", text="restart-probe")
        await_event(lines, "agent_chunk", "restart-session", "daemon-echo")
        journal = root / "data/threads/restart-session"
        before = daemon_records(journal)[-1]["state"]
        transcript = (work_dirs[first] / "agent-prompts").read_text()
        front.kill()
        front.wait(timeout=8)
        (work_dirs[first] / "continue-turn").touch()
        wait_for(lambda: (work_dirs[first] / "turn-complete").exists())
        event_dir = root / "daemon-data/canopus-daemon" / first / "events" / before["daemon_session"] / before["instance"]
        wait_for(lambda: (event_dir / f"{before['wire'] + 2}.json").exists())
        front = start_front()
        lines, send = open_page(stack, port)
        _, events = await_event(lines, "agent_done", "restart-session")
        chunks = [e["input"]["text"] for e in events if e["kind"] == "agent_chunk" and e["trace"] == "restart-session"]
        assert chunks == ["daemon-echo", "after-restart"], chunks
        after = daemon_records(journal)[-1]["state"]
        assert after["instance"] == before["instance"] and after["wire"] == before["wire"] + 2
        assert (work_dirs[first] / "agent-prompts").read_text() == transcript

        track(lines, send, second, "cancel-session")
        send("user_message", trace="cancel-session", turn="cancel-turn", text="interrupt-probe")
        await_event(lines, "agent_chunk", "cancel-session", "daemon-echo")
        proxy.terminate()
        proxy.wait(timeout=8)
        assert not (work_dirs[second] / "turn-complete").exists()
        proxy = start_proxy()
        send("cancel", trace="cancel-session")
        await_event(lines, "cancel", "cancel-session")
        wait_for(lambda: (work_dirs[second] / "cancelled-rpc").is_file())

        track(lines, send, second, "auth-cancel", agent="auth-fixture")
        send("user_message", trace="auth-cancel", text="request kept after terminal cancellation")
        required, _ = await_event(lines, "agent_auth", "auth-cancel", '"status":"required"')
        attempt = required["input"]["attempt"]
        send("agent_auth_start", trace="auth-cancel", attempt=attempt, method=1)
        await_event(lines, "agent_auth_data", "auth-cancel", "LOGIN-INPUT")
        cancelled_pid = int((auth_fixture / "terminal-pid").read_text())
        send("agent_auth_cancel", trace="auth-cancel", attempt=attempt)
        await_event(lines, "agent_auth_result", "auth-cancel", '"status":"cancelled"')
        wait_for(lambda: not Path(f"/proc/{cancelled_pid}").exists())
        assert not (auth_fixture / "accepted").exists()
        assert any(b"request kept after terminal cancellation" in path.read_bytes()
                   for path in (root / "data/threads/auth-cancel").rglob("*") if path.is_file())

        track(lines, send, second, "auth-session", agent="auth-fixture")
        send("user_message", trace="auth-session", text="original auth fixture request")
        required, _ = await_event(lines, "agent_auth", "auth-session", '"status":"required"')
        assert required["input"]["daemon_id"] == second
        attempt = required["input"]["attempt"]
        send("agent_auth_start", trace="auth-session", attempt=attempt, method=1)
        await_event(lines, "agent_auth_data", "auth-session", "LOGIN-INPUT")
        await_event(lines, "agent_auth_data", "auth-session", "Ж")
        send("agent_auth_resize", trace="auth-session", attempt=attempt, cols=137, rows=38)
        # The managed command queue preserves the ordering of resize and input.
        send("agent_auth_input", trace="auth-session", attempt=attempt, data="\x14")
        await_event(lines, "agent_auth_data", "auth-session", "SIZE-137x38")
        sentinel = "terminal-fixture-" + "one-time-data"
        send("agent_auth_input", trace="auth-session", attempt=attempt, data=sentinel + "\r")
        await_event(lines, "agent_auth_result", "auth-session", '"status":"ready"')
        await_event(lines, "agent_done", "auth-session")
        recorded = (auth_fixture / "accepted").read_text().splitlines()
        assert len(recorded) == 1 and recorded[0].count("original auth fixture request") == 1
        assert (auth_fixture / "acp-account").read_text() == (auth_fixture / "terminal-account").read_text()
        for folder in (root / "data/threads/auth-session", root / "daemon-data/canopus-daemon" / second / "events"):
            for record in folder.rglob("*"):
                if record.is_file():
                    data = record.read_bytes()
                    assert sentinel.encode() not in data
                    for encoded in re.findall(rb'"data":"([A-Za-z0-9+/]+=*)"', data):
                        assert sentinel.encode() not in base64.b64decode(encoded, validate=True)

        dispatch = json.loads((state / "daemon-local-dispatch.json").read_text())
        command = dict(op="start", version=1, daemon_id=first, key=identities[first]["key"],
                       command_id=secrets.token_hex(24), session=secrets.token_hex(24), owner=secrets.token_hex(24),
                       cwd=str(work_dirs[first]), agent="auth-fixture", program="should-not-be-used",
                       env=[dict(key="PROJECT_MARKER", value="project")])
        envelope = dict(op="dispatch", dispatch_key=dispatch["key"], command=command)
        rejected = exchange("127.0.0.1", dispatch["port"], envelope)
        assert rejected["error"] == "agent_unavailable"
        command["agent"] = "fixture"
        with socket.create_connection(("127.0.0.1", dispatch["port"]), timeout=5) as pending:
            pending.sendall(json.dumps(envelope).encode() + b"\n")
        receipt = root / "daemon-data/canopus-daemon" / first / "commands" / command["command_id"] / "receipt.json"

        def launch_result():
            try:
                return json.loads(receipt.read_text()).get("result")
            except (FileNotFoundError, json.JSONDecodeError):
                return None

        wait_for(launch_result)
        started = exchange("127.0.0.1", dispatch["port"], envelope)
        assert started == json.loads(launch_result())
        assert started["pid"] > 0 and started["instance"]
        assert exchange("127.0.0.1", dispatch["port"], envelope) == started
        wait_for(lambda: json.loads((work_dirs[first] / "agent-env.json").read_text())["PROJECT_MARKER"] == "project")
        assert json.loads((work_dirs[first] / "agent-env.json").read_text()) == {
            "uid": os.getuid(), "INSTANCE_MARKER": first, "PROJECT_MARKER": "project",
            "CANOPUS_DAEMON_ID": first, "CANOPUS_WORKTREE_ROOT": catalogs[first]["worktree_root"],
        }
        assert provider_secret not in json.dumps(api(port, "/api/daemons"))
        for id in instance_ids:
            logs = subprocess.check_output(["journalctl", "--user", "-u", f"canopus-daemon-{id}.service", "--no-pager"])
            assert provider_secret.encode() not in logs
        for folder in (root / "data/threads", daemon_data / first / "events"):
            for record in folder.rglob("*"):
                if record.is_file():
                    data = record.read_bytes()
                    assert provider_secret.encode() not in data
        command["program"] = "different-ignored-program"
        assert exchange("127.0.0.1", dispatch["port"], envelope)["error"] == "command_conflict"

        api(port, "/api/daemons/revoke", dict(id=first))
        wait_for(lambda: not Path(f"/proc/{started['pid']}").exists(), timeout=10)
        assert daemon_entry(first)["status"] == "revoked"
        reconnect = dict(identities[first], op="exchange")
        assert post(origin, ca, reconnect, status=403)["code"] == "daemon_revoked"
        assert daemon_entry(second)["status"] == "online"
        send("user_message", trace="cancel-session", turn="after-revoke", text="second daemon still online")
        await_event(lines, "agent_done", "cancel-session")
        send("user_message", trace="legacy-session", text=f"/move {second}")
        moved, _ = await_event(lines, "session_migrated", "legacy-session")
        assert (moved["input"]["from_daemon"], moved["input"]["to_daemon"]) == ("local", second)
        send("user_message", trace="legacy-session", turn="migrated-turn", text="continue after migration")
        await_event(lines, "agent_done", "legacy-session")
    print("direct Linux service, HTTPS boundary, enrollment, durable restart, cancellation, terminal auth, deduplication, revocation and legacy coexistence: OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("canopus", type=Path)
    parser.add_argument("caddy", type=Path)
    parser.add_argument("--expiry-only", action="store_true", help="wait for the actual 15-minute key lifetime")
    parser.add_argument("--workspace-only", action="store_true", help="exercise the project/instance workspace matrix")
    args = parser.parse_args()
    main(str(args.canopus.resolve()), str(args.caddy.resolve()), args.expiry_only, args.workspace_only)
