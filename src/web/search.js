// search.js — чистая логика глобального поиска потоков (задача 376): состояние, строки результатов,
// подсветка совпадений, окно выдержки, относительное время и адреса запросов. DOM здесь нет.

/** Пауза после ввода перед запросом (мс), как в поиске потоков образца. */
export const SEARCH_DEBOUNCE_MS = 150;
/** Строк в одной странице ответа сервера. */
export const SEARCH_PAGE = 20;
export const SEARCH_SORTS = ['relevance', 'updated', 'created'];
export const SCOPES = ['active', 'archived'];
export const SNIPPET_MAX = 160;
const HIGHLIGHT_MAX = 8;

const asList = (value) => (Array.isArray(value) ? value.map(String) : []);

/** Область поиска: хотя бы одна из двух; порядок всегда «активные, архив». */
export function normalizeScope(value) {
  const list = asList(value).filter((v) => SCOPES.includes(v));
  return SCOPES.filter((s) => list.includes(s)).concat(list.length ? [] : ['active']);
}

export function normalizeSort(value) {
  return SEARCH_SORTS.includes(value) ? value : 'relevance';
}

export function normalizeDir(value) {
  return value === 'asc' ? 'asc' : 'desc';
}

/** Начальное состояние поиска; выбор области и сортировки помнятся между открытиями. */
export function initialSearch(saved = {}) {
  return {
    open: false,
    query: '',
    scope: normalizeScope(saved.scope),
    sort: normalizeSort(saved.sort),
    dir: normalizeDir(saved.dir),
    byScope: { active: emptyPage(), archived: emptyPage() },
    totals: { active: 0, archived: 0 },
    pending: 0,
    indexed: false,
    highlight: 0,
    error: '',
    ticket: 0,
  };
}

export function emptyPage() {
  // cursor — место последней строки страницы в порядке ответа; ключ устойчив: поток, изменившийся между страницами, не повторяется и не пропадает. Пустой — страниц больше нет
  return { items: [], total: 0, loading: false, cursor: '', failed: false };
}

export function savedSearch(state) {
  return { scope: state.scope, sort: state.sort, dir: state.dir };
}

/** Слова запроса: буквы и цифры, без повторов. */
export function queryTokens(query) {
  const out = [];
  for (const m of String(query ?? '').matchAll(/[\p{L}\p{N}]+/gu)) {
    if (!out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

/** Текст для сравнения: разложение, без диакритики, строчными. */
export function foldText(text) {
  return String(text ?? '').normalize('NFD').replace(/\p{Mark}+/gu, '').toLowerCase();
}

/** Интервалы совпадений слов запроса в тексте: не больше восьми, слияние пересекающихся и соседних. */
export function highlightRanges(text, tokens) {
  const folded = foldText(text);
  const hits = [];
  for (const raw of tokens) {
    const token = foldText(raw);
    if (!token) continue;
    let at = folded.indexOf(token);
    while (at >= 0 && hits.length < 64) {
      const boundary = at === 0 || !/[\p{L}\p{N}]/u.test(folded[at - 1]);
      if (boundary) hits.push([at, at + token.length]);
      at = folded.indexOf(token, at + token.length);
    }
  }
  hits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const hit of hits) {
    const last = merged[merged.length - 1];
    if (last && hit[0] <= last[1]) last[1] = Math.max(last[1], hit[1]);
    else merged.push([hit[0], hit[1]]);
  }
  return merged.slice(0, HIGHLIGHT_MAX).map(([a, b]) => clip(text, a, b));
}

/** Окно выдержки вокруг первого совпадения (до 160 знаков; разрезы — по границам букв и пробелам). */
export function snippet(text, tokens) {
  const value = String(text ?? '');
  const first = highlightRanges(value, tokens)[0];
  if (value.length <= SNIPPET_MAX || !first) return { text: value, head: false, tail: false };
  let start = Math.max(0, Math.min(first[0] - 40, value.length - SNIPPET_MAX));
  let end = start + SNIPPET_MAX;
  while (start < first[0] && /\s/.test(value[start])) start += 1;
  const lastSpace = value.lastIndexOf(' ', end);
  if (end - lastSpace <= 40 && lastSpace > first[1]) end = lastSpace;
  start = boundary(value, start, 1);
  end = boundary(value, end, -1);
  return { text: value.slice(start, end), head: start > 0, tail: end < value.length };
}

function boundary(text, at, step) {
  let i = at;
  while (i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i])) i += step;
  return i;
}

function clip(text, a, b) {
  return [boundary(text, a, 1), boundary(text, b, -1)];
}

/** Момент, который показывает строка: время создания для сортировки по созданию, иначе время изменения. */
export function shownTime(item, sort) {
  const updated = Number(item?.updated) || 0;
  if (sort !== 'created') return updated;
  return Number(item?.created) || updated;
}

/** Относительное время по порогам образца. */
export function relativeTime(ms, now) {
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'сейчас';
  if (min < 60) return `${min} мин назад`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'вчера';
  if (days < 7) return `${days} дн назад`;
  if (days < 35) return `${Math.floor(days / 7)} нед назад`;
  return new Date(ms).toLocaleDateString('ru-RU', { month: 'short', day: 'numeric' });
}

/** Все слова заголовка начинаются с каких-то слов запроса — такие строки идут первыми. */
export function titleMatchesFirst(item, tokens) {
  if (!tokens.length) return false;
  const words = foldText(item?.name ?? '').match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length > 0 && words.every((w) => tokens.some((t) => w.startsWith(foldText(t))));
}

/** Области, в которых уже есть что показать (страницы приходят каждой своей). */
export function shownScopes(state) {
  return state.scope.filter((scope) => {
    const page = state.byScope[scope];
    return page.items.length > 0 || page.loading || page.failed;
  });
}

/** Строки выбора диалога: потоки и строки «показать ещё»; заголовки групп выбираются только мышью. */
export function searchRows(state) {
  const rows = [];
  for (const scope of shownScopes(state)) {
    const page = state.byScope[scope];
    for (const item of page.items) rows.push({ kind: 'item', scope, key: item.id, item });
    if (nextPage(page).more || page.loading) rows.push({ kind: 'more', scope, key: `more:${scope}` });
  }
  return rows;
}

/** Состояние диалога, которое нельзя назвать результатом: иначе null. */
export function searchStatus(state, rows) {
  if (state.error) return 'error';
  const anyLoading = state.scope.some((s) => state.byScope[s].loading);
  const onlyArchived = state.scope.length === 1 && state.scope[0] === 'archived';
  const trimmed = state.query.trim();
  if (anyLoading && !rows.length) return trimmed ? 'searching' : 'loading';
  if (rows.length) return null;
  if (trimmed.length === 1 && onlyArchived) return 'short';
  return trimmed ? 'empty' : 'recents-empty';
}

/** Перенос подсветки при смене фильтра или сортировки: та же строка, иначе прежний индекс с обрезкой. */
export function keepHighlight(rows, previous, key) {
  if (!rows.length) return 0;
  if (key) {
    const same = rows.findIndex((r) => r.key === key);
    if (same >= 0) return same;
  }
  return Math.min(previous, rows.length - 1);
}

/** Стрелки по кольцу; Home и End — в края. */
export function moveHighlight(rows, index, key) {
  if (!rows.length) return 0;
  if (key === 'Home') return 0;
  if (key === 'End') return rows.length - 1;
  const step = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
  if (!step) return index;
  return (index + step + rows.length) % rows.length;
}

export function searchUrl({ query, scope, sort, dir, limit = SEARCH_PAGE, cursor = '' }) {
  const params = new URLSearchParams({ q: query, scope, sort, dir, limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return `/api/thread-search?${params}`;
}

/** Новая страница ответа сервера по одному из списков: первая (без курсора) заменяет строки, следующая добавляется. */
export function applyPage(state, scope, reply, cursor = '') {
  const page = state.byScope[scope];
  const items = Array.isArray(reply?.items) ? reply.items : [];
  const total = Number(reply?.total) || 0;
  const fresh = cursor === '' ? items : page.items.concat(items.filter((it) => !page.items.some((old) => old.id === it.id)));
  return {
    ...state,
    byScope: { ...state.byScope, [scope]: {
      items: fresh, total, loading: false, cursor: typeof reply?.next_cursor === 'string' ? reply.next_cursor : '', failed: false,
    } },
    totals: reply?.totals && typeof reply.totals === 'object' ? { ...reply.totals } : state.totals,
    pending: Number(reply?.pending) || 0,
    indexed: true,
  };
}

/** Следующая страница области: есть ли она (сервер дал курсор) и какой курсор у неё. */
export function nextPage(page) {
  return { more: Boolean(page?.cursor), cursor: page?.cursor || '' };
}
