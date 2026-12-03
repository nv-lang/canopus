// Probe the panel from a separate process, including when its runtime is stalled.
import { appendFile, open, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [ownerArg, portArg, root, gcLog, stdoutLog] = process.argv.slice(2);
const owner = Number(ownerArg), port = Number(portArg);
if (!Number.isSafeInteger(owner) || owner < 1 || !Number.isInteger(port) || port < 1 || port > 65535 || !root) {
  throw new Error("expected hub PID, loopback port and instance directory");
}
const log = join(root, "state", "hub-health.jsonl");
const origin = `http://127.0.0.1:${port}`;

async function save(row) {
  if ((await stat(log).catch(() => null))?.size >= 8 * 1024 * 1024) {
    await rename(log, `${log}.previous`);
  }
  await appendFile(log, JSON.stringify({ hub_pid: owner, ...row }) + "\n");
}

async function probe(path) {
  const started = Date.now();
  const clock = performance.now();
  try {
    const response = await fetch(origin + path, { redirect: "error", signal: AbortSignal.timeout(3000) });
    const data = await response.arrayBuffer();
    let entries;
    let valid = data.byteLength > 0;
    if (path === "/api/sessions-index" && response.ok) {
      const index = JSON.parse(new TextDecoder().decode(data));
      valid = index.entries === null || Array.isArray(index.entries);
      entries = index.entries?.length ?? 0;
    }
    const type = response.headers.get("content-type") ?? "";
    if (path === "/app.js") valid &&= type.includes("javascript");
    if (path === "/") valid &&= type.includes("text/html");
    return { path, started_ms: started, elapsed_ms: Math.round(performance.now() - clock),
      status: response.status, ok: response.ok && valid, entries };
  } catch (error) {
    return { path, started_ms: started, elapsed_ms: Math.round(performance.now() - clock),
      ok: false, error: error.name };
  }
}

async function journalSizes() {
  const previous = join(root, "data", "sessions");
  const folder = (await stat(previous).catch(() => null))?.isDirectory() ? previous : join(root, "data", "threads");
  const dirs = (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(e => e.isDirectory());
  const sizes = [];
  for (const dir of dirs) {
    const journal = await stat(join(folder, dir.name, "journal")).catch(() => null);
    if (journal?.isFile()) sizes.push(journal.size);
  }
  sizes.sort((a, b) => a - b);
  return { threads: dirs.length, journals: sizes.length, bytes: sizes.reduce((n, size) => n + size, 0),
    p50: sizes[Math.max(0, Math.ceil(sizes.length * 0.50) - 1)] ?? 0,
    p95: sizes[Math.max(0, Math.ceil(sizes.length * 0.95) - 1)] ?? 0,
    largest: sizes.slice(-10),
    gc_log: gcLog ? await stat(gcLog).then(file => ({ bytes: file.size, modified_ms: Math.round(file.mtimeMs) }), () => null) : null };
}

// Logs may be verbose. Sample at most the newest 64 KiB per round and record
// the number of skipped bytes alongside any observed counters.
function tail(path) {
  let offset = 0;
  let fragment = "";
  return async () => {
    if (!path) return { lines: [], skipped: 0 };
    const file = await open(path, "r").catch(() => null);
    if (!file) return { lines: [], skipped: 0 };
    try {
      const { size } = await file.stat();
      const start = Math.max(offset <= size ? offset : 0, size - 65_536);
      const skipped = start > offset ? start - offset : 0;
      if (start !== offset) fragment = "";
      const bytes = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
      offset = start + bytesRead;
      const lines = (fragment + bytes.toString("utf8", 0, bytesRead)).split("\n");
      fragment = lines.pop().slice(-1024);
      return { lines, skipped };
    } finally {
      await file.close();
    }
  };
}

const sampleStdout = tail(stdoutLog);
const sampleGc = tail(gcLog);
async function sampleWarnings() {
  const [http, gc] = await Promise.all([sampleStdout(), sampleGc()]);
  const admissionByListener = { panel: 0, daemon_ingress: 0, unknown: 0 };
  // Polaris emits an initial warning and periodic summaries. Count warning
  // lines here, leaving Polaris' rejection totals in the original log.
  const admission = http.lines.filter(line => line.includes("max_inflight admission limit reached"));
  for (const line of admission) {
    const listener = /http_listener at_ms=\d+ listener=(panel|daemon_ingress) /.exec(line)?.[1] ?? "unknown";
    admissionByListener[listener]++;
  }
  const gww = gc.lines.some(line => line.includes("GC_gww_read_dirty unexpectedly failed"));
  let gcPauses = 0;
  let maxPause = 0;
  for (const line of gc.lines) {
    const match = /World-stopped marking took (\d+) ms (\d+) ns/.exec(line);
    if (match) {
      gcPauses++;
      maxPause = Math.max(maxPause, Number(match[1]) + Number(match[2]) / 1e6);
    }
  }
  if (admission.length || gww || gcPauses || http.skipped || gc.skipped) {
    await save({ kind: "warnings", observed_ms: Date.now(), admission: admission.length, admission_by_listener: admissionByListener,
      gww, gc_pauses: gcPauses,
      gc_max_ms: maxPause, stdout_skipped_bytes: http.skipped, gc_skipped_bytes: gc.skipped });
  }
}

function hubAlive() {
  try {
    process.kill(owner, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

let nextProfile = 0;
while (hubAlive()) {
  const probes = await Promise.all(["/", "/app.js", "/api/sessions-index"].map(probe));
  await save({ kind: "http", recorded_ms: Date.now(), probes });
  await sampleWarnings();
  if (Date.now() >= nextProfile) {
    await save({ kind: "storage", recorded_ms: Date.now(), ...await journalSizes() });
    nextProfile = Date.now() + 300_000;
  }
  await sleep(5000, undefined, { ref: true });
}
