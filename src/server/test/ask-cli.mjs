// Tasks 328, 350 and 356. Exercise the real CLI, daemon and hub with an isolated ACP agent.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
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
const agents = [{
    id: "fixture",
    label: "Test agent",
    program: process.execPath,
    args: [fixture, "--live", "--user-echo", "--ask"],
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
        if (list.daemon_details?.some(row => row.id === id && row.status === "online") && existsSync(entry.record)) return;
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
    if (code !== 0) assert.equal(body.ok, false);
    assert.equal(result.stderr, "");
    return code === 0 ? body : body.error;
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
    await expectCommand(3, ["thread", "ask", "--agent", "fixture", "--prompt", "hello"], /No live local Canopus daemon.*daemon start/);
    assert.ok(Date.now() - firstAttempt < 5000, "a closed loopback port must fail promptly");
    assert.match((await expectCommand(0, ["--help"])).stdout, /thread/);
    assert.match((await expectCommand(0, ["thread", "--help"])).stdout, /tell/);
    assert.match((await expectCommand(0, ["thread", "message", "--help"])).stdout, /send/);
    const catalog = JSON.parse((await expectCommand(0, ["completion", "list"])).stdout);
    assert.equal(catalog.version, 1);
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
    const direct = await fetch(`http://127.0.0.1:${port}/api/cli`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool: "list_sessions", arguments: {} }),
    });
    assert.ok([404, 405].includes(direct.status), `hub serves /api/cli: HTTP ${direct.status}`);
    const first = await startDaemon(port, origin, cert, "first");
    const second = await startDaemon(port, origin, cert, "second");
    const ambiguity = await expectCommand(3, ["thread", "list"], /--via/);
    assert.match(ambiguity.stderr, /first/);
    assert.match(ambiguity.stderr, /second/);
    const beforeUnmanaged = exchanges.length;
    for (const id of ["first", "second"]) {
        await expectCommand(4, ["--via", id, "thread", "list"], /owner CLI requires the hub-managed local daemon/);
    }
    assert.equal(exchanges.length, beforeUnmanaged);
    second.child.kill();
    await second.exit;
    assert.ok(existsSync(second.record), "abrupt stop must exercise a stale record");
    await expectCommand(3, ["--via", "second", "thread", "list"], /second is not running/);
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
    await expectCommand(3, ["--via", "stale", "thread", "list"], /stale is not running/);
    first.child.kill();
    await first.exit;
    await Promise.all(Array.from({ length: 4 }, () => expectCommand(0, ["--via", "local", "thread", "list"])));
    console.log("PASS selector ambiguity, unmanaged owner refusal, stale identity and managed owner routing");

    const missing = await expectCommand(4, ["thread", "tell", "missing-328", "hello"], /not found:.*missing-328/);
    assert.equal(missing.stdout, "");
    await expectCommand(2, ["thread", "spawn", "--daemon", "local", "--agent", "missing-agent"], /unknown model|unknown agent/i);
    const spawned = await jsonCommand(0, "thread", "spawn", "--daemon", "local", "--agent", "fixture", "--title", "CLI probe");
    const thread = spawned.thread_id;
    assert.equal(spawned.turn_id, null);
    assert.match(thread, /^thr_[0-9a-f]+$/);
    const restricted = (await jsonCommand(0, "thread", "spawn", "--daemon", "local", "--agent", "restricted")).thread_id;
    const humanList = await expectCommand(0, ["thread", "list"]);
    assert.match(humanList.stdout, /CLI probe/);
    const rows = await jsonCommand(0, "thread", "list");
    assert.ok(rows.some(row => row.thread_id === thread && row.name === "CLI probe" && !Object.hasOwn(row, "role")));
    assert.ok(rows.every(row => row.agent !== "missing-agent"));
    const localRows = await jsonCommand(0, "thread", "list", "--daemon", "local");
    assert.ok(localRows.some(row => row.thread_id === thread));
    const legacyRows = await jsonCommand(0, "thread", "list", "--machine", "local");
    assert.deepEqual(legacyRows.map(row => row.thread_id).sort(), localRows.map(row => row.thread_id).sort());
    assert.deepEqual(await jsonCommand(0, "thread", "list", "--daemon", "missing-daemon"), []);
    const created = await jsonCommand(0, "thread", "ask", "--daemon", "local", "--agent", "fixture", "--prompt", "mode", "--timeout", "15s");
    assert.match(created.output, /model: fake-model /);
    assert.notEqual(created.thread_id, thread);
    assert.ok((await jsonCommand(0, "thread", "list")).some(row => row.thread_id === created.thread_id));
    async function prompt(target, text, resultCode = 0) {
        const accepted = await jsonCommand(0, "thread", "tell", target, text);
        await jsonCommand(0, "thread", "wait", target, "--turn", accepted.turn_id, "--timeout", "15s");
        return jsonCommand(resultCode, "thread", "output", target, "--turn", accepted.turn_id);
    }
    const echoed = await prompt(thread, "повтор CLI");
    assert.match(echoed.output, /повтор CLI/);
    const refused = await prompt(thread, "refuse", 5);
    assert.equal(refused.code, "turn_failed");
    assert.equal(refused.details.turn_status, "failed");
    console.log("PASS spawn, listing, persisted asks, prompts by thread ID and turn failure");

    const overMcp = await prompt(thread, 'ctl help {"__names":true}');
    const advertised = /ctl help: ([^|]+) \|/u.exec(overMcp.output)?.[1].trim().split(",");
    assert.deepEqual(new Set(advertised), new Set(catalog.commands.flatMap(command => command.tool ? [command.tool] : [])));
    assert.ok(!advertised.includes("role"));
    await expectCommand(2, ["thread", "role"], /unknown command/);
    const profileMcp = await prompt(restricted, 'ctl ask_user_question {"title":"?"}');
    assert.match(profileMcp.output, /ERR/);
    const wrongCaller = await jsonCommand(4, "thread", "inbox", "--from-thread", thread);
    assert.equal(wrongCaller.code, "wrong_caller");
    const invalid = await jsonCommand(2, "thread", "work", "wait", "children", "--seconds", "zero");
    assert.equal(invalid.code, "invalid_arguments");
    assert.match((await prompt(thread, 'ctl wait_event {"seconds":"zero"}')).output, /ERR.*expects integer/);
    const letter = JSON.stringify({ to: restricted, text: "MCP service letter", wake: false });
    assert.match((await prompt(thread, `ctl send_message ${letter}`)).output, /queued/);
    assert.match((await prompt(restricted, 'ctl inbox {}')).output, /MCP service letter/);
    console.log(`PASS registry parity for ${advertised.length} tools, MCP/CLI profile checks, type validation`);

    const task = await expectCommand(0, ["task", "show", "345"], undefined, repo);
    assert.match(task.stdout, /345-daemon-workspaces/);
    const jsonTask = await expectCommand(0, ["--json", "task", "show", "345"], undefined, repo);
    assert.equal(JSON.parse(jsonTask.stdout).task_number, "345");
    const doctor = await expectCommand(0, ["doctor"]);
    const jsonDoctor = await jsonCommand(0, "doctor");
    assert.equal(jsonDoctor.errors, 0);
    assert.match(doctor.stdout, /result: ok/);
    await jsonCommand(0, "config", "set", "voice.language", "ru");
    assert.match((await jsonCommand(0, "config", "get", "voice.language")), /ru/);
    assert.match((await jsonCommand(0, "config", "list")), /voice/);
    if (process.platform === "linux") {
        assert.match(await terminalCommand(dir, "thread", "list"), /CLI probe/);
        const ttyTurn = (await terminalCommand(dir, "thread", "tell", thread, "PTY prompt")).trim();
        assert.match(await terminalCommand(dir, "thread", "wait", thread, "--turn", ttyTurn), /completed/);
        assert.match(await terminalCommand(dir, "thread", "output", thread, "--turn", ttyTurn), /PTY prompt/);
        assert.match(await terminalCommand(repo, "task", "show", "345"), /345-daemon-workspaces/);
        assert.match(await terminalCommand(dir, "doctor"), /result: ok/);
        console.log("PASS list, tell, task show and doctor from a terminal");
    }
    const legacy = join(dir, "legacy");
    await mkdir(legacy);
    await writeFile(join(legacy, "last_dir.txt"), "C:/work");
    const dry = await jsonCommand(0, "config", "migrate", "--from", legacy, "--dry-run");
    assert.match(dry, /last_dir\.txt/);
    assert.ok(existsSync(join(legacy, "last_dir.txt")));
    assert.equal((await jsonCommand(0, "config", "migrate", "--from", legacy)).failed, 0);
    assert.ok(existsSync(join(dir, "state", "last_dir.txt")));
    assert.ok((await jsonCommand(0, "daemon", "list")).daemon_details.some(row => row.id === "local" && row.status === "online"));
    assert.match((await expectCommand(0, ["daemon", "list"])).stdout, /local/);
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

    const burst = await prompt(thread, "burst");
    assert.ok(burst.output.startsWith("b0;") && burst.output.endsWith("b255;"));
    await checkWebFeed(port, thread);
    console.log("PASS exact output and shared web feed");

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
    assert.ok((await jsonCommand(0, "thread", "list")).some(row => row.thread_id === thread));
    await checkWebFeed(port, thread, "browser after restart");
    const restored = readTrace((await readFile(trace, "utf8")).slice(before.length));
    assert.ok(restored.some(row => row.method === "session/prompt" && row.params?.sessionId === "sess_fake_1"));
    assert.ok(!existsSync(current));
    console.log("PASS previous data layout, restored web feed and ACP sessionId after restart");

    await expectCommand(0, ["daemon", "stop", "--id", "local"]);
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
    if (hub?.pid) await run(["daemon", "stop", "--id", "local"]);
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
