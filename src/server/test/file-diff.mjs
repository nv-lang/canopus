// Task 327. A temporary hub and a real worktree feed the production reducer and view.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { initialModel, reduce } from "../../web/state.js";
import { createView } from "../../web/view.js";
import { createFakeDocument } from "../../web/test/fake-dom.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const suffix = process.platform === "win32" ? ".exe" : "";
const binary = resolve(process.argv[2] ?? "target/canopus.exe");
const fixture = join(root, "src/acp/testdata/fake_agent.mjs");
const dir = await mkdtemp(join(tmpdir(), "canopus-file-diff-test-"));
const repo = join(dir, "project");
const config = join(dir, "server.json");

let front;
let daemon;
let exited;
let page;
let browser;
let log = "";
const events = [];
let serial = 0;
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });

async function waitFor(predicate, label) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        const result = await predicate();
        if (result) return result;
        assert.equal(front.exitCode, null, log);
        await delay(25);
    }
    const recent = events.slice(-8).map(({ kind, trace, step }) => ({ kind, trace, step }));
    assert.fail(`Timed out waiting for ${label}\n${JSON.stringify(recent)}\n${log}`);
}

function send(kind, trace, input) {
    page.send(JSON.stringify({ id: `fixture-${++serial}`, step: 0, time: Date.now(), kind, trace, input }));
}

async function turn(trace, text) {
    const start = events.length;
    send("user_message", trace, { text });
    const done = await waitFor(() => events.slice(start).find((e) => e.trace === trace && e.kind === "agent_done"), text);
    assert.ok(done.input.turn);
    // A history request handled by the hub after this turn is a delivery barrier for live events.
    const barrier = events.length;
    send("session_history_get", trace, {});
    const history = await waitFor(() => events.slice(barrier).find((e) => e.trace === trace && e.kind === "session_history"), "history");
    const fresh = events.slice(start);
    assert.ok(!fresh.some((e) => e.trace === trace && (e.kind === "error" || e.kind === "agent_refused")));
    const diffs = fresh.filter((e) => e.trace === trace && e.kind === "file_diff");
    for (const event of diffs) {
        assert.equal(event.input.turn, done.input.turn);
        assert.ok(Number.isInteger(event.step));
        assert.deepEqual(Object.keys(event.input).sort(), ["added", "path", "removed", "turn"]);
        assert.deepEqual(history.entries.find((entry) => entry.id === event.id), event);
    }
    return diffs.map(({ input: { path, added, removed } }) => [path, added, removed]);
}

try {
    // The standalone server locates web and machine resources beside its binary.
    const install = join(dir, "install");
    const program = join(install, `canopus${suffix}`);
    await mkdir(install);
    await copyFile(binary, program);
    for (const [name, origin] of [["web", "src/web"], ["machines", "machines"]]) {
        await symlink(join(root, origin), join(install, name), "junction");
    }
    await mkdir(repo);
    git("init", "-b", "main");
    await writeFile(join(repo, "one.txt"), "before one\n");
    await writeFile(join(repo, "two.txt"), "before two\n");
    git("add", "--", "one.txt", "two.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "Initial files");

    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address();
    await new Promise((done) => listener.close(done));
    const url = `http://127.0.0.1:${port}`;
    const database = process.env.CANOPUS_REVIEW_DATABASE;
    if (database) await writeFile(join(dir, "secrets.json"), JSON.stringify({ database_url: database }), { mode: 0o600 });
    await writeFile(config, JSON.stringify({
        port, store: database ? "pg" : "files", voice: false,
        agents: [{ id: "opencode", label: "Fixture", program: process.execPath, args: [fixture, "--live", "--file-diff-fixture"] }],
    }));
    front = spawn(program, ["--config", config, "hub", "start"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    exited = once(front, "exit");
    front.stdout.on("data", (chunk) => { log += chunk; });
    front.stderr.on("data", (chunk) => { log += chunk; });
    await waitFor(async () => (await fetch(`${url}/health`, { signal: AbortSignal.timeout(300) }).catch(() => null))?.ok, "health");
    const project = await fetch(`${url}/api/projects`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Fixture", folders: [{ path: repo, branch: "main", worktree: true }] }),
    });
    const body = await project.json();
    assert.equal(project.status, 201, JSON.stringify(body));
    page = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    page.addEventListener("message", ({ data }) => { events.push(...[JSON.parse(data)].flat()); });
    await once(page, "open");
    const trace = "with-tree";
    send("session_created", trace, { name: "Diff test", agent: "opencode", project_id: body.id, folder: repo, source_branch: "refs/heads/main", worktree: true });
    await waitFor(() => events.find((event) => event.trace === trace && event.kind === "session_created"), "tree session");

    const two = await turn(trace, "edit-two");
    assert.deepEqual(two, [["one.txt", 1, 1], ["two.txt", 2, 1]]);
    assert.deepEqual(await turn(trace, "no-edits"), []);
    assert.deepEqual(await turn(trace, "create-file"), [["new file.txt", 2, 0]]);
    assert.deepEqual(await turn(trace, "edit-again"), [["one.txt", 1, 0]]);
    assert.deepEqual(await turn(trace, "no-edits"), []);

    const doc = createFakeDocument();
    const refs = {};
    for (const name of ["app", "side", "main", "rail", "status", "overlay"]) {
        refs[name] = doc.createElement("div");
        doc.body.append(refs[name]);
    }
    doc.defaultView = { fetch: (path, options) => fetch(new URL(path, url), options) };
    const view = createView(doc, refs, {
        agents: [{ id: "opencode" }], now: () => 0, handlers: { queued: () => 0, queuedItems: () => [] },
    });
    const model = events.reduce((state, event) => reduce(state, event), initialModel());
    view.render(model, { selected: trace, projects: [], pins: {}, theme: "system" }, { state: "connected" });
    assert.deepEqual(refs.main.querySelectorAll(".diffs").map((card) => card.querySelector(".card-title").textContent),
        ["Изменено файлов: 2", "Изменено файлов: 1", "Изменено файлов: 1"]);
    const button = refs.main.querySelector(".diff-view-btn");
    assert.equal(button?.textContent, "Показать дифф");
    button.click();
    const patch = await waitFor(() => refs.main.querySelector(".diff-patch"), "diff from the hub");
    assert.ok(patch.querySelector(".diff-line.add"));
    assert.ok(patch.querySelector(".diff-line.del"));
    assert.ok(patch.querySelector(".diff-keep"), "keep action in the normal feed diff");
    assert.ok(patch.querySelector(".diff-reject"), "reject action in the normal feed diff");
    patch.querySelector(".diff-reject").click();
    await waitFor(() => refs.main.querySelector(".diff-undo"), "local undo");
    const localDiff = await fetch(`${url}/api/session-diff/${trace}?path=one.txt`).then((res) => res.json());
    assert.equal(localDiff.patch, "", JSON.stringify(localDiff));
    refs.main.querySelector(".diff-undo").click();
    await waitFor(() => !refs.main.querySelector(".diff-undo") && refs.main.textContent.includes("Отклонение отменено."), "local undo success");
    assert.match(refs.main.querySelector(".diff-patch").textContent, /first change/);

    const projectless = "without-tree";
    send("session_created", projectless, { name: "Projectless", agent: "opencode", worktree: true });
    await waitFor(() => events.find((event) => event.trace === projectless && event.kind === "session_created"), "projectless session");
    assert.deepEqual(await turn(projectless, "create-file"), []);
    console.log("PASS file_diff counters, turn isolation, history and live feed cards");

    const baseText = Array.from({ length: 26 }, (_, i) => `line ${i + 1}\n`).join("");
    const checkout = join(dir, "selectel-checkout");
    git("clone", "--branch", "main", repo, checkout);
    const remoteGit = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
    remoteGit("switch", "-c", "selected");
    await writeFile(join(checkout, "one.txt"), "selected branch\n");
    await writeFile(join(checkout, "review-base.txt"), baseText);
    remoteGit("add", "--", "one.txt", "review-base.txt");
    remoteGit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "Selected branch");
    remoteGit("switch", "main");
    const state = join(dir, "state");
    await mkdir(join(state, "daemon-keys"), { recursive: true });
    const key = join(state, "daemon-keys", "selectel.key");
    await writeFile(key, randomBytes(32).toString("hex"), { mode: 0o600 });
    daemon = spawn(program, ["daemon", "start", "--id", "selectel", "--port", "0", "--key-file", key],
        { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    daemon.stderr.on("data", (chunk) => { log += chunk; });
    const lines = createInterface({ input: daemon.stdout });
    const ready = await Promise.race([once(lines, "line").then(([line]) => line), delay(5000).then(() => "")]);
    lines.close();
    const daemonPort = Number(ready.match(/127\.0\.0\.1:(\d+)$/)?.[1]);
    assert.ok(daemonPort, ready || log);
    await writeFile(join(state, "daemon.json"), JSON.stringify({
        daemons: [{ id: "selectel", host: "127.0.0.1", port: daemonPort }],
    }));
    await mkdir(join(repo, ".canopus"));
    await writeFile(join(repo, ".canopus", "config.json"), JSON.stringify({ daemon_sources: { selectel: checkout } }));
    const catalog = await fetch(`${url}/api/projects/${body.id}/daemons/selectel/git`).then((res) => res.json());
    assert.ok(catalog.sources?.includes("refs/heads/selected"), JSON.stringify(catalog));

    const startRemote = async (trace, environment = {}) => {
        send("session_created", trace, { name: trace, agent: "opencode", project_id: body.id, folder: repo,
            daemon_id: "selectel", environment_mode: "worktree", source_branch: "refs/heads/selected", worktree: true, ...environment });
        return waitFor(() => events.find((event) => event.trace === trace && ["session_workspace_prepared", "error"].includes(event.kind)), trace);
    };
    const remoteTrace = "selectel-tree";
    const created = await startRemote(remoteTrace);
    assert.equal(created.kind, "session_workspace_prepared", JSON.stringify(created));
    const tree = created.input.path;
    assert.ok(tree && tree !== checkout, JSON.stringify(created));
    assert.equal(await readFile(join(tree, "one.txt"), "utf8"), "selected branch\n");
    assert.deepEqual(await turn(remoteTrace, "edit-two"), [["one.txt", 1, 1], ["two.txt", 2, 1]]);
    assert.deepEqual(await turn(remoteTrace, "no-edits"), []);
    const remoteModel = events.reduce((state, event) => reduce(state, event), initialModel());
    view.render(remoteModel, { selected: remoteTrace, projects: [], pins: {}, theme: "system" }, { state: "connected" });
    const remoteButton = refs.main.querySelector(".diff-view-btn");
    assert.ok(remoteButton);
    remoteButton.click();
    const remotePatch = await waitFor(() => refs.main.querySelector(".diff-patch"), "patch from Selectel");
    assert.match(remotePatch.textContent, /-selected branch/);
    // Open the normal workspace diff and exercise the production POST client through the hub and daemon.
    const treeGit = (...args) => execFileSync("git", ["-C", tree, ...args], { encoding: "utf8" });
    const wsButton = doc.body.querySelector(".workspace-diff-btn");
    assert.ok(wsButton);
    wsButton.click();
    const workspacePanel = doc.body.querySelector(".workspace-diff-panel");
    const buttons = (selector) => workspacePanel.querySelectorAll(selector);
    const refresh = async () => {
        workspacePanel.querySelector(".diff-refresh").click();
        await waitFor(() => workspacePanel.querySelector(".diff-refresh") && !workspacePanel.querySelector(".diff-refresh").disabled, "review refresh");
    };
    const getDiff = async (path = "") => fetch(`${url}/api/session-diff/${remoteTrace}?path=${encodeURIComponent(path)}`).then((r) => r.json());
    const submitReview = (action, headers = {}) => fetch(`${url}/api/session-diff/${remoteTrace}/review`, {
        method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(action),
    });
    const postFor = (hunk) => ({ action: "reject", file: hunk.file, token: hunk.token });
    const loose = join(tree, "brand new.txt");
    const looseBytes = "строка\r\nпоследняя";
    await writeFile(loose, looseBytes);
    await waitFor(() => workspacePanel.querySelector(".diff-refresh"), "workspace review");
    await refresh();
    const newDiff = await getDiff("brand new.txt");
    assert.equal(newDiff.hunks.length, 1, JSON.stringify(newDiff));
    assert.equal((await submitReview(postFor(newDiff.hunks[0]), { Origin: "https://example.test" })).status, 403);
    await writeFile(loose, looseBytes + "!");
    assert.equal((await submitReview(postFor(newDiff.hunks[0]))).status, 409);
    assert.equal(await readFile(loose, "utf8"), looseBytes + "!");
    const rejectNew = await submitReview(postFor((await getDiff("brand new.txt")).hunks[0]));
    const rejectNewBody = await rejectNew.json();
    assert.equal(rejectNew.status, 200, JSON.stringify(rejectNewBody));
    await assert.rejects(readFile(loose), { code: "ENOENT" });
    await writeFile(loose, "внешняя запись");
    assert.equal((await submitReview({ action: "undo", token: rejectNewBody.undo })).status, 409);
    assert.equal(await readFile(loose, "utf8"), "внешняя запись");
    await rm(loose);
    assert.equal((await submitReview({ action: "undo", token: rejectNewBody.undo })).status, 200);
    assert.equal(await readFile(loose, "utf8"), looseBytes + "!");

    // The originally selected branch contains a multi-line tracked file added in the fixture below.
    const trackedPath = join(tree, "review-base.txt");
    const firstOnly = baseText.replace("line 2\n", "first kept\n");
    const both = firstOnly.replace("line 24\n", "second rejected\n");
    await writeFile(trackedPath, both);
    treeGit("add", "--", "review-base.txt");
    const index = treeGit("diff", "--cached", "--", "review-base.txt");
    await refresh();
    const listed = await getDiff();
    const single = await getDiff("review-base.txt");
    assert.equal(single.hunks.length, 2, JSON.stringify(single));
    const rowsForFile = listed.hunks.filter((h) => h.file === single.hunks[0].file);
    assert.deepEqual(rowsForFile.map((h) => h.token), single.hunks.map((h) => h.token));
    const hunkButton = (selector, hunk) => buttons(selector)[listed.hunks.indexOf(hunk)];
    hunkButton(".diff-keep", rowsForFile[0]).click();
    assert.equal(hunkButton(".diff-keep", rowsForFile[0]).getAttribute("aria-pressed"), "true");
    await writeFile(trackedPath, both.replace("line 14\n", "outside this hunk\n"));
    hunkButton(".diff-reject", rowsForFile[1]).click();
    await waitFor(() => workspacePanel.querySelector(".diff-review-error"), "stale review error");
    assert.match(workspacePanel.querySelector(".diff-review-error").textContent, /изменился/);
    assert.match(await readFile(trackedPath, "utf8"), /outside this hunk/);
    await writeFile(trackedPath, both.replace("line 14\n", "external neighbouring change\n"));
    await refresh();
    const refreshed = await getDiff();
    const rejectRow = refreshed.hunks.findIndex((h) => h.key === rowsForFile[1].key);
    assert.ok(rejectRow >= 0);
    buttons(".diff-reject")[rejectRow].click();
    await waitFor(() => workspacePanel.querySelector(".diff-undo") && !workspacePanel.querySelector(".diff-undo").disabled, "undo button");
    const afterReject = firstOnly.replace("line 14\n", "external neighbouring change\n");
    assert.equal(await readFile(trackedPath, "utf8"), afterReject);
    const updated = await getDiff("review-base.txt");
    assert.equal(updated.hunks.length, 2);
    assert.doesNotMatch(updated.patch, /second rejected/);
    assert.ok(buttons(".diff-keep").some((button) => button.getAttribute("aria-pressed") === "true"));
    assert.equal(treeGit("diff", "--cached", "--", "review-base.txt"), index);
    workspacePanel.querySelector(".diff-undo").click();
    await waitFor(() => !workspacePanel.querySelector(".diff-undo") && workspacePanel.textContent.includes("Отклонение отменено."), "undo success");
    assert.equal(await readFile(trackedPath, "utf8"), both.replace("line 14\n", "external neighbouring change\n"));

    const rewritten = "целиком новое содержимое без перевода строки";
    await writeFile(trackedPath, rewritten);
    const staleRewrite = await getDiff("review-base.txt");
    assert.equal(staleRewrite.hunks.length, 1, JSON.stringify(staleRewrite));
    await writeFile(trackedPath, rewritten + ".");
    assert.equal((await submitReview(postFor(staleRewrite.hunks[0]))).status, 409);
    assert.equal(await readFile(trackedPath, "utf8"), rewritten + ".");
    await writeFile(trackedPath, rewritten);
    const rewrite = await getDiff("review-base.txt");
    const races = await Promise.all([submitReview(postFor(rewrite.hunks[0])), submitReview(postFor(rewrite.hunks[0]))]);
    assert.deepEqual(races.map((r) => r.status).sort(), [200, 409]);
    const rewrittenUndo = await races.find((r) => r.ok).json();
    assert.equal(await readFile(trackedPath, "utf8"), baseText);
    await writeFile(trackedPath, baseText + "another writer\n");
    assert.equal((await submitReview({ action: "undo", token: rewrittenUndo.undo })).status, 409);
    assert.equal(await readFile(trackedPath, "utf8"), baseText + "another writer\n");
    await writeFile(trackedPath, baseText);
    assert.equal((await submitReview({ action: "undo", token: rewrittenUndo.undo })).status, 200);
    assert.equal(await readFile(trackedPath, "utf8"), rewritten);
    assert.equal(treeGit("diff", "--cached", "--", "review-base.txt"), index);
    console.log("PASS hunk keep/reject, refreshed diff, index isolation, undo and stale conflicts via hub and daemon");

    if (process.env.CANOPUS_REVIEW_PLAYWRIGHT) {
        const { chromium } = await import(pathToFileURL(process.env.CANOPUS_REVIEW_PLAYWRIGHT).href);
        browser = await chromium.launch({ executablePath: process.env.CANOPUS_REVIEW_CHROME, args: ["--no-sandbox"] });
        const tab = await browser.newPage();
        await tab.goto(`${url}/#s=${remoteTrace}`);
        await tab.getByRole("button", { name: "Показать изменения" }).click();
        const panel = tab.locator(".workspace-diff-panel");
        const aggregate = await getDiff();
        const position = aggregate.hunks.findIndex((hunk) => hunk.file === rewrite.hunks[0].file);
        assert.ok(position >= 0);
        await panel.getByRole("button", { name: "Оставить", exact: true }).nth(position).click();
        assert.equal(await panel.getByRole("button", { name: "Оставлено" }).getAttribute("aria-pressed"), "true");
        await panel.getByRole("button", { name: "Отклонить", exact: true }).nth(position).click();
        await panel.getByRole("button", { name: "Отменить отклонение" }).waitFor();
        assert.equal(await readFile(trackedPath, "utf8"), baseText);
        await panel.getByRole("button", { name: "Отменить отклонение" }).click();
        await panel.getByText("Отклонение отменено.", { exact: true }).waitFor();
        assert.equal(await readFile(trackedPath, "utf8"), rewritten);
        console.log("PASS Chromium app, workspace diff, keep, reject and undo");
    }
    assert.equal(remoteGit("status", "--porcelain"), "");
    assert.equal(remoteGit("branch", "--show-current"), "main");
    send("session_delete", remoteTrace, {});
    if (database) {
        const refusal = await waitFor(() => events.find((e) => e.trace === remoteTrace && e.kind === "error"), "PostgreSQL deletion refusal");
        assert.match(JSON.stringify(refusal.input), /a thread cannot be deleted over PostgreSQL/);
        assert.match(await readFile(join(tree, "one.txt"), "utf8"), /first change/);
        console.log("PASS PostgreSQL journal, selected worktree and clean project checkout");
    } else {
        await waitFor(() => events.find((e) => e.trace === remoteTrace && e.kind === "session_deleted"), "delete dirty session");
        assert.match(await readFile(join(tree, "one.txt"), "utf8"), /first change/);

        const cleanTrace = "selectel-clean";
        const clean = await startRemote(cleanTrace);
        assert.equal(clean.kind, "session_workspace_prepared", JSON.stringify(clean));
        const binding = join(repo, ".canopus", "config.json");
        await writeFile(binding, JSON.stringify({ daemon_sources: { selectel: join(dir, "moved-source") } }));
        send("session_delete", cleanTrace, {});
        await waitFor(() => events.find((e) => e.trace === cleanTrace && e.kind === "session_deleted"), "delete clean session");
        await assert.rejects(readFile(join(clean.input.path, "one.txt")), { code: "ENOENT" });
        assert.equal(remoteGit("status", "--porcelain"), "");
        await writeFile(binding, JSON.stringify({ daemon_sources: { selectel: checkout } }));
        const invalid = await startRemote("selectel-invalid-ref", { source_branch: "refs/heads/selected~0" });
        assert.equal(invalid.kind, "error", JSON.stringify(invalid));
        assert.doesNotMatch(remoteGit("worktree", "list", "--porcelain"), /selectel-(clean|invalid-ref)/);
        const wipTrace = "selectel-wip";
        const prepared = await startRemote(wipTrace);
        assert.equal(prepared.kind, "session_workspace_prepared", JSON.stringify(prepared));
        const wipPath = prepared.input.path;
        assert.deepEqual(await turn(wipTrace, "no-edits"), []);
        const wipGit = (...args) => execFileSync("git", ["-C", wipPath, ...args]);
        const lifecycle = async (trace, action, status) => {
            const start = events.length;
            send("session_worktree_lifecycle", trace, { action });
            return waitFor(() => events.slice(start).find((e) => e.trace === trace &&
                (e.kind === "error" || (e.kind === "session_worktree_state" && e.input.status === status))), action);
        };
        const reusedTrace = "selectel-shared";
        const shared = await startRemote(reusedTrace, { environment_mode: "reuse", environment_path: wipPath });
        assert.equal(shared.input.path, wipPath);
        const sharedError = await lifecycle(wipTrace, "close", "closed");
        assert.match(JSON.stringify(sharedError.input), /другой поток/);
        assert.match(JSON.stringify((await lifecycle(reusedTrace, "close", "closed")).input), /не владеет/);
        send("session_delete", reusedTrace, {});
        await waitFor(() => events.find((e) => e.trace === reusedTrace && e.kind === "session_deleted"), "remove reuse session");

        const commonTrace = "selectel-common";
        const common = await startRemote(commonTrace, { environment_mode: "checkout" });
        assert.equal(common.input.path, checkout);
        assert.match(JSON.stringify((await lifecycle(commonTrace, "close", "closed")).input), /не владеет/);

        wipGit("switch", "-c", "wip-topic");
        await writeFile(join(wipPath, "committed.txt"), "local commit\n");
        wipGit("add", "--", "committed.txt");
        wipGit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "WIP branch commit");
        const originalHead = wipGit("rev-parse", "HEAD");
        await writeFile(join(wipPath, "one.txt"), "staged\n");
        wipGit("add", "--", "one.txt");
        await writeFile(join(wipPath, "one.txt"), "unstaged\r\n");
        await rm(join(wipPath, "two.txt"));
        await writeFile(join(wipPath, "staged new.txt"), "new staged\n");
        wipGit("add", "--", "staged new.txt");
        await writeFile(join(wipPath, "intent.txt"), "intent\n");
        wipGit("add", "-N", "--", "intent.txt");
        const binaryContents = Buffer.from([0, 255, 10, 13, 0]);
        await writeFile(join(wipPath, "untracked file.bin"), binaryContents);
        await writeFile(join(checkout, ".git", "info", "exclude"), "ignored.txt\n");
        await writeFile(join(wipPath, "ignored.txt"), "ignored but preserved\n");
        const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"];
        const beforeStatus = wipGit(...statusArgs);
        const beforeStaged = wipGit("diff", "--cached", "--binary");
        const beforeUnstaged = wipGit("diff", "--binary");

        // Block the publication of the ref after the snapshot has been read.
        const ref = `refs/canopus/worktree-wip/${wipTrace}-wip`;
        const refFile = join(checkout, ".git", ref);
        await mkdir(resolve(refFile, ".."), { recursive: true });
        await writeFile(`${refFile}.lock`, "");
        const failed = await lifecycle(wipTrace, "close", "closed");
        assert.match(JSON.stringify(failed.input), /подтвердить ссылку WIP/);
        assert.deepEqual(wipGit(...statusArgs), beforeStatus);
        assert.deepEqual(wipGit("diff", "--cached", "--binary"), beforeStaged);
        assert.deepEqual(wipGit("diff", "--binary"), beforeUnstaged);
        await rm(`${refFile}.lock`);
        const closed = await lifecycle(wipTrace, "close", "closed");
        assert.equal(closed.kind, "session_worktree_state", JSON.stringify(closed));
        assert.equal(remoteGit("rev-parse", ref), closed.input.commit);
        await assert.rejects(readFile(join(wipPath, "one.txt")), { code: "ENOENT" });
        await writeFile(binding, JSON.stringify({ daemon_sources: { selectel: join(dir, "moved-source") } }));

        page.close();
        daemon.kill();
        await once(daemon, "exit");
        front.kill();
        await exited;
        remoteGit("gc", "--prune=now");
        assert.equal(remoteGit("rev-parse", ref), closed.input.commit);
        daemon = spawn(program, ["daemon", "start", "--id", "selectel", "--port", String(daemonPort), "--key-file", key],
            { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        const daemonReady = createInterface({ input: daemon.stdout });
        const restarted = await Promise.race([once(daemonReady, "line").then(([line]) => line), delay(5000).then(() => "")]);
        daemonReady.close();
        assert.ok(restarted.endsWith(`127.0.0.1:${daemonPort}`), restarted || "daemon did not restart");
        front = spawn(program, ["hub", "start", "--config", config], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        exited = once(front, "exit");
        front.stdout.on("data", (chunk) => { log += chunk; });
        front.stderr.on("data", (chunk) => { log += chunk; });
        await waitFor(async () => (await fetch(`${url}/health`, { signal: AbortSignal.timeout(300) }).catch(() => null))?.ok, "restarted hub");
        page = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        page.addEventListener("message", ({ data }) => { events.push(...[JSON.parse(data)].flat()); });
        await once(page, "open");

        const sinceRestart = events.length;
        send("session_history_get", wipTrace, {});
        const history = await waitFor(() => events.slice(sinceRestart).find((e) => e.trace === wipTrace && e.kind === "session_history"), "archived history");
        assert.ok(history.entries.some((e) => e.kind === "session_worktree_state" && e.input.commit === closed.input.commit));
        assert.ok(history.entries.some((e) => e.kind === "user_message" && e.input.text === "no-edits"));
        send("user_message", wipTrace, { text: "should not reach the agent" });
        const blocked = await waitFor(() => events.slice(sinceRestart).find((e) => e.trace === wipTrace && e.kind === "error"), "closed dispatch refusal");
        assert.match(JSON.stringify(blocked.input), /переоткройте рабочее дерево/);

        // The branch being held elsewhere blocks restore and leaves its work intact.
        const busy = join(dir, "occupied-branch");
        remoteGit("worktree", "add", busy, "wip-topic");
        const cannotOpen = await lifecycle(wipTrace, "open", "");
        assert.equal(cannotOpen.kind, "error", JSON.stringify(cannotOpen));
        assert.equal(remoteGit("rev-parse", ref), closed.input.commit);
        assert.equal(await readFile(join(busy, "one.txt"), "utf8"), "selected branch\n");
        remoteGit("worktree", "remove", busy);
        const opened = await lifecycle(wipTrace, "open", "");
        assert.equal(opened.kind, "session_worktree_state", JSON.stringify(opened));
        assert.equal(wipGit("branch", "--show-current").toString().trim(), "wip-topic");
        assert.deepEqual(wipGit("rev-parse", "HEAD"), originalHead);
        assert.deepEqual(wipGit(...statusArgs), beforeStatus);
        assert.deepEqual(wipGit("diff", "--cached", "--binary"), beforeStaged);
        assert.deepEqual(wipGit("diff", "--binary"), beforeUnstaged);
        assert.deepEqual(await readFile(join(wipPath, "untracked file.bin")), binaryContents);
        assert.equal(await readFile(join(wipPath, "one.txt"), "utf8"), "unstaged\r\n");
        assert.equal(await readFile(join(wipPath, "ignored.txt"), "utf8"), "ignored but preserved\n");
        assert.equal(remoteGit("branch", "--show-current"), "main");
        assert.equal(remoteGit("status", "--porcelain"), "");

        assert.deepEqual(await turn(wipTrace, "no-edits"), []);

        await writeFile(binding, JSON.stringify({ daemon_sources: { selectel: checkout } }));
        const detachedTrace = "selectel-detached";
        const detached = await startRemote(detachedTrace);
        const detachedGit = (...args) => execFileSync("git", ["-C", detached.input.path, ...args], { encoding: "utf8" }).trim();
        const detachedHead = detachedGit("rev-parse", "HEAD");
        const detachedClosed = await lifecycle(detachedTrace, "close", "closed");
        assert.equal(detachedClosed.kind, "session_worktree_state", JSON.stringify(detachedClosed));
        const detachedOpened = await lifecycle(detachedTrace, "open", "");
        assert.equal(detachedOpened.kind, "session_worktree_state", JSON.stringify(detachedOpened));
        assert.equal(detachedGit("rev-parse", "HEAD"), detachedHead);
        assert.equal(detachedGit("branch", "--show-current"), "");
        console.log("PASS WIP close/reopen via hub and daemon, exact HEAD and index, failures and retries, GC and restart, shared and unmanaged checkouts");
        console.log("PASS Selectel worktree, selected branch, ACP edits, diff and cleanup");
    }
} finally {
    await browser?.close();
    page?.close();
    if (front && front.exitCode === null) {
        front.kill();
        await Promise.race([exited, delay(3000)]);
        if (front.exitCode === null && front.signalCode === null) {
            front.kill("SIGKILL");
            await exited;
        }
    }
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
        const stopped = once(daemon, "exit");
        daemon.kill();
        await stopped;
    }
    await rm(dir, { recursive: true, force: true });
}
