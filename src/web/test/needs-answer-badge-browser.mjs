// node src/web/test/needs-answer-badge-browser.mjs <playwright-core/index.mjs> <chromium>
// Задача 397: бейдж «?» строки, ждущей ответа владельца, — заливка по токенам темы, клетка 16 × 16 px,
// неизменная ширина имени (в том числе у строки с дочерними потоками), многоточие у длинного имени.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const web = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { chromium } = await import(pathToFileURL(path.resolve(process.argv[2])).href);
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (!name) {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html lang="ru"><head><link rel="stylesheet" href="/app.css"></head><body><div id="app" class="app"><aside class="side-col"><div id="side" class="side"></div></aside><main id="main"></main><aside id="rail"></aside><footer id="status"></footer><div id="overlay"></div></div></body></html>');
    return;
  }
  const file = path.resolve(web, name);
  if (!file.startsWith(web + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
  res.setHeader('content-type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'application/octet-stream');
  res.end(fs.readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ executablePath: process.argv[3], headless: true, args: ['--no-sandbox'] });

const NAME = 'Варианты значка для строки списка';
const LONG = 'Длинное имя потока, которое не помещается в одну строку даже при обычной ширине панели списка '.repeat(2).trim();
const asked = { request: 'r1', questions: [] };

// Снимок строк: для каждой строки с бейджем — клетка значка, заливка, имя и границы строки.
const snapshot = page => page.evaluate(() => {
  const token = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const rgb = hex => {
    const v = hex.replace('#', '');
    return `rgb(${[0, 2, 4].map(i => parseInt(v.slice(i, i + 2), 16)).join(', ')})`;
  };
  const round = n => Math.round(n * 100) / 100;
  const rect = el => { const r = el.getBoundingClientRect(); return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height), right: round(r.right), bottom: round(r.bottom) }; };
  const rows = {};
  for (const item of document.querySelectorAll('.session-item')) {
    const id = item.dataset.threadMenuId;
    const glyph = item.querySelector('.session-glyph');
    const name = item.querySelector('.session-name');
    const cs = glyph ? getComputedStyle(glyph) : null;
    rows[id] = {
      glyph: glyph ? glyph.dataset.glyph : '', glyphRect: glyph ? rect(glyph) : null,
      bg: cs?.backgroundColor, fg: cs?.color, radius: cs?.borderRadius, animation: cs?.animationName,
      warn: rgb(token('--warn')), bgToken: rgb(token('--bg')),
      item: rect(item), name: rect(name), ellipsis: name.scrollWidth > name.clientWidth, textOverflow: getComputedStyle(name).textOverflow,
      nowrap: getComputedStyle(name).whiteSpace, overflowX: getComputedStyle(name).overflowX,
      session: rect(item.closest('.session')), kids: item.closest('.session').classList.contains('has-kids'),
      attn: item.dataset.attn, role: glyph?.getAttribute('role'), label: glyph?.getAttribute('aria-label'), title: glyph?.getAttribute('title'),
    };
  }
  return { rows, height: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-thread-height')) };
});

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.stack));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(async ({ NAME, LONG, asked }) => {
    const { createView } = await import('/view.js');
    const { initialModel, reduce } = await import('/state.js');
    let model = initialModel();
    const make = (id, name, parent = '') => {
      model = reduce(model, { id: `event-${id}`, trace: id, step: 0, time: 1, kind: 'session_created',
        input: { name, agent: 'codex', parent, project_id: 'p' } });
    };
    make('ask', NAME);
    make('plain', NAME);
    make('long', LONG);
    make('parent', NAME);
    make('child', 'Дочерний поток', 'parent');
    for (const id of ['ask', 'long', 'parent']) model.sessions[id].pendingQuestion = asked;
    const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(k => [k, document.getElementById(k)]));
    const ui = { projects: [{ id: 'p', name: 'Первый', folders: [] }], pins: {}, theme: 'system' };
    const view = createView(document, refs, { agents: [{ id: 'codex' }], now: () => 100,
      handlers: { queued: () => 0, queuedItems: () => [], onSelect: () => {} } });
    window.badge = { ask(on) { for (const id of ['ask', 'parent']) if (on) model.sessions[id].pendingQuestion = asked; else delete model.sessions[id].pendingQuestion; view.render(model, ui, { state: 'connected' }); } };
    view.render(model, ui, { state: 'connected' });
  }, { NAME, LONG, asked });

  for (const [theme, set] of [['тёмная', () => document.documentElement.removeAttribute('data-theme')], ['светлая', () => { document.documentElement.dataset.theme = 'light'; }]]) {
    await page.evaluate(set);
    const s = await snapshot(page);
    for (const id of ['ask', 'long', 'parent']) {
      const r = s.rows[id];
      assert.equal(r.glyph, 'question', `${id}: значок вопроса`);
      assert.deepEqual([r.glyphRect.w, r.glyphRect.h], [16, 16], `${id}, ${theme}: клетка значка 16 × 16 px`);
      assert.equal(r.bg, r.warn, `${id}, ${theme}: заливка бейджа — токен --warn`);
      assert.equal(r.fg, r.bgToken, `${id}, ${theme}: знак «?» — токен --bg`);
      assert.equal(r.radius, '50%', `${id}, ${theme}: бейдж круглый`);
      assert.equal(r.animation, 'none', `${id}, ${theme}: бейдж не мигает`);
      assert.equal(r.item.h, s.height, `${id}, ${theme}: высота строки не изменилась`);
      assert.equal(r.attn, 'waiting', `${id}: строка помечена как ждущая`);
      // Подпись значка в списке — «ждёт вас» (причина от хаба заменяет её); «Нужен ваш ответ» — бейдж в области разговора.
      assert.equal(r.role, 'img'); assert.equal(r.label, 'ждёт вас'); assert.equal(r.title, 'ждёт вас');
      // Бейдж целиком внутри строки, включая строку с дочерними потоками, где значок позиционируется абсолютно.
      const frame = r.kids ? r.session : r.item;
      assert.ok(r.glyphRect.x >= frame.x && r.glyphRect.right <= frame.right && r.glyphRect.y >= frame.y && r.glyphRect.bottom <= frame.bottom,
        `${id}, ${theme}: бейдж внутри строки (${JSON.stringify([r.glyphRect, frame])})`);
    }
    const plain = s.rows.plain, ask = s.rows.ask;
    assert.equal(plain.glyph, 'idle');
    assert.equal(ask.name.w, plain.name.w, `${theme}: у строки с бейджем имя той же ширины, что у обычной`);
    assert.equal(ask.name.h, plain.name.h, `${theme}: имя занимает столько же строк`);
    const long = s.rows.long;
    assert.equal(long.nowrap, 'nowrap'); assert.equal(long.overflowX, 'hidden');
    assert.ok(long.ellipsis && long.textOverflow === 'ellipsis', `${theme}: у длинного имени многоточие`);
    assert.equal(long.name.h, plain.name.h, `${theme}: длинное имя не переносится`);
  }

  // Ширина имени не меняется, когда вопрос появляется и исчезает у той же строки.
  for (const id of ['ask', 'parent']) {
    const withBadge = (await snapshot(page)).rows[id].name.w;
    await page.evaluate(() => window.badge.ask(false));
    const without = (await snapshot(page)).rows[id];
    assert.equal(without.glyph, 'idle');
    assert.equal(without.name.w, withBadge, `${id}: ширина имени с бейджем и без него одинакова`);
    await page.evaluate(() => window.badge.ask(true));
    assert.equal((await snapshot(page)).rows[id].glyph, 'question');
  }

  // Скрытие значка на строке под курсором остаётся: место занимает меню строки.
  await page.locator('.session-item[data-thread-menu-id="ask"]').hover();
  assert.equal(await page.locator('.session-item[data-thread-menu-id="ask"] .session-glyph').evaluate(el => getComputedStyle(el).display), 'none');

  assert.deepEqual(errors, []);
  console.log('PASS: Chromium, задача 397 — бейдж «?» 16 × 16 px на обеих темах, заливка и знак по токенам, имя той же ширины (включая строку с дочерними потоками), многоточие у длинного имени; ошибок страницы нет');
} finally {
  await browser.close();
  server.close();
}
