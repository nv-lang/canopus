// node src/web/test/thread-search-live.mjs <playwright-core/index.mjs> <Chromium executable> <Canopus binary> [screenshots folder]
//
// The search of the threads (task 376) against a real hub: the binary is started on a fresh profile with a daemon and an echo agent, threads are
// created and written through the page protocol (the hub keeps their real transcripts), then the route and the dialog in Chromium are checked:
// the keyboard, the archive, the sort, the pages and the second feed. The hub is stopped in any case.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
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
const machine = 'fixture-search-daemon';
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
    // the turn of the fixture agent is waited longer than the rest: under the load of the machine the first start of an agent is slow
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

const get = async (origin, target, headers = {}) => {
  const response = await fetch(`${origin}${target}`, { headers });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body, text };
};

const TOTAL = 26;
const ARCHIVED = 5;
let browser;
let page_;
let hubLog = '';
let failed = false;
try {
  mkdirSync(folder('profile'));
  mkdirSync(folder('state/daemon-keys'), { recursive: true });
  writeFileSync(folder(`state/daemon-keys/${machine}.key`), 'b'.repeat(64), { mode: 0o600 });
  const [, daemonPort] = await start(['daemon', 'start', '--id', machine, '--port', '0', '--key-file', folder(`state/daemon-keys/${machine}.key`)],
    'stdout', /listening on 127\.0\.0\.1:(\d+)/);
  const port = await freePort();
  json('state/daemon.json', { daemons: [{ id: machine, host: '127.0.0.1', port: Number(daemonPort), cwd: root }] });
  json('config.json', {
    port, store: 'files', voice: false, parent_notifications: 'off',
    agents: [{ id: 'search-fixture', label: 'Search fixture', program: process.env.PYTHON || 'python3',
      args: [path.join(repo, 'src/web/test/fixtures/search-agent-fixture.py'), '--agent'], ask: 'off' }],
  });
  const hub = spawn(binary, ['hub', 'start', '--config', folder('config.json')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(hub);
  for (const pipe of [hub.stdout, hub.stderr]) pipe.on('data', chunk => { hubLog = (hubLog + chunk).slice(-8000); });
  await waited(async () => /listening on http/.test(hubLog), 30000, 'the listening hub');
  const origin = `http://127.0.0.1:${port}`;
  await waited(async () => (await fetch(origin).catch(() => null))?.ok, 30000, 'the page of the hub');

  // --- the threads: real ones, through the page protocol; the hub keeps their transcripts
  const wire = openPage(port);
  await wire.opened;
  const created = [];
  for (let n = 1; n <= TOTAL; n += 1) {
    const trace = `search-live-${String(n).padStart(2, '0')}`;
    const project = n % 2 ? 'Canopus' : 'Nova';
    wire.send('session_created', { trace, agent: 'search-fixture', daemon_id: machine, name: `Поток проверки ${n}`, project, workspace_explicit: true });
    await wire.until(item => item.kind === 'session_created' && item.trace === trace, 'session_created');
    const text = n % 3 === 0 ? `Ошибкa индекса номер ${n}` : `Распределение задач на неделю ${n}`;
    wire.send('user_message', { trace, text });
    await wire.until(item => item.kind === 'agent_done' && item.trace === trace, `agent_done of ${trace}`);
    created.push(trace);
    // a later thread is a newer one: the numbers give the order of the last change
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  for (const trace of created.slice(0, ARCHIVED)) {
    wire.send('session_archive', { trace, archived: true });
    await wire.until(item => item.kind === 'session_archive_state' && item.trace === trace, 'session_archive_state');
  }
  // the instance root is the folder of the config file: the threads are under its data
  const threadsDir = folder('data/threads');
  const legacyDir = folder('data/sessions');
  const dataDir = existsSync(threadsDir) ? threadsDir : legacyDir;
  // the hub writes the transcripts in idle passes: wait for every one
  // the hub copies a transcript in its idle passes, a few threads per pass: under the load of the machine this takes longer than the turns themselves
  await waited(() => created.every(trace => existsSync(path.join(dataDir, trace, 'history-preview.json'))), 180000, 'the transcripts');
  const size = created.reduce((sum, trace) => sum + readFileSync(path.join(dataDir, trace, 'history-preview.json')).length, 0);
  check('the hub wrote a real transcript for every thread', created.every(trace => existsSync(path.join(dataDir, trace, 'history-preview.json'))), dataDir);
  wire.close();

  // --- the route over the real transcripts
  const NEEDLE = encodeURIComponent('ошибк'); // the beginning of the word of every third thread
  const started = Date.now();
  const first = await get(origin, `/api/thread-search?q=${NEEDLE}&scope=active&sort=relevance&dir=desc&limit=20&offset=0`);
  const firstMs = Date.now() - started;
  await waited(async () => (await get(origin, '/api/thread-search?q=&scope=active&limit=1')).body?.pending === 0, 30000, 'the index');
  // «Ошибкa» is in every third thread (8); one of them is in the archive: 7 are active, 1 is archived
  const needleActive = 7;
  const needleArchived = 1;
  const active = await get(origin, `/api/thread-search?q=${NEEDLE}&scope=active&limit=20&offset=0`);
  const archived = await get(origin, `/api/thread-search?q=${NEEDLE}&scope=archived&limit=20&offset=0`);
  check('a page of the answers to the word', active.status === 200 && active.body.items.length === needleActive && active.body.total === needleActive, `${active.body.items.length}/${active.body.total}`);
  check('the archive is a scope of its own', archived.body.items.length === needleArchived && archived.body.items.every(item => item.archived === true)
    && archived.body.totals.archived === needleArchived, `${archived.body.items.length}`);
  check('a hit by a message carries that message', active.body.items.every(item => typeof item.excerpt?.text === 'string' && item.excerpt.text.includes('Ошибкa')), '');
  check('the totals of both scopes travel with every answer', active.body.totals.active === needleActive && active.body.totals.archived === needleArchived
    && archived.body.totals.active === needleActive, JSON.stringify(active.body.totals));
  // the pages: the recent threads are more than one page
  const pageA = await get(origin, '/api/thread-search?q=&scope=active&limit=20&offset=0');
  const pageB = await get(origin, '/api/thread-search?q=&scope=active&limit=20&offset=20');
  check('a page is bounded and the next one is the rest, without repeats', pageA.body.items.length === 20 && pageA.body.total === TOTAL - ARCHIVED
    && pageB.body.items.length === TOTAL - ARCHIVED - 20 && !pageB.body.items.some(item => pageA.body.items.some(old => old.id === item.id)), `${pageA.body.items.length}+${pageB.body.items.length}`);
  const capped = await get(origin, '/api/thread-search?q=&scope=active&limit=500');
  check('a page over 50 is refused', capped.status === 400, String(capped.status));
  const byName = await get(origin, `/api/thread-search?q=${encodeURIComponent('проверк')}&scope=active&limit=50&offset=0`);
  check('a word of the name matches and ranks first', byName.body.items.length === TOTAL - ARCHIVED && byName.body.items[0].title_match === 2, '');
  const byProject = await get(origin, `/api/thread-search?q=nova&scope=active&limit=50&offset=0`);
  check('the project matches by its beginning', byProject.body.items.length > 0 && byProject.body.items.every(item => item.project === 'Nova' && item.project_match === true), `${byProject.body.items.length}`);
  const spread = await get(origin, `/api/thread-search?q=${encodeURIComponent('проверк ошибк')}&scope=active&limit=50&offset=0`);
  // «Ошибкa» is in every third thread (8), one of them is in the archive: 7 remain
  check('the words of the query may sit in different places', spread.body.items.length === 7, `${spread.body.items.length}`);
  const none = await get(origin, `/api/thread-search?q=${encodeURIComponent('иголка')}&scope=active`);
  check('no match is an empty page, not an error', none.status === 200 && none.body.items.length === 0 && none.body.total === 0, '');
  const newest = await get(origin, '/api/thread-search?q=&scope=active&sort=updated&dir=desc&limit=50&offset=0');
  const oldest = await get(origin, '/api/thread-search?q=&scope=active&sort=updated&dir=asc&limit=50&offset=0');
  check('the sort by the last change follows its direction', newest.body.items[0].id === created.at(-1) && oldest.body.items[0].id === created[ARCHIVED]
    && newest.body.items.length === TOTAL - ARCHIVED, `${newest.body.items[0]?.id} ${oldest.body.items[0]?.id}`);
  const createdSort = await get(origin, '/api/thread-search?q=&scope=active&sort=created&dir=asc&limit=50&offset=0');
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
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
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
  await waited(async () => (await page.locator('.search-row').count()) === TOTAL - ARCHIVED, 15000, 'the second page');
  check('«показать ещё» from the keyboard loads the next page', (await page.locator('.search-row').count()) === TOTAL - ARCHIVED
    && await dialog.isVisible(), '');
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
  const beside = await selected();
  await page.keyboard.press('Control+Enter');
  await page.waitForSelector('.split-pane:not([hidden]) .split-message', { timeout: 20000 });
  const title = await page.locator('.split-title').textContent();
  const hit = await page.locator('.split-message[data-hit="true"]').count();
  check('Ctrl+Enter opens the found thread beside the current one, the matched message marked', title.startsWith('Поток проверки')
    && (await page.locator('.split-pane').isVisible()) && hit === 1, `${title} hits=${hit}`);
  if (shots) await page.screenshot({ path: path.join(shots, 'search-split.png') });
  await page.locator('.split-close, button[aria-label="Закрыть вторую ленту"]').first().click();
  await page.waitForFunction(() => document.querySelector('.split-pane')?.hidden === true);
  check('the second feed closes, the current thread stays', (await page.evaluate(() => location.hash)) === openedHash);
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  check('Esc closes the dialog', !(await dialog.count()));
  check('no error in the page during the run', errors.length === 0, errors.slice(0, 3).join(' | '));
} catch (error) {
  failed = true;
  console.error(error.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  for (const child of children.reverse()) {
    if (child.exitCode === null) { child.kill('SIGTERM'); }
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  if (process.env.SEARCH_LIVE_KEEP) console.error(`profile kept: ${root}`); else rmSync(root, { recursive: true, force: true });
}

const passed = checks.filter(c => c.ok).length;
for (const item of checks) console.log(`${item.ok ? 'ok  ' : 'FAIL'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
console.log(`search live: ${passed} of ${checks.length} checks${failed ? ', the run stopped early' : ''}`);
process.exit(failed || passed !== checks.length ? 1 : 0);
