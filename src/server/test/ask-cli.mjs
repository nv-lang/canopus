// Tasks 328 and 350. Exercise a built CLI, its hub and an isolated ACP agent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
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
const repo = fileURLToPath(new URL("../../../", import.meta.url));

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
        agents: [{
            id: "fixture",
            label: "Test agent",
            program: process.execPath,
            args: [fixture, "--live", "--user-echo", "--ask", `--stream-marker=${streamMarker}`],
            ask: "mcp",
        }, {
            id: "restricted",
            label: "Native questions",
            program: process.execPath,
            args: [fixture, "--live", "--user-echo", "--ask"],
            ask: "native",
        }],
    }));
}

function run(args, onChunk = () => {}, cwd = dir) {
    const child = spawn(binary, ["--config", config, ...args], {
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
    await expectCommand(3, ["thread", "ask", "--agent", "fixture", "hello"], new RegExp(`127\\.0\\.0\\.1:${port}`));
    assert.ok(Date.now() - firstAttempt < 5000, "a closed loopback port must fail promptly");
    assert.match((await expectCommand(0, ["--help"])).stdout, /thread/);
    assert.match((await expectCommand(0, ["thread", "--help"])).stdout, /tell/);
    assert.match((await expectCommand(0, ["thread", "letter", "--help"])).stdout, /send/);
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

    const sockets = new Set();
    const silent = await listener((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
    });
    try {
        await writeConfig(silent.address().port);
        const started = Date.now();
        await expectCommand(3, ["thread", "ask", "--agent", "fixture", "hello"], /timeout:.*handshake/);
        assert.ok(Date.now() - started < 15000, "the silent listener must hit the handshake deadline");
    } finally {
        for (const socket of sockets) socket.destroy();
        await stopListening(silent);
    }
    console.log("PASS silent WebSocket handshake times out");

    await writeConfig(port);
    logFile = await open(hubLog, "w");
    hub = spawn(binary, ["--config", config, "hub", "start"], {
        cwd: dir,
        stdio: ["ignore", "ignore", logFile.fd],
        detached: process.platform !== "win32",
    });
    hubExit = once(hub, "close").catch(() => {});
    await waitForHub(port, hub);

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
    await jsonCommand(0, "thread", "letter", "send", restricted, "CLI service letter", "--wake=false", "--from-thread", thread);
    assert.match((await jsonCommand(0, "thread", "inbox", "--from-thread", restricted)).text, /CLI service letter/);
    console.log(`PASS registry parity for ${advertised.length} tools, MCP/CLI role and profile checks, type validation`);

    const task = await expectCommand(0, ["task", "show", "345"], undefined, repo);
    assert.match(task.stdout, /345-daemon-workspaces/);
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
    assert.deepEqual((await jsonCommand(0, "daemon", "list")).data.daemons, []);
    assert.match((await expectCommand(0, ["daemon", "list"])).stdout, /No registered daemons/);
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
        if (child.exitCode === null && existsSync(streamMarker)) streamed = true;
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
        cwd: dir,
        stdio: ["ignore", "ignore", logFile.fd],
        detached: process.platform !== "win32",
    });
    hubExit = once(hub, "close").catch(() => {});
    await waitForHub(port, hub);
    assert.ok((await jsonCommand(0, "thread", "list")).data.some(row => row.id === thread));
    await checkWebFeed(port, thread, "browser after restart");
    const restored = readTrace((await readFile(trace, "utf8")).slice(before.length));
    assert.ok(restored.some(row => row.method === "session/prompt" && row.params?.sessionId === "sess_fake_1"));
    assert.ok(!existsSync(current));
    console.log("PASS previous data layout, restored web feed and ACP sessionId after restart");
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
    await logFile?.close();
    await rm(dir, { recursive: true, force: true });
}
