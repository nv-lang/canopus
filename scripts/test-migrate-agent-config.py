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
    assert result["agents"]["second"] == {"command": "node", "label": "Fixture", "args": ["", "--acp"], "ask": "off", "preparation": ["adapter"]}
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
    assert json.loads(hub.read_bytes()) == {
        "port": 8100, "default_agent": "second", "agent_preferences": {"second": {"ask": "off"}, "first": {}},
    }
    agents = json.loads(daemon.read_bytes())["agents"]
    assert list(agents) == ["other", "second", "first"]
    assert agents["second"] == {"command": "node", "label": "Second", "args": ["script.js", ""],
                                "env": {"LOG_LEVEL": "fixture"}}
    assert hub.with_name("config.json.before-agent-config").read_bytes() == original
    assert daemon.with_name("instance.json.before-agent-config").read_bytes() == existing
    assert run(hub, "--config", "--move-to-instance", daemon, "--apply").returncode == 0
    hub.write_bytes(original)
    daemon.write_text('{"agents":{"second":{"command":"different"}}}')
    assert run(hub, "--config", "--move-to-instance", daemon, "--apply").returncode != 0
    assert hub.read_bytes() == original
print("Hub catalog transfer passed.")
