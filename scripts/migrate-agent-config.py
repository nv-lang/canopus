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


def convert(config, daemon):
    if not isinstance(config, dict):
        raise ValueError("configuration must be a JSON object")
    if "agents" not in config:
        return None
    agents = config["agents"]
    if isinstance(agents, dict):
        return None
    if not isinstance(agents, list) or (not agents and not daemon):
        raise ValueError("invalid legacy agents list")
    if daemon and len(agents) > 32:
        raise ValueError("daemon accepts at most 32 agents")
    result = {}
    common = {"id", "program", "label", "args"}
    allowed = common | ({"probe_args"} if daemon else {"ask", "preparation"})
    for index, row in enumerate(agents, 1):
        try:
            if not isinstance(row, dict) or set(row) - allowed:
                raise ValueError("unsupported fields or shape")
            agent_id = row.get("id")
            if not text(agent_id) or not agent_id.strip() or agent_id in result:
                raise ValueError("invalid or duplicate ID")
            if daemon and not re.fullmatch(r"[a-z0-9_-]{1,64}", agent_id):
                raise ValueError("invalid daemon agent ID")
            command = row.get("program")
            if not text(command) or not command.strip():
                raise ValueError("program must be a nonempty string")
            label = row.get("label", agent_id)
            if not text(label) or not label.strip() or (daemon and ("label" not in row or len(label.encode()) > 100)):
                raise ValueError("invalid label")
            for key in ("args", "probe_args", "preparation"):
                if key in row and (not isinstance(row[key], list) or not all(map(text, row[key]))):
                    raise ValueError("arguments must be a list of strings")
            if row.get("ask", "native") not in ("native", "mcp", "off"):
                raise ValueError("invalid ask mode")
            if row.get("preparation") and not row["preparation"][0].strip():
                raise ValueError("preparation command must be nonempty")
        except ValueError as exc:
            raise ValueError(f"agent row {index}: {exc}") from None
        result[agent_id] = {"command": command, **{k: v for k, v in row.items() if k not in ("id", "program")}}
    return {**config, "agents": result}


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
        rows = []
        for agent_id, record in entries.items():
            if not isinstance(record, dict) or set(record) & {"id", "program"}:
                raise ValueError("ambiguous keyed agent record")
            row = {**record, "id": agent_id}
            if "command" in row:
                row["program"] = row.pop("command")
            rows.append(row)
    else:
        rows = entries
    if not isinstance(rows, list) or not rows:
        raise ValueError("the old hub must contain a nonempty agent catalog")

    launch_rows, policy_rows, environments = [], [], {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("agent record must be an object")
        launch = {key: value for key, value in row.items() if key not in {"ask", "preparation", "env"}}
        if "label" not in launch and isinstance(launch.get("id"), str):
            launch["label"] = launch["id"]
        launch_rows.append(launch)
        policy_rows.append({key: value for key, value in row.items() if key not in {"probe_args", "env"}})
        if "env" in row:
            environment = row["env"]
            names = set()
            if not isinstance(environment, dict):
                raise ValueError("the agent environment must be an object")
            for key, value in environment.items():
                name = key.upper()
                secret = any(part in name for part in ("TOKEN", "PASSWORD", "SECRET")) or name == "KEY" or name.endswith("_KEY")
                if not key or "=" in key or not text(key) or not text(value) or name in names or secret or name in {
                    "CANOPUS_AGENT_OF_HUB", "CANOPUS_TURN_DEADLINE_SECONDS", "CANOPUS_DAEMON_ID", "CANOPUS_WORKTREE_ROOT", "CANOPUS_THREAD_TOKEN", "CANOPUS_CLI_OWNER",
                }:
                    raise ValueError("invalid or reserved agent environment entry")
                names.add(name)
            if isinstance(row.get("id"), str):
                environments[row["id"]] = environment

    moved = convert({"agents": launch_rows}, daemon=True)["agents"]
    policies = convert({"agents": policy_rows}, daemon=False)["agents"]
    for agent_id, environment in environments.items():
        moved[agent_id]["env"] = environment
    existing = instance.get("agents", {})
    if isinstance(existing, list):
        existing = convert({"agents": existing}, daemon=True)["agents"]
    if not isinstance(existing, dict):
        raise ValueError("the daemon catalog must be an object or an array")
    for agent_id, launch in moved.items():
        if agent_id in existing:
            other = existing[agent_id]
            defaults = {"label": agent_id, "args": [], "probe_args": ["--version"], "env": {}}
            if not isinstance(other, dict) or {**defaults, **other} != {**defaults, **launch}:
                raise ValueError("the daemon already defines a different launcher for a migrated ID")

    preferred = hub.get("default_agent", next(iter(moved)))
    if not text(preferred) or not preferred.strip():
        raise ValueError("default_agent must name an agent")
    next_hub = {key: value for key, value in hub.items() if key != "agents"}
    next_hub["default_agent"] = preferred
    next_hub["agent_preferences"] = {
        agent_id: {key: value for key, value in policy.items() if key in {"ask", "preparation"}}
        for agent_id, policy in policies.items()
    }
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
