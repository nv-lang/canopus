// search-ui.js — диалог глобального поиска потоков (задача 376): поле запроса, область (активные и архив),
// сортировка с направлением, страницы результата и клавиатура. Логика — в search.js; здесь только DOM и запросы.
// Запросы уходят серверу с паузой после ввода; ответ предыдущего запроса никогда не попадает в диалог.

import { h, icon } from './dom.js';
import { t } from './strings.js';
import {
  SEARCH_DEBOUNCE_MS, SEARCH_SORTS, SCOPES, initialSearch, savedSearch, queryTokens, highlightRanges,
  snippet, shownTime, relativeTime, searchRows, shownScopes, searchStatus, keepHighlight, moveHighlight, searchUrl, applyPage, emptyPage, nextPage,
} from './search.js';

const STORAGE_KEY = 'canopus.thread-search';
// Как часто переспрашивать сервер, пока он читает журналы (мс).
const PENDING_REPEAT_MS = 400;
const FOCUSABLE = 'input, button, select, [tabindex]:not([tabindex="-1"])';

// Ключи надписей — литералами: все тексты страницы лежат в strings.js.
const SCOPE_LABEL = { active: 'search.scope.active', archived: 'search.scope.archived' };
const GROUP_LABEL = { active: 'search.group.active', archived: 'search.group.archived' };
const SORT_LABEL = { relevance: 'search.sort.relevance', updated: 'search.sort.updated', created: 'search.sort.created' };
const DIR_LABEL = { asc: 'search.dir.asc', desc: 'search.dir.desc' };
const STATUS_LABEL = {
  loading: 'search.status.loading', searching: 'search.status.searching', error: 'search.status.error',
  short: 'search.status.short', empty: 'search.status.empty', 'recents-empty': 'search.status.recents_empty',
};

function readSaved() {
  try { return JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY)) ?? {}; } catch { return {}; }
}

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** Текст с <mark> на интервалах совпадений. */
function marked(doc, value, tokens) {
  const ranges = highlightRanges(value, tokens);
  if (!ranges.length) return [value];
  const parts = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a > at) parts.push(value.slice(at, a));
    parts.push(h(doc, 'mark', { text: value.slice(a, b) }));
    at = b;
  }
  if (at < value.length) parts.push(value.slice(at));
  return parts;
}

function rowDomId(key) {
  return `thread-search-item-${String(key).replace(/[^\w-]/g, '_')}`;
}

export function createSearchUi(doc, deps) {
  const { overlayHost = doc.body, now = () => Date.now(), timers, fetchFn = (...args) => fetch(...args) } = deps;
  let state = initialSearch(readSaved());
  let root = null;
  let opener = null;
  let debounce = null;
  let pendingTimer = null;
  const inflight = new Map(); // scope -> AbortController

  const input = h(doc, 'input', {
    type: 'search', class: 'search-field', autocomplete: 'off', spellcheck: 'false', placeholder: t('search.placeholder'),
    'aria-label': t('search.title'), role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'thread-search-list', 'aria-autocomplete': 'list',
  });
  const list = h(doc, 'div', { class: 'search-results', id: 'thread-search-list', role: 'listbox', 'aria-label': t('search.title') });
  const status = h(doc, 'p', { class: 'search-status', role: 'status', 'aria-live': 'polite', hidden: true });
  const note = h(doc, 'span', { class: 'search-note', role: 'status', 'aria-live': 'polite', hidden: true });
  const checks = Object.fromEntries(SCOPES.map((scope) => {
    const box = h(doc, 'input', { type: 'checkbox', checked: state.scope.includes(scope) });
    const label = h(doc, 'label', { class: 'search-check' }, box, h(doc, 'span', { text: t(SCOPE_LABEL[scope]) }));
    box.addEventListener('change', () => setScope(scope, box.checked));
    return [scope, { box, label }];
  }));
  const sort = h(doc, 'select', { class: 'search-sort', 'aria-label': t('search.sort.label') },
    ...SEARCH_SORTS.map((value) => h(doc, 'option', { value, text: t(SORT_LABEL[value]) })));
  sort.value = state.sort;
  const flip = h(doc, 'button', { type: 'button', class: 'icon-btn small search-dir', 'aria-label': '' },
    icon(doc, state.dir === 'asc' ? 'i-arrow-up' : 'i-arrow-down'));
  const closeButton = h(doc, 'button', { type: 'button', class: 'icon-btn', 'aria-label': t('search.close') }, icon(doc, 'i-x'));
  const dialog = h(doc, 'div', {
    class: 'dialog search-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'thread-search-title',
  },
  h(doc, 'div', { class: 'search-head' },
    icon(doc, 'i-search'), input, closeButton),
  h(doc, 'div', { class: 'search-tools' }, checks.active.label, checks.archived.label, sort, flip),
  h(doc, 'div', { class: 'search-body' }, list, status, note),
  h(doc, 'div', { class: 'search-foot' },
    h(doc, 'span', { class: 'search-hint' },
      h(doc, 'kbd', { text: '↑' }), h(doc, 'kbd', { text: '↓' }), t('search.hint.move'),
      h(doc, 'kbd', { text: 'Enter' }), t('search.hint.open'),
      h(doc, 'kbd', { text: 'Ctrl' }), h(doc, 'kbd', { text: 'Enter' }), t('search.hint.split'),
      h(doc, 'kbd', { text: 'Esc' }), t('search.hint.close'))),
  h(doc, 'h2', { id: 'thread-search-title', class: 'sr', text: t('search.title') }));

  function syncDir() {
    flip.replaceChildren(icon(doc, state.dir === 'asc' ? 'i-arrow-up' : 'i-arrow-down'));
    flip.setAttribute('aria-label', `${t(SORT_LABEL[state.sort])}, ${t(DIR_LABEL[state.dir])}. ${t(DIR_LABEL[state.dir === 'asc' ? 'desc' : 'asc'])}`);
    flip.hidden = state.sort === 'relevance';
    flip.disabled = state.sort === 'relevance';
  }

  function remember() {
    try { globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(savedSearch(state))); } catch { /* закрытое хранилище: выбор живёт до перезагрузки */ }
  }

  function rows() {
    return searchRows(state);
  }

  let scroll = false;

  function draw() {
    if (!root) return;
    const all = rows();
    const tokens = queryTokens(state.query);
    const current = all[state.highlight];
    const active = current ? rowDomId(current.kind === 'item' ? current.item.id : current.key) : '';
    input.setAttribute('aria-activedescendant', active);
    const nodes = [];
    let headed = '';
    for (const row of all) {
      const selected = row === current;
      if (headed !== row.scope) {
        headed = row.scope;
        nodes.push(h(doc, 'div', { class: 'search-group', role: 'presentation' },
          h(doc, 'span', { text: t(GROUP_LABEL[row.scope]) }),
          h(doc, 'span', { class: 'search-count', text: String(state.byScope[row.scope].total) })));
      }
      if (row.kind === 'more') {
        const more = h(doc, 'button', { type: 'button', class: 'search-more', role: 'option', 'aria-selected': String(selected), id: rowDomId(row.key) },
          h(doc, 'span', { text: t('search.more') }), icon(doc, 'i-chevron-down'));
        more.addEventListener('click', () => loadMore(row.scope));
        nodes.push(more);
      } else {
        const item = row.item;
        const option = h(doc, 'div', {
          class: 'search-row', role: 'option', 'aria-selected': String(selected), 'data-scope': row.scope,
          id: rowDomId(item.id), 'data-id': item.id,
        });
        option.append(h(doc, 'div', { class: 'search-row-title', title: text(item.name) || item.id }, ...marked(doc, text(item.name) || item.id, tokens)));
        const excerpt = item.excerpt && typeof item.excerpt.text === 'string' ? snippet(item.excerpt.text, tokens) : null;
        if (excerpt && excerpt.text) {
          const line = h(doc, 'div', { class: 'search-row-text' });
          if (excerpt.head) line.append(h(doc, 'span', { class: 'search-ellipsis', text: '…' }));
          line.append(...marked(doc, excerpt.text, tokens));
          if (excerpt.tail) line.append(h(doc, 'span', { class: 'search-ellipsis', text: '…' }));
          option.append(line);
        } else {
          const meta = [];
          if (text(item.project)) meta.push(h(doc, 'span', { class: 'search-row-project' }, icon(doc, 'i-folder'), ...marked(doc, item.project, item.project_match ? [state.query.trim()] : [])));
          meta.push(h(doc, 'span', { text: relativeTime(shownTime(item, state.sort), now()) }));
          option.append(h(doc, 'div', { class: 'search-row-meta' }, ...meta));
        }
        option.addEventListener('click', () => choose(row));
        option.addEventListener('pointermove', () => { if (!selected) { state.highlight = all.indexOf(row); draw(); } });
        nodes.push(option);
      }
    }
    list.replaceChildren(...nodes);
    const kind = searchStatus(state, all);
    status.hidden = !kind;
    if (kind) status.textContent = t(STATUS_LABEL[kind]);
    list.hidden = Boolean(kind);
    note.hidden = !(state.pending > 0);
    if (state.pending > 0) note.textContent = t('search.pending', { n: String(state.pending) });
    // подсветка остаётся в поле зрения при ходе стрелками; при перерисовке списка прокрутка не трогается
    if (scroll) (list.querySelector('[aria-selected="true"]') ?? list.children[0])?.scrollIntoView?.({ block: 'nearest' });
  }

  function cancelRequests() {
    for (const controller of inflight.values()) controller.abort();
    inflight.clear();
    state.ticket += 1;
  }

  async function fetchPage(scope, cursor = '') {
    const ticket = state.ticket;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    inflight.get(scope)?.abort();
    if (controller) inflight.set(scope, controller);
    state.byScope[scope] = { ...state.byScope[scope], loading: true, failed: false };
    draw();
    try {
      const response = await fetchFn(searchUrl({ query: state.query, scope, sort: state.sort, dir: state.dir, cursor }), {
        signal: controller?.signal, cache: 'no-store',
      });
      // 503: the index has no snapshot yet (the fiber of the search is reading the first transcripts) - asked again shortly
      if (response.status === 503) {
        if (ticket !== state.ticket) return;
        inflight.delete(scope);
        pendingTimer = timers.set(() => { pendingTimer = null; if (state.open && state.ticket === ticket) fetchPage(scope, cursor); }, PENDING_REPEAT_MS);
        return;
      }
      if (!response.ok) throw new Error(`search ${response.status}`);
      const reply = await response.json();
      if (ticket !== state.ticket) return;
      state = applyPage(state, scope, reply, cursor);
      state.error = '';
    } catch {
      if (ticket !== state.ticket) return;
      state.byScope[scope] = { ...state.byScope[scope], loading: false, failed: true };
      if (!rows().some((r) => r.kind === 'item')) state.error = 'failed';
    } finally {
      if (inflight.get(scope) === controller) inflight.delete(scope);
    }
    if (ticket === state.ticket) {
      draw();
      schedulePending();
    }
  }

  // Пока сервер читает журналы, первые страницы переспрашиваются, и диалог достраивается.
  function schedulePending() {
    if (pendingTimer) timers.clear(pendingTimer);
    pendingTimer = null;
    if (!state.open || !(state.pending > 0)) return;
    pendingTimer = timers.set(() => {
      pendingTimer = null;
      if (state.open && state.pending > 0) for (const scope of state.scope) fetchPage(scope);
    }, PENDING_REPEAT_MS);
  }

  function request(reset = true) {
    if (debounce) timers.clear(debounce);
    debounce = null;
    cancelRequests();
    if (reset) {
      const previousKey = rows()[state.highlight]?.key;
      state = { ...state, byScope: { active: emptyPage(), archived: emptyPage() }, totals: { active: 0, archived: 0 }, error: '' };
      state.highlight = keepHighlight(rows(), state.highlight, previousKey);
    }
    const run = () => { for (const scope of state.scope) fetchPage(scope); };
    if (state.query !== lastQueried && state.query) {
      for (const scope of state.scope) state.byScope[scope].loading = true;
      debounce = timers.set(run, SEARCH_DEBOUNCE_MS);
    } else run();
    lastQueried = state.query;
    draw();
  }
  let lastQueried = '';

  function loadMore(scope) {
    const page = state.byScope[scope];
    const next = nextPage(page);
    if (page.loading || !next.more) return;
    fetchPage(scope, next.cursor);
  }

  function setScope(scope, on) {
    const next = on ? [...new Set([...state.scope, scope])] : state.scope.filter((s) => s !== scope);
    if (!next.length) { checks[scope].box.checked = true; return; } // хотя бы одна область остаётся
    state.scope = SCOPES.filter((s) => next.includes(s));
    remember();
    request(true);
  }

  // Открытие строки: рядом (вторая лента, текущий поток остаётся) или обычный переход; «показать ещё» грузит страницу.
  function choose(row, split = false) {
    if (row.kind === 'more') { loadMore(row.scope); return; }
    close();
    if (split && deps.openSplit) { deps.openSplit(row.item); return; }
    deps.openThread(row.item);
  }

  function onKey(event) {
    if (!root || event.isComposing) return;
    const all = rows();
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && all.length) {
      event.preventDefault();
      state.highlight = moveHighlight(all, state.highlight, event.key);
      scroll = true;
      draw();
      scroll = false;
      return;
    }
    if (event.key === 'Enter' && all.length) {
      event.preventDefault();
      choose(all[state.highlight], event.ctrlKey || event.metaKey);
    }
  }

  input.addEventListener('input', () => {
    state.query = input.value;
    state.highlight = 0;
    request(true);
  });
  input.addEventListener('keydown', onKey);
  closeButton.addEventListener('click', () => close());
  // повторный выбор того же порядка меняет направление (у релевантности направления нет)
  sort.addEventListener('change', () => {
    const picked = sort.value;
    const again = picked === state.sort && picked !== 'relevance';
    state.sort = picked;
    if (again) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
    remember();
    syncDir();
    request(true);
  });
  flip.addEventListener('click', () => { state.dir = state.dir === 'asc' ? 'desc' : 'asc'; remember(); syncDir(); request(true); });
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = [...dialog.querySelectorAll(FOCUSABLE)].filter((n) => !n.hidden && !n.disabled);
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  root = h(doc, 'div', { class: 'overlay layer search-layer' }, dialog);
  root.addEventListener('mousedown', (e) => { if (e.target === root) close(); });

  function open() {
    if (shown) return;
    shown = true;
    opener = doc.activeElement;
    state = { ...state, open: true, query: '', byScope: { active: emptyPage(), archived: emptyPage() }, totals: { active: 0, archived: 0 }, error: '', highlight: 0 };
    input.value = '';
    lastQueried = '';
    syncDir();
    overlayHost.append(root);
    input.focus();
    request(false);
  }
  let shown = false;

  function close() {
    if (!shown) return;
    shown = false;
    cancelRequests();
    if (debounce) timers.clear(debounce);
    if (pendingTimer) timers.clear(pendingTimer);
    debounce = pendingTimer = null;
    state.open = false;
    root.remove();
    if (opener && typeof opener.focus === 'function' && doc.contains(opener)) opener.focus();
  }

  function isOpen() { return shown; }

  return { open, close, isOpen, toggle() { if (isOpen()) close(); else open(); }, state: () => state, request, dialog };
}
