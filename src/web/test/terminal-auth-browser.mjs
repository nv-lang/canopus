// Run against the real app, hub and a provider using a real terminal. No provider accounts are used.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [binaryArg, playwrightArg, browserPath, ...cases] = process.argv.slice(2);
assert.ok(binaryArg && playwrightArg && browserPath, 'pass canopus, Playwright module and Chromium paths');
const binary = resolve(binaryArg);
const { chromium } = await import(pathToFileURL(resolve(playwrightArg)));
const browser = await chromium.launch({ executablePath: browserPath, headless: true });
const fixture = resolve('src/acp/testdata/fake_terminal_auth.py');
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const provider = spawnSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
assert.equal(provider.status, 0, 'Python is required for the ACP fixture');
const sentinel = 'terminal-fixture-' + 'one-time-data';
const original = 'Один исходный запрос';

async function freePort() {
  const socket = net.createServer();
  await new Promise((yes, no) => socket.listen(0, '127.0.0.1', yes).once('error', no));
  const { port } = socket.address();
  await new Promise(yes => socket.close(yes));
  return port;
}

async function assertClean(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) await assertClean(absolute);
    else {
      const bytes = await readFile(absolute);
      assert.ok(!bytes.includes(sentinel), `login data in ${entry.name}`);
      assert.ok(!bytes.includes(Buffer.from(sentinel).toString('base64')), `encoded login data in ${entry.name}`);
      // Daemon journals may base64-encode full frames.
      for (const match of bytes.toString().matchAll(/"data":"([A-Za-z0-9+/]+=*)"/g)) {
        assert.ok(!Buffer.from(match[1], 'base64').includes(sentinel), `login data in daemon frame ${entry.name}`);
      }
    }
  }
}

async function waitFor(check, seconds = 15) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    if (await check()) return;
    await setTimeout(60);
  }
  throw new Error('fixture did not reach expected state');
}

async function scenario(name) {
  const managed = name.startsWith('daemon-');
  const mode = managed ? name.slice(7) : name;
  const root = await mkdtemp(join(tmpdir(), 'canopus-auth-'));
  const workspace = join(root, 'workspace');
  const port = await freePort();
  await mkdir(workspace);
  const cfg = join(root, 'config.json');
  await writeFile(cfg, JSON.stringify({
    port, store: 'files', voice: false,
    agents: [{ id: 'fixture', label: 'Terminal Fixture', ask: 'off', program: provider.stdout.trim(), args: [fixture, workspace, mode] }],
  }));
  let daemon;
  let daemonExited;
  if (managed) {
    const daemonPort = await freePort();
    const keyPath = join(root, 'state', 'daemon.key');
    await mkdir(join(root, 'state'));
    await writeFile(keyPath, 'a'.repeat(64), { mode: 0o600 });
    await writeFile(join(root, 'state', 'daemon.json'), JSON.stringify({ port: daemonPort, cwd: workspace }));
    daemon = spawn(binary, ['daemon', 'start', '--port', String(daemonPort), '--key-file', keyPath], { cwd: workspace });
    daemonExited = new Promise(yes => daemon.on('exit', yes));
    await waitFor(() => new Promise(yes => {
      const socket = net.createConnection(daemonPort, '127.0.0.1');
      socket.on('error', () => yes(false)).on('connect', () => { socket.destroy(); yes(true); });
    }));
  }
  const hub = spawn(binary, ['hub', 'start', '--config', cfg], { cwd: workspace });
  const hubExited = new Promise(yes => hub.on('exit', yes));
  let logs = '';
  for (const child of [hub, daemon].filter(Boolean)) {
    child.stdout.on('data', chunk => { logs += chunk; });
    child.stderr.on('data', chunk => { logs += chunk; });
  }
  const context = await browser.newContext();
  try {
    const url = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(url + '/health').catch(() => null))?.ok);
    const page = await context.newPage();
    const clientErrors = [];
    page.on('pageerror', error => clientErrors.push(error.message));
    const registry = page.waitForResponse(response => response.url() === url + '/api/agents' && response.ok());
    await page.goto(url);
    await registry;
    await page.locator('.sidebar-new').click();
    await page.locator('#composer-input').fill(original);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    await page.locator('.terminal-auth').getByText(/Вход агента fixture · демон /).waitFor();
    await page.getByRole('button', { name: 'Открыть терминал', exact: true }).click();
    await page.locator('.xterm-rows').getByText(/LOGIN-INPUT/).waitFor();
    await page.getByText('Завершите вход в терминале.').waitFor();
    let outcome;
    if (mode === 'cancel') {
      await page.getByRole('button', { name: 'Отменить вход', exact: true }).click();
      outcome = 'Вход отменён.';
    } else {
      await page.locator('.xterm-helper-textarea').focus();
      await page.keyboard.type(sentinel);
      await page.keyboard.press('Enter');
      outcome = mode === 'error' ? 'Процесс входа завершился с кодом 7.'
        : mode === 'unconfirmed' ? 'Агент не подтвердил готовность после входа.' : 'Агент готов к работе.';
    }
    await page.locator('.terminal-auth').getByText(outcome, { exact: true }).waitFor();
    const success = ['success', 'prompt'].includes(mode);
    if (success) await page.getByText('Fixture answer', { exact: true }).waitFor();
    const requests = (await readFile(join(workspace, 'accepted'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
    assert.equal(requests.length, success ? 1 : 0, 'provider acceptance count');
    if (success) {
      const text = JSON.parse(requests[0]).filter(block => block.type === 'text').map(block => block.text).join('\n');
      assert.equal(text.split(original).length - 1, 1, 'original text is included once');
    }
    assert.equal(await readFile(join(workspace, 'terminal-account'), 'utf8'), await readFile(join(workspace, 'acp-account'), 'utf8'));
    await page.reload();
    await page.locator('.terminal-auth').getByText(outcome, { exact: true }).waitFor();
    await page.locator('.item-user').getByText(original, { exact: true }).waitFor();
    assert.ok(!(await page.locator('body').textContent()).includes(sentinel), 'terminal was cleared');
    assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(sentinel), 'no terminal data in localStorage');
    assert.deepEqual(clientErrors, []);
    await assertClean(root);
    assert.ok(!logs.includes(sentinel), 'no terminal data in the daemon or hub log');
    console.log(`PASS ${name}: real PTY, same account and cwd, ${requests.length} accepted prompts, clean history and logs`);
  } catch (error) {
    const diagnostic = logs.split('\n').filter(line => !line.includes(sentinel)).slice(-20).join('\n');
    throw new Error(`${name}: ${error.message}\n${diagnostic}`);
  } finally {
    await context.close();
    hub.kill();
    daemon?.kill();
    await Promise.race([Promise.all([hubExited, daemonExited]), setTimeout(3000)]);
    await rm(root, { recursive: true, force: true });
  }
}

try {
  for (const name of cases.length ? cases : ['success', 'cancel', 'error', 'prompt', 'unconfirmed', 'daemon-success', 'daemon-cancel']) await scenario(name);
} finally { await browser.close(); }
