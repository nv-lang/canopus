"""Check lossless migration against temporary configurations."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).with_name("migrate-agent-config.py")


def run(path, option, *flags):
    return subprocess.run([sys.executable, SCRIPT, option, path, *flags],
                          capture_output=True, text=True)


with tempfile.TemporaryDirectory() as root:
    path = Path(root) / "config.json"
    old = {"port": 8100, "agents": [
        {"id": "second", "program": "node", "label": "Fixture", "args": ["", "--acp"], "ask": "off", "preparation": ["adapter"]},
        {"id": "first", "program": "node"},
    ]}
    baseline = json.dumps(old).encode()
    path.write_bytes(baseline)
    assert run(path, "--config").returncode == 0
    assert path.read_bytes() == baseline
    path.with_name("config.json.before-agent-config").write_bytes(baseline)
    assert run(path, "--config", "--apply").returncode == 0
    result = json.loads(path.read_bytes())
    assert list(result["agents"]) == ["second", "first"]
    assert result["agents"]["second"] == {"command": "node", "label": "Fixture", "args": ["", "--acp"]}
    assert result["agents"]["first"] == {"command": "node"}
    assert run(path, "--config", "--apply").returncode == 0
    assert json.loads(path.read_bytes()) == result
    assert result["port"] == 8100
    assert path.with_name("config.json.before-agent-config").read_bytes() == baseline
    assert run(path, "--config", "--apply").returncode == 0

    path = Path(root) / "instance.json"
    path.write_text('{"agents":[{"id":"test","label":"Test","program":"node","probe_args":[]}]}')
    assert run(path, "--instance", "--apply").returncode == 0
    assert json.loads(path.read_bytes())["agents"]["test"]["probe_args"] == []

    for agents in [
        '[{"id":"x","program":"node"},{"id":"x","program":"node"}]',
        '[{"id":"x","program":"node","command":"other"}]',
        '[{"id":"x","id":"y","program":"node"}]',
        '[{"id":"x","program":"node","args":[false]}]',
    ]:
        baseline = ('{"agents":' + agents + '}').encode()
        path.write_bytes(baseline)
        assert run(path, "--config", "--apply").returncode != 0
        assert path.read_bytes() == baseline
print("Agent migration passed.")

with tempfile.TemporaryDirectory() as root:
    # A keyed record of the former shape: program, an object of variables, ask and preparation.
    path = Path(root) / "instance.json"
    path.write_text(json.dumps({"worktree_root": "/work/fixture", "agents": {"app": {
        "program": "node", "label": "App", "args": ["index.js", "--acp"], "probe_args": ["--version"],
        "env": {"LOG_LEVEL": "info", "NOTE": "two words # kept", "EMPTY": ""}}}}))
    assert run(path, "--instance", "--apply").returncode == 0
    migrated = json.loads(path.read_bytes())
    assert migrated["worktree_root"] == "/work/fixture"
    assert migrated["agents"] == {"app": {"command": "node", "label": "App", "args": ["index.js", "--acp"], "probe_args": ["--version"],
                                          "env": 'LOG_LEVEL=info\nNOTE="two words # kept"\nEMPTY='}}
    before = path.read_bytes()
    assert run(path, "--instance", "--apply").returncode == 0 and path.read_bytes() == before
    # The source text of an environment is kept as it is, comments and empty lines included.
    text = '{"agents":{"app":{"command":"node","env":"# note\\n\\nA=1\\nB=x # trailing\\n"}}}'
    path.write_text(text)
    assert run(path, "--instance", "--apply").returncode == 0 and path.read_text() == text
    for agents in [
        {"x": {"command": "node", "program": "other"}},
        {"x": {"command": "node", "env": {"BAD-NAME": "1"}}},
        {"x": {"command": "node", "env": {"A": 1}}},
        {"x": {"args": []}},
        {"x": {"command": "node", "cwd": "relative/path"}},
        {"x": {"command": "node", "other": True}},
    ]:
        path.write_text(json.dumps({"agents": agents}))
        baseline = path.read_bytes()
        assert run(path, "--instance", "--apply").returncode != 0
        assert path.read_bytes() == baseline
    path.write_text('{"agents":{"x":{"command":"node","cwd":"/srv/agent"}}}')
    assert run(path, "--instance", "--apply").returncode == 0
    assert json.loads(path.read_bytes()) == {"agents": {"x": {"command": "node", "cwd": "/srv/agent"}}}
print("Keyed records passed.")

with tempfile.TemporaryDirectory() as root:
    # The hub that kept only the preferences of agents: the IDs stay, the settings of questions are gone.
    path = Path(root) / "config.json"
    original = json.dumps({"port": 8100, "default_agent": "kimi", "agent_preferences": {"codex": {"ask": "mcp"}, "kimi": {}}}).encode()
    path.write_bytes(original)
    assert run(path, "--config", "--apply").returncode == 0
    assert json.loads(path.read_bytes()) == {"port": 8100, "default_agent": "kimi", "agents": {"codex": {}, "kimi": {}}}
    assert path.with_name("config.json.before-agent-config").read_bytes() == original
print("Hub preferences passed.")

with tempfile.TemporaryDirectory() as root:
    hub = Path(root) / "config.json"
    daemon = Path(root) / "instance.json"
    old = {"port": 8100, "agents": {
        "second": {"label": "Second", "command": "node", "args": ["script.js", ""],
                   "ask": "off", "env": {"LOG_LEVEL": "fixture"}},
        "first": {"command": "node"},
    }}
    original = json.dumps(old).encode()
    existing = b'{"worktree_root":"C:/work/fixture","agents":{"other":{"command":"node"}}}'
    hub.write_bytes(original)
    daemon.write_bytes(existing)
    assert run(hub, "--config", "--move-to-instance", daemon).returncode == 0
    assert hub.read_bytes() == original and daemon.read_bytes() == existing
    assert run(hub, "--config", "--move-to-instance", daemon, "--apply").returncode == 0
    assert json.loads(hub.read_bytes()) == {"port": 8100, "default_agent": "second", "agents": {"second": {}, "first": {}}}
    agents = json.loads(daemon.read_bytes())["agents"]
    assert list(agents) == ["other", "second", "first"]
    assert agents["second"] == {"command": "node", "label": "Second", "args": ["script.js", ""], "env": "LOG_LEVEL=fixture"}
    assert agents["first"] == {"command": "node"}
    assert hub.with_name("config.json.before-agent-config").read_bytes() == original
    assert daemon.with_name("instance.json.before-agent-config").read_bytes() == existing
    assert run(hub, "--config", "--move-to-instance", daemon, "--apply").returncode == 0
    hub.write_bytes(original)
    daemon.write_text('{"agents":{"second":{"command":"different"}}}')
    assert run(hub, "--config", "--move-to-instance", daemon, "--apply").returncode != 0
    assert hub.read_bytes() == original
print("Hub catalog transfer passed.")
