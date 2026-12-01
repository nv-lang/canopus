import { h } from './dom.js';

const DAY = 86_400_000;
const number = new Intl.NumberFormat('ru-RU');
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const shortDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
const fields = [
  ['total', 'Всего'], ['new', 'Вход'], ['cached', 'Чтение кеша'],
  ['cache_write', 'Запись кеша'], ['output', 'Выход'], ['thought', 'Рассуждение'],
];
const unknown = '—';
const known = value => Number.isSafeInteger(value) && value >= 0;
const tokens = value => known(value) ? number.format(value) : unknown;
const modelKey = row => JSON.stringify([row.agent, row.model]);
const modelName = row => [row.agent, row.model || 'модель неизвестна'].filter(Boolean).join(' · ');
const groupName = row => row.group || 'Собственный расход';
// Native replaceChildren prints `false` as text; an absent part is dropped here.
const kids = (...nodes) => nodes.filter(node => node !== false && node !== null && node !== undefined);
const groupKey = row => row.branch ? `branch:${row.branch}` : 'own';

function duration(ms) {
  if (ms > 0 && ms < 1000) return '<1 с';
  const seconds = Math.floor(ms / 1000);
  return [
    [Math.floor(seconds / 3600), 'ч'], [Math.floor(seconds / 60) % 60, 'мин'], [seconds % 60, 'с'],
  ].filter(([value]) => value > 0).map(([value, unit]) => `${number.format(value)} ${unit}`).join(' ') || '0 с';
}

export function usageTotals(rows) {
  const metrics = Object.fromEntries(fields.map(([key]) => [key, { value: null, covered: 0 }]));
  let covered = 0;
  let finished = 0;
  let work = 0;
  const intervals = [];
  for (const row of rows) {
    if (row.attempts.length) covered++;
    for (const [key] of fields) {
      const values = row.attempts.map(attempt => attempt[key]);
      const present = values.filter(known);
      const metric = metrics[key];
      for (const value of present) metric.value = (metric.value ?? 0) + value;
      if (present.length > 0 && present.length === values.length) metric.covered++;
    }
    const start = row.started;
    const end = row.ended;
    if (end > 0) finished++;
    if (end > start) {
      work += end - start;
      intervals.push([start, end]);
    }
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let active = 0;
  let right = 0;
  for (const [start, end] of intervals) {
    active += Math.max(0, end - Math.max(start, right));
    right = Math.max(right, end);
  }
  return { metrics, covered, turns: rows.length, finished, work, active };
}

export function usageBuckets(rows, from, to) {
  if (!Number.isFinite(from) || to <= from) return [];
  const step = Math.max(Math.ceil((to - from) / 24 / 60_000) * 60_000, 60_000);
  const buckets = [];
  for (let start = from; start < to; start += step) {
    buckets.push({ from: start, to: Math.min(start + step, to), rows: [] });
  }
  for (const row of rows) {
    // Tokens belong to the time of dispatch. The table uses the same boundary.
    const index = Math.floor((row.started - from) / step);
    if (row.started < to && buckets[index]) buckets[index].rows.push(row);
  }
  return buckets.map(bucket => ({ ...bucket, totals: usageTotals(bucket.rows) }));
}

export function createUsageReport(doc, { openTurn }) {
  const compact = h(doc, 'section', { class: 'card usage-card' });
  const title = h(doc, 'h3', { class: 'card-title', text: 'Расход' });
  const summary = h(doc, 'div', { class: 'usage-summary' });
  const more = h(doc, 'button', { type: 'button', class: 'link-btn', text: 'Подробнее о расходе', disabled: true });
  compact.append(title, summary, more);

  const dialogTitle = h(doc, 'h2', { id: 'usage-report-title', text: 'Расход' });
  const close = h(doc, 'button', { type: 'button', class: 'link-btn', text: 'Закрыть' });
  const controls = h(doc, 'div', { class: 'usage-controls' });
  const content = h(doc, 'div', { class: 'usage-content' });
  const dialog = h(doc, 'dialog', { class: 'usage-dialog', 'aria-labelledby': 'usage-report-title' },
    h(doc, 'header', {}, dialogTitle, close), controls, content);
  close.addEventListener('click', () => dialog.close());

  let current;
  let report;
  let detailReport;
  let period = 'all';
  let scope = 'tree';
  let model = '';
  let plotted = 'total';
  let branch = '';
  let bucket = null;
  let time = 0;
  let tableLimit = 50;
  let customFrom = '';
  let customTo = '';

  function select(label, options, value, onChange) {
    const node = h(doc, 'select', {}, ...options.map(([key, text]) => h(doc, 'option', { value: key, text })));
    node.value = value;
    node.addEventListener('change', () => onChange(node.value));
    return h(doc, 'label', {}, label, node);
  }

  function metric(label, value, detail) {
    return h(doc, 'div', { class: 'usage-metric' },
      h(doc, 'dt', { text: label }), h(doc, 'dd', { text: value }),
      detail ? h(doc, 'small', { text: detail }) : false);
  }

  function coverage(total, covered = total.covered) {
    return `${number.format(covered)} из ${number.format(total.turns)} ${total.turns === 1 ? 'хода' : 'ходов'}`;
  }

  function totals(label, total) {
    const metricTotal = total.metrics.total;
    return h(doc, 'section', { class: 'usage-totals' }, h(doc, 'h4', { text: label }),
      h(doc, 'dl', {},
        metric('Токены', tokens(metricTotal.value), coverage(total)),
        metric('Работа агентов', total.finished ? duration(total.work) : unknown),
        metric('Активность', total.finished ? duration(total.active) : unknown)));
  }

  function renderCompact() {
    more.disabled = !report;
    if (!report) {
      summary.replaceChildren(h(doc, 'p', { class: 'usage-muted', text: 'Загрузка расхода…' }));
      return;
    }
    const rows = report.rows;
    summary.replaceChildren(totals('Собственный', usageTotals(rows.filter(row => !row.branch))),
      totals('С дочерними', usageTotals(rows)));
  }

  function dateInput(label, value, onChange) {
    const input = h(doc, 'input', { type: 'date', value });
    input.addEventListener('change', () => onChange(input.value));
    return h(doc, 'label', {}, label, input);
  }

  function renderFilters() {
    const rows = detailReport.rows;
    const models = new Map(rows.map(row => [modelKey(row), modelName(row)]));
    const groups = new Map(rows.filter(row => row.branch).map(row => [groupKey(row), groupName(row)]));
    controls.replaceChildren(...kids(
      select('Период', [['all', 'Всё время'], ['7', 'Последние 7 дней'], ['30', 'Последние 30 дней'], ['custom', 'Выбрать даты']], period,
        value => { period = value; changeFilters(); }),
      period === 'custom' && dateInput('С даты', customFrom, value => { customFrom = value; changeFilters(); }),
      period === 'custom' && dateInput('По дату', customTo, value => { customTo = value; changeFilters(); }),
      select('Состав', [['tree', 'С дочерними'], ['own', 'Собственный']], scope,
        value => { scope = value; if (scope === 'own') branch = ''; changeFilters(); }),
      select('Модель', [['', 'Все модели'], ...models], model, value => { model = value; changeFilters(); }),
      select('Токены на графике', fields, plotted, value => { plotted = value; renderDetails(); }),
      scope === 'tree' && groups.size > 0 && select(current.scope === 'task' ? 'Задача' : 'Поток',
        [['', 'Все ветви'], ['own', 'Собственный расход'], ...groups], branch, value => { branch = value; changeFilters(); })));
  }

  function changeFilters() {
    bucket = null;
    tableLimit = 50;
    renderFilters();
    renderDetails();
  }

  function chooseBucket(item) {
    bucket = bucket?.from === item.from ? null : item;
    tableLimit = 50;
    renderDetails();
    if (bucket) content.querySelector('.usage-table-title')?.focus();
  }

  function chart(buckets) {
    const values = buckets.map(item => item.totals.metrics[plotted].value ?? 0);
    const labelOfMetric = fields.find(([key]) => key === plotted)[1];
    const peak = Math.max(1, ...values);
    if (!buckets.length) return false;
    const bars = buckets.map((item, index) => {
      const metric = item.totals.metrics[plotted];
      const label = `${date.format(item.from)} — ${date.format(item.to)} · ${tokens(metric.value)} токенов · ${coverage(item.totals, metric.covered)}`;
      const bar = h(doc, 'button', { type: 'button', class: 'usage-bar', title: label, 'aria-label': label,
        'aria-pressed': String(bucket?.from === item.from), disabled: item.rows.length === 0 },
        h(doc, 'span', { class: 'usage-bar-fill', 'aria-hidden': 'true' }));
      bar.firstElementChild.style.setProperty('--height', `${Math.max(item.rows.length ? 4 : 0, Math.sqrt(values[index] / peak) * 100)}%`);
      if (metric.value == null) bar.classList.add('unknown');
      bar.addEventListener('click', () => chooseBucket(item));
      return bar;
    });
    return h(doc, 'section', { class: 'usage-chart' },
      h(doc, 'div', { class: 'usage-chart-head' }, h(doc, 'h3', { text: plotted === 'total' ? 'Токены по времени' : `Токены по времени · ${labelOfMetric}` }),
        values.some(value => value > 0) ? h(doc, 'span', { text: `Пик ${tokens(peak)}` }) : false),
      h(doc, 'div', { class: 'usage-bars', role: 'group', 'aria-label': 'Интервалы расхода' }, ...bars),
      h(doc, 'div', { class: 'usage-axis' }, h(doc, 'span', { text: shortDate.format(buckets[0].from) }),
        h(doc, 'span', { text: shortDate.format(buckets.at(-1).to - 1) })));
  }

  function breakdown(label, rows, keyOf, nameOf, onSelect) {
    const groups = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, { name: nameOf(row), rows: [] });
      groups.get(key).rows.push(row);
    }
    if (!groups.size) return false;
    return h(doc, 'section', {}, h(doc, 'h3', { text: label }), h(doc, 'ul', { class: 'usage-breakdown' },
      ...[...groups].map(([key, group]) => {
        const total = usageTotals(group.rows);
        const metric = total.metrics[plotted];
        const button = h(doc, 'button', { type: 'button', class: 'link-btn', text: group.name });
        button.addEventListener('click', () => onSelect(key));
        return h(doc, 'li', {}, button, h(doc, 'span', { text: tokens(metric.value), title: coverage(total, metric.covered) }));
      })));
  }

  function usageTable(rows) {
    const ordered = [...rows].sort((a, b) => b.started - a.started);
    const visible = ordered.slice(0, tableLimit);
    const showMore = h(doc, 'button', { type: 'button', class: 'link-btn', text: 'Ещё 50 ходов', hidden: visible.length === ordered.length });
    showMore.addEventListener('click', () => { tableLimit += 50; renderDetails(); });
    const data = visible.map(row => {
      const result = usageTotals([row]);
      const link = h(doc, 'button', { type: 'button', class: 'link-btn', text: row.name || row.thread,
        title: row.turn });
      link.addEventListener('click', () => {
        dialog.close();
        openTurn(row.thread, row.turn);
      });
      const attemptInfo = row.attempts.filter(attempt => attempt.attempt);
      const attempts = attemptInfo.length > 0 && h(doc, 'details', {},
        h(doc, 'summary', { text: `Попытки (${attemptInfo.length})` }),
        ...attemptInfo.map(attempt => h(doc, 'div', { text: `${attempt.attempt} · ${tokens(attempt.total)} токенов` })));
      return h(doc, 'tr', {},
        h(doc, 'td', { text: date.format(row.started) }),
        h(doc, 'td', {}, link, row.task ? h(doc, 'small', { text: `Задача ${row.task}` }) : false, attempts),
        h(doc, 'td', { text: modelName(row) }),
        h(doc, 'td', { text: row.ended ? duration(result.work) : unknown }),
        ...fields.map(([key]) => h(doc, 'td', { text: tokens(result.metrics[key].value),
          title: result.metrics[key].covered ? undefined : 'Данные отсутствуют полностью или частично' })));
    });
    return h(doc, 'section', {},
      h(doc, 'h3', { class: 'usage-table-title', tabindex: '-1', text: `Ходы · ${number.format(rows.length)}` }),
      rows.length ? h(doc, 'div', { class: 'usage-table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Таблица ходов' },
        h(doc, 'table', { class: 'usage-table' },
          h(doc, 'thead', {}, h(doc, 'tr', {}, ...['Начало', 'Поток и ход', 'Агент и модель', 'Время', ...fields.map(([, title]) => title)]
            .map(label => h(doc, 'th', { scope: 'col', text: label })))),
          h(doc, 'tbody', {}, ...data))) : h(doc, 'p', { class: 'usage-muted', text: 'Ходов за этот период нет.' }),
      showMore);
  }

  function bounds(rows) {
    const from = rows.reduce((first, row) => Math.min(row.started, first), time);
    if (period === 'all') return [from, time + 1];
    if (period !== 'custom') return [time - Number(period) * DAY, time + 1];
    const start = customFrom ? new Date(`${customFrom}T00:00:00`).getTime() : from;
    const end = customTo ? new Date(`${customTo}T00:00:00`) : new Date(time);
    if (customTo) end.setDate(end.getDate() + 1);
    else end.setTime(time + 1);
    return [start, end.getTime()];
  }

  function renderDetails() {
    const all = detailReport.rows;
    const [from, to] = bounds(all);
    const eligible = all.filter(row => row.started >= from && row.started < to &&
      (scope === 'tree' || !row.branch) && (!model || modelKey(row) === model) &&
      (!branch || groupKey(row) === branch));
    const selected = bucket ? eligible.filter(row => row.started >= bucket.from && row.started < bucket.to) : eligible;
    const total = usageTotals(selected);
    const reset = h(doc, 'button', { type: 'button', class: 'link-btn', text: 'Сбросить интервал графика' });
    reset.addEventListener('click', () => chooseBucket(bucket));
    content.replaceChildren(...kids(
      totals('Итог за выбранный период', total),
      h(doc, 'p', { class: 'usage-muted', text: 'Токены отнесены к началу хода. Время рассчитано по завершённым ходам. Активность объединяет пересекающиеся интервалы.' }),
      h(doc, 'dl', { class: 'usage-parts' }, ...fields.map(([key, label]) => {
        const value = total.metrics[key];
        return metric(label, tokens(value.value), coverage(total, value.covered));
      })),
      eligible.length ? chart(usageBuckets(eligible, from, to)) : false,
      bucket ? h(doc, 'div', { class: 'usage-selection' },
        h(doc, 'span', { text: `${date.format(bucket.from)} — ${date.format(bucket.to)}` }), reset) : false,
      h(doc, 'div', { class: 'usage-breakdowns' },
        breakdown('По моделям', selected, modelKey, modelName, key => { model = key; changeFilters(); }),
        scope === 'tree' && breakdown('По дочерним ветвям', selected, groupKey, groupName, key => { branch = key; changeFilters(); })),
      usageTable(selected)));
  }

  more.addEventListener('click', () => {
    dialogTitle.textContent = current.scope === 'task' ? `Расход задачи ${report.root}` : `Расход потока «${current.name}»`;
    detailReport = report;
    time = Math.max(report.time, Date.now());
    renderFilters();
    renderDetails();
    dialog.showModal();
  });

  return {
    compact,
    dialog,
    update(next, response) {
      if (current?.key !== next?.key) {
        if (dialog.open) dialog.close();
        current = next;
        period = 'all';
        scope = 'tree';
        plotted = 'total';
        model = branch = customFrom = customTo = '';
        bucket = null;
        tableLimit = 50;
      }
      if (report !== response || !summary.firstChild) {
        report = response;
        renderCompact();
      }
    },
  };
}
