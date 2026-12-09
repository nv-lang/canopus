"""Convert one explicitly selected Canopus agent configuration file."""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("JSON contains a duplicate key")
        result[key] = value
    return result


def text(value):
    return isinstance(value, str) and "\0" not in value


KEY = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\Z")
PLAIN = re.compile(r'[^\s"\'\\#]*\Z')
ESCAPES = {"\n": "\\n", "\r": "\\r", "\t": "\\t", '"': '\\"', "\\": "\\\\"}


def env_text(environment):
    """The `.env` text of an older JSON object of variables."""
    if not isinstance(environment, dict):
        raise ValueError("the agent environment must be an object")
    lines = []
    for key, value in environment.items():
        control = [c for c in value if (ord(c) < 32 or ord(c) == 127) and c not in "\n\r\t"] if text(value) else []
        if not isinstance(key, str) or not KEY.fullmatch(key) or not text(value) or control:
            raise ValueError("invalid agent environment entry")
        lines.append(key + "=" + (value if PLAIN.fullmatch(value) else '"' + "".join(ESCAPES.get(c, c) for c in value) + '"'))
    return "\n".join(lines)


def record(agent_id, row, daemon, index):
    """One record of the single format from a row of any earlier shape."""
    if not isinstance(row, dict):
        raise ValueError("agent record must be an object")
    allowed = {"command", "label", "args", "cwd", "env"} | ({"probe_args"} if daemon else set())
    if set(row) - allowed - {"ask", "preparation", "program"}:
        raise ValueError("unsupported fields in the agent record")
    if set(row) & {"ask", "preparation"}:
        row = {key: value for key, value in row.items() if key not in {"ask", "preparation"}}
    if "program" in row:
        if "command" in row:
            raise ValueError("the record names both program and command")
        row = {"command": row.pop("program"), **row}
    if "env" in row and isinstance(row["env"], dict):
        try:
            row = {**row, "env": env_text(row["env"])}
        except ValueError as exc:
            raise ValueError(f"agent {agent_id or index}: {exc}") from None
    if not isinstance(row.get("label", agent_id), str) or not row.get("label", agent_id).strip():
        raise ValueError("invalid label")
    for key in ("args", "probe_args"):
        if key in row and (not isinstance(row[key], list) or not all(map(text, row[key]))):
            raise ValueError("arguments must be a list of strings")
    if "cwd" in row and (not isinstance(row["cwd"], str) or len(row["cwd"]) > 1024 or not re.fullmatch(r"(/.*|[A-Za-z]:/.*)", row["cwd"], re.S)
                         or any(ord(c) < 32 or ord(c) == 127 for c in row["cwd"])):
        raise ValueError("cwd must be an absolute folder path")
    command = row.get("command", "")
    if daemon and (not text(command) or not command.strip()):
        raise ValueError("command must be a nonempty string")
    if not daemon and "probe_args" in row:
        raise ValueError("the hub does not probe agents; probe_args belongs to the daemon record")
    return row


def convert(config, daemon):
    """The single format of `agents`: an object with the IDs as keys, or None when nothing is to change."""
    if not isinstance(config, dict):
        raise ValueError("configuration must be a JSON object")
    agents = config.get("agents")
    if "agent_preferences" in config:
        return convert_preferences(config, agents)
    if agents is None:
        return None
    if isinstance(agents, dict):
        result = {}
        for agent_id, row in agents.items():
            if not text(agent_id) or not agent_id.strip() or agent_id in result:
                raise ValueError("invalid or duplicate ID")
            result[agent_id] = record(agent_id, row, daemon, agent_id)
        if result == agents:
            return None
        return {**config, "agents": result}
    if not isinstance(agents, list) or not agents:
        raise ValueError("invalid legacy agents list")
    if daemon and len(agents) > 32:
        raise ValueError("daemon accepts at most 32 agents")
    result = {}
    for index, row in enumerate(agents, 1):
        if not isinstance(row, dict):
            raise ValueError(f"agent row {index}: agent record must be an object")
        try:
            agent_id = row.get("id")
            if not text(agent_id) or not agent_id.strip() or agent_id in result:
                raise ValueError("invalid or duplicate ID")
            if daemon and not re.fullmatch(r"[a-z0-9_-]{1,64}", agent_id):
                raise ValueError("invalid daemon agent ID")
            result[agent_id] = record(agent_id, {key: value for key, value in row.items() if key != "id"}, daemon, index)
        except ValueError as exc:
            raise ValueError(f"agent row {index}: {exc}") from None
    return {**config, "agents": result}


def convert_preferences(config, agents):
    """The hub kept only `ask` and `preparation` per agent; both are gone, the IDs stay as agents launched by the daemon."""
    if agents is not None:
        raise ValueError("the hub has agents alongside agent_preferences; keep one catalog")
    preferences = config["agent_preferences"]
    if not isinstance(preferences, dict):
        raise ValueError("agent_preferences must be an object")
    result = {}
    for agent_id, preference in preferences.items():
        if not text(agent_id) or not agent_id.strip():
            raise ValueError("invalid agent ID")
        if not isinstance(preference, dict) or set(preference) - {"ask", "preparation"}:
            raise ValueError("unsupported agent preference")
        result[agent_id] = {}
    hub = {key: value for key, value in config.items() if key != "agent_preferences"}
    hub["default_agent"] = config.get("default_agent") or next(iter(result), "opencode")
    hub["agents"] = result
    return hub


def apply(path, raw, result):
    lock = path.with_name(path.name + ".lock")
    with lock.open("xb"):
        pass
    backup = path.with_name(path.name + ".before-agent-config")
    try:
        if path.read_bytes() != raw:
            raise ValueError("configuration changed after reading")
        try:
            descriptor = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            if backup.is_symlink() or backup.read_bytes() != raw:
                raise ValueError("the existing backup does not match the source file") from None
        else:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            try:
                stream.write((json.dumps(result, ensure_ascii=False, indent=2) + "\n").encode())
                stream.flush()
                os.fsync(stream.fileno())
                if path.read_bytes() != raw:
                    raise ValueError("configuration changed after backup")
                stream.close()
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
    finally:
        lock.unlink()
    return backup


def read_object(raw):
    value = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_object)
    if not isinstance(value, dict):
        raise ValueError("configuration must be a JSON object")
    return value


def split_hub_catalog(hub, instance):
    if "agents" not in hub:
        return None
    if "agent_preferences" in hub:
        raise ValueError("the hub already has agent preferences alongside its legacy catalog")
    entries = hub["agents"]
    if isinstance(entries, dict):
        rows = [record(agent_id, entry, False, agent_id) | {"id": agent_id} for agent_id, entry in entries.items()]
    else:
        rows = entries
    if not isinstance(rows, list) or not rows:
        raise ValueError("the old hub must contain a nonempty agent catalog")

    launch_rows, environments, kept = [], {}, {}
    for row in rows:
        if not isinstance(row, dict) or not text(row.get("id")) or not row["id"].strip():
            raise ValueError("agent record must be an object with an ID")
        # An ID without a launcher is already owned by the daemon; a repeated transfer has nothing more to move.
        if "command" not in row and "program" not in row:
            kept[row["id"]] = {}
            continue
        launch = record(row["id"], {key: value for key, value in row.items() if key not in {"env", "id"}}, True, row["id"])
        launch_rows.append({"id": row["id"], **launch})
        if "env" in row:
            if isinstance(row["env"], str):
                environments[row["id"]] = row["env"]
            else:
                environments[row["id"]] = env_text(row["env"])

    if not launch_rows:
        return None
    moved = convert({"agents": launch_rows}, daemon=True)["agents"]
    for agent_id, environment in environments.items():
        moved[agent_id]["env"] = environment
    existing = instance.get("agents", {})
    if isinstance(existing, list):
        existing = convert({"agents": existing}, daemon=True)["agents"]
    if not isinstance(existing, dict):
        raise ValueError("the daemon catalog must be an object or an array")
    for agent_id, launch in moved.items():
        if agent_id in existing:
            other = record(agent_id, existing[agent_id], True, agent_id)
            other = {key: value for key, value in {**{"label": agent_id, "args": []}, **other}.items() if value not in ({}, [])}
            mine = {key: value for key, value in {**{"label": agent_id, "args": []}, **launch}.items() if value not in ({}, [])}
            if other != mine:
                raise ValueError("the daemon already defines a different launcher for a migrated ID")

    preferred = hub.get("default_agent", next(iter(moved)))
    if not text(preferred) or not preferred.strip():
        raise ValueError("default_agent must name an agent")
    # The hub keeps the IDs it may select; the daemon owns the launchers.
    next_hub = {key: value for key, value in hub.items() if key != "agents"}
    next_hub["default_agent"] = preferred
    next_hub["agents"] = {**kept, **{agent_id: {} for agent_id in moved}}
    return next_hub, {**instance, "agents": {**existing, **moved}}, len(moved)


def move_to_instance(hub_path, instance_path, apply_changes):
    if hub_path == instance_path:
        raise ValueError("hub and daemon files must be different")
    before_hub = hub_path.read_bytes()
    before_instance = instance_path.read_bytes()
    result = split_hub_catalog(read_object(before_hub), read_object(before_instance))
    if result is None:
        print("No legacy hub catalog found.")
        return
    hub, instance, count = result
    if apply_changes:
        # Install the launchers before removing them from the hub. If the second
        # write fails, the transaction can be retried against the equivalent catalog.
        if instance != read_object(before_instance):
            apply(instance_path, before_instance, instance)
        apply(hub_path, before_hub, hub)
        print(f"Moved {count} agent launchers and preserved the default. Original files have private backups.")
    else:
        print(f"Would move {count} agent launchers and preserve the default.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--config", type=Path)
    source.add_argument("--instance", type=Path)
    parser.add_argument("--move-to-instance", type=Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    path = (args.config or args.instance).resolve()
    try:
        if args.move_to_instance:
            if not args.config:
                raise ValueError("--move-to-instance requires --config")
            move_to_instance(path, args.move_to_instance.resolve(), args.apply)
            return
        raw = path.read_bytes()
        config = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique_object)
        result = convert(config, args.instance is not None)
        if result is None:
            print("No legacy agent list found.")
        elif args.apply:
            backup = apply(path, raw, result)
            print(f"Converted {len(result['agents'])} agents. Original saved to {backup.name}.")
        else:
            print(f"Would convert {len(result['agents'])} agents in the original order.")
    except (OSError, ValueError) as exc:
        parser.exit(1, f"Agent configuration migration: {exc}\n")


if __name__ == "__main__":
    main()
