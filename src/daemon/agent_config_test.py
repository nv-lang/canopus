"""Exercise both config formats and the agent environment in a private hub and daemon."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from direct_test import open_page
from enroll_test import free_port
from hub_test import wait_for
from managed_test import Hub, registry, stop_daemon, stop_process
from settings_test import call, enroll, entry


def run(binary):
    with tempfile.TemporaryDirectory(prefix="canopus-367-") as directory, ExitStack() as stack:
        root = Path(directory)
        home = root / "home"
        home.mkdir()
        env = dict(PATH=os.environ["PATH"], HOME=str(home), USERPROFILE=str(home),
                   LANG="C.UTF-8", CANOPUS_367_MODE="host")
        ingress = free_port()
        hub = Hub(binary, root / "hub", "test-367-local", env, "", ingress=ingress)
        old = json.loads(hub.config.read_bytes())
        old["agents"] = [
            {"id": agent, "program": sys.executable, "ask": "off"} for agent in ("second", "first")
        ]
        hub.config.write_text(json.dumps(old))
        before = subprocess.check_output([binary, "config", "get", "agents", "--config", hub.config],
                                         env=env, cwd=hub.config.parent)
        assert [row["id"] for row in json.loads(before)] == ["second", "first"]
        with ExitStack() as legacy:
            old_process = hub.launch(legacy, "legacy")
            legacy.callback(stop_daemon, binary, env, hub.id)
            hub.ready(old_process, "legacy")
            status, old_catalog = call(hub, "agents")
            assert status == 200 and [agent["id"] for agent in old_catalog["agents"]] == ["second", "first"]

        migrate = Path(__file__).resolve().parents[2] / "scripts/migrate-agent-config.py"
        built_in = registry(env).parent / "managed-daemons" / hub.id / "instance.json"
        subprocess.run([sys.executable, migrate, "--config", hub.config, "--move-to-instance",
                        built_in, "--apply"], check=True, env=env)
        hub_config = json.loads(hub.config.read_bytes())
        assert "agents" not in hub_config and hub_config["default_agent"] == "second"
        assert hub_config["agent_preferences"]["second"]["ask"] == "off"
        keyed = json.loads(built_in.read_bytes())
        assert list(keyed["agents"]) == ["second", "first"]
        keyed["agents"]["second"]["args"] = [str(Path(__file__).with_name("hub_test.py").resolve()), "--agent"]
        keyed["agents"]["second"]["env"] = {"CANOPUS_367_MODE": "fixture-local-value"}
        built_in.write_text(json.dumps(keyed))
        process = hub.launch(stack, "hub")
        stack.callback(stop_daemon, binary, env, hub.id)
        hub.ready(process, "hub")
        status, settings = call(hub, "settings")
        assert status == 200 and entry(settings, "default_agent")["value"] == "second"
        assert not any(row["key"] == "agents" for row in settings["entries"])
        status, catalog = call(hub, "agents")
        assert status == 200 and catalog["default_agent"] == "second"
        assert [row["id"] for row in catalog["agents"]] == ["second", "first"]
        status, local_settings = call(hub, f"settings?scope=daemon&daemon={hub.id}")
        assert status == 200 and local_settings["target"]["writable"]
        assert local_settings["config"]["agents"]["second"]["env"]["CANOPUS_367_MODE"] == "fixture-local-value"
        assert json.loads(built_in.read_bytes())["agents"] == keyed["agents"]

        instance = root / "remote"
        record = root / "record.py"
        record.write_text(
            "import json, os, pathlib, sys\n"
            "agent, phase, fixture = sys.argv[1:]\n"
            "assert os.environ['CANOPUS_367_MODE'] == agent\n"
            "assert os.getenv('CANOPUS_367_ONLY') == ('visible' if agent == 'second' else None)\n"
            "if phase == 'launch' and os.getenv('DEMO_PROJECT_ONLY') is not None:\n"
            "    assert os.getenv('DEMO_PROJECT_ONLY') == 'project'\n"
            "    assert os.getenv('DEMO_DEFAULT_ONLY') == 'daemon'\n"
            "    assert os.getenv('DEMO_PRECEDENCE') == 'project'\n"
            "    pathlib.Path(f'{agent}-merged').write_text('ok')\n"
            "pathlib.Path(f'{agent}-{phase}').write_text(os.environ['CANOPUS_367_MODE'])\n"
            "if phase == 'launch': os.execv(sys.executable, [sys.executable, fixture, '--agent'])\n"
        )
        fake = Path(__file__).with_name("hub_test.py").resolve()
        definitions = {}
        for agent in ("second", "first"):
            executables = root / f"bin-{agent}"
            executables.mkdir()
            (executables / "fixture-python").symlink_to(sys.executable)
            variables = dict(CANOPUS_367_MODE=agent, PATH=str(executables))
            if agent == "second":
                variables["CANOPUS_367_ONLY"] = "visible"
            definitions[agent] = dict(
                command="fixture-python",
                args=[str(record), agent, "launch", str(fake)],
                probe_args=[str(record), agent, "probe", str(fake)],
                env=variables,
            )
        definitions["extra"] = definitions["first"]
        definitions["unavailable"] = {"command": str(root / "absent-fixture"), "label": "Unavailable"}
        remote_id = "test-367-remote"
        alternate = "test-367-alternate"
        remote = enroll(stack, hub, ingress, instance, remote_id, definitions)
        alternate_definitions = dict(reversed(list(definitions.items())))
        enroll(stack, hub, ingress, root / "alternate", alternate, alternate_definitions)
        def online_catalog(instance_id=remote_id):
            return next((daemon_entry for daemon_entry in json.loads(hub.api("daemons"))["daemon_details"]
                         if daemon_entry["id"] == instance_id and daemon_entry["status"] == "online"), None)

        wait_for(online_catalog, 40)
        assert [agent["id"] for agent in online_catalog()["agents"]] == ["second", "first", "extra", "unavailable"]
        assert all((instance / f"{agent}-probe").is_file() for agent in ("second", "first"))
        events, send = open_page(stack, hub.port)

        def await_event(kind, trace):
            events.until(lambda wire: (message := json.loads(wire)).get("kind") == kind
                         and message.get("trace") == trace, timeout=30)

        trace = "config-367-default"
        send("session_created", trace=trace, name=trace, daemon_id=hub.id)
        created, _ = events.until(lambda wire: (message := json.loads(wire)).get("kind") == "session_created"
                                  and message.get("trace") == trace, timeout=30)
        assert json.loads(created)["input"]["agent"] == "second"
        send("user_message", trace=trace, text="builtin daemon fixture")
        await_event("agent_done", trace)

        projects = {}
        for agent in ("second", "first"):
            checkout = root / f"checkout-{agent}"
            checkout.mkdir()
            subprocess.run(["git", "init", "-q", str(checkout)], check=True)
            subprocess.run(["git", "-C", str(checkout), "-c", "user.name=Fixture",
                            "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Fixture"], check=True)
            status, project = call(hub, "projects", dict(name=f"Environment fixture {agent}", folders=[dict(path=str(checkout))],
                env="DEMO_PROJECT_ONLY=project\nDEMO_PRECEDENCE=project\nCANOPUS_367_MODE=project"), "POST")
            assert status == 201, (status, project)
            project_id = project["id"]
            status, binding = call(hub, f"projects/{project_id}/daemons/{remote_id}/checkout", dict(path=str(checkout)), "PUT")
            assert status == 200, (status, binding)
            projects[agent] = (project_id, checkout)
        env_route = f"settings?scope=daemon&daemon={remote_id}"
        status, current = call(hub, env_route)
        assert status == 200
        status, saved_env = call(hub, env_route, dict(key="env", value="DEMO_DEFAULT_ONLY=daemon\nDEMO_PRECEDENCE=daemon", base=current["revision"]), "PUT")
        assert status == 200 and "DEMO_DEFAULT_ONLY" in saved_env["config"]["env"]
        stop_process(remote)
        remote = subprocess.Popen([binary, "daemon", "start", "--instance", instance], env=env, cwd=instance,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        stack.callback(stop_process, remote)
        wait_for(online_catalog, 40)
        for agent in ("second", "first"):
            trace = f"config-367-{agent}"
            project_id, checkout = projects[agent]
            send("session_created", trace=trace, name=trace, agent=agent, daemon_id=remote_id, project_id=project_id, environment_mode="checkout", workspace_explicit=True, worktree=False)
            await_event("session_created", trace)
            events.until(lambda wire: (message := json.loads(wire)).get("kind") == "session_setup"
                         and message.get("trace") == trace and message.get("input", {}).get("status") == "ready", timeout=30)
            send("user_message", trace=trace, text="environment fixture")
            await_event("agent_done", trace)
            assert (checkout / f"{agent}-launch").read_text() == agent
            assert (checkout / f"{agent}-merged").read_text() == "ok"
        trace = "config-367-daemon-only"
        send("session_created", trace=trace, name=trace, agent="extra", daemon_id=remote_id)
        await_event("session_created", trace)
        send("user_message", trace=trace, text="family present only on the daemon")
        await_event("agent_done", trace)

        route = f"settings?scope=daemon&daemon={remote_id}"
        status, daemon_settings = call(hub, route)
        assert status == 200
        editable = {row["id"]: {key: value for key, value in row.items()
                                if key in {"id", "label", "program", "args", "probe_args"}}
                    for row in entry(daemon_settings, "agents")["value"]}
        order = ["first", "unavailable", "second", "extra"]
        request = dict(key="agents", value=[editable[agent] for agent in order], base=daemon_settings["revision"])
        assert call(hub, route, request, method="PUT")[0] == 200
        assert call(hub, route, request, method="PUT")[0] == 409
        saved = json.loads((instance / "instance.json").read_text())["agents"]
        assert list(saved) == order
        assert saved["second"]["env"] == definitions["second"]["env"]

        stop_process(remote)
        log = stack.enter_context((instance / "restart.log").open("wb"))
        restarted = subprocess.Popen([binary, "daemon", "start", "--instance", instance], env=env, cwd=instance,
                                     stdout=log, stderr=log, stdin=subprocess.DEVNULL)
        stack.callback(stop_process, restarted)
        wait_for(lambda: [agent["id"] for agent in (online_catalog() or {}).get("agents", [])] == order, 40)
        assert [agent["available"] for agent in online_catalog()["agents"]] == [True, False, True, True]
        wait_for(lambda: online_catalog(alternate), 40)
        assert [agent["id"] for agent in online_catalog(alternate)["agents"]] == list(alternate_definitions)
        print("Legacy and keyed startup, migration, probes, remote isolation and order after restart passed.")


if __name__ == "__main__":
    run(Path(sys.argv[1]).resolve())
