"""Isolated native plugin registration and execution on a worktree's daemon."""

from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from urllib.request import Request, urlopen

from cli_fixture import fixture_cli, serve_fixture_cli
from direct_test import open_page
from hub_test import wait_for
from managed_test import Hub, enroll_fixture, port, stop_daemon, stop_process


PLUGIN = r'''
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

int main(int argc, char **argv) {
    if (argc != 3 || strcmp(argv[2], "--json")) return 2;
    const char *name = strrchr(argv[0], '/');
    name = name ? name + 1 : argv[0];
    if (!strcmp(argv[1], "describe")) {
        if (!strcmp(name, "collision")) {
            puts("{\"version\":1,\"plugin_id\":\"collision\",\"commands\":[{\"id\":\"same\",\"description\":\"One\"},{\"id\":\"same\",\"description\":\"Two\"}]}");
        } else {
            const char *grant = !strcmp(name, "direct") ? "direct-read" : "read-file";
            printf("{\"version\":1,\"plugin_id\":\"%s\",\"commands\":[", name);
            printf("{\"id\":\"read\",\"description\":\"Read the worktree fixture\",\"grants\":[\"%s\"]},"
                   "{\"id\":\"escape\",\"description\":\"Try a link outside\",\"grants\":[\"%s\"]},"
                   "{\"id\":\"slow\",\"description\":\"Fixture timeout\"},"
                   "{\"id\":\"crash\",\"description\":\"Fixture process failure\"}", grant, grant);
            if (!strcmp(name, "probe") || !strcmp(name, "unapproved")) {
                printf(",{\"id\":\"spawn\",\"description\":\"Create a related flow\",\"thread_actions\":[\"spawn\"],\"arguments\":[{\"name\":\"variant\",\"type\":\"string\"}]},"
                       "{\"id\":\"fork\",\"description\":\"Fork in a new tree\",\"thread_actions\":[\"fork\",\"new-worktree\"]},"
                       "{\"id\":\"denied\",\"description\":\"A command without a creation grant\"},"
                       "{\"id\":\"denied-tree\",\"description\":\"A fork without a new tree grant\",\"thread_actions\":[\"fork\"]},"
                       "{\"id\":\"forged\",\"description\":\"A command with a bogus action identity\",\"thread_actions\":[\"spawn\"]}");
            }
            puts("]}");
        }
        return 0;
    }
    char data[65536];
    if (!fgets(data, sizeof(data), stdin)) return 3;
    if (fopen("/etc/passwd", "r") != NULL || getenv("HOME") || getenv("CANOPUS_THREAD_TOKEN")) return 4;
    if (!strcmp(name, "direct")) {
        FILE *file = fopen("tracked.txt", "r");
        if (!file || fgetc(file) != 'r' || fopen("escape-link", "r")) return 5;
        fclose(file);
        puts("{\"result\":{\"fixture\":\"remote-only\"}}");
        return 0;
    }
    if (strstr(data, "\"command\":\"slow\"")) {
        for (;;) { }
    }
    if (strstr(data, "\"command\":\"crash\"")) return 7;
    if (strstr(data, "\"command\":\"spawn\"") || strstr(data, "\"command\":\"denied\"")) {
        const char *prompt = strstr(data, "\"variant\":\"changed\"") ? "different prompt" : "plugin spawn fixture";
        printf("{\"result\":{\"thread_action\":{\"operation\":\"spawn\",\"request_id\":\"stable-spawn\",\"own_lifecycle\":true,\"prompt\":\"%s\"}}}\n", prompt);
        return 0;
    }
    if (strstr(data, "\"command\":\"fork\"") || strstr(data, "\"command\":\"denied-tree\"")) {
        puts("{\"result\":{\"thread_action\":{\"operation\":\"fork\",\"request_id\":\"stable-fork\",\"environment\":\"new-worktree\",\"prompt\":\"plugin fork fixture\"}}}");
        return 0;
    }
    if (strstr(data, "\"command\":\"forged\"")) {
        puts("{\"result\":{\"thread_action\":{\"operation\":\"spawn\",\"request_id\":\"forged\",\"origin_plugin\":\"unapproved\"}}}");
        return 0;
    }
    if (strstr(data, "\"command\":\"escape\"")) {
        puts("{\"request\":{\"operation\":\"read-file\",\"path\":\"escape-link\"}}");
    } else if (strstr(data, "\"operations\"")) {
        if (!strstr(data, "remote-only")) return 5;
        puts("{\"result\":{\"fixture\":\"remote-only\"}}");
    } else {
        puts("{\"request\":{\"operation\":\"read-file\",\"path\":\"tracked.txt\"}}");
    }
}
'''


def agent(root, binary):
    for line in sys.stdin:
        request = json.loads(line)
        method = request["method"]
        if method == "initialize":
            result = dict(protocolVersion=1, agentInfo={"name": "plugin-agent", "version": "1"},
                          agentCapabilities={"mcpCapabilities": {"http": True}})
        elif method == "session/new":
            cwd = Path(request["params"]["cwd"])
            servers = request["params"]["mcpServers"]
            if servers:
                serve_fixture_cli(binary, root, servers[0]["url"])
                marker = root / f"{cwd.name}.mcp.json"
                with os.fdopen(os.open(marker, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600), "w") as out:
                    json.dump(servers[0], out)
            result = dict(sessionId="plugin-agent")
        elif method == "session/prompt":
            result = dict(stopReason="end_turn")
        else:
            raise AssertionError(method)
        print(json.dumps(dict(jsonrpc="2.0", id=request["id"], result=result)), flush=True)


def grant(root, executables, thread_actions=False, event_adapter=None):
    rows = []
    for executable in executables:
        rows.append(dict(id=executable.name, program=str(executable), sha256=sha256(executable.read_bytes()).hexdigest(),
                         profiles=["all", "asklist"], grants=["direct-read"] if executable.name == "direct" else ["read-file"],
                         timeout_ms=1500))
        if thread_actions and executable.name == "probe":
            rows[-1]["thread_actions"] = ["spawn", "fork", "new-worktree"]
    if event_adapter:
        row = dict(id="thread-events", program=str(event_adapter), sha256=sha256(event_adapter.read_bytes()).hexdigest(),
                   profiles=["all", "asklist"], grants=[], timeout_ms=1500)
        if thread_actions:
            row["thread_actions"] = ["spawn", "fork", "new-worktree"]
        rows.append(row)
    (root / "external-plugins.json").write_text(json.dumps(dict(version=1, plugins=rows)))


def run(binary, event_adapter=None):
    with tempfile.TemporaryDirectory(prefix="canopus-360-") as scratch, ExitStack() as stack:
        root = Path(scratch)
        plugin_source = root / "probe.c"
        plugin_source.write_text(PLUGIN)
        executables = [root / name for name in ("probe", "direct", "collision", "unapproved")]
        for executable in executables:
            subprocess.run(["cc", "-Wall", "-Wextra", "-Werror", str(plugin_source), "-o", str(executable)], check=True)
        home = root / "home"
        home.mkdir()
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
        env.pop("CANOPUS_THREAD_TOKEN", None)
        env.pop("CANOPUS_DAEMON_ID", None)
        instance = "qa360-plugin-" + secrets.token_hex(4)
        remote_id = instance + "-remote"
        ingress = port()
        hub = Hub(binary, root / "hub", instance, env, remote_id, ingress=ingress)
        config = json.loads(hub.config.read_text())
        config["agents"][0]["ask"] = "mcp"
        agent_args = [str(Path(__file__).resolve()), "--agent", str(root), str(binary)]
        config["agents"][0]["args"] = agent_args
        config["agents"].append(dict(id="limited", label="Limited", program=sys.executable, args=agent_args, ask="off"))
        hub.config.write_text(json.dumps(config))
        grant(hub.root, executables[:3], thread_actions=True, event_adapter=event_adapter)
        stack.callback(stop_daemon, binary, env, instance)
        server = hub.launch(stack, "first")
        hub.ready(server, "first")

        def cli(*args, expected=0, json_mode=True):
            words = (*args, "--json") if json_mode else args
            if "--from-thread" in args:
                caller = args[args.index("--from-thread") + 1]
                status, out, err = fixture_cli(root, caller, *words)
            else:
                proc = subprocess.run([binary, "--via", instance, *words], env=env, text=True,
                                      capture_output=True, timeout=30)
                status, out, err = proc.returncode, proc.stdout, proc.stderr
            assert status == expected, (args, status, out, err)
            return json.loads(out) if json_mode else out

        listing = cli("completion", "list")
        paths = {row["path"] for row in listing["commands"]}
        if not {"plugin probe read", "plugin probe slow"} <= paths:
            debug = subprocess.run([binary, "--via", instance, "plugin", "--help", "--json"], env=env,
                                   text=True, capture_output=True, timeout=15)
            raise AssertionError(debug.stdout, debug.stderr, (hub.root / "first.log").read_text())
        assert not any(path.startswith(("plugin unapproved", "plugin collision")) for path in paths)
        assert "Read the worktree fixture" in cli("plugin", "probe", "read", "--help", json_mode=False)
        assert cli("plugin", "probe", "read", expected=4)["ok"] is False

        remote = root / "remote"
        enroll_fixture(stack, hub, ingress, remote, remote_id)
        remote_config_file = remote / "instance.json"
        remote_config = json.loads(remote_config_file.read_text())
        remote_config["agents"] = config["agents"]
        remote_config_file.write_text(json.dumps(remote_config))
        grant(remote, executables[:2], event_adapter=event_adapter)
        log = stack.enter_context((remote / "worker.log").open("wb"))
        worker = subprocess.Popen([binary, "daemon", "start", "--instance", remote], env=env, stdout=log, stderr=log)
        stack.callback(stop_process, worker)
        wait_for(lambda: any(row["id"] == remote_id and row["status"] == "online"
                             for row in json.loads(hub.api("daemons"))["daemon_details"]), 20)

        anonymous = subprocess.run([binary, "--via", remote_id, "thread", "list", "--json"],
                                   env=env, capture_output=True, text=True, timeout=20)
        assert anonymous.returncode == 4, (anonymous.stdout, anonymous.stderr)
        assert json.loads(anonymous.stdout)["error"]["code"] == "credential_required"

        source = root / "source"
        subprocess.run(["git", "init", "-b", "fixture", str(source)], check=True, capture_output=True)
        (source / "tracked.txt").write_text("base file")
        subprocess.run(["git", "-C", str(source), "add", "--", "tracked.txt"], check=True)
        subprocess.run(["git", "-C", str(source), "-c", "user.name=Test", "-c", "user.email=test@example.com",
                        "commit", "-m", "Record fixture"], check=True, capture_output=True)
        project = json.loads(hub.api("projects", dict(name="Test project", folders=[dict(path=str(source))])))["id"]
        request = Request(f"http://127.0.0.1:{hub.port}/api/projects/{project}/daemons/{remote_id}/checkout",
                          data=json.dumps(dict(path=str(source))).encode(),
                          headers={"Content-Type": "application/json"}, method="PUT")
        with urlopen(request, timeout=20) as response:
            assert json.load(response)["path"] == str(source)

        events, send = open_page(stack, hub.port)
        thread = "plugin-fixture"
        send("session_created", trace=thread, name=thread, agent="fixture", daemon_id=remote_id, project_id=project,
             folder=str(source), environment_mode="worktree", worktree=True, source_branch="refs/heads/fixture")
        events.until(lambda line: '"kind":"session_workspace_prepared"' in line and f'"trace":"{thread}"' in line, timeout=30)
        tree = remote / project / thread
        assert tree.is_dir()
        (tree / "tracked.txt").write_text("remote-only")
        (tree / "escape-link").symlink_to(root / "credentials")
        (root / "credentials").write_text("fixture outside tree")

        def invoke(name, expected=0, arguments=()):
            return cli("plugin", "probe", name, "--from-thread", thread, *arguments, expected=expected)

        wait_for(lambda: fixture_cli(root, thread, "thread", "inbox", "--json")[0] == 0, 15)
        assert invoke("read") == {"fixture": "remote-only"}
        assert cli("plugin", "direct", "read", "--from-thread", thread) == {"fixture": "remote-only"}
        assert invoke("escape", 4)["ok"] is False
        assert invoke("crash", 4)["error"]["code"] == "plugin_process_failed"
        assert invoke("slow", 3)["error"]["code"] == "plugin_timeout"

        assert invoke("denied", 4)["error"]["code"] == "plugin_thread_denied"
        assert invoke("denied-tree", 4)["error"]["code"] == "plugin_thread_denied"
        assert invoke("forged", 2)["error"]["code"] == "plugin_thread_invalid"
        forged = subprocess.run([binary, "--via", instance, "plugin", "probe", "read", "--from-thread", thread, "--json"],
                                env=env, text=True, capture_output=True, timeout=30)
        assert forged.returncode == 4 and json.loads(forged.stdout)["error"]["code"] == "wrong_caller"
        missing = subprocess.run([binary, "--via", instance, "plugin", "unapproved", "spawn", "--from-thread", thread, "--json"],
                                 env=env, text=True, capture_output=True, timeout=30)
        assert missing.returncode != 0 and json.loads(missing.stdout)["ok"] is False
        send("user_message", trace=thread, text="Existing worktree context for a plugin fork")
        events.until(lambda line: '"kind":"agent_done"' in line and f'"trace":"{thread}"' in line, timeout=30)

        def creation(kind, request):
            saved = invoke(request)
            assert saved == invoke(request)
            target = saved["thread_id"]
            created, _ = events.until(lambda line: '"kind":"session_created"' in line and f'"trace":"{target}"' in line, timeout=30)
            meta = json.loads(created)["input"]
            assert meta["origin_plugin"] == "probe" and meta["origin_plugin_command"] == request
            if kind == "spawn":
                assert meta["parent"] == thread and meta["lifecycle_owner"] == thread
            else:
                assert meta["source_thread"] == thread and meta["origin_kind"] == "fork"
            prepared, _ = events.until(lambda line: '"kind":"session_workspace_prepared"' in line and f'"trace":"{target}"' in line, timeout=30)
            path = Path(json.loads(prepared)["input"]["path"])
            assert (path == tree if kind == "spawn" else path != tree and path.is_dir()), path
            waited = cli("thread", "wait", target, "--turn", saved["turn_id"], "--timeout", "20s")
            assert waited["turn_status"] == "completed"
            return saved

        endpoints = {}

        def mcp(thread_id, method, params=None):
            if thread_id not in endpoints:
                marker = root / f"{thread_id}.mcp.json"
                wait_for(lambda: marker.exists() and marker.stat().st_size > 0, 15)
                endpoints[thread_id] = json.loads(marker.read_text())
            endpoint = endpoints[thread_id]
            headers = {row["name"]: row["value"] for row in endpoint["headers"]}
            headers["Content-Type"] = "application/json"
            payload = dict(jsonrpc="2.0", id=1, method=method)
            if params is not None:
                payload["params"] = params
            request = Request(endpoint["url"], data=json.dumps(payload).encode(), headers=headers)
            with urlopen(request, timeout=15) as result:
                return json.load(result)["result"]

        assert "plugin_probe_read" in {tool["name"] for tool in mcp(thread, "tools/list")["tools"]}
        tool_result = mcp(thread, "tools/call", dict(name="plugin_probe_read", arguments={}))
        assert not tool_result.get("isError"), tool_result
        assert json.loads(tool_result["content"][0]["text"]) == {"fixture": "remote-only"}

        spawned = creation("spawn", "spawn")
        conflict = invoke("spawn", 2, ("--variant", "changed"))
        assert conflict["error"]["code"] == "request_id_conflict"
        creation("fork", "fork")
        tool_spawn = mcp(thread, "tools/call", dict(name="plugin_probe_spawn", arguments={}))
        assert not tool_spawn.get("isError"), tool_spawn
        assert json.loads(tool_spawn["content"][0]["text"]) == spawned

        limited = "plugin-limited"
        send("session_created", trace=limited, name=limited, agent="limited", daemon_id=remote_id, project_id=project,
             folder=str(source), environment_mode="worktree", worktree=True, source_branch="refs/heads/fixture")
        events.until(lambda line: '"kind":"session_workspace_prepared"' in line and f'"trace":"{limited}"' in line, timeout=30)
        assert all(not tool["name"].startswith("plugin_") for tool in mcp(limited, "tools/list")["tools"])
        wait_for(lambda: fixture_cli(root, limited, "thread", "inbox", "--json")[0] == 0, 15)
        assert cli("plugin", "probe", "read", "--from-thread", limited, expected=4)["ok"] is False
        print("approved plugin, collision, MCP profiles, correct worktree daemon, boundary, crash, timeout and granted thread actions passed")
        if event_adapter:
            from thread_event_adapters_test import probe
            probe(binary, instance, env, root, thread, tree, project, remote_id, events, send, cli, spawned["thread_id"])


if __name__ == "__main__":
    if sys.argv[1] == "--agent":
        agent(Path(sys.argv[2]), Path(sys.argv[3]))
    else:
        adapter = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else None
        run(Path(sys.argv[1]).resolve(), adapter)
