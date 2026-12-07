// node src/web/test/thread-search-live.mjs <playwright-core/index.mjs> <Chromium executable> <Canopus binary> [screenshots folder]
// SEARCH_LIVE_STORE=pg with SEARCH_LIVE_PG — адрес базы данных (database_url) runs the hub on the PostgreSQL store (no transcripts on the disk).
//
// The search of the threads (task 376) against a real hub: the binary is started on a fresh profile with a daemon and an echo agent, threads are
// created and written through the page protocol (the hub keeps their real transcripts), then the route and the dialog in Chromium are checked:
// the keyboard, the archive, the sort, the pages and the second feed. The hub is stopped in any case.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const [playwrightPath, chromiumPath, binaryPath, shots = ''] = process.argv.slice(2);
if (!playwrightPath || !chromiumPath || !binaryPath) {
  console.error('usage: thread-search-live.mjs <playwright-core/index.mjs> <Chromium executable> <Canopus binary> [screenshots folder]');
  process.exit(2);
}
const { chromium } = await import(pathToFileURL(path.resolve(playwrightPath)).href);
const binary = path.resolve(binaryPath);
const root = mkdtempSync(path.join(os.tmpdir(), 'canopus-search-live-'));
const folder = name => path.join(root, name);
const daemon = 'fixture-search-daemon';
const env = { ...process.env, HOME: folder('profile'), USERPROFILE: folder('profile'), PYTHONDONTWRITEBYTECODE: '1' };
delete env.CANOPUS_DAEMON_ID;
const children = [];
const json = (name, data) => writeFileSync(folder(name), JSON.stringify(data));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok, detail }); if (!ok) console.error(`FAIL ${name} ${detail}`); };

function start(args, stream, pattern) {
  const child = spawn(binary, args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { log = (log + chunk).slice(-6000); });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child[stream] });
    const timer = setTimeout(() => reject(new Error(log || 'Canopus startup timed out')), 20000);
    child.once('error', reject);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Canopus exited ${code}: ${log}`)); });
    lines.on('line', line => {
      const match = pattern.exec(line);
      if (!match) return;
      clearTimeout(timer);
      lines.close();
      resolve(match);
    });
  });
}

async function waited(condition, timeout = 30000, label = 'state') {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`the fixture did not reach ${label}`);
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

function openPage(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue = [];
  const waiters = [];
  socket.addEventListener('message', event => {
    const lines = JSON.parse(event.data);
    for (const item of Array.isArray(lines) ? lines : [lines]) {
      const waiter = waiters.findIndex(w => w.predicate(item));
      if (waiter >= 0) waiters.splice(waiter, 1)[0].resolve(item);
      else queue.push(item);
    }
  });
  const opened = new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
  return {
    opened,
    send(kind, input) {
      socket.send(JSON.stringify({ id: `search-live-${Math.random().toString(36).slice(2)}`, trace: input.trace, step: 0, kind, input, time: Date.now() }));
    },
    // the turn of the fixture agent is waited longer than the rest: under host load the first start of an agent is slow
    until(predicate, label, timeout = 60000) {
      const at = queue.findIndex(predicate);
      if (at >= 0) return Promise.resolve(queue.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiters.push(waiter);
        setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) { waiters.splice(index, 1); reject(new Error(`no event ${label} in ${timeout} ms`)); }
        }, timeout);
      });
    },
    close() { socket.close(); },
  };
}

// The front answers one request per connection and closes the socket: a reused connection may be reset. A network error is not an answer, so it is asked again.
const get = async (origin, target, headers = {}) => {
  let response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`${origin}${target}`, { headers, keepalive: false });
      // 503 `busy`: the index has no snapshot at this moment (the fiber is replacing it or has not published one yet) - not an answer, asked again
      if (response.status === 503 && attempt < 40) {
        await new Promise(resolve => setTimeout(resolve, 150));
        continue;
      }
      break;
    } catch (error) {
      console.error(`fetch ${target.slice(0, 70)} failed: ${error.cause?.code ?? error.message}`);
      if (attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  if (!body) console.error(`answer without JSON: ${response.status} ${text.slice(0, 160)}`);
  return { status: response.status, body, text };
};

const TOTAL = 26;
const ARCHIVED = 5;
// the thread with the open turn (when it is made) is one more active thread
const ACTIVE = process.env.SEARCH_LIVE_NO_OPEN ? TOTAL - ARCHIVED : TOTAL - ARCHIVED + 1;
let browser;
let page_;
let hubLog = '';
let failed = false;
try {
  mkdirSync(folder('profile'));
  mkdirSync(folder('state/daemon-keys'), { recursive: true });
  writeFileSync(folder(`state/daemon-keys/${daemon}.key`), 'b'.repeat(64), { mode: 0o600 });
  const [, daemonPort] = await start(['daemon', 'start', '--id', daemon, '--port', '0', '--key-file', folder(`state/daemon-keys/${daemon}.key`)],
    'stdout', /listening on 127\.0\.0\.1:(\d+)/);
  const port = await freePort();
  json('state/daemon.json', { daemons: [{ id: daemon, host: '127.0.0.1', port: Number(daemonPort), cwd: root }] });
  const pgStore = process.env.SEARCH_LIVE_STORE === 'pg';
  json('config.json', {
    port, store: pgStore ? 'pg' : 'files', voice: false, parent_notifications: 'off',
    agents: [{ id: 'search-fixture', label: 'Search fixture', program: process.env.PYTHON || 'python3',
      args: [path.join(repo, 'src/web/test/fixtures/search-agent-fixture.py'), '--agent'], ask: 'off' }],
  });
  // SEARCH_LIVE_GDB=1: the hub under the debugger, a backtrace of a crash goes to the log (the checks of the search of a crash itself)
  if (pgStore) {
    // the address of the database is a secret: it lives in secrets.json beside the settings, as the application requires
    json('secrets.json', { database_url: process.env.SEARCH_LIVE_PG });
  }
  const hub = process.env.SEARCH_LIVE_GDB
    ? spawn('gdb', ['--batch', '-ex', 'handle all nostop noprint pass', '-ex', 'handle SIGSEGV SIGBUS SIGABRT SIGFPE stop print nopass', '-ex', 'run', '-ex', 'thread apply all bt 25', '--args', binary, 'hub', 'start', '--config', folder('config.json')],
      { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(binary, ['hub', 'start', '--config', folder('config.json')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(hub);
  if (process.env.CANOPUS_SEARCH_DEBUG) {
    // the whole log of the hub to a file, as it comes
    hub.stderr.pipe(createWriteStream(path.join(os.tmpdir(), 'canopus-search-hub.err'), { flags: 'w' }));
    hub.stdout.pipe(createWriteStream(path.join(os.tmpdir(), 'canopus-search-hub.out'), { flags: 'w' }));
  }
  for (const pipe of [hub.stdout, hub.stderr]) pipe.on('data', chunk => { hubLog = process.env.SEARCH_LIVE_GDB || process.env.CANOPUS_SEARCH_DEBUG ? hubLog + chunk : (hubLog + chunk).slice(-8000); if (process.env.SEARCH_LIVE_GDB) writeFileSync(path.join(os.tmpdir(), 'canopus-search-gdb.log'), hubLog); if (process.env.CANOPUS_SEARCH_DEBUG) writeFileSync(path.join(os.tmpdir(), 'canopus-search-hub.log'), hubLog); });
  await waited(async () => /listening on http/.test(hubLog), process.env.SEARCH_LIVE_GDB ? 180000 : 30000, 'the listening hub');
  const origin = `http://127.0.0.1:${port}`;
  await waited(async () => (await fetch(origin).catch(() => null))?.ok, process.env.SEARCH_LIVE_GDB ? 180000 : 30000, 'the page of the hub');

  // --- the threads: real ones, through the page protocol; the hub keeps their transcripts
  const wire = openPage(port);
  await wire.opened;
  const created = [];
  for (let n = 1; n <= TOTAL; n += 1) {
    const trace = `search-live-${String(n).padStart(2, '0')}`;
    const project = n % 2 ? 'Canopus' : 'Nova';
    wire.send('session_created', { trace, agent: 'search-fixture', daemon_id: daemon, name: `Поток проверки ${n}`, project, workspace_explicit: true });
    await wire.until(item => item.kind === 'session_created' && item.trace === trace, 'session_created');
    // every message ends with one common word: a query by it must find every thread of the index
    const text = `${n % 3 === 0 ? `Ошибкa индекса номер ${n}` : `Распределение задач на неделю ${n}`} маркер${n % 2 ? '' : ' тоже'}`;
    wire.send('user_message', { trace, text });
    await wire.until(item => item.kind === 'agent_done' && item.trace === trace, `agent_done of ${trace}`);
    created.push(trace);
    // a later thread is a newer one: the numbers give the order of the last change
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  // SEARCH_LIVE_NO_OPEN=1 leaves the thread with the open turn out (a probe of the preparation)
  if (!process.env.SEARCH_LIVE_NO_OPEN) {
  // a thread whose turn never ends: its message is searched while the turn runs
  const openTrace = 'search-live-open';
  wire.send('session_created', { trace: openTrace, agent: 'search-fixture', daemon_id: daemon, name: 'Открытый ход', project: 'Canopus', workspace_explicit: true });
  await wire.until(item => item.kind === 'session_created' && item.trace === openTrace, 'session_created');
  wire.send('user_message', { trace: openTrace, text: 'hold-turn иголканайдётся' });
  await wire.until(item => item.kind === 'agent_chunk' && item.trace === openTrace, 'agent_chunk');
  // the lines reach the index through the hub without a request: one ask after a pause, then patiently
  await new Promise(resolve => setTimeout(resolve, 2000));
  const openNeedle = encodeURIComponent('иголканайдётся');
  let openFound = null;
  for (const until = Date.now() + 15000; Date.now() < until && !openFound;) {
    const answer = await get(origin, `/api/thread-search?q=${openNeedle}&scope=active&limit=5`);
    if (answer.body?.items?.length) openFound = answer.body;
    else await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!openFound) {
    const anywhere = await get(origin, `/api/thread-search?q=${openNeedle}&scope=active&limit=50`);
    console.error(`the open turn: totals ${JSON.stringify(anywhere.body?.totals)}, pending ${anywhere.body?.pending}, threads ${anywhere.body?.threads}`);
  }
  check('a message of a thread whose turn is still open is found while the turn runs',
    openFound?.items?.[0]?.id === openTrace && String(openFound.items[0].excerpt?.text).includes('иголканайдётся'),
    openFound ? '' : 'not found in 15 s');
  if (!pgStore) {
    const preview = path.join(folder('data/threads'), openTrace, 'history-preview.json');
    check('... and not from the disk: the hub keeps no transcript of a thread with an open turn', !existsSync(preview), preview);
  }
  }
  for (const trace of created.slice(0, ARCHIVED)) {
    wire.send('session_archive', { trace, archived: true });
    await wire.until(item => item.kind === 'session_archive_state' && item.trace === trace, 'session_archive_state');
  }
  // SEARCH_LIVE_PROBE=stt: a binary without the search (main) is asked the same way through a route that waits for a fiber too (the status of the
  // recognizer): the preparation alone must not bring the process down
  if (process.env.SEARCH_LIVE_PROBE) {
    // SEARCH_LIVE_PROBE_CLOSE=1: the page connection is closed before the asking (what of the two brings the process down)
    if (process.env.SEARCH_LIVE_PROBE_CLOSE) { wire.close(); await new Promise(resolve => setTimeout(resolve, 1000)); }
    let good = 0;
    const codes = {};
    if (process.env.SEARCH_LIVE_PROBE === 'none') {
      // no request at all: the preparation alone must keep the process alive (what of the two brings it down)
      await new Promise(resolve => setTimeout(resolve, 20000));
      const alive = (await fetch(`${origin}/health`).catch(() => ({ ok: false }))).ok;
      console.log(`probe: the hub is ${alive ? 'alive' : 'gone'} 20 s after the preparation, with no request made`);
      process.exitCode = alive ? 0 : 1;
      throw new Error('__done__');
    }
    for (let n = 0; n < 600; n += 1) {
      const response = await fetch(`${origin}${process.env.SEARCH_LIVE_PROBE === 'index' ? '/api/sessions-index' : '/api/stt/status'}`, { keepalive: false }).catch(error => ({ ok: false, status: error.cause?.code ?? 'error' }));
      codes[response.status] = (codes[response.status] ?? 0) + 1;
      if (response.ok) good += 1;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const hubProcess = children[1];
    const listed = await get(origin, '/api/sessions-index');
    const archivedIds = (listed.body?.entries ?? []).filter(entry => entry?.input?.archived === true).map(entry => entry.trace).sort();
    console.log(`probe archive: ${archivedIds.length} archived: ${archivedIds.join(',')}`);
    console.log(`probe: ${good} of 600 answers of /api/stt/status; statuses ${JSON.stringify(codes)}; hub exit ${hubProcess.exitCode} signal ${hubProcess.signalCode}`);
    process.exitCode = good === 600 ? 0 : 1;
    await browser?.close().catch(() => {});
    throw new Error('__done__');
  }
  // the instance root is the folder of the config file: the threads are under its data
  const threadsDir = folder('data/threads');
  const legacyDir = folder('data/sessions');
  const dataDir = existsSync(threadsDir) ? threadsDir : legacyDir;
  // the hub writes the transcripts in idle passes: wait for every one
  // every thread is searchable by its message before the checks: in files the hub copies a transcript in its idle passes (a few threads per pass), in
  // PostgreSQL the lines come to the search from the memory of the hub
  if (!pgStore && !process.env.SEARCH_LIVE_EAGER) {
    {
    // what the hub itself says of the archive (the list of the threads): the checks below read the same through the search
    const listed = await get(origin, '/api/sessions-index');
    const archivedIds = (listed.body?.entries ?? []).filter(entry => entry?.input?.archived === true).map(entry => entry.trace).sort();
    const late = archivedIds.filter(id => !created.slice(0, ARCHIVED).includes(id));
    check('the hub lists the archived threads', archivedIds.length === ARCHIVED && late.length === 0, `${archivedIds.length} archived: ${archivedIds.join(',').slice(0, 120)}`);
    const counts = {};
    for (const entry of listed.body?.entries ?? []) counts[entry.trace] = (counts[entry.trace] ?? 0) + 1;
    const twice = Object.entries(counts).filter(([, number]) => number > 1).map(([id, number]) => `${id}x${number}`);
    const open05 = (listed.body?.entries ?? []).filter(entry => entry.trace === created[4]).map(entry => `archived=${entry.input?.archived} status=${entry.input?.list_status}`);
    check('the hub lists every thread once', twice.length === 0, `${(listed.body?.entries ?? []).length} entries; twice: ${twice.join(',').slice(0, 120)}; ${created[4]}: ${open05.join(' / ')}`);
  }
  // the page connection is closed before the HTTP checks: requests of the route next to an open page connection
  // brought the process of the hub down in these runs (the same on main without the search, see SEARCH_LIVE_PROBE)
  wire.close();
  await new Promise(resolve => setTimeout(resolve, 300));
  // in files the hub first copies the transcripts (idle passes): the search is not asked until they are written
    await waited(() => created.every(trace => existsSync(path.join(dataDir, trace, 'history-preview.json'))), 180000, 'the transcripts');
  }
  // the hub copies a transcript to the disk in both stores once the turn is closed; a thread with an open turn has no copy - the feed of the hub covers it
  const messageNeedle = encodeURIComponent('маркер');
  await waited(async () => {
    const answer = await get(origin, `/api/thread-search?q=${messageNeedle}&scope=active&limit=50`);
    return answer.body?.totals?.active >= ACTIVE - 1 && answer.body?.pending === 0;
  }, 180000, 'the transcripts in the index');
  if (!pgStore) {
    await waited(() => created.every(trace => existsSync(path.join(dataDir, trace, 'history-preview.json'))), 180000, 'the transcripts');
    const size = created.reduce((sum, trace) => sum + readFileSync(path.join(dataDir, trace, 'history-preview.json')).length, 0);
    check('the hub wrote a real transcript for every thread on the disk', created.every(trace => existsSync(path.join(dataDir, trace, 'history-preview.json'))), `${size} bytes in ${dataDir}`);
  } else {
    // the hub names its store in the log of the start: the run is really on PostgreSQL
    check('the hub runs on the PostgreSQL store', /store pg/.test(hubLog), hubLog.split('\n').find(line => line.includes('store pg'))?.slice(0, 160) ?? 'no line of the store');
  }

  // the index follows the hub with a lag (the fiber looks at the list and the files every half a second): give it time and measure the lag
  {
    const started = Date.now();
    let converged = false;
    while (Date.now() - started < 30000 && !converged) {
      const answer = await get(origin, `/api/thread-search?q=&scope=active&limit=1`);
      converged = answer.body?.totals?.archived === ARCHIVED && answer.body?.totals?.active === ACTIVE && answer.body?.pending === 0;
      if (!converged) await new Promise(resolve => setTimeout(resolve, 500));
    }
    check('the search follows the archive of the threads', converged, `${Date.now() - started} ms after the last archive`);
  }

  // --- the route over the real transcripts
  const NEEDLE = encodeURIComponent('ошибк'); // the beginning of the word of every third thread
  const started = Date.now();
  const first = await get(origin, `/api/thread-search?q=${NEEDLE}&scope=active&sort=relevance&dir=desc&limit=20`);
  const firstMs = Date.now() - started;
  await waited(async () => (await get(origin, '/api/thread-search?q=&scope=active&limit=1')).body?.pending === 0, 30000, 'the index');
  // «Ошибкa» is in every third thread (8); one of them is in the archive: 7 are active, 1 is archived
  const needleActive = 7;
  const needleArchived = 1;
  const active = await get(origin, `/api/thread-search?q=${NEEDLE}&scope=active&limit=20`);
  const archived = await get(origin, `/api/thread-search?q=${NEEDLE}&scope=archived&limit=20`);
  check('a page of the answers to the word', active.status === 200 && active.body.items.length === needleActive && active.body.total === needleActive, `${active.body.items.length}/${active.body.total}`);
  check('the archive is a scope of its own', archived.body.items.length === needleArchived && archived.body.items.every(item => item.archived === true)
    && archived.body.totals.archived === needleArchived, `${archived.body.items.length}`);
  check('a hit by a message carries that message', active.body.items.every(item => typeof item.excerpt?.text === 'string' && item.excerpt.text.includes('Ошибкa')), '');
  check('the totals of both scopes travel with every answer', active.body.totals.active === needleActive && active.body.totals.archived === needleArchived
    && archived.body.totals.active === needleActive, JSON.stringify(active.body.totals));
  // the pages: the recent threads are more than one page
  // the thread with the open turn is one more active thread
  const pageA = await get(origin, '/api/thread-search?q=&scope=active&limit=20');
  const pageB = await get(origin, `/api/thread-search?q=&scope=active&limit=20&cursor=${encodeURIComponent(pageA.body.next_cursor)}`);
  check('a page is bounded and the next one (by the cursor of the answer) is the rest, without repeats', pageA.body.items.length === 20
    && pageA.body.total === ACTIVE && typeof pageA.body.next_cursor === 'string' && pageA.body.next_cursor.length > 0
    && pageB.body.items.length === ACTIVE - 20 && pageB.body.next_cursor === ''
    && !pageB.body.items.some(item => pageA.body.items.some(old => old.id === item.id)), `${pageA.body.items.length}+${pageB.body.items.length}, cursor ${pageA.body.next_cursor}`);
  const damaged = await get(origin, `/api/thread-search?q=&scope=active&cursor=${encodeURIComponent('not a cursor')}`);
  check('a damaged cursor is 400 invalid_parameter', damaged.status === 400 && damaged.body?.code === 'invalid_parameter', String(damaged.status));
  const capped = await get(origin, '/api/thread-search?q=&scope=active&limit=500');
  check('a page over 50 is refused', capped.status === 400, String(capped.status));
  const byName = await get(origin, `/api/thread-search?q=${encodeURIComponent('проверк')}&scope=active&limit=50`);
  check('a word of the name matches and ranks first', byName.body.items.length === TOTAL - ARCHIVED && byName.body.items[0].title_match === 2, '');
  const byProject = await get(origin, `/api/thread-search?q=nova&scope=active&limit=50`);
  check('the project matches by its beginning', byProject.body.items.length > 0 && byProject.body.items.every(item => item.project === 'Nova' && item.project_match === true), `${byProject.body.items.length}`);
  const spread = await get(origin, `/api/thread-search?q=${encodeURIComponent('проверк ошибк')}&scope=active&limit=50`);
  // «Ошибкa» is in every third thread (8), one of them is in the archive: 7 remain
  check('the words of the query may sit in different places', spread.body.items.length === 7, `${spread.body.items.length}`);
  const none = await get(origin, `/api/thread-search?q=${encodeURIComponent('неттакогослова')}&scope=active`);
  check('no match is an empty page, not an error', none.status === 200 && none.body.items.length === 0 && none.body.total === 0, '');
  const newest = await get(origin, '/api/thread-search?q=&scope=active&sort=updated&dir=desc&limit=50');
  const oldest = await get(origin, '/api/thread-search?q=&scope=active&sort=updated&dir=asc&limit=50');
  check('the sort by the last change follows its direction', newest.body.items[0].id === 'search-live-open' && oldest.body.items[0].id === created[ARCHIVED]
    && newest.body.items.length === ACTIVE, `${newest.body.items[0]?.id} ${oldest.body.items[0]?.id}`);
  const createdSort = await get(origin, '/api/thread-search?q=&scope=active&sort=created&dir=asc&limit=50');
  check('the sort by the creation knows the time of creation', createdSort.body.items.every(item => item.created > 0)
    && createdSort.body.items[0].id === created[ARCHIVED], `${createdSort.body.items[0]?.id}`);
  const bad = await get(origin, '/api/thread-search?q=x&scope=all');
  const unknown = await get(origin, '/api/thread-search?q=x&bogus=1');
  const foreign = await get(origin, '/api/thread-search?q=x', { Origin: 'http://evil.example' });
  check('a bad value, an unknown parameter and a foreign Origin are refused', bad.status === 400 && bad.body?.code === 'invalid_parameter'
    && unknown.status === 400 && unknown.body?.code === 'invalid_parameter' && foreign.status === 403 && foreign.body?.code === 'forbidden_origin', '');

  // --- Chromium: the dialog
  browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page_ = page;
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  // a thread without a copy of its transcript on the disk (a turn is open) answers 404 to the preview and the page takes the history from the socket: not an error
  page.on('console', message => { if (message.type() === 'error' && !/404 \(Not Found\)/.test(message.text())) errors.push(message.text()); });
  await page.goto(`${origin}/`);
  await page.waitForSelector('.session-item', { timeout: 30000 });
  const dialog = page.locator('.search-dialog');
  await page.keyboard.press('Control+k');
  await dialog.waitFor({ state: 'visible' });
  check('Ctrl+K opens the dialog with the field focused', await page.evaluate(() => document.activeElement?.classList.contains('search-field')));
  await page.waitForSelector('.search-row');
  const recents = await page.locator('.search-row').count();
  check('an empty query shows the recent threads, a page of them, and the way to the rest', recents === 20 && await page.locator('.search-more').isVisible(), `${recents}`);
  if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, 'search-recents.png') }); }
  // the keyboard: the highlight starts at the first thread and walks with wrap-around
  const selected = () => page.locator('.search-row[aria-selected="true"], .search-more[aria-selected="true"]').evaluate(el => el.dataset.id ?? 'more');
  const firstId = await selected();
  await page.keyboard.press('ArrowDown');
  const secondId = await selected();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  const wrapped = await selected();
  check('arrows walk the list and wrap around', firstId !== secondId && (await page.locator('.search-row').count()) > 2 && wrapped === 'more', `${firstId} ${secondId} ${wrapped}`);
  await page.keyboard.press('Home');
  // «показать ещё» by the keyboard: End, Enter
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await waited(async () => (await page.locator('.search-row').count()) === ACTIVE, 15000, 'the second page');
  check('«показать ещё» from the keyboard loads the next page', (await page.locator('.search-row').count()) === ACTIVE
    && await dialog.isVisible(), '');
  // Keep the search response pending while Chromium measures the dialog between keystrokes.
  const initialBox = await dialog.boundingBox();
  const field = page.locator('.search-field');
  let releaseSearch;
  const delayed = new Promise(resolve => { releaseSearch = resolve; });
  const slowSearch = url => url.pathname === '/api/thread-search' && url.searchParams.get('q') === 'проверк';
  await page.route(slowSearch, async route => {
    await delayed;
    await route.continue();
  });
  const searchStarted = page.waitForRequest(request => slowSearch(new URL(request.url())));
  const dialogIsStable = async () => {
    const box = await dialog.boundingBox();
    return Math.abs(box.height - initialBox.height) < 1 && Math.abs(box.y - initialBox.y) < 1;
  };
  const duringTyping = [];
  for (const key of 'проверк') {
    await page.keyboard.insertText(key);
    duringTyping.push(await dialogIsStable());
  }
  await searchStarted;
  check('rapid input keeps the dialog in place', duringTyping.every(Boolean));
  const loadingStatus = dialog.locator('.search-status');
  check('a slow search keeps the dialog in place and shows loading',
    await dialogIsStable() && await loadingStatus.isVisible() && await loadingStatus.textContent() === 'Ищем потоки…',
    JSON.stringify({ initialBox, waitingBox: await dialog.boundingBox(), status: await dialog.locator('.search-status').textContent() }));
  if (shots) await page.screenshot({ path: path.join(shots, 'search-slow.png') });
  releaseSearch();
  await page.waitForSelector('.search-row mark');
  check('the dialog stays in place after the delayed results arrive', await dialogIsStable());
  await page.unroute(slowSearch);

  const searchButton = page.getByRole('button', { name: 'Найти поток · Ctrl+K' });
  const closeSplit = page.getByRole('button', { name: 'Закрыть вторую ленту' });
  const splitBox = page.locator('.split-pane');
  async function equalColumns(leftSelector) {
    const left = await page.locator(leftSelector).boundingBox();
    const right = await splitBox.boundingBox();
    return left && right && Math.abs(left.width - right.width) < 1
      && Math.abs(left.x + left.width - right.x) < 1 && Math.abs(left.y - right.y) < 1;
  }
  const selectedTitle = () => page.locator('.search-row[aria-selected="true"] .search-row-title').textContent();
  const firstSplitTitle = await selectedTitle();
  const emptyHash = await page.evaluate(() => location.hash);
  await page.keyboard.press('Control+Enter');
  await dialog.waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.querySelector('.split-pane:not([hidden])') || location.hash);
  check('Ctrl+Enter without a current thread opens the normal thread beside the empty state',
    await equalColumns('.chat-workspace > .pick')
    && (await page.locator('.split-title').textContent()) === firstSplitTitle
    && (await page.evaluate(() => location.hash)) === emptyHash,
    await page.evaluate(() => location.hash));
  if (shots) await page.screenshot({ path: path.join(shots, 'search-split-empty.png') });
  await closeSplit.click();

  await searchButton.click();
  await dialog.waitFor({ state: 'visible' });
  check('the sidebar search button opens the dialog on mouse click', await field.evaluate(el => el === document.activeElement));
  // a query: the archive is apart until it is chosen
  await page.fill('.search-field', 'Ошибкa');
  await page.waitForFunction(() => document.querySelectorAll('.search-row[data-scope="active"]').length === 7);
  const activeRows = await page.locator('.search-row[data-scope="active"]').count();
  const archivedRows = await page.locator('.search-row[data-scope="archived"]').count();
  check('a query by a message shows its excerpt; the archive is not in the answer until it is chosen',
    activeRows === 7 && archivedRows === 0, `${activeRows} active, ${archivedRows} archived`);
  const marks = await page.locator('.search-row mark').evaluateAll(nodes => nodes.map(node => ({ text: node.textContent, bg: getComputedStyle(node).backgroundColor })));
  check('every hit by a message is highlighted in the theme of the panel', marks.length === 7 && marks.every(mark => mark.text.length > 0 && mark.bg !== 'rgba(0, 0, 0, 0)'), JSON.stringify(marks.slice(0, 2)));
  await page.locator('.search-dialog input[type="checkbox"]').nth(1).check();
  await page.waitForSelector('.search-row[data-scope="archived"]');
  check('the archive joins by its checkbox, under its own heading', (await page.locator('.search-group').count()) === 2
    && /Архив/.test(await page.locator('.search-group').nth(1).textContent()), '');
  if (shots) await page.screenshot({ path: path.join(shots, 'search-archive.png') });
  await page.locator('.search-dialog input[type="checkbox"]').nth(1).uncheck();
  await page.waitForFunction(() => !document.querySelector('.search-row[data-scope="archived"]'));
  // the sort and its direction
  await page.selectOption('.search-sort', 'updated');
  await page.waitForTimeout(400);
  await page.selectOption('.search-sort', 'updated');
  await page.waitForTimeout(400);
  const requests = await page.evaluate(() => performance.getEntriesByType('resource').map(e => e.name).filter(name => name.includes('/api/thread-search')));
  check('the sort and the repeated choice of it send the order and the direction', requests.some(name => name.includes('sort=updated&dir=desc'))
    && requests.some(name => name.includes('sort=updated&dir=asc')), '');
  // Enter opens the thread, the dialog closes; Ctrl+Enter opens the second feed beside the current one
  await page.fill('.search-field', 'Ошибкa');
  await page.waitForTimeout(600);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.search-dialog'));
  const openedHash = await page.evaluate(() => location.hash);
  check('Enter opens the thread and closes the dialog', /^#s=search-live-/.test(openedHash) && !(await dialog.count()), openedHash);
  await page.keyboard.press('Control+k');
  await dialog.waitFor({ state: 'visible' });
  await page.fill('.search-field', 'Ошибкa');
  await page.waitForSelector('.search-row');
  await page.keyboard.press('ArrowDown');
  const besideTitle = await selectedTitle();
  await page.keyboard.press('Control+Enter');
  await page.waitForSelector('.split-pane:not([hidden]) .split-message', { timeout: 20000 });
  const title = await page.locator('.split-title').textContent();
  const hit = await page.locator('.split-message[data-hit="true"]').count();
  check('Ctrl+Enter opens the found thread beside the current one, the matched message marked', title === besideTitle
    && (await page.evaluate(() => location.hash)) === openedHash && await equalColumns('.chat-workspace > .chat') && hit === 1, `${title} hits=${hit}`);
  if (shots) await page.screenshot({ path: path.join(shots, 'search-split.png') });
  await page.locator('.split-close, button[aria-label="Закрыть вторую ленту"]').first().click();
  await page.waitForFunction(() => document.querySelector('.split-pane')?.hidden === true);
  check('the second feed closes, the current thread stays', (await page.evaluate(() => location.hash)) === openedHash);
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  check('Esc closes the dialog', !(await dialog.count()));
  const row = page.locator('.session').filter({ has: page.locator('.session-item[data-thread-menu-id="search-live-26"]') });
  await row.hover();
  const archiveButton = row.locator('.session-archive');
  const menuButton = row.locator('.session-row-menu');
  const actions = await row.locator(':scope > button').evaluateAll(buttons => buttons
    .filter(button => Number(getComputedStyle(button).opacity) > 0)
    .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
    .slice(-2).map(button => button.className));
  const archiveBox = await archiveButton.boundingBox();
  const menuBox = await menuButton.boundingBox();
  check('on hover the archive is immediately left of the row menu', actions.join(' ') === 'session-archive session-row-menu'
    && archiveBox && menuBox && archiveBox.x + archiveBox.width <= menuBox.x + 1, actions.join(' '));
  await menuButton.click();
  const archiveAction = row.getByRole('menu').getByRole('menuitem', { name: 'В архив', exact: true });
  await archiveAction.waitFor({ state: 'visible' });
  check('the row menu button opens the existing thread actions on mouse click',
    await archiveAction.isVisible()
    && (await page.evaluate(() => location.hash)) === openedHash);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 430, height: 900 });
  await page.keyboard.press('Control+k');
  await dialog.waitFor({ state: 'visible' });
  await field.fill('Поток проверки 26');
  await page.waitForSelector('.search-row[data-id="search-live-26"]');
  await page.keyboard.press('Control+Enter');
  await splitBox.waitFor({ state: 'visible' });
  check('a narrow screen still presents two columns', await equalColumns('.chat-workspace > .chat'));
  if (shots) await page.screenshot({ path: path.join(shots, 'search-split-narrow.png') });
  await closeSplit.click();
  await page.setViewportSize({ width: 1400, height: 900 });

  // Use the real hub command so the regression exercises the object-shaped side_chat field.
  const sideWire = openPage(port);
  await sideWire.opened;
  const sideTrace = 'search-live-side-chat';
  sideWire.send('side_chat_open', { trace: sideTrace, source_thread: created.at(-1), quote: 'Проверка поиска' });
  const side = await sideWire.until(item => item.kind === 'session_created' && item.trace === sideTrace, 'side chat creation');
  assert.equal(typeof side.input.side_chat, 'object');
  // Wait for the search snapshot to catch up with a regular thread created after the side chat.
  const markerTrace = 'search-live-after-side-chat';
  sideWire.send('session_created', { trace: markerTrace, agent: 'search-fixture', daemon_id: daemon,
    name: 'Проверка снимка поиска', workspace_explicit: true });
  await sideWire.until(item => item.kind === 'session_created' && item.trace === markerTrace, 'thread after side chat');
  sideWire.close();
  const recentsUrl = '/api/thread-search?q=&scope=active&limit=50';
  await waited(async () => (await get(origin, recentsUrl)).body?.items?.some(item => item.id === markerTrace));
  const recentThreads = (await get(origin, recentsUrl)).body.items;
  const leaked = recentThreads.find(item => item.id === sideTrace);
  check('the search excludes the side chat created by the hub', !leaked, leaked?.name);
  check('no error in the page during the run', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) {
  if (String(error?.message) === '__done__') { failed = false; throw error; }
  failed = true;
  console.error(error.stack || String(error));
  console.error(`--- hub log (tail) ---\n${hubLog.slice(process.env.SEARCH_LIVE_GDB ? -9000 : -1500)}`);
  {
    const hubProcess = children[1];
    const port = 0;
    console.error(`--- hub process: pid ${hubProcess?.pid} exitCode ${hubProcess?.exitCode} signal ${hubProcess?.signalCode}`);
    if (hubProcess && hubProcess.exitCode === null) {
      const { execSync } = await import('node:child_process');
      for (const cmd of [`ss -ltnp 2>/dev/null | grep ':${port} '`, `ps -o pid,stat,pcpu,rss,wchan:20,args -p ${hubProcess.pid}`, `cat /proc/${hubProcess.pid}/status 2>/dev/null | grep -E 'State|Threads|Sig'`, `ls /proc/${hubProcess.pid}/task | wc -l`]) {
        try { console.error(execSync(cmd, { encoding: 'utf8' }).trim()); } catch (error) { console.error(`(no output) ${cmd}`); }
      }
    }
  }
} finally {
  await browser?.close().catch(() => {});
  for (const child of children.reverse()) {
    if (child.exitCode === null) { child.kill('SIGTERM'); }
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  for (const child of children) if (child.signalCode || (child.exitCode !== null && child.exitCode !== 0)) console.error(`a Canopus process ended by itself: code ${child.exitCode} signal ${child.signalCode}`);
  // the hub makes its own managed daemon; it is not a child of this script, so it is stopped by its command (a crashed hub leaves it running)
  try { execFileSync(binary, ['daemon', 'stop', '--id', 'local'], { cwd: repo, env, stdio: 'ignore', timeout: 20000 }); } catch { /* no daemon of this profile */ }

  if (process.env.SEARCH_LIVE_KEEP) console.error(`profile kept: ${root}`); else rmSync(root, { recursive: true, force: true });
}

if (process.env.SEARCH_LIVE_PROBE) process.exit(process.exitCode ?? 0);
const passed = checks.filter(c => c.ok).length;
for (const item of checks) console.log(`${item.ok ? 'ok  ' : 'FAIL'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
console.log(`search live: ${passed} of ${checks.length} checks${failed ? ', the run stopped early' : ''}`);
process.exit(failed || passed !== checks.length ? 1 : 0);
