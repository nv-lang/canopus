// Глобальный поиск потоков (задача 376): чистая логика search.js и диалог search-ui.js на поддельном DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDocument, key, input, settle, event } from './fake-dom.mjs';
import {
  normalizeScope, normalizeSort, normalizeDir, initialSearch, queryTokens, foldText, highlightRanges, snippet, shownTime, relativeTime,
  titleMatchesFirst, searchRows, shownScopes, searchStatus, keepHighlight, moveHighlight, searchUrl, applyPage, emptyPage, nextPage,
} from '../search.js';
import { createSearchUi } from '../search-ui.js';
import { t } from '../strings.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

test('область поиска: хотя бы одна, порядок «активные, архив»', () => {
  assert.deepEqual(normalizeScope(['archived', 'active']), ['active', 'archived']);
  assert.deepEqual(normalizeScope(['archived']), ['archived']);
  assert.deepEqual(normalizeScope([]), ['active']);
  assert.deepEqual(normalizeScope('nope'), ['active']);
  assert.equal(normalizeSort('created'), 'created');
  assert.equal(normalizeSort('title'), 'relevance');
  assert.equal(normalizeDir('asc'), 'asc');
  assert.equal(normalizeDir('up'), 'desc');
});

test('слова запроса и складывание текста', () => {
  assert.deepEqual(queryTokens('  Поиск/ошибка поиск. 2 '), ['Поиск', 'ошибка', 'поиск', '2']);
  assert.equal(foldText('Ёж ÉCOLE'), 'еж ecole'); // диакритика снимается, как в поиске образца
});

test('подсветка: слова с начала, не больше восьми, соседние сливаются', () => {
  assert.deepEqual(highlightRanges('Поиск поиска и Поисковик', ['поис']), [[0, 4], [6, 10], [15, 19]]);
  assert.deepEqual(highlightRanges('нет совпадений', ['поиск']), []);
  // слово внутри другого слова не подсвечивается: «иск» не начало слова
  assert.deepEqual(highlightRanges('поиск', ['иск']), []);
  const many = Array.from({ length: 12 }, (_, i) => `поиск${i}`).join(' ');
  assert.equal(highlightRanges(many, ['поиск']).length, 8);
});

test('выдержка: до 160 знаков вокруг первого совпадения, разрезы по словам', () => {
  const head = 'а'.repeat(300);
  const text = `${head} иголка ${'б'.repeat(300)}`;
  const cut = snippet(text, ['иголка']);
  assert.ok(cut.text.includes('иголка'));
  assert.ok(cut.text.length <= 160);
  assert.equal(cut.head, true);
  assert.equal(cut.tail, true);
  assert.deepEqual(snippet('короткий текст', ['текст']), { text: 'короткий текст', head: false, tail: false });
  // суррогатные пары не режутся
  const emoji = '😀'.repeat(200);
  const safe = snippet(`${emoji}иголка`, ['иголка']);
  assert.ok(!/[\uDC00-\uDFFF]/.test(safe.text[0]));
});

test('относительное время по порогам образца; момент зависит от сортировки', () => {
  const now = 50 * DAY;
  assert.equal(relativeTime(now - 30_000, now), 'сейчас');
  assert.equal(relativeTime(now - 5 * MIN, now), '5 мин назад');
  assert.equal(relativeTime(now - 3 * HOUR, now), '3 ч назад');
  assert.equal(relativeTime(now - DAY - MIN, now), 'вчера');
  assert.equal(relativeTime(now - 4 * DAY, now), '4 дн назад');
  assert.equal(relativeTime(now - 20 * DAY, now), '2 нед назад');
  assert.ok(relativeTime(now - 300 * DAY, now).length > 2);
  const item = { updated: 10, created: 5 };
  assert.equal(shownTime(item, 'relevance'), 10);
  assert.equal(shownTime(item, 'created'), 5);
  assert.equal(shownTime({ updated: 10 }, 'created'), 10);
});

test('строки диалога и его состояния', () => {
  let state = initialSearch();
  state = { ...state, query: '  ', byScope: { active: { ...emptyPage(), loading: false }, archived: emptyPage() } };
  assert.equal(searchStatus(state, searchRows(state)), 'recents-empty');
  state = { ...state, query: 'выдуманное' };
  assert.equal(searchStatus(state, searchRows(state)), 'empty');
  const short = { ...state, query: 'а', scope: ['archived'], byScope: { active: emptyPage(), archived: emptyPage() } };
  assert.equal(searchStatus(short, searchRows(short)), 'short');
  assert.equal(searchStatus({ ...state, error: 'failed' }, []), 'error');
  // строки выбора: потоки и «показать ещё»; области без результатов не показываются
  const page = { items: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], total: 5, cursor: '|1|b', loading: false, failed: false };
  const rowsState = { ...state, byScope: { active: page, archived: emptyPage() } };
  assert.deepEqual(searchRows(rowsState).map(r => r.kind), ['item', 'item', 'more']);
  const both = { ...rowsState, scope: ['active', 'archived'], byScope: { active: page, archived: { ...emptyPage(), loading: true } } };
  assert.deepEqual(searchRows(both).map(r => `${r.kind}:${r.scope}`), ['item:active', 'item:active', 'more:active']);
  assert.deepEqual(shownScopes({ ...both, byScope: { active: page, archived: emptyPage() } }), ['active']);
  const loading = { ...both, byScope: { ...both.byScope, active: { ...emptyPage(), loading: true } } };
  assert.deepEqual(searchRows(loading), []);
  assert.equal(searchStatus(loading, searchRows(loading)), 'searching');
});

test('подсветка выбора: кольцо, края, сохранение той же строки при смене фильтра', () => {
  const rows = searchRows({ ...initialSearch(), byScope: { active: { items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], cursor: '', loading: false }, archived: emptyPage() } });
  assert.equal(rows.length, 4);
  assert.equal(moveHighlight(rows, 3, 'ArrowDown'), 0);
  assert.equal(moveHighlight(rows, 0, 'ArrowUp'), 3);
  assert.equal(moveHighlight(rows, 2, 'Home'), 0);
  assert.equal(moveHighlight(rows, 1, 'End'), 3);
  assert.equal(moveHighlight([], 0, 'ArrowDown'), 0);
  assert.equal(keepHighlight(rows, 3, 'b'), 1);
  assert.equal(keepHighlight(rows, 3, 'gone'), 3);
  assert.equal(keepHighlight(rows.slice(0, 2), 3, 'gone'), 1);
  assert.equal(keepHighlight([], 3, 'a'), 0);
});

test('адрес запроса и слияние страниц', () => {
  assert.equal(searchUrl({ query: 'а б', scope: 'archived', sort: 'updated', dir: 'asc' }),
    '/api/thread-search?q=%D0%B0+%D0%B1&scope=archived&sort=updated&dir=asc&limit=20');
  assert.equal(searchUrl({ query: '', scope: 'active', sort: 'relevance', dir: 'desc', cursor: '|12|t1' }),
    '/api/thread-search?q=&scope=active&sort=relevance&dir=desc&limit=20&cursor=%7C12%7Ct1');
  let state = { ...initialSearch(), pending: 3 };
  state = applyPage(state, 'active', { items: [{ id: 'a' }, { id: 'b' }], total: 3, next_cursor: '|12|b', pending: 1, totals: { active: 3, archived: 0 } });
  assert.deepEqual(nextPage(state.byScope.active), { more: true, cursor: '|12|b' });
  assert.equal(state.pending, 1);
  assert.deepEqual(state.totals, { active: 3, archived: 0 });
  state = applyPage(state, 'active', { items: [{ id: 'b' }, { id: 'c' }], total: 3, next_cursor: '', pending: 0 }, '|12|b');
  assert.deepEqual(state.byScope.active.items.map(i => i.id), ['a', 'b', 'c']);
  assert.deepEqual(nextPage(state.byScope.active), { more: false, cursor: '' });
  assert.equal(titleMatchesFirst({ name: 'Поиск потока' }, ['поиск', 'пот']), true);
  assert.equal(titleMatchesFirst({ name: 'Поиск потока' }, ['поиск', 'иная']), false);
});

function harness({ reply, saved } = {}) {
  const doc = createFakeDocument();
  const calls = [];
  const waits = [];
  const timers = { set: (fn, ms) => { waits.push(ms); return setTimeout(fn, ms); }, clear: (id) => clearTimeout(id) };
  const opened = [];
  const split = [];
  const storage = new Map(saved ? [['canopus.thread-search', JSON.stringify(saved)]] : []);
  globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const ui = createSearchUi(doc, { now: () => 1000, timers, openThread: (item) => opened.push(item.id), openSplit: (item) => split.push(item.id),
    fetchFn: async (url) => { calls.push({ url }); return { ok: true, status: 200, json: async () => (typeof reply === 'function' ? reply(url) : reply) }; } });
  return { doc, ui, calls, waits, opened, split, storage };
}

const replyFor = (items, total = items.length, pending = 0) => ({ items, total, pending, totals: { active: total, archived: 0 } });

test('диалог: открытый запрос показывает результаты, Enter открывает поток, Ctrl+Enter — рядом, Esc закрывает', async () => {
  const h = harness({ reply: replyFor([{ id: 'a', name: 'Первый', project: 'Canopus', updated: 900 }, { id: 'b', name: 'Вторый', updated: 500 }]) });
  h.ui.open();
  await settle();
  const dialog = h.doc.body.children[0].children[0];
  const field = dialog.querySelector('input[type="search"]');
  assert.equal(h.doc.activeElement, field);
  assert.ok(h.calls.some(c => c.url?.includes('scope=active')));
  const rows = dialog.querySelectorAll('.search-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].getAttribute('aria-selected'), 'true');
  assert.match(dialog.querySelector('.search-row-meta').textContent, /сейчас/);
  field.dispatchEvent(key('ArrowDown'));
  assert.equal(dialog.querySelectorAll('.search-row')[1].getAttribute('aria-selected'), 'true');
  field.dispatchEvent(key('Enter'));
  assert.deepEqual(h.opened, ['b']);
  assert.equal(h.ui.isOpen(), false);
  h.ui.open();
  await settle();
  field.dispatchEvent(key('Enter', { ctrlKey: true }));
  assert.deepEqual(h.split, ['a']);
});

test('диалог: ввод уходит с паузой, пустой результат и ошибка названы, «показать ещё» грузит следующую страницу', async () => {
  let served = 0;
  const h = harness({ reply: (url) => {
    served += 1;
    if (url.includes('q=%D0%B1%D0%B5%D0%B7')) return { items: [], total: 0, pending: 0, totals: { active: 0, archived: 0 } };
    if (!url.includes('cursor=')) return { ...replyFor([{ id: 'a', name: 'A' }], 2), next_cursor: '|9|a' };
    assert.ok(url.includes('cursor=%7C9%7Ca'), 'the cursor of the server goes back as it came');
    return { ...replyFor([{ id: 'b', name: 'B' }], 2), next_cursor: '' };
  } });
  h.ui.open();
  await settle();
  const dialog = h.doc.body.children[0].children[0];
  const field = dialog.querySelector('input[type="search"]');
  const more = dialog.querySelector('.search-more');
  assert.ok(more, 'первая страница короче полного списка');
  const before = h.calls.length;
  more.click();
  await settle();
  assert.ok(h.calls.slice(before).some(c => c.url.includes('cursor=%7C9%7Ca')));
  assert.equal(dialog.querySelectorAll('.search-row').length, 2);
  assert.equal(dialog.querySelector('.search-more'), null);
  // ввод: запрос уходит не сразу
  field.value = 'без';
  const at = h.calls.length;
  field.dispatchEvent(input());
  assert.equal(h.calls.length, at);
  assert.ok(h.waits.includes(150), 'запрос уходит с паузой после ввода');
  await new Promise((resolve) => setTimeout(resolve, 200));
  await settle();
  assert.ok(h.calls.slice(at).some(c => c.url.includes('q=%D0%B1%D0%B5%D0%B7')));
  assert.match(dialog.querySelector('.search-status').textContent, /Ничего не найдено/);
});

test('диалог: ошибка сервера названа, область нельзя снять обе, выбор помнится', async () => {
  const h = harness({ reply: () => { throw new Error('down'); } });
  h.ui.open();
  await settle();
  const dialog = h.doc.body.children[0].children[0];
  assert.match(dialog.querySelector('.search-status').textContent, /Не удалось загрузить/);
  const [active, archived] = dialog.querySelectorAll('input[type="checkbox"]');
  active.checked = false;
  active.dispatchEvent(new (input().constructor)('change'));
  assert.equal(active.checked, true, 'хотя бы одна область остаётся выбранной');
  archived.checked = true;
  archived.dispatchEvent(new (input().constructor)('change'));
  await settle();
  assert.equal(JSON.parse(h.storage.get('canopus.thread-search')).scope.includes('archived'), true);
  h.ui.close();
  assert.equal(h.doc.body.children.length, 0);
});

test('диалог: сортировка меняет порядок и направление; архив ищется отдельной страницей', async () => {
  const h = harness({ reply: (url) => (url.includes('scope=archived') ? { items: [{ id: 'old', name: 'Старый', archived: true }], total: 1, pending: 0, totals: { active: 1, archived: 1 } } : replyFor([{ id: 'new', name: 'Новый' }])) });
  h.ui.open();
  await settle();
  const dialog = h.doc.body.children[0].children[0];
  const select = dialog.querySelector('select');
  const flip = dialog.querySelector('.search-dir');
  assert.equal(flip.disabled, true);
  select.value = 'updated';
  select.dispatchEvent(new (input().constructor)('change'));
  await settle();
  assert.equal(flip.disabled, false);
  assert.ok(h.calls.some(c => c.url.includes('sort=updated&dir=desc')));
  select.dispatchEvent(new (input().constructor)('change'));
  await settle();
  assert.ok(h.calls.some(c => c.url.includes('sort=updated&dir=asc')));
  const archived = dialog.querySelectorAll('input[type="checkbox"]')[1];
  archived.checked = true;
  archived.dispatchEvent(new (input().constructor)('change'));
  await settle();
  assert.ok(h.calls.some(c => c.url.includes('scope=archived')));
  field: {
    const field = dialog.querySelector('input[type="search"]');
    field.dispatchEvent(key('End'));
    assert.equal(dialog.querySelectorAll('.search-row')[1].getAttribute('aria-selected'), 'true');
  }
});

// Вторая лента (разделённый вид): найденный поток читается рядом с текущим, совпавшее сообщение подсвечено.
test('вторая лента: показывается рядом с текущим потоком, закрывается, совпавшее сообщение отмечено', async () => {
  const { createView } = await import('../view.js');
  const { initialModel, reduce } = await import('../state.js');
  const doc = createFakeDocument(); const refs = {};
  for (const key of ['app', 'side', 'main', 'rail', 'status', 'overlay']) { refs[key] = doc.createElement('div'); doc.body.append(refs[key]); }
  const closed = [];
  const sent = [];
  const queued = [];
  const view = createView(doc, refs, { agents: [{ id: 'opencode' }], now: () => 5000, handlers: {
    queued: () => 0, queuedItems: () => [], onCloseSplit: () => closed.push(1), onSelect: () => {}, onOpenSearch: () => {},
    onSend: (...args) => { sent.push(args); return true; }, onQueue: (...args) => { queued.push(args); return true; },
  } });
  const pageEvent = (trace, step, kind, input) => ({ id: `${trace}-${step}`, trace, step, time: 1000 + step, kind, input });
  let model = reduce(initialModel(), pageEvent('main', 0, 'session_created', { name: 'Текущий', agent: 'opencode' }));
  model = reduce(model, pageEvent('main', 1, 'user_message', { turn: 't1', text: 'Вопрос' }));
  model = reduce(model, pageEvent('other', 0, 'session_created', { name: 'Найденный', agent: 'opencode', project: 'Canopus' }));
  model = reduce(model, pageEvent('other', 1, 'user_message', { turn: 'o1', text: 'Первое' }));
  model = reduce(model, pageEvent('other', 2, 'agent_chunk', { turn: 'o1', text: 'Ответ с иголкой' }));
  model = reduce(model, pageEvent('other', 3, 'agent_done', { turn: 'o1' }));
  model = reduce(model, pageEvent('other', 4, 'user_message', { turn: 'o2', text: 'Второе' }));
  model = reduce(model, pageEvent('other', 5, 'agent_done', { turn: 'o2' }));
  const ui = { selected: 'main', pane: 'chat', projects: [], pins: {}, theme: 'system', split: null };
  view.render(model, ui, { state: 'connected' });
  const pane = refs.main.querySelector('.split-pane');
  assert.ok(pane, 'вторая лента есть в раскладке');
  assert.equal(pane.hidden, true);
  assert.equal(refs.side.querySelectorAll('button[aria-haspopup="dialog"]').some(b => /Ctrl\+K/.test(b.title)), true, 'кнопка поиска в сайдбаре');
  ui.split = { id: 'other', turn: 'o1', role: 'agent' };
  view.render(model, ui, { state: 'connected' });
  assert.equal(pane.hidden, false);
  assert.equal(pane.querySelector('.split-title').textContent, 'Найденный');
  const messages = pane.querySelectorAll('.split-message');
  assert.equal(messages.length, 3);
  assert.equal(messages.filter(m => m.dataset.hit === 'true').length, 1);
  assert.equal(messages.filter(m => m.dataset.hit === 'true')[0].dataset.role, 'agent');
  assert.match(pane.textContent, /Ответ с иголкой/);
  assert.doesNotMatch(pane.textContent, /Вторая лента.*Вторая лента/);
  // вторая лента — обычный поток: сообщение уходит её обработчиком отправки, поле очищается
  const field = pane.querySelector('textarea');
  const form = pane.querySelector('form');
  assert.equal(field.disabled, false);
  field.value = '  Ответ во второй поток  ';
  field.dispatchEvent(event('input'));
  form.dispatchEvent(event('submit'));
  await settle();
  assert.deepEqual(sent, [['other', 'Ответ во второй поток', [], false, true]]);
  assert.equal(field.value, '');
  // ход агента идёт — сообщение становится в очередь
  model = reduce(model, pageEvent('other', 6, 'user_message', { turn: 'o3', text: 'Ещё' }));
  view.render(model, ui, { state: 'connected' });
  field.value = 'Пока идёт';
  form.dispatchEvent(event('submit'));
  await settle();
  assert.deepEqual(queued, [['other', 'Пока идёт', [], true]]);
  assert.match(pane.querySelector('.split-pending').textContent, /работает/);
  pane.querySelectorAll('button').find(b => b.getAttribute('aria-label') === t('split.close')).click();
  assert.deepEqual(closed, [1]);
  // текущий поток открыт в основной ленте — вторую закрывать не нужно, она просто скрывается
  ui.split = null;
  view.render(model, ui, { state: 'connected' });
  assert.equal(pane.hidden, true);
});

test('кнопка поиска в боковой панели идёт через модульный searchDialog (регрессия 2026-12-07: threadSearch is not defined)', async () => {
  // Обработчик кнопки живёт в модульном объекте handlers (app.js), а диалог создаётся в start().
  // Прямая ссылка на локальную const из start() даёт ReferenceError при клике — проверяем саму разводку.
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(app, /onOpenSearch\(\) \{ searchDialog\?\.open\(\); \}/, 'обработчик кнопки идёт через searchDialog');
  assert.match(app, /let searchDialog = null;/, 'searchDialog объявлен на уровне модуля');
  assert.match(app, /const threadSearch = searchDialog = createSearchUi\(/, 'start() назначает диалог в searchDialog');
  assert.doesNotMatch(app, /onOpenSearch\(\) \{ threadSearch\.open\(\); \}/, 'прямой ссылки на локальную const нет');
});
