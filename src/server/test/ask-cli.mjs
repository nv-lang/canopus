// Tasks 328, 350 and 356. Exercise the real CLI, daemon and hub with an isolated ACP agent.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const binary = resolve(process.argv[2] ?? (process.platform === "win32" ? "target/canopus.exe" : "target/canopus"));
const fixture = fileURLToPath(new URL("../../acp/testdata/fake_agent.mjs", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "canopus-ask-test-"));
const config = join(dir, "config.json");
const hubLog = join(dir, "hub.log");
const streamMarker = join(dir, "agent-streaming");
const streamAck = join(dir, "cli-saw-stream");
const agents = [{
    id: "fixture",
    label: "Test agent",
    program: process.execPath,
    args: [fixture, "--live", "--user-echo", "--ask", `--stream-marker=${streamMarker}`, `--stream-ack=${streamAck}`],
    ask: "mcp",
}, {
    id: "restricted",
    label: "Native questions",
    program: process.execPath,
    args: [fixture, "--live", "--user-echo", "--ask"],
    ask: "native",
}];
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const env = { ...process.env, HOME: dir, USERPROFILE: dir, ProgramData: dir };
const registry = process.platform === "win32"
    ? join(dir, "CanopusDaemon", "daemon-instances")
    : join(dir, ".canopus", "daemon-instances");
const daemons = [];
const exchanges = [];
let proxy;
let relay;

async function freePort() {
    const reserved = await listener();
    const port = reserved.address().port;
    await stopListening(reserved);
    return port;
}

async function startProxy(ingress) {
    const key = join(dir, "server.key");
    const cert = join(dir, "server.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
        "-keyout", key, "-out", cert], { stdio: "ignore" });
    proxy = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
        if (req.url !== "/daemon/v1/exchange") {
            res.writeHead(404).end();
            return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const { id, cli_requests: requests } = JSON.parse(body);
        for (const { input } of requests ?? []) exchanges.push({ id, op: input.op, tool: input.tool, command: input.command });
        const upstream = request({ host: "127.0.0.1", port: ingress, path: req.url, method: req.method, headers: req.headers }, reply => {
            res.writeHead(reply.statusCode, reply.headers);
            reply.pipe(res);
        });
        upstream.on("error", () => res.writeHead(503).end());
        upstream.end(body);
    });
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    return { httpsPort: proxy.address().port, cert };
}

async function waitForDaemon(port, id, entry) {
    for (let attempt = 0; attempt < 200; attempt++) {
        const list = await fetch(`http://127.0.0.1:${port}/api/daemons`).then(res => res.json());
        if (list.machines?.some(row => row.id === id && row.status === "online") && existsSync(entry.record)) return;
        assert.equal(entry.child.exitCode, null, entry.diagnostics());
        await delay(50);
    }
    throw new Error(`Daemon ${id} did not connect: ${entry.diagnostics()}`);
}

async function startDaemon(port, origin, cert, id) {
    const response = await fetch(`http://127.0.0.1:${port}/api/daemons/issue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, hub: origin, platform: "linux", cwd: repo }),
    });
    assert.ok(response.ok, await response.clone().text());
    const command = (await response.json()).install_command;
    const token = /CANOPUS_DAEMON_ENROLL_KEY='([^']+)'/.exec(command)?.[1];
    assert.ok(token);
    const root = join(dir, id);
    const worktrees = join(root, "worktrees");
    const tokenFile = join(root, "enroll.key");
    await mkdir(worktrees, { recursive: true });
    await writeFile(join(root, "instance.json"), JSON.stringify({
        worktree_root: worktrees,
        agents,
    }));
    await writeFile(join(root, "hub-ca.pem"), await readFile(cert));
    await writeFile(tokenFile, token, { mode: 0o600 });
    const enrolled = await run(["daemon", "enroll", "--instance", root, "--hub", origin,
        "--id", id, "--enroll-key-file", tokenFile], undefined, dir, false);
    assert.equal(enrolled.code, 0, enrolled.stderr);
    const child = spawn(binary, ["daemon", "start", "--instance", root], { cwd: dir, env, stdio: ["ignore", "ignore", "pipe"] });
    let diagnostics = "";
    child.stderr.on("data", chunk => { diagnostics += chunk; });
    const entry = { child, exit: once(child, "close"), record: join(registry, `${id}.json`), diagnostics: () => diagnostics };
    daemons.push(entry);
    await waitForDaemon(port, id, entry);
    return entry;
}

async function listener(onConnection) {
    const server = createServer(onConnection);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server;
}

async function stopListening(server) {
    await new Promise((done) => server.close(done));
}

async function writeConfig(port) {
    await writeFile(config, JSON.stringify({
        port,
        store: "files",
        voice: false,
        agents,
    }));
}

function run(args, onChunk = () => {}, cwd = dir, useConfig = true) {
    const child = spawn(binary, [...(useConfig ? ["--config", config] : []), ...args], {
        env,
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 40_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        stdout += chunk;
        onChunk(chunk, child);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    return once(child, "close").then(([code]) => ({ code, stdout, stderr }));
}

async function expectCommand(code, args, diagnosis, cwd) {
    const result = await run(args, undefined, cwd);
    assert.equal(result.code, code, JSON.stringify(result));
    if (diagnosis) assert.match(result.stderr, diagnosis);
    return result;
}

async function jsonCommand(code, ...args) {
    const result = await expectCommand(code, ["--json", ...args]);
    const body = JSON.parse(result.stdout);
    assert.equal(body.version, 1);
    assert.equal(body.ok, code === 0);
    assert.equal(result.stderr, "");
    return code === 0 ? body.result : body.error;
}

// util-linux script allocates a PTY so the human paths also run as terminal commands.
async function terminalCommand(cwd, ...args) {
    const quote = word => "'" + word.replaceAll("'", "'\\''") + "'";
    const command = [binary, "--config", config, ...args].map(quote).join(" ");
    const child = spawn("script", ["--quiet", "--return", "--command", command, "/dev/null"], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 40_000,
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => { output += chunk; });
    const [code] = await once(child, "close");
    assert.equal(code, 0, output);
    return output;
}

async function waitForHub(port, hub) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        assert.equal(hub.exitCode, null, "test hub exited before it became ready");
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
            signal: AbortSignal.timeout(300),
        }).catch(() => null);
        if (response?.ok) {
            await response.text();
            return;
        }
        await delay(50);
    }
    throw new Error("test hub did not become ready");
}

async function checkWebFeed(port, thread, probe = "browser probe") {
    const page = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    let sawCli = false;
    let pageTurn = "";
    let answer = "";
    let timeout;
    try {
        await new Promise((done, fail) => {
            timeout = setTimeout(() => fail(new Error(`Web feed did not settle: ${JSON.stringify({ sawCli, pageTurn, answer })}`)), 10_000);
            page.addEventListener("error", () => fail(new Error("could not open the test web feed")));
            page.addEventListener("message", ({ data }) => {
                try {
                    const message = JSON.parse(data);
                    for (const event of Array.isArray(message) ? message : [message]) {
                        if (event.trace !== thread) continue;
                        const { turn, text } = event.input ?? {};
                        if (event.kind === "user_message" && text === "повтор CLI" && !sawCli) {
                            sawCli = true;
                            page.send(JSON.stringify({ kind: "user_message", trace: thread, input: { text: probe } }));
                        }
                        if (event.kind === "user_message" && text === probe) pageTurn = turn;
                        if (!pageTurn || pageTurn !== turn) continue;
                        if (event.kind === "agent_chunk") answer += text;
                        if (event.kind === "agent_done") {
                            assert.ok(sawCli, "the page did not see the CLI message");
                            assert.ok(answer.includes(probe), answer);
                            done();
                        }
                    }
                } catch (error) {
                    fail(error);
                }
            });
        });
    } finally {
        clearTimeout(timeout);
        page.close();
    }
}

let hub;
let hubExit;
let logFile;
try {
    const reserved = await listener();
    const port = reserved.address().port;
    await stopListening(reserved);
    await writeConfig(port);

    await expectCommand(2, ["thread", "ask", "--unknown", "hello"], /unknown option --unknown/);
    await expectCommand(2, ["thread", "tell", "--session", "old", "hello"], /unknown option --session/);
    await expectCommand(2, ["ask", "hello"], /unknown command ask/);
    await expectCommand(2, ["serve"], /unknown command serve/);
    await expectCommand(2, ["task", "show", "abc"], /expects integer/);
    assert.equal((await jsonCommand(2, "thread", "tell", "abc")).code, "invalid_arguments");
    const firstAttempt = Date.now();
    await expectCommand(3, ["thread", "ask", "--agent", "fixture", "hello"], /No live local Canopus daemon.*daemon start/);
    assert.ok(Date.now() - firstAttempt < 5000, "a closed loopback port must fail promptly");
    assert.match((await expectCommand(0, ["--help"])).stdout, /thread/);
    assert.match((await expectCommand(0, ["thread", "--help"])).stdout, /tell/);
    assert.match((await expectCommand(0, ["thread", "message", "--help"])).stdout, /send/);
    const catalog = JSON.parse((await expectCommand(0, ["completion", "list"])).stdout);
    assert.equal(catalog.version, 1);
    assert.deepEqual(catalog.commands.map(({ path }) => path)
        .filter((path) => path.startsWith("thread message ")).sort(),
    ["thread message reply", "thread message send", "thread message status"]);
    await expectCommand(2, ["thread", "letter", "send"]);
    assert.equal(new Set(catalog.commands.map(({ path }) => path)).size, catalog.commands.length);
    assert.doesNotMatch(JSON.stringify(catalog), /--session/);
    for (const command of catalog.commands) {
        const help = await expectCommand(0, [...command.path.split(" "), "--help"]);
        assert.match(help.stdout, /Usage: canopus/);
        assert.ok(help.stdout.includes(command.summary));
        assert.doesNotMatch(help.stdout, /--session/);
    }
    console.log("PASS help, completion metadata, retired grammar and unavailable hub");

    // A stale row pointing at a silent port fails its identity check promptly.
    const sockets = new Set();
    const silent = await listener(socket => sockets.add(socket));
    await mkdir(registry, { recursive: true });
    const stale = join(registry, "stale.json");
    await writeFile(stale, JSON.stringify({ id: "stale", port: silent.address().port, started_at: 1, generation: "a".repeat(48) }));
    try {
        const started = Date.now();
        await expectCommand(3, ["thread", "list"], /No live local Canopus daemon.*daemon start/);
        assert.ok(Date.now() - started < 5000, "the silent listener must hit the identity deadline");
    } finally {
        for (const socket of sockets) socket.destroy();
        await stopListening(silent);
    }

    const ingress = await freePort();
    const { httpsPort, cert } = await startProxy(ingress);
    let origin = `https://127.0.0.1:${httpsPort}`;
    await writeFile(join(dir, "daemon-ingress.json"), JSON.stringify({ port: ingress, artifacts: dir }));
    if (process.argv.includes("--relay")) {
        const relayPort = await freePort();
        const relayConfig = join(dir, "relay.json");
        const keyFile = join(dir, "relay.key");
        const key = "e".repeat(64);
        origin = `https://localhost:${relayPort}`;
        await writeFile(keyFile, key, { mode: 0o600 });
        await writeFile(relayConfig, JSON.stringify({
            bind: "127.0.0.1", port: relayPort, hubs: [{ id: "test", name: "localhost", key }],
        }));
        await writeFile(join(dir, "daemon-relay.json"), JSON.stringify({
            address: `127.0.0.1:${relayPort}`, origin, id: "test", key_file: keyFile, local: httpsPort,
        }));
        relay = spawn(binary, ["relay", "start", "--config", relayConfig], { env, stdio: ["ignore", "pipe", "inherit"] });
        await once(relay.stdout, "data");
    }
    // Keep the fixture's command words independent of per-project agent instructions.
    await mkdir(join(dir, "modes"));
    await writeFile(join(dir, "modes", "interactive.md"), "# Fixture mode\n");
    await writeConfig(port);
    logFile = await open(hubLog, "w");
    hub = spawn(binary, ["--config", config, "hub", "start"], {
        cwd: repo,
        env,
        stdio: ["ignore", "ignore", logFile.fd],
        detached: process.platform !== "win32",
    });
    hubExit = once(hub, "close").catch(() => {});
    await waitForHub(port, hub);

    await expectCommand(3, ["thread", "list"], /No live local Canopus daemon.*daemon start/);
    const direct = await fetch(`http://127.0.0.1:${port}/api/cli`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "list_sessions", arguments: {} }),
    });
    assert.ok([404, 405].includes(direct.status), `hub serves /api/cli: HTTP ${direct.status}`);
    const first = await startDaemon(port, origin, cert, "first");
    const second = await startDaemon(port, origin, cert, "second");
    const ambiguity = await expectCommand(3, ["thread", "list"], /Select one with --daemon/);
    assert.match(ambiguity.stderr, /first/);
    assert.match(ambiguity.stderr, /second/);
    await expectCommand(0, ["--daemon", "first", "thread", "list"]);
    assert.deepEqual(exchanges.at(-1), { id: "first", op: "tool", tool: "list_sessions", command: undefined });
    await expectCommand(0, ["thread", "list", "--daemon=second"]);
    assert.deepEqual(exchanges.at(-1), { id: "second", op: "tool", tool: "list_sessions", command: undefined });
    second.child.kill();
    await second.exit;
    await expectCommand(0, ["thread", "list"]);
    assert.equal(exchanges.at(-1).id, "first");
    assert.ok(existsSync(second.record), "abrupt stop must exercise a stale record");
    await expectCommand(3, ["--daemon", "second", "thread", "list"], /second is not running/);
    const forged = JSON.parse(await readFile(first.record, "utf8"));
    const beforeBrowser = exchanges.length;
    const rejected = await fetch(`http://127.0.0.1:${forged.port}/api/cli`, {
        method: "POST",
        headers: { "Origin": "https://example.org", "Content-Type": "application/json", "X-Canopus-Daemon-Generation": forged.generation },
        body: JSON.stringify({ op: "tool", tool: "list_sessions", arguments: {} }),
    });
    assert.equal(rejected.status, 403);
    assert.equal(exchanges.length, beforeBrowser);
    await writeFile(stale, JSON.stringify({ ...forged, id: "stale", generation: "a".repeat(48) }));
    await expectCommand(3, ["--daemon", "stale", "thread", "list"], /stale is not running/);
    await expectCommand(0, ["thread", "list"]);
    await Promise.all(Array.from({ length: 4 }, () => expectCommand(0, ["--daemon", "first", "thread", "list"])));
    console.log("PASS live hub without daemon, no hub CLI endpoint, stale/wrong identity, and two-instance selection");

    const missing = await expectCommand(4, ["thread", "tell", "missing-328", "hello"], /not_found:.*missing-328/);
    assert.equal(missing.stdout, "");
    await expectCommand(4, ["thread", "spawn", "--agent", "missing-agent"], /агент|unknown agent/i);
    const spawned = await jsonCommand(0, "thread", "spawn", "--agent", "fixture", "--name", "CLI probe");
    const thread = spawned.data.thread;
    assert.match(thread, /^ask-[0-9a-f]+$/);
    const restricted = (await jsonCommand(0, "thread", "spawn", "--agent", "restricted")).data.thread;
    const humanList = await expectCommand(0, ["thread", "list"]);
    assert.match(humanList.stdout, /CLI probe/);
    const rows = (await jsonCommand(0, "thread", "list")).data;
    assert.ok(rows.some(row => row.id === thread && row.name === "CLI probe" && row.role === "worker"));
    assert.ok(rows.every(row => row.agent !== "missing-agent"));
    const created = await jsonCommand(0, "thread", "ask", "--agent", "fixture", "--model", "fake-model-b", "mode");
    assert.match(created.text, /model: fake-model-b /);
    assert.notEqual(created.data.thread, thread);
    assert.ok((await jsonCommand(0, "thread", "list")).data.some(row => row.id === created.data.thread));
    const resumed = await expectCommand(0, ["thread", "tell", thread, "--model", "fake-model", "mode"]);
    assert.match(resumed.stdout, /model: fake-model /);
    const echoed = await jsonCommand(0, "thread", "tell", thread, "повтор CLI");
    assert.match(echoed.text, /повтор CLI/);
    assert.deepEqual(exchanges.at(-1), { id: "first", op: "thread", tool: undefined, command: "thread tell" });
    const refused = await expectCommand(5, ["thread", "tell", thread, "refuse"], /ModelRefused/);
    assert.equal(refused.stdout, "");
    console.log("PASS spawn, listing, persisted asks, prompts by thread ID and turn failure");

    const role = await jsonCommand(0, "thread", "role", "--from-thread", thread, "--role", "worker");
    const overMcp = await jsonCommand(0, "thread", "tell", thread, 'ctl role {"role":"worker","__names":true}');
    const advertised = /ctl role: ([^|]+) \|/u.exec(overMcp.text)?.[1].trim().split(",");
    assert.deepEqual(new Set(advertised), new Set(catalog.commands.flatMap(command => command.tool ? [command.tool] : [])));
    assert.ok(overMcp.text.includes(role.text));
    const denied = await jsonCommand(4, "thread", "role", "--from-thread", thread, "--role", "executor");
    const deniedMcp = await jsonCommand(0, "thread", "tell", thread, 'ctl role {"role":"executor"}');
    assert.ok(deniedMcp.text.includes(`ERR ${denied.message}`));
    const profileDenied = await jsonCommand(4, "thread", "question", "ask", "--from-thread", restricted, "--title", "?");
    const profileMcp = await jsonCommand(0, "thread", "tell", restricted, 'ctl ask_user_question {"title":"?"}');
    assert.ok(profileMcp.text.includes(`ERR ${profileDenied.message}`));
    const invalid = await jsonCommand(2, "thread", "wait", "--from-thread", thread, "--seconds", "zero");
    assert.equal(invalid.code, "invalid_arguments");
    assert.match((await jsonCommand(0, "thread", "tell", thread, 'ctl wait_event {"seconds":"zero"}')).text, /ERR.*expects integer/);
    await jsonCommand(0, "thread", "message", "send", restricted, "CLI service letter", "--wake=false", "--from-thread", thread);
    assert.match((await jsonCommand(0, "thread", "inbox", "--from-thread", restricted)).text, /CLI service letter/);
    console.log(`PASS registry parity for ${advertised.length} tools, MCP/CLI role and profile checks, type validation`);

    const task = await expectCommand(0, ["task", "show", "345"], undefined, repo);
    assert.match(task.stdout, /345-daemon-workspaces/);
    assert.deepEqual(exchanges.at(-1), { id: "first", op: "tool", tool: "task", command: undefined });
    const machineTask = await expectCommand(0, ["--json", "task", "show", "345"], undefined, repo);
    assert.equal(JSON.parse(machineTask.stdout).result.data.number, "345");
    const doctor = await expectCommand(0, ["doctor"]);
    const machineDoctor = await jsonCommand(0, "doctor");
    assert.equal(machineDoctor.data.errors, 0);
    assert.equal(machineDoctor.text.trim(), doctor.stdout.trim());
    await jsonCommand(0, "config", "set", "voice.language", "ru");
    assert.match((await jsonCommand(0, "config", "get", "voice.language")).text, /ru/);
    assert.match((await jsonCommand(0, "config", "list")).text, /voice/);
    if (process.platform === "linux") {
        assert.match(await terminalCommand(dir, "thread", "list"), /CLI probe/);
        assert.match(await terminalCommand(dir, "thread", "tell", thread, "PTY prompt"), /PTY prompt/);
        assert.match(await terminalCommand(repo, "task", "show", "345"), /345-daemon-workspaces/);
        assert.match(await terminalCommand(dir, "doctor"), /result: ok/);
        console.log("PASS list, tell, task show and doctor from a terminal");
    }
    const legacy = join(dir, "legacy");
    await mkdir(legacy);
    await writeFile(join(legacy, "last_dir.txt"), "C:/work");
    const dry = await jsonCommand(0, "config", "migrate", "--from", legacy, "--dry-run");
    assert.match(dry.text, /last_dir\.txt/);
    assert.ok(existsSync(join(legacy, "last_dir.txt")));
    assert.equal((await jsonCommand(0, "config", "migrate", "--from", legacy)).data.failed, 0);
    assert.ok(existsSync(join(dir, "state", "last_dir.txt")));
    assert.ok((await jsonCommand(0, "daemon", "list")).data.machines.some(row => row.id === "first" && row.status === "online"));
    assert.match((await expectCommand(0, ["daemon", "list"])).stdout, /first/);
    await expectCommand(2, ["daemon", "start", "--port", "65536", "--key-file", "unused"]);
    const key = join(dir, "daemon.key");
    await writeFile(key, "d".repeat(64) + "\n", { mode: 0o600 });
    const daemon = spawn(binary, ["daemon", "start", "--port", "0", "--key-file", key], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    const stopped = once(daemon, "close");
    try {
        const ready = await Promise.race([once(daemon.stdout, "data"), stopped, delay(5000, [])]);
        assert.match(String(ready[0]), /listening on 127\.0\.0\.1:/);
    } finally {
        daemon.kill();
        await stopped;
    }
    console.log("PASS hub and daemon startup, daemon list, task 345, config, migration and doctor");

    let streamed = false;
    const answer = await run(["thread", "tell", thread, "burst"], (_chunk, child) => {
        if (!streamed && child.exitCode === null && existsSync(streamMarker)) {
            streamed = true;
            writeFileSync(streamAck, "first chunk received");
        }
    });
    assert.equal(answer.code, 0, JSON.stringify(answer));
    assert.ok(streamed, "stdout must arrive while the agent is still producing its answer");
    assert.ok(answer.stdout.startsWith("b0;") && answer.stdout.endsWith("b255;"));
    await checkWebFeed(port, thread);
    console.log("PASS streamed stdout and shared web feed");

    // The previous release stored the same journal and ACP trace under data/sessions.
    hub.kill();
    await hubExit;
    const current = join(dir, "data", "threads");
    const previous = join(dir, "data", "sessions");
    await rename(current, previous);
    const trace = join(previous, thread, "acp.jsonl");
    const readTrace = text => text.trim().split("\n").map(line => JSON.parse(JSON.parse(line).line));
    const before = await readFile(trace, "utf8");
    assert.ok(readTrace(before).some(row => row.method === "session/new"));
    assert.ok(readTrace(before).some(row => row.result?.sessionId === "sess_fake_1"));
    hub = spawn(binary, ["hub", "start", "--config", config], {
        cwd: repo,
        env,
        stdio: ["ignore", "ignore", logFile.fd],
        detached: process.platform !== "win32",
    });
    hubExit = once(hub, "close").catch(() => {});
    await waitForHub(port, hub);
    await waitForDaemon(port, "first", first);
    assert.ok((await jsonCommand(0, "thread", "list")).data.some(row => row.id === thread));
    await checkWebFeed(port, thread, "browser after restart");
    const restored = readTrace((await readFile(trace, "utf8")).slice(before.length));
    assert.ok(restored.some(row => row.method === "session/prompt" && row.params?.sessionId === "sess_fake_1"));
    assert.ok(!existsSync(current));
    console.log("PASS previous data layout, restored web feed and ACP sessionId after restart");

    first.child.kill();
    await first.exit;
    assert.ok(existsSync(first.record));
    await waitForHub(port, hub);
    const beforeFailure = exchanges.length;
    await expectCommand(3, ["thread", "list"], /No live local Canopus daemon.*daemon start/);
    assert.equal(exchanges.length, beforeFailure, "a stale registry must not reach the hub");
    console.log("PASS live hub with daemon stopped and stale registry, without hub dispatch");
} catch (error) {
    console.error(await readFile(hubLog, "utf8").catch(() => ""));
    throw error;
} finally {
    if (hub?.pid && hub.exitCode === null) {
        if (process.platform === "win32") hub.kill();
        else {
            try { process.kill(-hub.pid, "SIGTERM"); }
            catch (error) { if (error.code !== "ESRCH") throw error; }
        }
    }
    await hubExit;
    for (const { child, exit } of daemons) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exit;
    }
    if (relay?.exitCode === null) {
        const stopped = once(relay, "close");
        relay.kill();
        await stopped;
    }
    if (proxy) await stopListening(proxy);
    await logFile?.close();
    await rm(dir, { recursive: true, force: true });
}
