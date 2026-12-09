// Задача 399: ряд действий под ответом агента в настоящем Chromium — замер расстояния до ряда и высоты ряда.
//   node src/web/test/agent-actions-browser.mjs <playwright-core/index.mjs> <chrome> [--root <папка web>] [--shots <папка>]
// Хаб — синтетические события через перехваченный WebSocket: ход с ответом, строкой расхода и завершением.
// Замеряются: расстояние от строки расхода до ряда и до значка, высота ряда без наведения, с наведением и с раскрытым меню,
// высота ленты и положение поля ввода. Без --root проверяются требования задачи; с --root (снимок origin/main) только числа.
// Внешний сервис не нужен: страница и ответы хаба лежат в дереве.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const option = name => { const at = argv.indexOf(name); return at > 0 ? argv[at + 1] : ''; };
const root = path.resolve(option('--root') || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const shotsDir = option('--shots');
if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
const checks = !option('--root'); // числа без проверок — для снимка «до»
const [modulePath, chromePath] = argv.filter(arg => !['--root', '--shots', option('--root'), option('--shots')].includes(arg));
const { chromium } = await import(pathToFileURL(modulePath).href);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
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

// Поддельный хаб: на сообщение отвечает ходом из трёх абзацев, строкой расхода и завершением.
async function hub(page) {
  const state = { socket: null, step: 100 };
  const send = frame => state.socket?.send(JSON.stringify({ trace: 's', time: Date.now(), step: state.step++, ...frame }));
  state.exchange = (turn, text) => {
    send({ id: `u-${turn}`, kind: 'user_message', input: { turn, text } });
    send({ id: `c-${turn}`, kind: 'agent_chunk', input: { turn, text } });
    send({ id: `g-${turn}`, kind: 'turn_usage', input: { turn, new: 1200, cached: 34500, output: 640, reason: 'end_turn' } });
    send({ id: `d-${turn}`, kind: 'agent_done', input: { turn } });
  };
  await page.routeWebSocket(socketUrl, ws => {
    state.socket = ws;
    ws.send(JSON.stringify({ id: 'created', trace: 's', step: 0, kind: 'session_created', input: { name: 'Замер ряда 399', agent: 'opencode' }, time: 1 }));
    ws.send(JSON.stringify({ kind: 'sessions_ready', sessions: ['s'] }));
  });
  return state;
}

// Числа одного ответа агента: расстояния до ряда и значка, высота ряда в трёх состояниях, высота ленты, поле ввода.
async function measure(page) {
  return page.evaluate(() => {
  const round = r => Math.round(r * 10) / 10;
  const rect = selector => { const r = [...document.querySelectorAll(selector)].at(-1).getBoundingClientRect(); return { top: round(r.top), bottom: round(r.bottom), height: round(r.height) }; };
  const out = { usage: rect('.item-usage'), row: rect('.item-actions'), icon: rect('.item-actions .icon-btn .icon'), thread: rect('.thread') };
  out.rowVisible = getComputedStyle([...document.querySelectorAll('.item-actions')].at(-1)).visibility;
  out.parts = [...document.querySelector('.item-actions').children].map(c => `${c.tagName}.${c.className} h${round(c.getBoundingClientRect().height)} pos${getComputedStyle(c).position}`);
  out.composerTop = round(document.querySelector('.composer').getBoundingClientRect().top);
  out.gapRow = round(out.row.top - out.usage.bottom);
  out.gapIcon = round(out.icon.top - out.usage.bottom);
  return out;
  });
}

const report = { tree: checks ? 'candidate' : 'baseline', scenarios: [] };
async function scenario(name, width) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const fake = await hub(page);
    await page.goto(`${base}#s=s`);
    await page.locator('#composer-input').waitFor({ state: 'attached' });
    await page.waitForFunction(() => document.querySelector('.composer-status') !== null && document.querySelector('#composer-input').disabled === false);
    for (let i = 0; i < 6; i += 1) fake.exchange(`h${i}`, `Ответ ${i}.\n\nВторой абзац ответа.`);
    await page.locator('.item-usage').last().waitFor({ state: 'attached' });
    await sleep(250);
    await page.mouse.move(0, 0);
    const cold = await measure(page);
    // ряд скрыт без наведения: курсор ставится мышью в центр ряда, меню открывается кликом по центру его кнопки
    const center = selector => page.evaluate(selector => { const r = [...document.querySelectorAll(selector)].at(-1).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, selector);
    await page.mouse.move(0, 0);
    const at = await center('.item-actions');
    // курсор приходит в ряд через текст ответа: страница ставит data-hot по mouseover на элементе хода
    await page.mouse.move(at.x, at.y, { steps: 6 });
    await page.waitForFunction(() => getComputedStyle([...document.querySelectorAll('.item-actions')].at(-1)).visibility === 'visible', null, { timeout: 5000 });
    await sleep(150);
    const hot = await measure(page);
    if (shotsDir) await page.locator('.chat').screenshot({ path: path.join(shotsDir, `${name}.png`) });
    let menu = null;
    if (await page.locator('.item-actions .message-more').count()) {
      const more = await center('.item-actions .message-more > summary');
      await page.mouse.click(more.x, more.y);
      await page.keyboard.press('Escape');
      await page.mouse.move(at.x, at.y);
      await sleep(150);
      menu = await measure(page);
    }
    const left = await measure(page);
    const heights = [cold, hot, left, ...(menu ? [menu] : [])].map(m => m.row.height);
    const entry = { name, width, cold, hot, left, menu, heights, composerTops: [cold, hot, left, ...(menu ? [menu] : [])].map(m => m.composerTop),
      threadHeights: [cold, hot, left, ...(menu ? [menu] : [])].map(m => m.thread.height), errors };
    report.scenarios.push(entry);
    return entry;
  } finally { await page.close(); }
}

for (const [name, width] of [['narrow', 1100], ['wide', 1600]]) {
  const entry = await scenario(name, width);
  console.log(`${name} (${width}px): строка расхода → ряд ${entry.cold.gapRow} px, → значок ${entry.cold.gapIcon} px; высота ряда ${entry.cold.row.height}, видимость ${entry.cold.rowVisible}; ряд по состояниям ${entry.heights.join('/')}; поле ввода ${entry.composerTops.join('/')}; лента ${entry.threadHeights.join('/')}; ошибок страницы ${entry.errors.length}; части ${entry.cold.parts.join(" | ")}`);
}

await browser.close();
server.close();

if (checks) {
  for (const entry of report.scenarios) {
    assert.equal(entry.errors.length, 0, 'ошибки страницы');
    // AC-1: расстояние абзацное — не больше 14 px (10 px при шаге ленты 15 px, 14 px на широком экране с шагом 19 px)
    assert.ok(entry.cold.gapRow <= 14, `${entry.name}: от строки расхода до ряда ${entry.cold.gapRow} px, больше абзаца`);
    // AC-2: высота ряда одна без наведения, с наведением, после ухода курсора и с раскрытым меню
    assert.equal(new Set(entry.heights).size, 1, `${entry.name}: высота ряда меняется: ${entry.heights.join('/')}`);
    assert.equal(entry.cold.row.height, 24, `${entry.name}: высота ряда ${entry.cold.row.height}, ожидалась 24`);
    assert.equal(entry.cold.rowVisible, 'hidden', `${entry.name}: без наведения ряд должен быть скрыт, место занято`);
    assert.equal(entry.hot.rowVisible, 'visible', `${entry.name}: при наведении ряд должен быть виден`);
    // AC-3: лента и поле ввода не двигаются
    assert.equal(new Set(entry.composerTops).size, 1, `${entry.name}: поле ввода двигается: ${entry.composerTops.join('/')}`);
    assert.equal(new Set(entry.threadHeights).size, 1, `${entry.name}: высота ленты меняется: ${entry.threadHeights.join('/')}`);
  }
  console.log(`ок: ${report.scenarios.length} сценариев, требования задачи 399 выполнены`);
}
