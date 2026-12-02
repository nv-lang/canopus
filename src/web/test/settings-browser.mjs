// Проверка и скриншоты двупроектного изолированного контура задачи 364.
// node src/web/test/settings-browser.mjs <playwright-module> <chrome> <hub-origin> <out-dir>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwrightPath, chromePath, origin, outDir] = process.argv.slice(2);
assert.ok(playwrightPath && chromePath && origin && outDir);
const { chromium } = await import(pathToFileURL(path.resolve(playwrightPath)).href);
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
fs.mkdirSync(outDir, { recursive: true });

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const shot = (name) => page.screenshot({ path: path.join(outDir, name + '.png') });
  const response = await page.request.get(origin + '/api/projects');
  const payload = await response.json();
  const projects = Array.isArray(payload) ? payload : payload.projects;
  const projectA = projects.find((project) => project.name === 'Проект Альфа');
  const projectB = projects.find((project) => project.name === 'Проект Бета');
  assert.ok(projectA && projectB, 'use only the isolated test fixture');

  let releaseInitialRead;
  const initialRead = new Promise((resolve) => { releaseInitialRead = resolve; });
  const heldRead = async (route) => { await initialRead; await route.continue(); };
  await page.route('**/api/settings', heldRead);
  await page.goto(origin);
  const open = page.getByRole('button', { name: 'Настройки', exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Настройки' });
  const row = (key) => dialog.locator(`[data-key="${key}"]`);
  const nav = (id) => dialog.locator(`.settings-nav-item[data-id="${id}"]`);
  const openItem = async (id) => {
    await nav(id.startsWith('project:') ? 'projects' : 'daemons').click();
    await dialog.locator(`.settings-collection-open[data-id="${id}"]`).click();
  };
  const status = (text) => dialog.getByRole('status').filter({ hasText: text }).waitFor();
  const close = () => dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
  const drop = () => dialog.locator('.settings-draft-bar .link-btn').click();
  await dialog.getByRole('status', { name: 'Читаем настройки…' }).waitFor();
  const loadingSize = await dialog.boundingBox();
  assert.equal(await dialog.getByText('Нет данных.', { exact: true }).count(), 0);
  releaseInitialRead();
  await row('port').waitFor();
  await page.unroute('**/api/settings', heldRead);
  assert.deepEqual(await dialog.boundingBox(), loadingSize);
  const search = dialog.getByRole('searchbox');
  await search.focus();
  assert.deepEqual(await search.evaluate((input) => [
    getComputedStyle(input).outlineStyle, getComputedStyle(input.parentElement).outlineStyle,
  ]), ['none', 'solid']);
  assert.equal((await search.locator('..').boundingBox()).height, (await row('port').getByRole('textbox').boundingBox()).height);
  assert.equal(await dialog.getByRole('button', { name: 'Скопировать путь' }).count(), 0);
  const formTab = dialog.getByRole('tab', { name: 'Форма', exact: true });
  const jsonTab = dialog.getByRole('tab', { name: 'JSON', exact: true });
  await formTab.focus();
  await formTab.press('ArrowRight');
  assert.equal(await jsonTab.evaluate((tab) => tab === document.activeElement), true);
  await jsonTab.press('Enter');
  assert.equal(await jsonTab.getAttribute('aria-selected'), 'true');
  assert.equal((await dialog.locator('.settings-file').boundingBox()).height, 40);
  await dialog.getByRole('tab', { name: 'Форма', exact: true }).click();
  await shot('01-hub');
  assert.deepEqual(await dialog.locator('.settings-nav-item').evaluateAll((buttons) => buttons.map((button) => button.textContent)),
    ['Настройки Хаба', 'Демоны', 'Проекты', 'Диагностика запуска агентов']);
  await nav('daemons').click();
  await dialog.getByRole('button', { name: 'Открыть настройки: Хаб' }).waitFor();
  await shot('09-daemons-list');
  await dialog.getByRole('button', { name: 'Добавить демон', exact: true }).click();
  const addDaemon = page.getByRole('dialog', { name: 'Добавить демон', exact: true });
  const daemonIdentifier = addDaemon.getByRole('textbox', { name: 'Идентификатор' });
  await daemonIdentifier.focus();
  assert.deepEqual(await daemonIdentifier.evaluate(input => {
    const css = getComputedStyle(input);
    return [css.outlineWidth, css.outlineOffset];
  }), ['2px', '-2px']);
  await addDaemon.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await dialog.getByRole('button', { name: 'Открыть настройки: Хаб' }).click();
  await dialog.getByRole('tab', { name: 'Агенты', exact: true }).click();
  const hubAgent = row('agents').locator('details').first();
  await hubAgent.locator('summary').click();
  assert.equal(await hubAgent.getByText('Запуск агента', { exact: true }).count(), 0);
  const probe = hubAgent.getByRole('textbox', { name: 'Аргументы проверки', exact: true });
  const probeHint = await probe.getAttribute('aria-describedby');
  const gaps = await probe.evaluate((input, id) => {
    const field = input.getBoundingClientRect();
    const label = input.labels[0].getBoundingClientRect();
    const hint = document.getElementById(id).getBoundingClientRect();
    return [field.top - label.bottom, hint.top - field.bottom];
  }, probeHint);
  assert.deepEqual(gaps, [6, 6]);
  const hubEnv = hubAgent.getByRole('textbox', { name: 'Окружение агента', exact: true });
  const jwtFixture = 'JWT_SECRET=placeholder\nJWT_EXPIRES_IN=24h';
  await hubEnv.fill(jwtFixture);
  await dialog.getByRole('tab', { name: 'JSON', exact: true }).click();
  const hubEditor = dialog.getByRole('textbox', { name: 'JSON', exact: true });
  const hubConfig = JSON.parse(await hubEditor.inputValue());
  assert.deepEqual(hubConfig.agents.fixture.env, { JWT_SECRET: 'placeholder', JWT_EXPIRES_IN: '24h' });
  await shot('12-agent-environment-json');
  await dialog.getByRole('tab', { name: 'Агенты', exact: true }).click();
  if (!(await hubEnv.isVisible())) {
    await hubAgent.locator('summary').click();
  }
  assert.equal(await hubEnv.inputValue(), jwtFixture);
  await shot('13-agent-environment');
  await nav('projects').click();
  await dialog.getByRole('button', { name: 'Открыть настройки: Проект Альфа' }).waitFor();
  const moveAlpha = dialog.getByRole('button', { name: 'Порядок проекта: Проект Альфа' });
  const ordering = page.waitForResponse((response) => response.url().endsWith('/api/project-order') && response.ok());
  await moveAlpha.press('ArrowDown');
  await ordering;
  await dialog.locator('.settings-collection-open').first().getByText('Настроить').waitFor();
  await page.waitForFunction((id) => document.querySelector('.settings-collection-open')?.dataset.id === id, 'project:' + projectB.id);
  const moveBeta = dialog.getByRole('button', { name: 'Порядок проекта: Проект Бета' });
  const dragOrdering = page.waitForResponse((response) => response.url().endsWith('/api/project-order') && response.ok());
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await moveBeta.dispatchEvent('dragstart', { dataTransfer: transfer });
  const dropRow = moveAlpha.locator('..');
  const dropRect = await dropRow.boundingBox();
  await dropRow.dispatchEvent('dragover', { dataTransfer: transfer, clientY: dropRect.y + dropRect.height - 8 });
  assert.equal(await dropRow.evaluate((element) => getComputedStyle(element, '::after').height), '2px');
  assert.equal(await moveBeta.locator('..').evaluate((element) => getComputedStyle(element).opacity), '0.45');
  await shot('11-project-drop-marker');
  await dropRow.dispatchEvent('drop', { dataTransfer: transfer, clientY: dropRect.y + dropRect.height - 8 });
  await transfer.dispose();
  await dragOrdering;
  await page.waitForFunction((id) => document.querySelector('.settings-collection-open')?.dataset.id === id, 'project:' + projectA.id);
  await shot('10-projects-list');


  const settingsA = `/api/settings?scope=project&project=${projectA.id}`;
  let release;
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const delayed = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/settings?scope=project&project=' + projectA.id, async (route) => {
    started();
    await delayed;
    // Use the real response, but deliver it after the other project has loaded.
    await route.continue();
  }, { times: 1 });
  await openItem('project:' + projectA.id);
  await waiting;
  assert.equal(await dialog.locator('.settings-collection-open').count(), 2);
  await openItem('project:' + projectB.id);
  await row('default_daemon').waitFor();
  const late = page.waitForResponse('**' + settingsA);
  release();
  await late;
  assert.equal(await nav('projects').getAttribute('aria-current'), 'page');
  assert.equal(await dialog.locator('.settings-head h4').textContent(), 'Проект Бета');

  await openItem('project:' + projectA.id);
  await row('default_daemon').waitFor();
  const projectText = dialog.getByRole('textbox', { name: 'Переменные окружения', exact: true });
  assert.equal(await projectText.getAttribute('rows'), '4');
  await projectText.fill('BROKEN');
  await status('ожидается «=»');
  assert.equal(await projectText.inputValue(), 'BROKEN');
  await projectText.fill('CANOPUS_364_TEST=fixture');
  await dialog.getByText('Сохранено.', { exact: true }).waitFor();
  assert.equal((await (await page.request.get(origin + '/api/projects/' + projectA.id)).json()).env, 'CANOPUS_364_TEST=fixture');
  const defaultDaemon = row('default_daemon').getByRole('combobox');
  async function localThread(expected) {
    return await page.evaluate(({ project, expected }) => new Promise((resolve, reject) => {
      const url = new URL('/ws?history=lazy', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url);
      const trace = 'checkout-test-' + crypto.randomUUID();
      const timer = setTimeout(() => { socket.close(); reject(new Error('Missing local checkout event')); }, 8000);
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        id: crypto.randomUUID(), trace, time: Date.now(), step: 0, kind: 'session_created',
        input: { name: 'Checkout test', project_id: project, daemon_id: 'local', agent: 'fixture', worktree: false },
      })));
      socket.addEventListener('message', ({ data }) => {
        let event;
        try { event = JSON.parse(data); } catch { return; }
        if (event.trace !== trace || event.kind !== expected) return;
        clearTimeout(timer);
        socket.close();
        resolve(event.input);
      });
    }), { project: projectA.id, expected });
  }

  const checkouts = dialog.getByRole('region', { name: 'Папки проекта на демонах' });
  assert.equal(await dialog.locator('[data-key="port"],[data-key="store"],[data-key="agents"]').count(), 0);
  assert.match(await checkouts.locator('code').first().textContent(), /alpha$/);
  assert.equal(await checkouts.getByRole('button', { name: 'Подтвердить текущую папку' }).count(), 0);
  await checkouts.getByRole('button', { name: 'Изменить папку' }).click();
  const picker = page.getByRole('dialog', { name: /^Выбор папки/ });
  await picker.getByRole('textbox', { name: 'Путь к папке' }).fill('/tmp');
  await picker.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await checkouts.getByText('/tmp', { exact: true }).waitFor();
  assert.equal((await localThread('session_created')).folder, '/tmp');
  await shot('02-project');
  await checkouts.getByRole('button', { name: 'Убрать папку из проекта', exact: true }).click();
  await page.getByRole('dialog', { name: 'Убрать папку из проекта', exact: true })
    .getByRole('button', { name: 'Убрать папку из проекта', exact: true }).click();
  await checkouts.getByText('У проекта пока нет папок.', { exact: true }).waitFor();
  assert.match((await localThread('error')).message, /нет рабочей папки|снята привязка/);
  await checkouts.getByRole('button', { name: 'Добавить папку проекта' }).click();
  await page.getByRole('dialog', { name: 'Выберите демон', exact: true }).getByRole('button', { name: 'Хаб', exact: true }).click();
  await picker.getByRole('textbox', { name: 'Путь к папке' }).fill('/tmp');
  await picker.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await checkouts.getByText('/tmp', { exact: true }).waitFor();
  const workerFolders = origin + '/api/daemons/qa-worker/folders';
  const remoteHome = (await (await page.request.get(workerFolders)).json()).last;
  assert.ok(remoteHome);
  await checkouts.getByRole('button', { name: 'Добавить папку проекта' }).click();
  const workerPicker = page.getByRole('dialog', { name: 'Выбор папки · qa-worker' });
  await workerPicker.getByRole('button', { name: 'Выбрать', exact: true }).waitFor();
  await page.waitForFunction(path => document.querySelector('#picker-path')?.value === path, remoteHome);
  const remoteCheckout = workerPicker.getByRole('button', { name: 'project-checkout', exact: true });
  await remoteCheckout.click();
  await shot('14-add-remote-project-folder');
  await workerPicker.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await checkouts.getByText(remoteHome + '/project-checkout', { exact: true }).waitFor();
  await defaultDaemon.selectOption('local');
  await projectText.fill('CANOPUS_364_TEST=before-close');
  await close();
  await dialog.waitFor({ state: 'hidden' });
  const projectAfterClose = await (await page.request.get(origin + settingsA)).json();
  assert.equal(projectAfterClose.config.default_daemon, 'local');
  assert.equal((await (await page.request.get(origin + '/api/projects/' + projectA.id)).json()).env, 'CANOPUS_364_TEST=before-close');

  await open.click();
  await row('port').waitFor();
  const port = row('port').locator('input');
  await port.fill('70000');
  await status('не прошло проверку');
  assert.equal(await port.inputValue(), '70000');
  await shot('03-invalid');
  await drop();
  await page.waitForFunction(() => document.querySelector('[data-key="port"] input')?.value !== '70000');

  const hubUrl = origin + '/api/settings';
  const hub = await (await page.request.get(hubUrl)).json();
  const next = hub.config.parent_notifications === 'off' ? 'stuck' : 'off';
  assert.equal((await page.request.put(hubUrl, { data: { key: 'parent_notifications', value: next, base: hub.revision } })).status(), 200);
  await port.fill('8123');
  await status('изменился после чтения');
  await openItem('project:' + projectA.id);
  await row('default_daemon').waitFor();
  await nav('hub').click();
  await status('изменился после чтения');
  assert.equal(await port.inputValue(), '8123');
  await shot('04-conflict');
  await drop();

  await openItem('daemon:qa-worker');
  await row('worktree_root').waitFor();
  const workerUrl = origin + '/api/settings?scope=daemon&daemon=qa-worker';
  const env = dialog.getByRole('textbox', { name: 'Окружение демона', exact: true });
  assert.equal(await env.getAttribute('rows'), '4');
  assert.equal(await dialog.getByRole('button', { name: 'Сохранить', exact: true }).count(), 0);
  await env.fill('BROKEN');
  await dialog.getByText(/ожидается «=»/).first().waitFor();
  const workerWrite = () => page.waitForResponse(response =>
    response.url() === workerUrl && response.request().method() === 'PUT' && response.ok());
  await Promise.all([workerWrite(), env.fill('DEMO_PROXY=fixture')]);
  await Promise.all([
    page.waitForResponse(response => response.url() === workerUrl && response.request().method() === 'GET'),
    dialog.getByRole('button', { name: 'Перечитать настройки' }).click(),
  ]);
  assert.equal(await env.inputValue(), 'DEMO_PROXY=fixture');

  assert.equal(await row('agents').count(), 0);
  await dialog.getByRole('tab', { name: 'Агенты', exact: true }).click();
  const firstAgent = row('agents').locator('details').first();
  await firstAgent.locator('summary').click();
  const agentEnv = firstAgent.getByRole('textbox', { name: 'Окружение агента', exact: true });
  assert.equal(await agentEnv.getAttribute('rows'), '4');
  await Promise.all([workerWrite(), agentEnv.fill('DEMO_AGENT=fixture')]);
  assert.equal(await firstAgent.getByRole('button', { name: 'Сохранить', exact: true }).count(), 0);
  await Promise.all([workerWrite(), agentEnv.fill('DEMO_AGENT=fixture\nDEMO_EXTRA=fixture')]);
  assert.match(await agentEnv.inputValue(), /DEMO_EXTRA=fixture/);
  await shot('05-daemon');
  await dialog.getByRole('tab', { name: 'JSON', exact: true }).click();
  const editor = dialog.getByRole('textbox', { name: 'JSON', exact: true });
  const saveJson = dialog.locator('.actions').getByRole('button', { name: 'Сохранить', exact: true });
  const [editorBox, saveBox] = await Promise.all([editor.boundingBox(), saveJson.boundingBox()]);
  assert.ok(saveBox.y >= editorBox.y + editorBox.height);
  assert.ok(saveBox.width < editorBox.width / 2);
  const config = JSON.parse(await editor.inputValue());
  assert.deepEqual(config.env, { DEMO_PROXY: 'fixture' });
  assert.match(JSON.stringify(config), /"DEMO_AGENT":"fixture"/);
  config.worktree_root = '/tmp';
  config.env.DEMO_PROXY = 'from JSON';
  await editor.fill(JSON.stringify(config, null, 2));
  await saveJson.click();
  await status('Сохранено');
  assert.equal((await (await page.request.get(workerUrl)).json()).config.worktree_root, '/tmp');
  await shot('06-json');

  await dialog.getByRole('tab', { name: 'Форма', exact: true }).click();
  await row('worktree_root').waitFor();
  assert.equal(await env.inputValue(), 'DEMO_PROXY="from JSON"');
  assert.equal(await row('worktree_root').locator('.danger').count(), 0);
  await dialog.getByRole('tab', { name: 'Агенты', exact: true }).click();
  const former = row('agents').locator('details').filter({ hasText: 'broken' });
  await former.locator('summary').click();
  page.once('dialog', (prompt) => prompt.dismiss());
  await former.getByRole('button', { name: 'Удалить агента' }).click();
  assert.ok(await former.isVisible());
  page.once('dialog', (prompt) => prompt.accept());
  await former.getByRole('button', { name: 'Удалить агента' }).click();
  await status('Сохранено');
  const daemonAfterRemoval = await (await page.request.get(origin + '/api/settings?scope=daemon&daemon=qa-worker')).json();
  assert.deepEqual(daemonAfterRemoval.config.agents.map((agent) => agent.id), ['fixture']);

  await nav('agents').click();
  await dialog.getByRole('table').getByRole('rowheader').first().waitFor();
  await shot('07-availability');
  await openItem('project:' + projectB.id);
  await row('default_daemon').waitFor();
  page.once('dialog', async (prompt) => {
    assert.match(prompt.message(), /Проект Бета.*История и папка/);
    await prompt.accept();
  });
  await dialog.getByRole('button', { name: 'Удалить проект', exact: true }).click();
  await status('Регистрация проекта удалена');
  assert.equal((await page.request.get(origin + '/api/projects/' + projectB.id)).status(), 404);
  assert.deepEqual(errors, []);
  console.log('PASS: navigation race, autosave queue, stable input, close flush, validation, conflict, daemon JSON, key and agent removal, project deletion');
} finally {
  await browser.close();
}
