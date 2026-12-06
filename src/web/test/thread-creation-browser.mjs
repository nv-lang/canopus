// node src/web/test/thread-creation-browser.mjs <playwright/index.mjs> <Canopus binary> [Chromium executable]
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const { chromium } = await import(pathToFileURL(path.resolve(process.argv[2])).href);
const binary = path.resolve(process.argv[3]);
const root = mkdtempSync(path.join(os.tmpdir(), 'canopus-creation-'));
const folder = name => path.join(root, name);
const fixture = path.join(repo, 'src/daemon/hub_test.py');
const remoteDaemonId = 'fixture-remote';
const managed = 'fixture-hub';
const env = { ...process.env, HOME: folder('profile'), USERPROFILE: folder('profile'), PYTHONDONTWRITEBYTECODE: '1' };
if (process.platform === 'win32') env.PROGRAMDATA = folder('program-data');
delete env.CANOPUS_DAEMON_ID;
const children = [];
const git = (...args) => execFileSync('git', args, { stdio: 'pipe' });
const gitRemote = promisify(execFile);
const json = (name, data) => writeFileSync(folder(name), JSON.stringify(data));
const server = http.createServer((request, response) => {
  const prefix = '/fixture.git/';
  const requestPath = new URL(request.url, 'http://localhost').pathname;
  if (requestPath.startsWith('/denied.git/')) { response.writeHead(403).end(); return; }
  if (!requestPath.startsWith(prefix)) { response.writeHead(404).end(); return; }
  const file = path.resolve(folder('git'), requestPath.slice(prefix.length));
  if (!file.startsWith(folder('git') + path.sep)) { response.writeHead(404).end(); return; }
  try {
    if (!statSync(file).isFile()) { response.writeHead(404).end(); return; }
  } catch { response.writeHead(404).end(); return; }
  createReadStream(file).pipe(response);
});
const listen = socket => new Promise(resolve => socket.listen(0, '127.0.0.1', () => resolve(socket.address().port)));
const stop = socket => new Promise(resolve => socket.close(resolve));

function start(args, stream, match) {
  const child = spawn(binary, args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { log = (log + chunk).slice(-4000); });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child[stream] });
    const timer = setTimeout(() => reject(new Error(log || 'Canopus startup timed out')), 10000);
    child.once('error', reject);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Canopus exited ${code}: ${log}`));
    });
    lines.on('line', line => {
      const result = match.exec(line);
      if (!result) return;
      clearTimeout(timer);
      lines.close();
      resolve(result);
    });
  });
}

async function waited(check, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Fixture did not reach the expected state');
}

let browser;
try {
  mkdirSync(folder('profile'));
  mkdirSync(folder('state/daemon-keys'), { recursive: true });
  writeFileSync(folder('state/daemon-keys/' + remoteDaemonId + '.key'), 'a'.repeat(64), { mode: 0o600 });
  git('init', '-b', 'main', folder('seed'));
  git('-C', folder('seed'), '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'first');
  git('clone', '--bare', folder('seed'), folder('git'));
  git('--git-dir=' + folder('git'), 'update-server-info');
  const remote = `http://127.0.0.1:${await listen(server)}/fixture.git`;
  const existing = folder('attached checkout');
  const clone = folder('clone chosen');
  await gitRemote('git', ['clone', remote, existing], { timeout: 10000 });
  const [ , daemonPort ] = await start(
    ['daemon', 'start', '--id', remoteDaemonId, '--port', '0', '--key-file', folder('state/daemon-keys/' + remoteDaemonId + '.key')],
    'stdout', /listening on 127\.0\.0\.1:(\d+)/,
  );
  const daemon = children.at(-1);
  const portProbe = http.createServer();
  const port = await listen(portProbe);
  await stop(portProbe);
  json('state/daemon.json', { daemons: [{ id: remoteDaemonId, host: '127.0.0.1', port: Number(daemonPort), cwd: root }] });
  json('local-daemon.json', { id: managed });
  json('config.json', {
    port, store: 'files', voice: false, parent_notifications: 'off',
    agents: [
      { id: 'fixture', label: 'Fixture', program: process.env.PYTHON || 'python3', args: [fixture, '--agent'], ask: 'off' },
      { id: 'history-fixture', label: 'History fixture', program: process.env.PYTHON || 'python3',
        args: [path.join(repo, 'src/daemon/thread_fork_test.py'), '--agent', root], ask: 'off' },
    ],
  });
  await start(['hub', 'start', '--config', folder('config.json')], 'stderr', /listening on http/);
  const origin = `http://127.0.0.1:${port}`;
  await waited(async () => (await fetch(origin).catch(() => null))?.ok, 30000);
  const projects = new Map();
  for (const name of ['Local library', 'Continuation library', 'Owned library', 'Clone library', 'Attach library', 'Offline library']) {
    await gitRemote('git', ['clone', remote, folder(name)], { timeout: 10000 });
    if (['Local library', 'Continuation library', 'Owned library'].includes(name)) {
      mkdirSync(folder(name + '/.canopus'));
      json(name + '/.canopus/config.json', { daemon_sources: { [managed]: folder(name) }, default_daemon: managed });
    }
    const created = await fetch(origin + '/api/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, folders: [{ path: folder(name) }] }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    projects.set(name, (await created.json()).id);
  }

  for (let i = 1; i <= 30; i++) {
    const name = `Layout project ${String(i).padStart(2, '0')}`;
    mkdirSync(folder(name));
    const created = await fetch(origin + '/api/projects', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, folders: [{ path: folder(name) }] }),
    });
    assert.equal(created.status, 201, await created.clone().text());
  }

  browser = await chromium.launch({ executablePath: process.argv[4], headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.stack); });
  const prompt = page.locator('[data-draft=true] #composer-input');
  const dialog = page.getByRole('dialog', { name: /Подключение проекта/ });
  // Карта экранов нового потока (задача 361): снимок развилки на широком и низком окне, когда задан CANOPUS_SHOTS.
  const shot = async (name) => {
    if (!process.env.CANOPUS_SHOTS) return;
    const size = page.viewportSize();
    for (const [width, height] of [[1440, 900], [1280, 450]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(200);
      await page.screenshot({ path: `${process.env.CANOPUS_SHOTS}/${name}-${width}x${height}.png` });
    }
    await page.setViewportSize(size);
  };
  const send = () => page.getByRole('button', { name: 'Отправить', exact: true }).click();
  let projectChip;
  async function draft(project, text) {
    await page.getByRole('button', { name: 'Новый поток в проекте ' + project }).click();
    projectChip ??= page.locator('.project-chip');
    await page.waitForFunction(label => document.querySelector('.project-chip')?.getAttribute('aria-label') === label, 'Проект нового потока: ' + project);
    await prompt.fill(text);
  }
  async function chooseProject(name) {
    await projectChip.click();
    await projectMenu.waitFor();
    await projectItem(name).click();
    await projectMenu.waitFor({ state: 'hidden' });
  }
  async function chooseRemote({ setup = true } = {}) {
    // Строки меню демона перерисовываются, когда приходит ответ демона о Git; клик по строке повторяется, пока выбор не сработает.
    const bound = () => setup ? dialog.isVisible() : page.locator('.daemon-picker').evaluate((el, id) => el.textContent.includes(id), remoteDaemonId);
    for (let attempt = 0; attempt < 3 && !(await bound()); attempt++) {
      await page.locator('.daemon-picker').click();
      if (attempt === 0 && setup) await shot('environment-menu');
      await page.locator(`[data-kind=daemon] [data-daemon-id=${remoteDaemonId}]`).filter({ hasText: 'Папка проекта' }).first().click();
      await page.waitForFunction(() => !document.querySelector('.composer-menu') || document.querySelector('.composer-menu').hidden, null, { timeout: 3000 }).catch(() => {});
      if (setup) await dialog.waitFor({ timeout: 3000 }).catch(() => {});
    }
    await waited(bound, 3000);
  }
  async function assertPrompt(checkout, text) {
    const log = path.join(checkout, 'agent-prompts');
    try {
      await waited(() => {
        try { return readFileSync(log, 'utf8').includes(text); } catch (error) {
          if (error.code === 'ENOENT') return false;
          throw error;
        }
      });
    } catch (error) {
      throw new Error(`Missing prompt ${text} in ${checkout}. ${await page.locator('body').innerText()}`, { cause: error });
    }
    assert.equal(readFileSync(log, 'utf8').split(text).length - 1, 1);
  }

  await page.goto(origin);
  await page.locator('.sidebar-new').click();
  await page.locator('.sidebar-new').click();
  assert.equal(await prompt.evaluate(el => el === document.activeElement), true);
  projectChip = page.locator('.project-chip');
  const projectMenu = page.locator('.composer-menu[data-kind="project"]');
  const projectSearch = projectMenu.locator('.menu-search');
  const projectItem = (name) => projectMenu.locator('.menu-item').filter({ has: page.locator('.menu-label', { hasText: new RegExp(`^${name}$`) }) });
  const geometry = () => page.locator('.chat').evaluate(chat => {
    const log = chat.querySelector('.log');
    const editor = chat.querySelector('.composer');
    return {
      bottomGap: chat.getBoundingClientRect().bottom - editor.getBoundingClientRect().bottom,
      composerLeft: editor.getBoundingClientRect().left,
      composerWidth: editor.getBoundingClientRect().width,
      feedHeight: log.getBoundingClientRect().height,
      feedChildren: log.querySelectorAll('.item, .project-card, .project-row, .project-picker').length,
      chipTop: chat.querySelector('.project-chip')?.getBoundingClientRect().top,
      chipBottom: chat.querySelector('.project-chip')?.getBoundingClientRect().bottom,
      editorTop: editor.getBoundingClientRect().top,
    };
  });
  for (const [width, height] of [[1440, 900], [1280, 450]]) {
    await page.setViewportSize({ width, height });
    const rail = page.getByRole('button', { name: 'Сведения о потоке', exact: true });
    if (await rail.getAttribute('aria-pressed') !== 'true') await rail.click();
    assert.equal(await rail.getAttribute('aria-pressed'), 'true');
    await page.locator('#rail').waitFor();
    assert.equal(await projectChip.getAttribute('aria-label'), 'Проект нового потока: Без проекта');
    const empty = await geometry();
    assert.ok(Math.abs(empty.bottomGap) < 2, JSON.stringify(empty));
    assert.equal(empty.feedChildren, 0, 'лента нового потока пуста: карточки выбора проекта в ней нет');
    assert.equal(await page.locator('.project-card, .project-picker').count(), 0);
    await projectChip.click();
    await projectMenu.waitFor();
    assert.equal(await projectSearch.isVisible(), true, 'проектов больше пяти — поиск показан');
    const list = projectMenu.locator('.menu-list');
    const box = await list.boundingBox();
    assert.ok(box.height <= 297 && (await list.evaluate(el => el.scrollHeight)) > box.height, JSON.stringify(box));
    await page.screenshot({ path: process.env.CANOPUS_SHOTS ? `${process.env.CANOPUS_SHOTS}/project-menu-${width}x${height}.png` : undefined });
    await projectSearch.press('ArrowDown');
    await page.keyboard.press('End');
    const last = projectMenu.locator('.menu-item:not([disabled])').last();
    assert.equal(await last.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Home');
    await projectSearch.fill('Local library');
    assert.equal(await projectItem('Local library').count(), 1);
    assert.equal(await projectItem('Layout project 01').count(), 0);
    await projectSearch.press('ArrowDown');
    assert.equal(await projectItem('Local library').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Enter');
    await projectMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.project-chip')?.getAttribute('aria-label') === 'Проект нового потока: Local library', null, { timeout: 3000 });
    assert.equal(await prompt.evaluate(el => el === document.activeElement), true);
    await projectChip.click();
    await projectMenu.waitFor();
    assert.equal(await projectSearch.inputValue(), '', 'поиск сбрасывается при открытии');
    assert.equal(await projectItem('Local library').getAttribute('aria-checked'), 'true');
    await projectMenu.screenshot({ path: process.env.CANOPUS_SHOTS ? `${process.env.CANOPUS_SHOTS}/project-menu-selected-${width}x${height}.png` : undefined });
    await projectItem('Без проекта').click();
    await page.waitForFunction(() => document.querySelector('.project-chip')?.getAttribute('aria-label') === 'Проект нового потока: Без проекта', null, { timeout: 3000 });
    await projectMenu.waitFor({ state: 'hidden' });
    assert.equal(await projectChip.getAttribute('aria-label'), 'Проект нового потока: Без проекта');
    await projectChip.click();
    await projectMenu.waitFor();
    assert.equal(await projectItem('Новый проект').count(), 1);
    await page.keyboard.press('Escape');
    await projectMenu.waitFor({ state: 'hidden' });
    await page.screenshot({ path: process.env.CANOPUS_SHOTS ? `${process.env.CANOPUS_SHOTS}/draft-${width}x${height}.png` : undefined });
  }
  await projectChip.click();
  await projectMenu.waitFor();
  await projectItem('Local library').click();
  await projectMenu.waitFor({ state: 'hidden' });
  assert.equal(await prompt.evaluate(el => el === document.activeElement), true);

  const draftLayout = await geometry();
  await prompt.fill('361 Chromium local prompt');
  await send();
  await assertPrompt(folder('Local library'), '361 Chromium local prompt');
  await prompt.waitFor({ state: 'hidden' });
  const chatLayout = await geometry();
  assert.ok(Math.abs(chatLayout.bottomGap) < 2, JSON.stringify(chatLayout));
  assert.equal(chatLayout.composerLeft, draftLayout.composerLeft);
  assert.equal(chatLayout.composerWidth, draftLayout.composerWidth);
  await page.getByRole('log').getByText('361 Chromium local prompt', { exact: true }).waitFor();
  await shot('chat-preparation');
  await page.setViewportSize({ width: 1280, height: 900 });
  const sourceRow = page.locator('.session-item').filter({ hasText: '361 Chromium local prompt' });
  await sourceRow.locator('.session-glyph:not([data-glyph=running])').waitFor();
  await sourceRow.click({ button: 'right' });
  await shot('thread-menu-continue');
  await page.getByRole('menuitem', { name: 'Продолжить в новом потоке' }).click();
  await chooseProject('Continuation library');
  await prompt.fill('361 Chromium continuation prompt');
  await send();
  await assertPrompt(folder('Continuation library'), '361 Chromium continuation prompt');
  await assertPrompt(folder('Continuation library'), '361 Chromium local prompt');
  await page.getByRole('button', { name: /Продолжение 361 Chromium local prompt/ }).click();
  await sourceRow.locator('.session-glyph:not([data-glyph=running])').waitFor();

  async function threadAction(row, name) {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name, exact: true }).click();
  }
  await sourceRow.click({ button: 'right' });
  assert.equal(await page.getByRole('menuitem', { name: /владельцем жизненного цикла|Копировать разговор/ }).count(), 0);
  await page.keyboard.press('Escape');
  await page.evaluate(({ owner, project, folder, daemon }) => new Promise((resolve, reject) => {
    const trace = 'browser-lifecycle-dependent';
    const socket = new WebSocket(`ws://${location.host}/ws`);
    const deadline = setTimeout(() => { socket.close(); reject(new Error('Lifecycle fixture did not finish')); }, 10000);
    const send = (kind, input) => socket.send(JSON.stringify({ kind, trace, id: crypto.randomUUID(), time: Date.now(), input }));
    socket.addEventListener('open', () => send('session_created', {
      name: '361 Chromium owned prompt', lifecycle_owner: owner, agent: 'fixture',
      project_id: project, folder, daemon_id: daemon, workspace_explicit: true,
      worktree: false, environment_mode: 'checkout',
    }));
    socket.addEventListener('message', ({ data }) => {
      for (const item of [JSON.parse(data)].flat()) {
        if (item.trace !== trace) continue;
        if (item.kind === 'session_workspace_prepared') send('user_message', { text: '361 Chromium owned prompt' });
        if (item.kind !== 'agent_done' && item.kind !== 'error') continue;
        clearTimeout(deadline);
        socket.close();
        if (item.kind === 'error') reject(new Error(item.input.message));
        else resolve();
      }
    });
  }), { owner: await sourceRow.getAttribute('data-thread-menu-id'), project: projects.get('Owned library'),
    folder: folder('Owned library'), daemon: managed });
  await assertPrompt(folder('Owned library'), '361 Chromium owned prompt');
  const ownedRow = page.locator('.session-item').filter({ hasText: '361 Chromium owned prompt' });
  const continuationRow = page.locator('.session-item').filter({ hasText: '361 Chromium continuation prompt' });
  await ownedRow.click();
  await ownedRow.locator('.session-glyph:not([data-glyph=running])').waitFor();
  await page.getByRole('button', { name: /Владелец жизненного цикла · 361 Chromium local prompt/ }).waitFor();
  await sourceRow.click({ button: 'right' });
  await shot('thread-menu');
  await page.getByRole('menuitem', { name: 'В архив', exact: true }).click();
  await page.locator('.confirm-dialog .confirm-ok').click();
  const archive = page.getByRole('region', { name: 'Архив', exact: true });
  await archive.locator(sourceRow).waitFor();
  await archive.locator(ownedRow).waitFor();
  assert.equal(await archive.locator(continuationRow).count(), 0);
  await threadAction(ownedRow, 'Восстановить из архива');
  const refusal = 'Сначала восстановите владельца жизненного цикла.';
  await page.locator('.delivery-error').filter({ hasText: refusal }).locator('.delivery-head').click();
  await page.getByText(refusal, { exact: true }).waitFor();
  await threadAction(sourceRow, 'Восстановить из архива');
  await threadAction(ownedRow, 'Восстановить из архива');
  await archive.waitFor({ state: 'hidden' });

  await page.evaluate((daemon) => new Promise((resolve, reject) => {
    const trace = 'browser-fork-source';
    let completed = 0;
    const socket = new WebSocket(`ws://${location.host}/ws`);
    const deadline = setTimeout(() => { socket.close(); reject(new Error('Fork fixture did not finish')); }, 10000);
    const send = (kind, input) => socket.send(JSON.stringify({ kind, trace, id: crypto.randomUUID(), time: Date.now(), input }));
    socket.addEventListener('open', () => {
      send('session_created', { name: 'Fork browser fixture', agent: 'history-fixture', daemon_id: daemon, workspace_explicit: true });
      send('user_message', { text: '361 browser early message' });
    });
    socket.addEventListener('message', ({ data }) => {
      const events = JSON.parse(data);
      if (![events].flat().some(item => item.trace === trace && item.kind === 'agent_done')) return;
      completed += 1;
      if (completed === 1) { send('user_message', { text: '361 browser later message' }); return; }
      clearTimeout(deadline);
      socket.close();
      resolve();
    });
  }), remoteDaemonId);
  const forkSource = page.locator('.session-item').filter({ hasText: 'Fork browser fixture' });
  await forkSource.click();
  const earlyMessage = page.getByRole('log').locator('.item-user').filter({ hasText: '361 browser early message' });
  await page.getByRole('log').getByText('361 browser later message', { exact: true }).waitFor();
  await earlyMessage.hover();
  await earlyMessage.getByLabel('Действия сообщения').click();
  await earlyMessage.getByRole('menuitem', { name: 'Ответвить в новый поток' }).click();
  await prompt.fill('361 browser fork prompt');
  await send();
  await page.getByRole('button', { name: 'Копия Fork browser fixture' }).waitFor();
  await page.getByRole('log').getByText('361 browser early message', { exact: true }).waitFor();
  await page.getByRole('log').getByText('361 browser fork prompt', { exact: true }).waitFor();
  assert.equal(await page.getByRole('log').getByText('361 browser later message', { exact: true }).count(), 0);
  await waited(() => {
    const records = readFileSync(folder('fork-prompts'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const fork = records.find(record => record.text.endsWith('\n\n361 browser fork prompt'));
    if (!fork) return false;
    assert.ok(fork.text.includes('361 browser early message'));
    assert.ok(!fork.text.includes('361 browser later message'));
    return true;
  });

  await forkSource.click();
  const oldMessage = page.getByRole('log').locator('.item-user').filter({ hasText: '361 browser early message' });
  await oldMessage.hover();
  await oldMessage.locator('.bubble p').first().evaluate(element => {
    const text = element.firstChild;
    const range = document.createRange();
    range.setStart(text, 4);
    range.setEnd(text, 17);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await oldMessage.getByLabel('Действия сообщения').click();
  await oldMessage.getByRole('menuitem', { name: 'Ответить в боковом чате' }).click();
  const sideChat = page.getByRole('region', { name: 'Боковой чат', exact: true });
  assert.equal(await sideChat.locator('blockquote').textContent(), 'browser early');
  await page.getByRole('log').getByText('361 browser later message', { exact: true }).waitFor();
  assert.equal(await page.locator('.session-item').filter({ hasText: 'Боковой чат' }).count(), 0);
  await sideChat.getByLabel('Сообщение в боковой чат').fill('361 side question');
  await sideChat.getByRole('button', { name: 'Отправить', exact: true }).click();
  await sideChat.getByText('fixture reply', { exact: true }).waitFor();
  await shot('side-chat');
  const sideRecords = readFileSync(folder('fork-prompts'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const sideRequest = sideRecords.find(record => record.text.endsWith('\n\n361 side question'))?.text;
  assert.ok(sideRequest.includes('361 browser early message') && sideRequest.includes('приведён как цитата.\nbrowser early'));
  assert.ok(!sideRequest.includes('361 browser later message'));
  await sideChat.getByRole('button', { name: 'Отправить в основной поток' }).click();
  await sideChat.getByText('Ответ в очереди основного потока.', { exact: true }).waitFor();
  await waited(() => readFileSync(folder('fork-prompts'), 'utf8').includes('Письмо от Боковой чат'));
  await sideChat.getByLabel('Закрыть боковой чат').click();
  await sideChat.waitFor({ state: 'hidden' });
  await page.getByLabel('Боковые чаты', { exact: true }).click();
  await sideChat.getByText('fixture reply', { exact: true }).waitFor();
  await sideChat.getByLabel('Начать боковой чат').click();
  const sidePicker = sideChat.getByLabel('Выбрать боковой чат');
  await sidePicker.waitFor();
  const secondSideDraft = sideChat.getByLabel('Сообщение в боковой чат');
  await secondSideDraft.fill('361 unsent side draft');
  await sidePicker.selectOption({ label: 'browser early' });
  await sideChat.getByText('fixture reply', { exact: true }).waitFor();
  await sidePicker.selectOption({ label: 'Боковой чат' });
  await waited(async () => await secondSideDraft.inputValue() === '361 unsent side draft');
  await sideChat.getByLabel('Закрыть боковой чат').click();

  await draft('Clone library', '361 Chromium clone prompt');
  await chooseRemote();
  await dialog.locator('input[name=repository]').waitFor({ state: 'visible' });
  assert.equal(await dialog.locator('input[name=repository]').inputValue(), remote);
  assert.match(await dialog.locator('input[name=path]').inputValue(), /\.canopus\/checkouts\//);
  await shot('checkout-clone');
  await dialog.locator('input[name=path]').press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.daemon-picker').evaluate(el => el === document.activeElement), true);
  assert.equal(await prompt.inputValue(), '361 Chromium clone prompt');

  await page.reload();
  assert.equal(await prompt.inputValue(), '361 Chromium clone prompt');
  await send();
  await dialog.locator('input[name=repository]').waitFor({ state: 'visible' });
  await dialog.locator('input[name=repository]').fill(remote.replace('fixture.git', 'denied.git'));
  await dialog.locator('input[name=path]').fill(clone);
  await dialog.getByRole('button', { name: 'Клонировать и сохранить' }).click();
  await dialog.getByRole('alert').getByText(/Git не смог клонировать/).waitFor();
  await shot('checkout-refused');
  assert.equal(await dialog.locator('input[name=path]').inputValue(), clone);
  await dialog.locator('input[name=repository]').fill(remote);
  await dialog.getByRole('button', { name: 'Клонировать и сохранить' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await assertPrompt(clone, '361 Chromium clone prompt');
  await prompt.waitFor({ state: 'hidden' });

  await draft('Attach library', '361 Chromium attach prompt');
  await chooseRemote();
  await dialog.getByText('Подключить существующую папку', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Обзор папок' }).click();
  const pathBox = page.locator('#picker-path');
  await pathBox.waitFor();
  await page.locator('.picker-note').filter({ hasText: 'Загрузка…' }).waitFor({ state: 'hidden' });
  await shot('folder-picker');
  await pathBox.fill(root);
  await pathBox.press('Enter');
  await page.getByRole('button', { name: 'attached checkout', exact: true }).click();
  await page.locator('.picker .primary').click();
  await dialog.getByRole('button', { name: 'Проверить и сохранить' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.daemon-picker').evaluate(el => el === document.activeElement), true);
  assert.equal(await prompt.inputValue(), '361 Chromium attach prompt');
  await send();
  await assertPrompt(existing, '361 Chromium attach prompt');

  const registered = (await (await fetch(origin + '/api/projects')).json()).projects;
  for (const [name, checkout] of [['Clone library', clone], ['Attach library', existing]]) {
    const project = registered.find(item => item.id === projects.get(name));
    assert.equal(path.normalize(project.daemon_sources[remoteDaemonId]), checkout);
  }
  await prompt.waitFor({ state: 'hidden' });
  await draft('Attach library', '361 second start');
  await chooseRemote({ setup: false });
  assert.equal(await dialog.count(), 0, 'a bound project opens the composer directly');
  assert.equal(await prompt.inputValue(), '361 second start');

  // Новый проект из черновика (361, по образцу BB): демон → его папка → имя. Демон проверяет папку, проект регистрируется,
  // на удалённом демоне — без локальной папки, с checkout на демоне; черновик получает проект и демона.
  const newDialog = page.getByRole('dialog', { name: 'Новый проект', exact: true });
  const newProject = async ({ fresh = true } = {}) => {
    if (fresh) await page.locator('.sidebar-new').click();
    await projectChip.click();
    await projectMenu.waitFor();
    await projectItem('Новый проект').click();
    await newDialog.waitFor();
  };
  // После добавления проекта черновик обновляется, когда перечитается список проектов.
  const chipLabel = (name) => page.waitForFunction(label => document.querySelector('.project-chip')?.getAttribute('aria-label') === 'Проект нового потока: ' + label, name, { timeout: 5000 });
  const projectsCount = async () => (await (await fetch(origin + '/api/projects')).json()).projects.length;
  const localFresh = folder('local fresh');
  await gitRemote('git', ['clone', remote, localFresh], { timeout: 10000 });
  mkdirSync(localFresh + '/plain');
  const fresh = folder('fresh project');
  await gitRemote('git', ['clone', remote, fresh], { timeout: 10000 });
  mkdirSync(fresh + '/plain');
  await newProject();
  assert.equal(await newDialog.locator('select[name=daemon]').inputValue(), remoteDaemonId, 'диалог открывается на демоне из чипа среды черновика');
  const before = await projectsCount();
  await newDialog.locator('.browser-item').first().waitFor();
  await newDialog.locator('input[name=path]').fill(fresh + '/plain');
  assert.equal(await newDialog.locator('input[name=name]').inputValue(), 'plain', 'имя — по имени папки');
  await newDialog.getByRole('button', { name: 'Добавить проект', exact: true }).click();
  await newDialog.getByRole('alert').getByText(/checkout Git/).waitFor();
  assert.equal(await projectsCount(), before, 'после отказа проверки проекта нет');
  assert.equal(await newDialog.locator('select[name=daemon]').isDisabled(), false);
  await newDialog.locator('input[name=path]').fill(fresh);
  assert.equal(await newDialog.locator('input[name=name]').inputValue(), 'fresh project');
  for (const [width, height] of [[1440, 900], [1280, 450]]) {
    await page.setViewportSize({ width, height });
    await newDialog.screenshot({ path: process.env.CANOPUS_SHOTS ? `${process.env.CANOPUS_SHOTS}/new-project-remote-${width}x${height}.png` : undefined });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await newDialog.getByRole('button', { name: 'Добавить проект', exact: true }).click();
  await newDialog.waitFor({ state: 'hidden' });
  await chipLabel('fresh project');
  assert.match(await page.locator('.daemon-picker').textContent(), new RegExp(remoteDaemonId));
  let added = (await (await fetch(origin + '/api/projects')).json()).projects.find(item => item.name === 'fresh project');
  assert.deepEqual(added.folders, [], 'локальной папки у проекта нет');
  assert.equal(path.normalize(added.daemon_sources[remoteDaemonId]), fresh);
  await newProject({ fresh: false });
  await newDialog.locator('input[name=path]').press('Escape');
  await newDialog.waitFor({ state: 'hidden' });
  assert.equal(await projectsCount(), before + 1, 'отмена ничего не регистрирует');
  await chipLabel('fresh project');

  // Тот же демон хаба: обзор и проверка — файловой системой хаба, папка становится локальной папкой проекта.
  await newProject();
  await newDialog.locator('select[name=daemon]').selectOption('local');
  await newDialog.locator('input[name=path]').fill(fresh + '/plain');
  assert.equal(await newDialog.locator('input[name=name]').inputValue(), 'plain');
  await newDialog.locator('input[name=path]').fill(localFresh);
  assert.equal(await newDialog.locator('input[name=name]').inputValue(), 'local fresh');
  await newDialog.screenshot({ path: process.env.CANOPUS_SHOTS ? `${process.env.CANOPUS_SHOTS}/new-project-local.png` : undefined });
  await newDialog.getByRole('button', { name: 'Добавить проект', exact: true }).click();
  await newDialog.waitFor({ state: 'hidden' });
  await chipLabel('local fresh');
  added = (await (await fetch(origin + '/api/projects')).json()).projects.find(item => item.name === 'local fresh');
  assert.equal(path.normalize(added.folders[0].path), localFresh);

  // Возврат в сохранённый удалённый проект: черновик снова использует демон проекта.
  await chooseProject('fresh project');
  assert.match(await page.locator('.daemon-picker').textContent(), new RegExp(remoteDaemonId));
  await prompt.fill('361 Chromium fresh project prompt');
  await send();
  await assertPrompt(fresh, '361 Chromium fresh project prompt');
  await prompt.waitFor({ state: 'hidden' });

  await draft('Offline library', '361 offline draft');
  await chooseRemote();
  await dialog.locator('input[name=repository]').waitFor({ state: 'visible' });
  const exited = new Promise(resolve => daemon.once('exit', resolve));
  daemon.kill();
  await exited;
  await dialog.locator('input[name=path]').fill(folder('offline checkout'));
  await dialog.getByRole('button', { name: 'Клонировать и сохранить' }).click();
  await dialog.getByRole('alert').waitFor();
  assert.notEqual(await dialog.getByRole('alert').textContent(), '');
  await shot('checkout-daemon-stopped');
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  assert.equal(await prompt.inputValue(), '361 offline draft');
  assert.deepEqual(errors, []);
  console.log('Chromium: BB-style draft row at 1440×900 and 1280×450 with right panel, project chip popover with search, keyboard and focus, no-project and new-project actions, chat transition, new project on this computer and remote-only with daemon folder check, refused check, cancel and daemon switch, local launch, continuation, early history fork from the message menu, side chat, lifecycle archive and recovery, clone, cancel, reload, remote access denied, retry, remote browse, offline daemon and original prompts');
} finally {
  await browser?.close();
  spawnSync(binary, ['--config', folder('config.json'), 'daemon', 'stop', '--id', managed],
    { cwd: repo, env, stdio: 'ignore', timeout: 10000 });
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const ended = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await ended;
  }
  if (server.listening) await stop(server);
  rmSync(root, { recursive: true, force: true });
}
