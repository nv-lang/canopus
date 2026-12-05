// Задача 378: исходящее сообщение на настоящем хабе с тестовым агентом (изолированный экземпляр, свой каталог данных).
//   node src/web/test/queue-live.mjs <playwright-core/index.mjs> <chrome> <canopus>
// Хаб запускается из дерева задачи с его же страницами (web_dir = src/web); агент — этот файл с ключом --agent
// (ACP по stdio: отвечает двумя кусками текста; на слово МЕДЛЕННО держит ход 4 с). WebSocket страницы идёт через
// пробу: она умеет задерживать ответы хаба (отложенная доставка) и рвать соединение после конкретного сообщения.
// Считается то же, что в queue-browser.mjs: узел сообщения один и тот же, геометрия пузыря по кадрам, снятия из ленты.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const repo = fileURLToPath(new URL('../../../', import.meta.url));

if (process.argv.includes('--agent')) {
  const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const chunk = (sessionId, text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    if (request.method === 'initialize') send({ id: request.id, result: { protocolVersion: 1, agentInfo: { name: 'queue-fixture', version: '1' } } });
    else if (request.method === 'session/new') send({ id: request.id, result: { sessionId: 'queue-fixture-session' } });
    else if (request.method === 'session/prompt') {
      const { sessionId, prompt } = request.params;
      const text = prompt.map(part => part.text ?? '').join(' ');
      await new Promise(resolve => setTimeout(resolve, /МЕДЛЕННО/.test(text) ? 4000 : 150));
      const subject = /live-[A-Za-zА-Яа-яЁё0-9-]+|МЕДЛЕННО/.exec(text)?.[0] ?? text.slice(-16);
      chunk(sessionId, `Ответ агента на «${subject}».`);
      chunk(sessionId, ' Второй кусок ответа.');
      send({ id: request.id, result: { stopReason: 'end_turn' } });
    } else if (request.method === 'session/cancel') send({ id: request.id, result: {} });
  }
  process.exit(0);
}

const [modulePath, chromePath, binary] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(path.resolve(modulePath)).href);
const root = mkdtempSync(path.join(os.tmpdir(), 'canopus-queue-live-'));
const folder = name => path.join(root, name);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = [];
const results = [];

function start(args, stream, pattern) {
  const child = spawn(path.resolve(binary), args, { cwd: repo, env: { ...process.env, HOME: folder('profile'), USERPROFILE: folder('profile'), PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); // своя группа процессов: остановка убирает и агентов, и управляемый демон
  children.push(child);
  let log = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { log = (log + chunk).slice(-6000); });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child[stream] });
    const timer = setTimeout(() => reject(new Error(log || 'hub start timed out')), 20000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`hub exited ${code}: ${log}`)); });
    lines.on('line', line => { const found = pattern.exec(line); if (found) { clearTimeout(timer); lines.close(); resolve(found); } });
  });
}

mkdirSync(folder('profile'));
const port = await new Promise(resolve => { const probe = import('node:net').then(net => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); });
writeFileSync(folder('config.json'), JSON.stringify({
  port, store: 'files', voice: false, parent_notifications: 'off',
  agents: [{ id: 'fixture', label: 'Fixture', program: process.execPath, args: [self, '--agent'], ask: 'off' }],
}));
writeFileSync(folder('local-daemon.json'), JSON.stringify({ id: 'queue-live-hub' }));
await start(['hub', 'start', '--config', folder('config.json')], 'stderr', /listening on http/);
const origin = `http://127.0.0.1:${port}/`;
for (let i = 0; i < 100 && !(await fetch(origin).catch(() => null))?.ok; i += 1) await sleep(100);

// Прокси WebSocket страницы: задержка ответов хаба и обрыв после помеченного сообщения.
const link = { delay: 0, dropNext: false, dropped: 0, fromHub: [], toHub: [] };
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
// страница открывает сокет с параметром (/ws?history=lazy): перехват по началу адреса
await page.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${port}/ws`), ws => {
  const server = ws.connectToServer();
  server.onMessage(raw => {
    const frame = JSON.parse(String(raw));
    link.fromHub.push(`${frame.kind}${frame.kind === 'message_delivery' ? `(accepted ${frame.input.accepted})` : frame.input?.turn ? `(${frame.input.client_id ? 'client ' : ''}turn ${String(frame.input.turn).slice(0, 14)})` : ''}`);
    if (link.delay > 0) setTimeout(() => { if (ws.send) ws.send(raw); }, link.delay); else ws.send(raw);
  });
  ws.onMessage(raw => {
    const frame = JSON.parse(String(raw));
    link.toHub.push(`${frame.kind}(${String(frame.id).slice(0, 6)}${frame.input?.turn ? ' turn ' + String(frame.input.turn).slice(0, 14) : ''})`);
    if (frame.kind === 'user_message' && link.dropNext) { link.dropNext = false; link.dropped += 1; ws.close(); return; }
    server.send(raw);
  });
});
await page.goto(origin);
await page.locator('.sidebar-new').waitFor();
await page.locator('.sidebar-new').click(); // новый черновик потока без проекта
const input = page.locator('#composer-input');
await input.waitFor();
await page.waitForFunction(() => document.querySelector('#composer-input')?.disabled === false);

async function observe(page, marker) {
  await page.evaluate(marker => {
    const thread = document.querySelector('.thread');
    const nodes = () => [...thread.children].filter(node => node.classList.contains('item-user') && node.textContent.includes(marker)); // ответ агента цитирует текст сообщения
    const round = r => [Math.round(r.top * 10) / 10, Math.round(r.height * 10) / 10, Math.round(r.width * 10) / 10];
    const probe = window.__probe = { marker, frames: [], removed: 0, running: true, mark: null };
    const sample = () => {
      const found = nodes();
      if (!probe.mark && found.length === 1) probe.mark = found[0];
      const bubble = found[0]?.querySelector('.bubble');
      // геометрия сообщения относительно ленты: размер пузыря и отступ от предыдущего элемента; прокрутка у низу
      // двигает всё содержимое, когда меняется то, что ниже (ход агента, строка «Срочно»), — это не геометрия сообщения
      const previous = found[0]?.previousElementSibling;
      const bubbleRect = bubble?.getBoundingClientRect();
      probe.frames.push({ count: found.length, ids: found.map(n => { n.__id ??= Math.random().toString(36).slice(2, 7); return n.__id; }).join(','),
        geo: bubbleRect ? [round(bubbleRect)[1], round(bubbleRect)[2], previous ? Math.round((bubbleRect.top - previous.getBoundingClientRect().bottom) * 10) / 10 : -1] : null,
        same: found.length === 1 && found[0] === probe.mark });
      if (probe.running) requestAnimationFrame(sample);
    };
    new MutationObserver(records => {
      for (const record of records) for (const node of record.removedNodes) if (node.nodeType === 1 && node.textContent.includes(marker)) probe.removed += 1;
    }).observe(thread, { childList: true });
    requestAnimationFrame(sample);
  }, marker);
}
const stop = page => page.evaluate(() => { const probe = window.__probe; probe.running = false; return probe; });
const nodeState = (page, marker) => page.evaluate(marker => {
  const node = [...document.querySelectorAll('.thread > .item.item-user')].find(node => node.textContent.includes(marker));
  return node ? { state: node.dataset.state ?? '', bubble: node.querySelector('.bubble')?.textContent ?? '' } : null;
}, marker);
const waitState = (page, marker, wanted, timeout = 15000) => page.waitForFunction(([marker, wanted]) => {
  const node = [...document.querySelectorAll('.thread > .item.item-user')].find(node => node.textContent.includes(marker));
  return node && (Array.isArray(wanted) ? wanted.includes(node.dataset.state) : node.dataset.state === wanted);
}, [marker, wanted], { timeout });
const send = async (page, text) => { await input.fill(text); await input.press('Enter'); };

function verdict(name, sample, steps) {
  const seen = sample.frames.filter(frame => frame.count > 0);
  const entry = { name, frames: seen.length, badCounts: seen.filter(frame => frame.count !== 1).length,
    geometryVersions: new Set(seen.map(frame => JSON.stringify(frame.geo))).size, notSame: seen.filter(frame => !frame.same).length,
    removed: sample.removed, steps };
  results.push(entry);
  assert.equal(entry.badCounts, 0, `${name}: кадры без единственного узла сообщения: ${JSON.stringify(sample.frames.map((frame, at) => [at, frame.count]))}`);
  assert.equal(entry.geometryVersions, 1, `${name}: геометрия сообщения меняется: ${[...new Set(seen.map(frame => JSON.stringify(frame.geo)))]}`);
  assert.equal(entry.notSame, 0, `${name}: узел сообщения заменён другим; узлы по кадрам: ${seen.map((frame, at) => `${at}:${frame.count}:${frame.ids}`).filter((line, at, all) => at === 0 || line.slice(2) !== all[at - 1].slice(2)).join(' → ')}`);
  assert.equal(entry.removed, 0, `${name}: узел сообщения снимался из ленты ${entry.removed} раз(а)`);
  return entry;
}

try {
  // 1. быстрая отправка: ответ хаба без задержки
  {
    const marker = 'live-быстрое';
    await observe(page, marker);
    await send(page, `${marker} сообщение`);
    await waitState(page, marker, 'sent', 20000);
    await sleep(300);
    await page.waitForFunction(marker => [...document.querySelectorAll('.thread > .item')].some(node => node.textContent.includes('Ответ агента на «live-быстрое')), marker);
    const sample = await stop(page);
    verdict('fast', sample, [{ state: 'sent', ...(await nodeState(page, marker)) }]);
    assert.ok(link.toHub.some(kind => kind.startsWith('user_message')) && link.fromHub.some(kind => kind.startsWith('message_delivery(accepted')), 'хаб принял сообщение и выслал квитанцию');
  }
  // 2. отложенная доставка: ответы хаба задержаны на 1,5 с
  {
    const marker = 'live-отложенное';
    link.delay = 1500;
    await observe(page, marker);
    await send(page, `${marker} сообщение`);
    await waitState(page, marker, 'sending', 5000).catch(() => {});
    await sleep(200);
    const inFlight = await nodeState(page, marker);
    assert.equal(inFlight.state, 'sending', 'полторы секунды сообщение остаётся в пути тем же узлом');
    await waitState(page, marker, 'sent', 20000);
    await sleep(300);
    link.delay = 0;
    verdict('delayed', await stop(page), [{ state: 'sending' }, { state: 'sent', ...(await nodeState(page, marker)) }]);
  }
  // 3. очередь: агент занят 4 с, два сообщения встают в очередь и уходят по одному
  {
    const markers = ['live-очередь-1', 'live-очередь-2'];
    for (const marker of markers) await observe(page, marker);
    await send(page, 'МЕДЛЕННО первый ход');
    await sleep(700);
    for (const marker of markers) { await send(page, `${marker} сообщение`); await sleep(150); }
    await sleep(400);
    const queued = [];
    for (const marker of markers) { const state = await nodeState(page, marker); assert.equal(state.state, 'queued', `${marker} в очереди`); queued.push(state); }
    for (const marker of markers) await waitState(page, marker, 'sent', 30000);
    await sleep(500);
    const steps = [];
    for (const [at, marker] of markers.entries()) {
      const sample = await stop(page);
      steps.push(verdict(`queue-${at + 1}`, sample, [{ state: 'queued' }, { state: 'sent', ...(await nodeState(page, marker)) }]));
    }
    const order = await page.evaluate(markers => [...document.querySelectorAll('.thread > .item.item-user')].filter(node => markers.some(marker => node.textContent.includes(marker))).map(node => markers.find(marker => node.textContent.includes(marker))), markers);
    assert.deepEqual(order, markers, 'порядок сообщений в истории — порядок постановки');
    await page.waitForFunction(() => [...document.querySelectorAll('.thread > .item')].some(node => node.textContent.includes('Ответ агента на «live-очередь-2')), null, { timeout: 20000 });
    await sleep(300);
  }
  // 4. сбой и повтор: сервер отклоняет загрузку картинки (413), сбой в том же узле с доступным повтором;
  //    повтор проходит до настоящего хаба, агент отвечает
  {
    const marker = 'live-повтор';
    let refuse = true;
    await page.route('**/api/session-image/*', route => refuse
      ? route.fulfill({ status: 413, contentType: 'application/json', body: JSON.stringify({ error: 'Выберите более короткую цитату.' }) })
      : route.continue());
    await observe(page, marker);
    await input.fill(`${marker} с картинкой`);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.plus-btn').click()]);
    await chooser.setFiles(path.join(repo, 'src/web/mock-image.png'));
    await sleep(150);
    await input.press('Enter');
    await waitState(page, marker, 'failed', 20000);
    await sleep(200);
    refuse = false;
    await sleep(200);
    const failed = await nodeState(page, marker);
    assert.equal(failed.state, 'failed');
    await page.mouse.move(0, 0);
    const item = page.locator('.thread > .item').filter({ hasText: marker });
    assert.equal(await item.locator('.msg-actions .msg-state').textContent(), 'Не отправлено');
    await item.locator('.failure-more > summary').click();
    await sleep(250);
    const popover = await item.locator('.failure-popover').evaluate(node => { const r = node.getBoundingClientRect(), l = document.querySelector('.log').getBoundingClientRect(); return { inside: r.left >= l.left - 0.5 && r.right <= l.right + 0.5 && r.top >= l.top - 0.5, text: node.textContent.slice(0, 80) }; });
    assert.equal(popover.inside, true, `подробности сбоя внутри ленты: ${JSON.stringify(popover)}`);
    await item.locator('.msg-actions .msg-now').click();
    await waitState(page, marker, ['sending', 'sent'], 20000);
    await waitState(page, marker, 'sent', 20000);
    await sleep(300);
    const entry = verdict('retry', await stop(page), [{ state: 'uploading' }, { state: 'failed' }, { state: 'sent', ...(await nodeState(page, marker)) }]);
    assert.equal(entry.geometryVersions, 1);
    await page.waitForFunction(marker => [...document.querySelectorAll('.thread > .item')].some(node => node.textContent.includes(`Ответ агента на «${marker}`)), marker, { timeout: 20000 });
    await page.unroute('**/api/session-image/*');
  }
  // 5. потерянное соединение: сообщение ушло в оборванное соединение, страница трижды повторяет отправку и
  //    показывает «доставка не подтверждена» (повтор недоступен по замыслу: запрос мог дойти) тем же узлом
  {
    const marker = 'live-потерянное';
    link.dropNext = true;
    await observe(page, marker);
    await send(page, `${marker} сообщение`);
    await waitState(page, marker, 'failed', 60000);
    await sleep(200);
    assert.equal(link.dropped, 1, 'сообщение потеряно один раз');
    await page.mouse.move(0, 0);
    const item = page.locator('.thread > .item').filter({ hasText: marker });
    const entry = verdict('lost', await stop(page), [{ state: 'sending' }, { state: 'failed', ...(await nodeState(page, marker)) }]);
    assert.equal(entry.geometryVersions, 1);
    assert.equal(await item.locator('.msg-actions .msg-state').textContent(), 'Доставка не подтверждена');
    assert.equal(await item.locator('.msg-actions .msg-now').isDisabled(), true);
    await item.locator('.failure-more > summary').click();
    await sleep(200);
    assert.equal(await item.locator('.failure-popover').getByRole('button', { name: 'Вернуть запрос в поле ввода' }).count(), 1, 'текст сообщения можно вернуть в поле');
  }
  assert.deepEqual(errors, [], `ошибки страницы: ${errors}`);
  for (const entry of results) console.log(`${entry.name}: кадров ${entry.frames}, кадров «не один узел» ${entry.badCounts}, вариантов геометрии ${entry.geometryVersions}, замен узла ${entry.notSame}, снятий узла ${entry.removed}; состояния ${entry.steps.map(step => step.state).join(' → ')}`);
  console.log(`ок: настоящий хаб, ${results.length} сообщений проверены`);
} catch (error) {
  console.log(`сбой пробы: ${String(error.message).split('\n')[0]}`);
  console.log(JSON.stringify({ nodes: await page.evaluate(() => [...document.querySelectorAll('.thread > .item')].map(n => `${n.className}|${n.dataset.state}|${n.textContent.slice(0, 40)}`)), toHub: link.toHub, fromHub: link.fromHub.slice(0, 14), dropped: link.dropped, errors, page: (await page.locator('#main').textContent().catch(() => '')).slice(0, 500), status: await page.locator('#status').textContent().catch(() => '') }));
  throw error;
} finally {
  await browser.close().catch(() => {});
  // штатная остановка управляемого демона хаба (он переживает группу процессов), затем вся группа хаба
  spawnSync(path.resolve(binary), ['--config', folder('config.json'), 'daemon', 'stop', '--id', 'queue-live-hub'], { cwd: folder(''), env: { ...process.env, HOME: folder('profile') }, stdio: 'ignore', timeout: 15000 });
  for (const child of children) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* группа уже закончилась */ }
  }
  await sleep(1500);
  for (const child of children) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* группа уже закончилась */ }
  }
  await sleep(300);
  rmSync(root, { recursive: true, force: true });
}
