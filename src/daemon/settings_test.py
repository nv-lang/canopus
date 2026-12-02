"""The settings of the panel against two daemon instances on one host (task 364).

An isolated hub (its own HOME, its own ingress behind a fixture HTTPS proxy) and two enrolled daemons with different agent
catalogs: what is changed on one daemon is not seen on the other, an unavailable daemon is named with its reason, a stale
revision and a wrong value are refused by the daemon, and no secret of the hub reaches an answer or a log.

    nova build src/canopus.nv -o target/canopus
    python3 src/daemon/settings_test.py target/canopus
"""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))

from hub_test import wait_for  # noqa: E402
from managed_test import Hub, command, https_proxy, registry, stop_daemon, stop_process  # noqa: E402

SENTINEL = "SENTINEL-364-9c1d7e"


def call(hub, route, body=None, method=None):
    request = Request(f"http://127.0.0.1:{hub.port}/api/{route}",
                      data=None if body is None else json.dumps(body).encode(),
                      headers={"Content-Type": "application/json"}, method=method)
    try:
        with urlopen(request, timeout=60) as response:
            return response.status, json.loads(response.read().decode())
    except HTTPError as error:
        return error.code, json.loads(error.read().decode() or "{}")


def entry(document, key):
    return next(item for item in document["entries"] if item["key"] == key)


def enroll(stack, hub, ingress, directory, instance, agents):
    """A daemon of its own: its instance folder, its agents, its enrollment through the fixture proxy."""
    directory.mkdir()
    origin, cert = https_proxy(stack, directory, ingress)
    issued = json.loads(hub.api("daemons/issue", dict(id=instance, hub=origin, platform="linux")))
    token = re.search(r"CANOPUS_DAEMON_ENROLL_KEY='([0-9a-f]{64})'", issued["install_command"])[1]
    (directory / "hub-ca.pem").write_bytes(cert.read_bytes())
    (directory / "token").write_text(token)
    (directory / "instance.json").write_text(json.dumps(dict(worktree_root=str(directory), agents=agents)))
    command(hub.binary, hub.env, "daemon", "enroll", "--instance", directory, "--hub", origin,
            "--id", instance, "--enroll-key-file", directory / "token")
    (directory / "token").unlink()
    log = stack.enter_context((directory / "daemon.log").open("wb"))
    process = subprocess.Popen(
        [hub.binary, "daemon", "start", "--instance", directory], env=hub.env, cwd=directory,
        stdout=log, stderr=log, stdin=subprocess.DEVNULL)
    stack.callback(stop_process, process)

    def online():
        assert process.poll() is None, (directory / "daemon.log").read_text(errors="replace")
        return any(m.get("id") == instance and m.get("status") == "online"
                   for m in json.loads(hub.api("daemons"))["machines"])

    wait_for(online, 40)
    return process


def run(binary):
    tag = "qa364-" + secrets.token_hex(4)
    laptop, selectel, managed = f"{tag}-laptop", f"{tag}-selectel", f"{tag}-m"
    report = []

    def ok(text):
        report.append("ok   " + text)
        print("ok   " + text, flush=True)

    with tempfile.TemporaryDirectory(prefix="canopus-364-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
        env.pop("CANOPUS_DAEMON_ID", None)
        ingress_port = free_port()
        hub = Hub(binary, root / "hub", managed, env, "", ingress=ingress_port)
        hub.config.write_text(json.dumps(dict(
            port=hub.port, store="files", voice=False, parent_notifications="auto",
            agents=[dict(id="opencode", label="OpenCode", program="opencode", args=["acp"]),
                    dict(id="shared", label="Shared", program="true", probe_args=["-c", "exit 0"]),
                    dict(id="hub-only", label="Hub only", program="true")])))
        # a secret beside the config: it must never be in an answer or in a log
        (root / "hub" / "secrets.json").write_text(json.dumps(dict(
            # the marker is glued together here so that the file holds no address with credentials
            database_url="@".join(["postgresql://user:" + SENTINEL, "127.0.0.1:5432/canopus"]), zai=dict(api_key=SENTINEL))))
        process = hub.launch(stack, "hub")
        hub.ready(process, "hub")
        stack.callback(stop_daemon, binary, env, managed)


        shared = dict(id="shared", label="Shared", program="true", probe_args=["-c", "exit 0"])
        enroll(stack, hub, ingress_port, root / "laptop", laptop,
               [shared, dict(id="laptop-only", label="Laptop only", program="true", args=["-c", "exit 0"]),
                dict(id="broken", label="Broken", program="canopus-no-such-binary-364")])
        selectel_process = enroll(stack, hub, ingress_port, root / "selectel", selectel,
               [shared, dict(id="selectel-only", label="Selectel only", program="false", probe_args=["-c", "exit 0"])])

        answers = []

        def in_contact(instance):
            # the daemon is asked only while it is in contact with the hub (an idle poll is held for a second at most)
            wait_for(lambda: any(m.get("id") == instance and m.get("status") == "online"
                                 for m in json.loads(hub.api("daemons"))["machines"]), 30)

        def settings(scope, body=None, **query):
            if scope == "daemon" and query.get("daemon") not in (None, "no-such-daemon") and body is None:
                in_contact(query["daemon"])
            route = "settings?" + "&".join([f"scope={scope}"] + [f"{k}={v}" for k, v in query.items()])
            status, document = call(hub, route, body) if body is None else call(hub, route, body, "PUT")
            answers.append(json.dumps(document))
            if status == 503 and query.get("daemon"):
                for name in ("laptop", "selectel"):
                    path = root / name / "daemon.log"
                    print(f"--- {name}/daemon.log on 503:\n" + (path.read_text(errors="replace")[-2500:] if path.exists() else "none"), flush=True)
            return status, document

        # --- two daemons, two catalogs
        status, first = settings("daemon", daemon=laptop)
        assert status == 200 and first["target"]["writable"] and first["restart_required"], (status, first)
        assert [a["id"] for a in entry(first, "agents")["value"]] == ["shared", "laptop-only", "broken"], first
        by_id = {a["id"]: a for a in entry(first, "agents")["value"]}
        assert by_id["shared"]["available"] and by_id["laptop-only"]["available"], by_id
        assert not by_id["broken"]["available"] and by_id["broken"]["reason"] == "program_not_found", by_id
        # the daemon gives the catalog, not its secrets: no identity key or environment values
        assert "resolved" in by_id["shared"] and "PATH" not in json.dumps(first) and "canopus-key" not in json.dumps(first)
        assert set(by_id["shared"]) <= {"id", "label", "program", "args", "probe_args", "available", "reason", "resolved"}
        ok("laptop: the catalog is read through the daemon, with the reason of the unavailable agent")
        status, second = settings("daemon", daemon=selectel)
        assert status == 200 and [a["id"] for a in entry(second, "agents")["value"]] == ["shared", "selectel-only"], second
        assert first["revision"] != second["revision"]
        ok("selectel: its own catalog and its own revision")

        status, catalog = call(hub, "settings/agents")
        rows = {a["id"]: {d["id"]: d for d in a["daemons"]} for a in catalog["agents"]}
        assert rows["shared"][laptop]["can_start"] and rows["shared"][selectel]["can_start"]
        assert rows["shared"][managed]["can_start"]
        assert not rows["hub-only"][laptop]["can_start"] and rows["hub-only"][laptop]["reason"] == "not_in_instance_catalog"
        assert not rows["hub-only"][selectel]["can_start"] and rows["hub-only"][selectel]["reason"] == "not_in_instance_catalog"
        assert not rows["laptop-only"][laptop]["can_start"] and rows["laptop-only"][laptop]["reason"] == "unknown_to_hub"
        assert rows["laptop-only"][laptop]["status"] == "online"
        ok("catalog: which daemon can start which agent, and why not")

        # --- a change on one daemon
        # the catalog as the page edits it: the same agents, one of them renamed, without the fields of the view
        agents = [{k: v for k, v in a.items() if k in ("id", "label", "program", "args", "probe_args")}
                  for a in entry(first, "agents")["value"] if a["available"]]
        assert [a["id"] for a in agents] == ["shared", "laptop-only"]
        agents[-1]["label"] = "Laptop agent renamed"
        status, changed = settings("daemon", dict(key="agents", value=agents, base=first["revision"]), daemon=laptop)
        assert status == 200, (status, changed)
        assert entry(changed, "agents")["value"][-1]["label"] == "Laptop agent renamed"
        assert changed["restart_required"]
        ok("laptop: the agents are changed through the daemon; the answer says a restart is needed")
        saved = json.loads((root / "laptop" / "instance.json").read_text())
        assert saved["agents"][-1]["label"] == "Laptop agent renamed" and saved["worktree_root"] == str(root / "laptop")
        mode = (root / "laptop" / "instance.json").stat().st_mode & 0o777
        assert mode == 0o600, oct(mode)
        ok("laptop: instance.json is rewritten as a whole, private (0600)")
        status, again = settings("daemon", daemon=laptop)
        assert entry(again, "agents")["value"][-1]["label"] == "Laptop agent renamed"
        status, other = settings("daemon", daemon=selectel)
        assert [a["id"] for a in entry(other, "agents")["value"]] == ["shared", "selectel-only"] and other["revision"] == second["revision"]
        ok("selectel: not touched by the change on laptop (same revision, same catalog)")

        # --- refusals by the daemon
        status, refused = settings("daemon", dict(key="agents", value=[dict(id="x", label="X", program="x"), dict(id="x", label="Y", program="y")], base=again["revision"]), daemon=laptop)
        assert status == 400 and refused["code"] == "invalid_value", (status, refused)
        status, stale = settings("daemon", dict(key="worktree_root", value=str(root), base=first["revision"]), daemon=laptop)
        assert status == 409 and stale["code"] == "settings_changed" and "current" in stale, (status, stale)
        status, field = settings("daemon", dict(key="env", value=["A=1"], base=again["revision"]), daemon=laptop)
        assert status == 400 and field["code"] == "invalid_value", (status, field)
        assert json.loads((root / "laptop" / "instance.json").read_text()) == saved
        ok("daemon: a wrong catalog, a stale revision and a field that is not a setting are refused; the file is as it was")

        # Editing the public JSON on the selected daemon leaves hidden values and the other daemon alone.
        instance_path = root / "laptop" / "instance.json"
        instance = json.loads(instance_path.read_text())
        instance["integration"] = {"label": "fixture", "api_key": SENTINEL}
        instance["env"] = "LEGACY_TEST=old"
        instance_path.write_text(json.dumps(instance))
        status, raw = settings("daemon", daemon=laptop)
        assert status == 200 and raw["config"]["integration"] == {"label": "fixture"}, raw
        assert raw["config"]["env"] == {"LEGACY_TEST": "old"}
        replacement = dict(raw["config"], integration={"label": "updated"})
        status, replaced = settings("daemon", dict(config=replacement, base=raw["revision"]), daemon=laptop)
        assert status == 200 and replaced["config"] == replacement, (status, replaced)
        assert json.loads(instance_path.read_text())["integration"]["api_key"] == SENTINEL
        assert json.loads(instance_path.read_text())["env"] == {"LEGACY_TEST": "old"}
        status, stale_raw = settings("daemon", dict(config=replacement, base=raw["revision"]), daemon=laptop)
        assert status == 409 and stale_raw["code"] == "settings_changed", (status, stale_raw)
        invalid = dict(replacement)
        invalid.pop("worktree_root")
        status, invalid_raw = settings("daemon", dict(config=invalid, base=replaced["revision"]), daemon=laptop)
        assert status == 400 and invalid_raw["code"] == "invalid_value", (status, invalid_raw)
        status, saved_env = settings("daemon", dict(key="env", value="DEMO_DEFAULT=fixture", base=replaced["revision"]), daemon=laptop)
        assert status == 200 and saved_env["config"]["env"] == {"DEMO_DEFAULT": "fixture"}, status
        assert json.loads(instance_path.read_text())["env"] == {"DEMO_DEFAULT": "fixture"}
        agent_id = next(item for item in saved_env["entries"] if item["key"] == "agents")["value"][0]["id"]
        status, saved_agent = settings("daemon", dict(key="agent_env", value=dict(id=agent_id, text="DEMO_AGENT=fixture\nJWT_SECRET=placeholder\nJWT_EXPIRES_IN=24h"), base=saved_env["revision"]), daemon=laptop)
        assert status == 200, status
        visible_env = json.dumps(saved_agent["config"])
        assert "DEMO_AGENT" in visible_env and "JWT_SECRET" in visible_env and "JWT_EXPIRES_IN" in visible_env
        status, merged_agent = settings("daemon", dict(key="agent_env",
            value=dict(id=agent_id, text="DEMO_EXTRA=fixture", merge=True), base=saved_agent["revision"]), daemon=laptop)
        assert status == 200 and "DEMO_EXTRA" in json.dumps(merged_agent["config"]), status
        assert "DEMO_EXTRA" in instance_path.read_text() and "DEMO_AGENT" in instance_path.read_text()
        status, other = settings("daemon", daemon=selectel)
        assert other["revision"] == second["revision"] and "env" not in other["config"]
        ok("daemon JSON: schema, revision, full replacement, private field preservation and isolation")

        status, managed_doc = settings("daemon", daemon=managed)
        assert status == 200 and not managed_doc["target"]["writable"], (status, managed_doc)
        status, denied = settings("daemon", dict(key="agents", value=[], base=managed_doc["revision"]), daemon=managed)
        assert status in (409, 400), (status, denied)
        ok("the daemon of the hub is read-only here: its agents are the agents of the hub")

        # --- the hub and the project file
        status, hub_doc = settings("hub")
        assert status == 200 and entry(hub_doc, "parent_notifications")["value"] == "auto", hub_doc
        assert entry(hub_doc, "port")["origin"] == "user" and entry(hub_doc, "port")["restart_required"]
        status, hub_new = settings("hub", dict(key="parent_notifications", value="off", base=hub_doc["revision"]))
        assert status == 200 and entry(hub_new, "parent_notifications")["value"] == "off"
        saved_hub = json.loads(hub.config.read_text())
        assert saved_hub["parent_notifications"] == "off" and len(saved_hub["agents"]) == 3
        status, hub_bad = settings("hub", dict(key="port", value=0, base=hub_new["revision"]))
        assert status == 400 and hub_bad["code"] == "invalid_value"
        status, secret = settings("hub", dict(key="database_url", value="x", base=hub_new["revision"]))
        assert status == 403 and secret["code"] == "secret_key", (status, secret)
        status, foreign = call(hub, "settings?scope=hub", dict(key="port", value=1, base="x"), "PUT")
        ok("hub: read, one key written with the rest of the file kept, a wrong value and a secret key refused")
        hidden_hub = dict(saved_hub, pg={"password": SENTINEL}, web_dir="src/web")
        hub.config.write_text(json.dumps(hidden_hub))
        status, public_hub = settings("hub")
        assert status == 200 and "password" not in public_hub["config"].get("pg", {}), public_hub
        updated_hub = dict(public_hub["config"], parent_notifications="stuck")
        status, raw_hub = settings("hub", dict(config=updated_hub, base=public_hub["revision"]))
        assert status == 200 and raw_hub["config"]["web_dir"] == "src/web", (status, raw_hub)
        assert json.loads(hub.config.read_text())["pg"]["password"] == SENTINEL
        status, raw_invalid = settings("hub", dict(config=dict(updated_hub, port=0), base=raw_hub["revision"]))
        assert status == 400 and raw_invalid["code"] == "invalid_value", (status, raw_invalid)
        ok("hub JSON: shared validation, legacy fields and private values survive")

        project = root / "project"
        (project / ".canopus").mkdir(parents=True)
        config_path = project / ".canopus" / "config.json"
        legacy = dict(daemon_sources={"local": str(project), laptop: str(root / "laptop")}, voice=False)
        config_path.write_text(json.dumps(legacy))
        status, made = call(hub, "projects", dict(name="Проект 364", folders=[dict(path=str(project))]))
        assert status == 201, (status, made)
        project_id = made["id"]
        route = f"projects/{project_id}"
        status, change_env = call(hub, route, dict(base_env="", env="DEMO_PROJECT=fixture"), "PUT")
        assert status == 200, (status, change_env)
        status, conflict_env = call(hub, route, dict(base_env="", env="DEMO_PROJECT=wrong"), "PUT")
        assert status == 409, (status, conflict_env)
        assert call(hub, route)[1]["env"] == "DEMO_PROJECT=fixture"
        record = next(row for row in json.loads((root / "hub" / "data" / "projects.json").read_text())["projects"] if row["id"] == project_id)
        assert record["env"] == {"DEMO_PROJECT": "fixture"}
        assert call(hub, route)[1]["name"] == "Проект 364"
        status, project_doc = settings("project", project=project_id)
        assert status == 200 and project_doc["target"]["file"] == str(project / ".canopus" / "config.json"), (status, project_doc)
        assert {item["key"] for item in project_doc["entries"]} == {"default_daemon"}
        assert not project_doc["restart_required"]
        status, project_doc = settings("project", project=project_id)
        assert status == 200 and project_doc["config"] == {}
        status, invalid_raw = settings("project", dict(config=legacy, base=project_doc["revision"]), project=project_id)
        assert status == 400 and invalid_raw["code"] == "invalid_key"
        status, default = settings("project", dict(config=dict(default_daemon=laptop), base=project_doc["revision"]), project=project_id)
        assert status == 200 and default["config"] == {"default_daemon": laptop}
        assert json.loads(config_path.read_text()) == dict(legacy, default_daemon=laptop)
        status, forbidden = settings("project", dict(key="daemon_sources", value={}, base=default["revision"]), project=project_id)
        assert status == 400 and forbidden["code"] == "invalid_key"
        ok("project form and JSON expose only project settings and preserve historical file fields")

        route = f"projects/{project_id}"
        status, original = call(hub, route + "/checkouts")
        assert status == 200 and original["local"] == dict(path=str(project))
        imported = root / "hub" / "data" / "daemon-checkouts" / project_id / "imported.json"
        assert json.loads(imported.read_text())["local"] == str(project)
        assert original[laptop] == dict(path=str(root / "laptop"))
        status, replaced = call(hub, route + "/daemons/local/checkout", dict(path=str(root)), "PUT")
        assert status == 200 and replaced["path"] == str(root)
        assert call(hub, route + "/checkouts")[1]["local"]["path"] == str(root)
        assert call(hub, route + "/checkouts")[1]["local"]["path"] == str(root)
        assert call(hub, route + "/daemons/local/checkout", method="DELETE")[0] == 200
        assert "local" not in call(hub, route + "/checkouts")[1]
        assert json.loads(config_path.read_text()) == dict(legacy, default_daemon=laptop)
        assert project.is_dir()
        config_path.write_text(json.dumps(dict(default_daemon=laptop)))
        assert "local" not in call(hub, route + "/checkouts")[1]
        assert call(hub, route + "/daemons/local/checkout", dict(path=str(project)), "PUT")[0] == 200
        assert call(hub, route + "/checkouts")[1]["local"] == dict(path=str(project))
        ok("local checkout migration, replacement, removal masks the legacy binding and the first-folder fallback, re-add")

        enroll(stack, hub, ingress_port, root / "remote-hub", "hub", [shared])
        subprocess.run(["git", "init", "-q", str(root / "remote-hub")], check=True)
        config_path.write_text(json.dumps(dict(daemon_sources={"hub": str(root / "remote-hub")})))
        status, checked = call(hub, route + "/daemons/hub/git")
        assert status == 404, (status, checked)
        remote_checkout = route + "/daemons/hub/checkout"
        assert call(hub, remote_checkout, dict(path=str(root / "remote-hub")), "PUT")[0] == 200
        assert call(hub, remote_checkout, method="DELETE")[0] == 200
        assert "hub" not in call(hub, route + "/checkouts")[1]
        assert call(hub, route + "/daemons/hub/git")[0] == 404
        ok("remote ID hub can be registered independently after the migration")

        (project / "fixture.txt").write_text("keep")
        status, deleted = call(hub, f"projects/{project_id}", method="DELETE")
        assert status == 200 and deleted["ok"] and (project / "fixture.txt").read_text() == "keep"
        assert call(hub, f"projects/{project_id}")[0] == 404
        ok("project JSON and registration removal preserve the folder and configuration")

        # --- an unavailable daemon is named, the draft is not lost by the page (the contract: a reason, not a silent empty)
        stop_process(selectel_process)

        def offline():
            return any(m.get("id") == selectel and m.get("status") == "offline"
                       for m in json.loads(hub.api("daemons"))["machines"])

        wait_for(offline, 30)
        status, down = call(hub, f"settings?scope=daemon&daemon={selectel}")
        assert status == 503 and down["code"] == "daemon_unavailable" and "daemon_offline" in down["error"], (status, down)
        status, down_write = call(hub, f"settings?scope=daemon&daemon={selectel}", dict(key="agents", value=shared, base=second["revision"]), "PUT")
        assert status == 409 and down_write["code"] == "daemon_unavailable", (status, down_write)
        status, catalog_down = call(hub, "settings/agents")
        row = {a["id"]: {d["id"]: d for d in a["daemons"]} for a in catalog_down["agents"]}
        assert row["shared"][selectel]["reason"] == "daemon_offline"
        status, missing = settings("daemon", daemon="no-such-daemon")
        assert status == 404 and missing["code"] == "unknown_daemon"
        status, regression = call(hub, "settings/agents")
        assert status == 200 and process.poll() is None
        ok("an offline daemon is 503 with its reason on read and 409 on write; the catalog names it; the hub is alive (SIGSEGV regression)")

        # --- the owner and the secrets
        request = Request(f"http://127.0.0.1:{hub.port}/api/settings?scope=hub", headers={"Origin": "http://evil.example"})
        try:
            urlopen(request, timeout=5)
            raise AssertionError("a foreign origin was served")
        except HTTPError as error:
            assert error.code == 403
        request = Request(f"http://127.0.0.1:{hub.port}/api/settings?scope=hub", headers={"Host": "evil.example"})
        try:
            urlopen(request, timeout=5)
            raise AssertionError("a foreign host was served")
        except HTTPError as error:
            assert error.code == 403
        ok("a foreign origin and a foreign host are 403")

        logs = [root / "hub" / "hub.log", root / "laptop" / "daemon.log", root / "selectel" / "daemon.log"]
        leaks = [str(path) for path in logs
                 if path.exists() and SENTINEL in path.read_text(errors="replace")]
        leaks += [text for text in answers if SENTINEL in text]
        assert not leaks, leaks
        ok("the sentinel secret is in no answer and in no log")
        stop_process(process)
        return report


def serve_fixture(binary, root):
    """Leave a fresh hub and daemon running for the browser test or an acceptance session."""
    root.mkdir(mode=0o700)
    home = root / "home"
    home.mkdir()
    subprocess.run(["git", "init", "-q", str(home / "project-checkout")], check=True)
    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
    env.pop("CANOPUS_DAEMON_ID", None)
    fixture = dict(id="fixture", label="Тестовый агент", program="true", probe_args=["--version"])
    ingress = free_port()
    with ExitStack() as stack:
        hub = Hub(binary, root / "hub", "local", env, "", ingress=ingress)
        hub.config.write_text(json.dumps(dict(
            port=hub.port, store="files", voice=False, parent_notifications="auto",
            agents=[fixture, dict(id="hub-only", label="Агент хаба", program="true")])))
        stack.callback(stop_daemon, binary, env, "local")
        process = hub.launch(stack, "hub")
        hub.ready(process, "hub")
        enroll(stack, hub, ingress, root / "worker", "qa-worker", [
            fixture, dict(id="broken", label="Агент без программы", program="missing-settings-fixture")])
        for key, name in (("alpha", "Проект Альфа"), ("beta", "Проект Бета")):
            project = root / key
            (project / ".canopus").mkdir(parents=True)
            status, result = call(hub, "projects", dict(name=name, folders=[dict(path=str(project))]))
            assert status == 201, (status, result)
        (root / "port").write_text(str(hub.port))
        print(f"http://127.0.0.1:{hub.port}/", flush=True)
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        while process.poll() is None:
            time.sleep(1)
        raise RuntimeError(f"fixture hub exited with code {process.returncode}")


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary")
    parser.add_argument("--serve", type=Path, help="start browser fixtures in a new directory")
    args = parser.parse_args()
    binary = str(Path(args.binary).resolve())
    if args.serve:
        serve_fixture(binary, args.serve.resolve())
    else:
        lines = run(binary)
        print(f"PASS: {len(lines)} checks", flush=True)
