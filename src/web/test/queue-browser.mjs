// Задача 378: исходящее сообщение в настоящем Chromium — замер геометрии «до/после» на поддельном хабе.
//   node src/web/test/queue-browser.mjs <playwright-core/index.mjs> <chrome> [--root <папка web>] [--report <файл>]
// --shots <папка>: кадры состояний (область разговора) для визуальной проверки.
// Хаб — синтетические события через перехваченный WebSocket; доставка задерживается на заданное время. Для каждого
// сценария считаются: число узлов с текстом сообщения в каждом кадре, число вариантов геометрии узла и пузыря,
// снятия узла из ленты (MutationObserver), тот же ли это узел, прокрутка ленты. Без --root меряется дерево этого
// файла и проверяются требования задачи; с --root (снимок origin/main) только собираются числа.
// Внешний сервис не нужен: страница, картинки и ответы хаба лежат в дереве.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const option = name => { const at = argv.indexOf(name); return at > 0 ? argv[at + 1] : ''; };
const root = path.resolve(option('--root') || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const reportPath = option('--report');
const shotsDir = option('--shots');
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
const checks = !option('--root'); // числа без проверок — для снимка «до»
const [modulePath, chromePath] = argv.filter(arg => !['--root', '--report', '--shots', option('--root'), option('--report'), option('--shots')].includes(arg));
const { chromium } = await import(pathToFileURL(modulePath).href);

const png = fs.readFileSync(path.join(root, 'mock-image.png'));
const probe = { failUpload: false };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  // /probe/upload?fail=<текст ошибки>: сервер отклоняет загрузку картинки с этой ошибкой; без параметра — принимает
  if (url.pathname === '/probe/upload' && req.method === 'POST') { probe.failUpload = url.searchParams.get('fail') || ''; res.writeHead(204).end(); return; }
  if (req.method === 'POST' && /^\/api\/session-image\/[^/]+$/.test(url.pathname)) {
    if (probe.failUpload) { res.writeHead(413, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: probe.failUpload })); return; }
    return json({ n: 1 });
  }
  if (/^\/api\/session-image\/[^/]+\/\d+$/.test(url.pathname)) { res.setHeader('content-type', 'image/png'); res.end(png); return; }
  const api = { '/api/agents': { agents: [{ id: 'opencode', label: 'OpenCode' }] }, '/api/pools': {}, '/api/projects': { projects: [] }, '/api/result-repositories': { repositories: [] } };
  if (url.pathname in api) return json(api[url.pathname]);
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
  const type = { js: 'text/javascript; charset=utf-8', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2', mjs: 'text/javascript; charset=utf-8' }[name.split('.').pop()] || 'text/html; charset=utf-8';
  res.setHeader('content-type', type);
  res.end(fs.readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const socketUrl = `${base.replace('http', 'ws')}ws`;
const browser = await chromium.launch({ executablePath: chromePath, headless: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const report = { tree: checks ? 'candidate' : 'baseline', scenarios: [] };
const long = 'Первый абзац длинного сообщения с несколькими строками текста, чтобы пузырь занял заметную высоту в ленте.\n\nВторой абзац: список пунктов — раз, два, три, четыре, пять, шесть, семь, восемь, девять, десять.\n\nТретий абзац с оченьдлиннымсловомбезпробелов' + 'о'.repeat(90) + ' и концовкой.';

// Поддельный хаб: на исходящее сообщение отвечает квитанцией, эхом и завершением хода с задержкой delay.
async function hub(page, delay) {
  const state = { socket: null, step: 100, delay, out: [] };
  const send = frame => state.socket?.send(JSON.stringify({ trace: 's', time: Date.now(), step: state.step++, ...frame }));
  let renamed = 0;
  const reply = frame => {
    // как настоящий хаб: ход переименован, квитанция «принято» без хода, сообщение истории, затем квитанция с ходом
    if (state.renamed) {
      const turn = `input-${renamed++}`;
      send({ id: `r0-${frame.id}`, kind: 'message_delivery', input: { client_id: frame.id, accepted: false, turn: '' } });
      send({ id: `i-${frame.id}`, kind: 'message_images', input: { images: frame.input.images ?? [] } });
      send({ id: `u-${frame.id}`, kind: 'user_message', input: { turn, text: frame.input.text } });
      send({ id: `r-${frame.id}`, kind: 'message_delivery', input: { client_id: frame.id, accepted: true, turn } });
      send({ id: `d-${frame.id}`, kind: 'agent_done', input: { turn } });
      return;
    }
    const turn = frame.input.turn;
    send({ id: `r-${frame.id}`, kind: 'message_delivery', input: { client_id: frame.id, accepted: true, turn } });
    // журнал кладёт запись о картинках прямо перед сообщением, к которому они относятся
    if (frame.input.images) send({ id: `i-${frame.id}`, kind: 'message_images', input: { images: frame.input.images.map(i => ({ name: i.name, n: i.n, mime: 'image/png' })) } });
    send({ id: `u-${frame.id}`, kind: 'user_message', input: { turn, text: frame.input.text } });
    send({ id: `d-${frame.id}`, kind: 'agent_done', input: { turn } });
  };
  state.send = send;
  // открытый ход без завершения: агент занят, сообщения страницы встают в очередь
  state.busy = (turn, text) => {
    send({ id: `bu-${turn}`, kind: 'user_message', input: { turn, text } });
    send({ id: `bc-${turn}`, kind: 'agent_chunk', input: { turn, text: 'Идёт работа агента. '.repeat(8) } });
  };
  state.exchange = (turn, text) => {
    send({ id: `hu-${turn}`, kind: 'user_message', input: { turn, text } });
    send({ id: `hc-${turn}`, kind: 'agent_chunk', input: { turn, text: 'Ответ хаба на сообщение. '.repeat(12) } });
    send({ id: `hd-${turn}`, kind: 'agent_done', input: { turn } });
  };
  // перехват ставится до навигации: без ожидания страница успевает открыть настоящее соединение
  await page.routeWebSocket(socketUrl, ws => {
    state.socket = ws;
    ws.send(JSON.stringify({ id: 'created', trace: 's', step: 0, kind: 'session_created', input: { name: 'Замер очереди 378', agent: 'opencode' }, time: 1 }));
    ws.send(JSON.stringify({ kind: 'sessions_ready', sessions: ['s'] }));
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      state.out.push(frame);
      if (frame.kind === 'user_message' && frame.input?.turn) setTimeout(() => reply(frame), state.delay);
    });
  });
  return state;
}

// Наблюдатель в странице: кадры с числом узлов текста и геометрией, снятия узлов из ленты, прокрутка.
async function observe(page, marker) {
  await page.evaluate(marker => {
    const log = document.querySelector('.log');
    const thread = document.querySelector('.thread');
    const nodes = () => [...thread.children].filter(node => node.textContent.includes(marker));
    const round = r => [Math.round(r.top * 10) / 10, Math.round(r.height * 10) / 10, Math.round(r.width * 10) / 10];
    const probe = window.__probe = { marker, frames: [], removed: [], mutations: 0, running: true, mark: null };
    const sample = () => {
      const found = nodes();
      if (!probe.mark && found.length === 1) probe.mark = found[0];
      const bubble = found[0]?.querySelector('.bubble');
      probe.frames.push({ count: found.length, node: found[0] ? round(found[0].getBoundingClientRect()) : null,
        bubble: bubble ? round(bubble.getBoundingClientRect()) : null, same: found.length === 1 && found[0] === probe.mark,
        top: Math.round(log.scrollTop * 10) / 10, queueCount: document.querySelectorAll('.queue-count').length,
        pending: document.querySelectorAll('.delivery-pending').length });
      if (probe.running) requestAnimationFrame(sample);
    };
    new MutationObserver(records => {
      for (const record of records) for (const node of record.removedNodes) {
        probe.mutations += 1;
        if (node.nodeType === 1 && node.textContent.includes(marker)) probe.removed.push(`${node.className} [${node.dataset.key ?? ''}] порядок после: ${[...thread.children].map(n => `${(n.querySelector('.bubble')?.textContent ?? n.className).slice(0, 10)}:${n.dataset.state ?? '-'}`).join(' ')}`);
      }
    }).observe(thread, { childList: true });
    requestAnimationFrame(sample);
  }, marker);
}
const stop = page => page.evaluate(() => { const probe = window.__probe; probe.running = false; return probe; });

/** Состояние узла с текстом marker: классы, состояние, геометрия узла, пузыря и ряда, сосед сверху, прокрутка. */
const state = (page, marker) => page.evaluate(marker => {
  const log = document.querySelector('.log');
  const found = [...document.querySelectorAll('.thread > .item')].filter(node => node.textContent.includes(marker));
  const node = found[0];
  const round = r => [Math.round(r.top * 10) / 10, Math.round(r.height * 10) / 10, Math.round(r.width * 10) / 10];
  const row = node?.querySelector('.msg-actions');
  const bubble = node?.querySelector('.bubble');
  return { count: found.length, cls: node?.className ?? '', state: node?.dataset.state ?? '', same: node === window.__probe?.mark,
    node: node ? round(node.getBoundingClientRect()) : null, bubble: bubble ? round(bubble.getBoundingClientRect()) : null,
    row: row ? round(row.getBoundingClientRect()) : null, rowVisible: row ? getComputedStyle(row).visibility : '',
    prevBottom: node?.previousElementSibling ? Math.round(node.previousElementSibling.getBoundingClientRect().bottom * 10) / 10 : null,
    top: Math.round(log.scrollTop * 10) / 10, fromBottom: Math.round((log.scrollHeight - log.scrollTop - log.clientHeight) * 10) / 10,
    queueCount: document.querySelectorAll('.queue-count').length, pending: document.querySelectorAll('.delivery-pending').length,
    thumbs: node?.querySelectorAll('.thumb').length ?? 0, composer: Math.round(document.querySelector('.composer').getBoundingClientRect().height * 10) / 10,
    rowParts: row ? [...row.children].map(child => { const r = child.getBoundingClientRect(); const cs = getComputedStyle(child); return `${child.className || child.tagName} h${Math.round(r.height * 10) / 10} w${Math.round(r.width * 10) / 10} lh${cs.lineHeight} fs${cs.fontSize}`; }) : [] };
}, marker);

async function waitState(page, marker, wanted, timeout = 8000) {
  await page.waitForFunction(([marker, wanted]) => {
    const node = [...document.querySelectorAll('.thread > .item')].find(node => node.textContent.includes(marker));
    if (!node) return false;
    if (wanted === 'sent') return node.classList.contains('item-user') && !/item-delivery|item-queued/.test(node.className) && !node.querySelector('.delivery-error');
    if (wanted === 'outgoing') return ['uploading', 'sending', 'retrying', 'received', 'accepted'].includes(node.dataset.state) || /item-delivery/.test(node.className);
    if (wanted === 'failed') return node.dataset.state === 'failed' || Boolean(node.querySelector('.delivery-error'));
    return false;
  }, [marker, wanted], { timeout });
}
/** Ждать, пока у наблюдаемого сообщения появится данное состояние (мгновенная доставка может его уже сменить — тогда не ждать). */
async function settle(page, marker) {
  await page.waitForFunction(marker => {
    const node = [...document.querySelectorAll('.thread > .item')].find(node => node.textContent.includes(marker));
    return node && (node.dataset.state === 'sent' || (node.classList.contains('item-user') && !/item-delivery|item-queued/.test(node.className)) || node.querySelector('.delivery-error'));
  }, marker, { timeout: 8000 }).catch(() => {});
  await page.mouse.move(0, 0); // курсор после клика не держит ряд отправленного сообщения раскрытым
}

async function openPage({ width = 1280, height = 800, delay = 0, exchanges = 0, renamed = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const fake = await hub(page, delay);
  fake.renamed = renamed;
  await page.goto(`${base}#s=s`);
  await page.locator('#composer-input').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.querySelector('.composer-status') !== null && document.querySelector('#composer-input').disabled === false);
  for (let i = 0; i < exchanges; i += 1) fake.exchange(`h${i}`, `История ${i}. ${'Текст прежнего сообщения. '.repeat(6)}`);
  if (exchanges) await sleep(200);
  return { page, fake, errors };
}

function verdict(frames) {
  const seen = frames.filter(frame => frame.count > 0);
  const versions = field => new Set(seen.map(frame => JSON.stringify(frame[field]))).size;
  return {
    frames: frames.length, seen: seen.length,
    badCounts: seen.filter(frame => frame.count !== 1).map(frame => frame.count),
    nodeVersions: versions('node'), bubbleVersions: versions('bubble'),
    notSame: seen.filter(frame => !frame.same).length,
    bubbleRects: [...new Set(seen.map(frame => JSON.stringify(frame.bubble)))],
    queueCount: Math.max(0, ...frames.map(frame => frame.queueCount)), pending: Math.max(0, ...frames.map(frame => frame.pending)),
  };
}

async function scenario(name, options, run, moves = 0) {
  const { page, fake, errors } = await openPage(options);
  const marker = `378-${name}`;
  let steps = [];
  try {
    await observe(page, marker);
    const shot = async label => { if (shotsDir) await page.locator('.chat').screenshot({ path: path.join(shotsDir, `${name}-${label}.png`) }); };
    steps = await run({ page, fake, marker, shot });
    await sleep(200);
    const sample = await stop(page);
    const entry = { name, steps, ...verdict(sample.frames), removed: sample.removed, errors };
    report.scenarios.push(entry);
    if (checks) check(entry, moves);
    return entry;
  } catch (error) {
    // снимок «до» может не пройти шаг нового сценария (в нём нет нужного состояния): собранные числа сохраняются
    if (checks) throw error;
    const sample = page.isClosed() ? null : await stop(page).catch(() => null);
    report.scenarios.push({ name, steps, interrupted: String(error.message).split('\n')[0], ...(sample ? { ...verdict(sample.frames), removed: sample.removed } : {}) });
  } finally { await page.close(); }
}

function check(entry, moves) {
  const { name, steps } = entry;
  assert.deepEqual(entry.errors, [], `${name}: ошибки страницы`);
  assert.ok(entry.seen > 0, `${name}: сообщение не появилось`);
  assert.deepEqual(entry.badCounts, [], `${name}: кадры, где узел сообщения не один: ${entry.badCounts}`);
  assert.equal(entry.removed.length, moves, `${name}: узел сообщения снимался из ленты: ${JSON.stringify(entry.removed)}`);
  assert.equal(entry.notSame, 0, `${name}: узел сообщения заменён другим`);
  assert.equal(entry.queueCount, 0, `${name}: счётчик очереди над полем`);
  assert.equal(entry.pending, 0, `${name}: строка ожидания под пузырём`);
  const bubble = steps.filter(step => step.bubble);
  const heights = new Set(bubble.map(step => step.bubble[1]));
  const widths = new Set(bubble.map(step => step.bubble[2]));
  assert.equal(heights.size, 1, `${name}: высота пузыря меняется: ${[...heights]}`);
  assert.equal(widths.size, 1, `${name}: ширина пузыря меняется: ${[...widths]}`);
  const rows = new Set(bubble.map(step => step.row?.[1]));
  assert.equal(rows.size, 1, `${name}: высота ряда действий меняется: ${[...rows]}`);
  for (const step of steps) {
    if (step.count === undefined) continue; // замер до отправки — только прокрутка и сосед
    if (step.popover) {
      assert.equal(step.popover.inside, true, `${name} / ${step.phase}: подробности сбоя выходят за ленту: ${JSON.stringify(step.popover)}`);
      assert.equal(step.bubble[0], steps[0].bubble[0], `${name} / ${step.phase}: раскрытые подробности сдвинули пузырь`);
    }
    assert.equal(step.count, 1, `${name} / ${step.phase}: блоков с сообщением ${step.count}`);
    assert.equal(step.same, true, `${name} / ${step.phase}: другой узел`);
    assert.equal(step.rowVisible, step.state === 'sent' ? 'hidden' : 'visible', `${name} / ${step.phase}: видимость ряда ${step.rowVisible}`);
    if (step.phase === 'сбой') assert.equal(step.popover, null, `${name}: тело подробностей сбоя рисуется до раскрытия`);
  }
}

const input = page => page.locator('#composer-input');
async function sendText(page, text) { await input(page).fill(text); await input(page).press('Enter'); }
/** Прикрепить картинки кнопкой «+»: выбор файла идёт через системный диалог, перехваченный пробой. */
async function attach(page, names) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.plus-btn').click()]);
  await chooser.setFiles(names.map(name => path.join(root, name)));
}
const states = (page, marker) => page.evaluate(marker => [...document.querySelectorAll('.thread > .item')].filter(node => node.textContent.includes(marker)).map(node => node.dataset.state), marker);

// 1–2. мгновенная и отложенная отправка однострочного сообщения
for (const [name, delay] of [['fast', 40], ['delayed', 1500]]) {
  await scenario(name, { delay }, async ({ page, marker, shot }) => {
    await sendText(page, `${marker} однострочное`);
    await waitState(page, marker, 'outgoing', 1500).catch(() => {});
    const steps = [];
    if (await page.evaluate(marker => [...document.querySelectorAll('.thread > .item')].find(node => node.textContent.includes(marker))?.dataset.state !== 'sent', marker)) {
      await sleep(120); steps.push({ phase: 'в пути', ...(await state(page, marker)) });
    }
    await settle(page, marker);
    await sleep(250);
    steps.push({ phase: 'отправлено', ...(await state(page, marker)) });
    return steps;
  });
}
// 3. длинное многоабзацное сообщение, доставка задержана
await scenario('long', { delay: 1200 }, async ({ page, marker, shot }) => {
  await sendText(page, `${marker}\n\n${long}`);
  await waitState(page, marker, 'outgoing');
  await sleep(150);
  const steps = [{ phase: 'в пути', ...(await state(page, marker)) }];
  await settle(page, marker);
  await sleep(250);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)) });
  return steps;
});
// 4. вложения: две картинки, доставка задержана
await scenario('attachments', { delay: 1500 }, async ({ page, marker, shot }) => {
  await input(page).fill(`${marker} с картинками`);
  await attach(page, ['mock-image.png', 'mock-image.png']);
  await sleep(150);
  await input(page).press('Enter');
  await waitState(page, marker, 'outgoing');
  await sleep(300);
  const steps = [{ phase: 'в пути', ...(await state(page, marker)) }];
  await shot('sending');
  await settle(page, marker);
  await sleep(800);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)) });
  return steps;
});
// 3b. порядок настоящего хаба: ход переименован, сообщение истории приходит раньше квитанции с этим ходом
await scenario('hub-turn', { delay: 300, renamed: true }, async ({ page, marker }) => {
  await sendText(page, `${marker} сообщение`);
  await waitState(page, marker, 'outgoing');
  await sleep(150);
  const steps = [{ phase: 'в пути', ...(await state(page, marker)) }];
  await settle(page, marker);
  await sleep(250);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)) });
  return steps;
});
// 4b. свободный агент, три сообщения подряд быстрее подтверждения: все три в пути одновременно, подтверждение по порядку
await scenario('rapid', { delay: 900 }, async ({ page, marker, shot }) => {
  const steps = [];
  await sendText(page, 'первое подряд');
  await sendText(page, `${marker} второе подряд`);
  await sendText(page, 'третье подряд');
  await waitState(page, marker, 'outgoing');
  await sleep(150);
  steps.push({ phase: 'все три в пути', ...(await state(page, marker)), order: await states(page, 'подряд') });
  await shot('sending');
  await settle(page, marker);
  await sleep(900);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)), order: await states(page, 'подряд') });
  return steps;
});
// 5. очередь из трёх сообщений при занятом агенте, затем выдача по одному с задержкой доставки; наблюдаем второе
await scenario('queue', { delay: 900 }, async ({ page, fake, marker, shot }) => {
  fake.busy('busy', 'Работай');
  await sleep(200);
  const steps = [];
  await sendText(page, 'первое в очереди');
  await sleep(100);
  await sendText(page, `${marker} второе`);
  await sleep(100);
  await sendText(page, 'третье в очереди');
  await sleep(250);
  steps.push({ phase: 'в очереди', ...(await state(page, marker)), order: await states(page, 'в очереди') });
  await shot('queued');
  fake.send({ id: 'd-busy', kind: 'agent_done', input: { turn: 'busy' } });
  await page.waitForFunction(() => {
    const node = [...document.querySelectorAll('.thread > .item')].find(node => node.textContent.includes('первое в очереди'));
    return node && (/item-delivery/.test(node.className) || node.dataset.state === 'sent');
  }, null, { timeout: 8000 });
  await sleep(150);
  steps.push({ phase: 'первое ушло, второе в очереди', ...(await state(page, marker)), order: await states(page, 'в очереди') });
  await waitState(page, marker, 'outgoing');
  await sleep(150);
  steps.push({ phase: 'в пути', ...(await state(page, marker)), order: await states(page, 'в очереди') });
  await shot('sending');
  await settle(page, marker);
  await sleep(300);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)), order: await states(page, 'в очереди') });
  return steps;
});
// 6. «Отправить сейчас» из середины очереди при занятом агенте; наблюдаем второе. Единственное перемещение узла —
//    по клику: сообщение встаёт над оставшейся очередью, где и останется в истории; переход «в пути → отправлено» без сдвига
await scenario('send-now', { delay: 900 }, async ({ page, fake, marker, shot }) => {
  fake.busy('busy', 'Работай');
  await sleep(200);
  const order = () => page.evaluate(marker => [...document.querySelectorAll('.thread > .item')].filter(node => /первое|марк|третье/.test(node.textContent) && node.classList.contains('item-user')).map(node => `${node.querySelector('.bubble').textContent.slice(0, 6)}:${node.dataset.state}`), marker);
  await sendText(page, 'первое A');
  await sleep(100);
  await sendText(page, `${marker} второе B`);
  await sleep(100);
  await sendText(page, 'третье C');
  await sleep(250);
  const steps = [{ phase: 'в очереди', ...(await state(page, marker)), order: await order() }];
  await shot('queued');
  await page.locator('.thread > .item').filter({ hasText: marker }).getByRole('button', { name: 'Отправить сейчас' }).click(); // одно перемещение: сообщение встаёт над оставшейся очередью
  await waitState(page, marker, 'outgoing');
  await sleep(150);
  steps.push({ phase: 'в пути', ...(await state(page, marker)), order: await order() });
  await settle(page, marker);
  await sleep(300);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)), order: await order() });
  return steps;
}, 1);
// 7. ошибка доставки и повтор: сервер отклоняет загрузку картинки; сбой в том же узле, подробности раскрываются
//    из ряда вверх и не сдвигают ни сообщение, ни прокрутку; затем повтор при исправном сервере
const REFUSAL = 'Выберите более короткую цитату.';
const popover = page => page.evaluate(() => {
  const pop = document.querySelector('.failure-popover');
  const log = document.querySelector('.log');
  if (!pop || !pop.closest('details')?.open) return null; // закрытые подробности не рисуются
  const r = pop.getBoundingClientRect(), l = log.getBoundingClientRect();
  return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), height: Math.round(r.height),
    inside: r.left >= l.left - 0.5 && r.right <= l.right + 0.5 && r.top >= l.top - 0.5, logLeft: Math.round(l.left), logRight: Math.round(l.right), logTop: Math.round(l.top) };
});
const failUpload = async text => fetch(`${base}probe/upload${text ? `?fail=${encodeURIComponent(text)}` : ''}`, { method: 'POST' });
for (const [name, options] of [['error-retry', { delay: 600 }], ['narrow-failure', { width: 360, height: 720, delay: 600 }]]) {
  await scenario(name, options, async ({ page, marker, shot }) => {
    await failUpload(REFUSAL);
    await input(page).fill(`${marker} ${'длинный текст запроса для подробностей '.repeat(6)}`);
    await attach(page, ['mock-image.png']);
    await sleep(150);
    await input(page).press('Enter');
    await waitState(page, marker, 'failed', 15000);
    await sleep(150);
    await shot('failed');
    const failedItem = page.locator('.thread > .item').filter({ hasText: marker });
    const steps = [{ phase: 'сбой', ...(await state(page, marker)), popover: await popover(page),
      buttons: await failedItem.locator('.msg-actions button, .failure-popover button, .failure-popover summary').allTextContents() }];
    await failedItem.locator('.failure-more > summary').click();
    await sleep(300);
    await shot('failed-open');
    steps.push({ phase: 'сбой, подробности раскрыты', ...(await state(page, marker)), popover: await popover(page) });
    await failedItem.locator('.failure-popover details > summary').click();
    await sleep(300);
    steps.push({ phase: 'сбой, технические подробности раскрыты', ...(await state(page, marker)), popover: await popover(page) });
    await shot('failed-open-details');
    await failUpload('');
    await sleep(200);
    await failedItem.locator('.msg-actions .msg-now').click();
    await waitState(page, marker, 'outgoing');
    await sleep(150);
    steps.push({ phase: 'повтор, в пути', ...(await state(page, marker)), popover: await popover(page) });
    await settle(page, marker);
    await sleep(800);
    steps.push({ phase: 'отправлено', ...(await state(page, marker)) });
    return steps;
  });
}
// 8. узкий экран: очередь из двух сообщений при занятом агенте (наблюдаем второе), затем выдача с задержкой
await scenario('narrow', { width: 360, height: 720, delay: 1200 }, async ({ page, fake, marker, shot }) => {
  fake.busy('busy', 'Работай');
  await sleep(200);
  await sendText(page, `${long.slice(0, 200)}`);
  await sleep(100);
  await sendText(page, `${marker}\n\n${long}`);
  await sleep(250);
  const steps = [{ phase: 'в очереди', ...(await state(page, marker)) }];
  await shot('queued');
  fake.send({ id: 'd-busy', kind: 'agent_done', input: { turn: 'busy' } });
  await waitState(page, marker, 'outgoing', 15000);
  await sleep(150);
  steps.push({ phase: 'в пути', ...(await state(page, marker)) });
  await shot('sending');
  await settle(page, marker);
  await sleep(250);
  steps.push({ phase: 'отправлено', ...(await state(page, marker)) });
  return steps;
});
// 9–10. длинная история: чтение выше низа и положение у низа
for (const [name, scrollUp] of [['reading-above', true], ['at-bottom', false]]) {
  await scenario(name, { delay: 1200, exchanges: 14 }, async ({ page, marker, shot }) => {
    const log = page.locator('.log');
    if (scrollUp) await log.evaluate(node => { node.scrollTop = Math.max(0, node.scrollHeight / 3); node.dispatchEvent(new Event('scroll')); });
    await sleep(150);
    const anchor = () => page.evaluate(marker => [...document.querySelectorAll('.thread > .item')].filter(node => !node.textContent.includes(marker)).at(-1).getBoundingClientRect().bottom, marker);
    const before = { top: await log.evaluate(node => Math.round(node.scrollTop * 10) / 10), anchor: Math.round(await anchor() * 10) / 10 };
    await sendText(page, `${marker} при чтении`);
    await waitState(page, marker, 'outgoing');
    await sleep(150);
    const steps = [{ phase: 'до отправки', ...before }, { phase: 'в пути', ...(await state(page, marker)), anchor: Math.round(await anchor() * 10) / 10 }];
    await settle(page, marker);
    await sleep(250);
    steps.push({ phase: 'отправлено', ...(await state(page, marker)), anchor: Math.round(await anchor() * 10) / 10 });
    return steps;
  });
}

await browser.close();
server.close();
if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
for (const entry of report.scenarios) {
  console.log(`${entry.name}: кадров ${entry.seen}, кадров «не один узел» ${entry.badCounts.length}, вариантов геометрии узла ${entry.nodeVersions}, пузыря ${entry.bubbleVersions}, замен узла ${entry.notSame}, снятий узла ${entry.removed.length}, счётчик очереди ${entry.queueCount}, строк ожидания ${entry.pending}`);
  if (entry.interrupted) console.log(`  сценарий прерван: ${entry.interrupted}`);
  if (entry.bubbleRects?.length > 1) console.log(`  варианты пузыря по кадрам: ${entry.bubbleRects.join(' → ')}`);
  for (const step of entry.steps) console.log(`  ${step.phase}: ` + (step.bubble
    ? `состояние ${step.state || step.cls}, пузырь top ${step.bubble[0]} h ${step.bubble[1]} w ${step.bubble[2]}, ряд h ${step.row?.[1]} (${step.rowVisible}), сосед снизу-граница ${step.prevBottom}, прокрутка ${step.top}, до низа ${step.fromBottom}, блоков ${step.count}, композер ${step.composer}`
    : `прокрутка ${step.top}, низ последнего ${step.anchor}`) + (step.order ? `, порядок ${JSON.stringify(step.order)}` : '') + (step.buttons ? `, кнопки ${JSON.stringify(step.buttons)}` : ''));
}
if (checks) console.log(`ок: ${report.scenarios.length} сценариев, требования задачи выполнены`);
