// Карточки отдельных предложений и сведения о задачах в правой панели.

import { t } from './strings.js';
import { h } from './dom.js';
import { daemonAddress, daemonStatus } from './daemon-settings.js';
import {
  EMPTY_CREW, singleCard, activeText, problemRows, rowText, rowActions, problemText, wordHint, recognizeShown, kindText, defaultWay, wayOptions, parseWay,
  DEFAULT_RUN, runOptions, proposesText, wayHint, childrenPicked,
} from './canopus-task.js';

const actionLabel = (a, session) => session.route === 'planning' && ['start', 'extend', 'wait', 'parallel', 'over', 'queue'].includes(a.action) ? 'Сохранить постановку' : a.label;

/**
 * handlers: { onCanopusProp(trace, id, action, opts), onSelect(trace), onChildrenMerge(trace) }.
 * deps: { agents() — семьи агентов, из которых можно выбрать для сессии новой задачи }.
 */
export function createCanopusTaskUi(doc, handlers, deps = {}) {
  const agentList = typeof deps.agents === 'function' ? deps.agents : () => [];
  const availableDaemons = deps.availableDaemons || (() => []);
  const childDaemonIds = new Map();
  const ways = new Map(); // «сессия:карточка» -> выбранный способ «способ:номер» (переживает перерисовку)
  const agents = new Map(); // «сессия:карточка» -> семья агента для сессии задачи ('' — как у этой)
  const runs = new Map(); // «сессия:карточка» -> режим выполнения (interactive | fast | full)
  const kidsOff = new Map(); // «сессия:карточка» -> множество номеров частей эпика, с которых снята отметка
  const el = h(doc, 'div', { class: 'canopus-over', hidden: true });
  let sig = '';
  const pending = new Map();
  function proposalState(canopus, id) {
    const proposal = canopus.proposals.find((p) => p.id === id);
    return proposal ? `${proposal.state}:${proposal.choice}` : '';
  }

  function submit(session, canopus, ids, send) {
    if (pending.has(session.id)) return;
    const operation = { ids, before: ids.map((id) => proposalState(canopus, id)), routeStep: session.routeStep, timer: null, waiting: true };
    pending.set(session.id, operation);
    if (send() === false) pending.delete(session.id);
    else operation.timer = setTimeout(() => {
      operation.waiting = false;
      if (current?.id === session.id) render(current);
    }, 30000);
    operation.timer?.unref?.();
    render(current);
  }

  const button = (text, cls, run) => {
    const b = h(doc, 'button', { type: 'button', class: `route-btn ${cls}`.trim(), text });
    b.addEventListener('click', run);
    return b;
  };

  // способ и семья, выбранные в строке, уходят вместе с кнопкой
  function chosen(session, canopus, p) {
    const key = `${session.id}:${p.id}`;
    return { key, way: ways.get(key) || defaultWay(p, canopus), agent: agents.get(key) || '' };
  }

  function childDaemon(key, way) {
    const daemons = availableDaemons();
    if (parseWay(way).mode !== 'child' || !daemons.length) return false;
    const selected = childDaemonIds.get(key) || '';
    const picker = h(doc, 'select', { class: 'canopus-daemon', 'aria-label': t('chat.draft_daemon') },
      h(doc, 'option', { value: '', text: t('daemon.inherit') }),
      ...daemons.map(daemon => h(doc, 'option', { value: daemon.id,
        text: [daemon.id, daemonAddress(daemon), daemonStatus(daemon.status)].filter(Boolean).join(' · ') })));
    const warning = h(doc, 'small', { class: 'canopus-field-hint muted', role: 'status', text: t('daemon.offline_warning') });
    function updateWarning() {
      warning.hidden = daemons.find(daemon => daemon.id === picker.value)?.status !== 'offline';
    }
    if (selected && !daemons.some(daemon => daemon.id === selected)) {
      picker.append(h(doc, 'option', { value: selected, disabled: true, text: t('daemon.unavailable', { id: selected }) }));
    }
    picker.value = selected;
    updateWarning();
    picker.addEventListener('change', () => { childDaemonIds.set(key, picker.value); updateWarning(); });
    return field(t('chat.draft_daemon'), picker, warning);
  }

  function press(session, canopus, p, action) {
    const { way, agent } = chosen(session, canopus, p);
    const { mode, target } = parseWay(way);
    // every button of the card except «Это не задача» carries the chosen way, family and mode: the server applies them before the action
    if (action !== 'dismiss') {
      const key = `${session.id}:${p.id}`;
      const opts = { mode, target, agent, run: runs.get(key) || DEFAULT_RUN };
      if (mode === 'child') opts.daemonId = childDaemonIds.get(key);
      if (mode === 'epic' && p.children.length > 0) opts.children = childrenPicked(p.children.length, kidsOff.get(key) || new Set());
      submit(session, canopus, [p.id], () => handlers.onCanopusProp(session.id, p.id, action, opts));
    } else submit(session, canopus, [p.id], () => handlers.onCanopusProp(session.id, p.id, action));
  }

  function assignment(p) {
    if (!p.model && !p.effort) return false;
    return h(doc, 'span', { class: 'muted', text: [p.agent, p.model, p.effort].filter(Boolean).join(' · ') });
  }

  function problemCard(session, canopus, problems) {
    const problemList = h(doc, 'ul', { class: 'canopus-rows' }, ...problems.map((p) => h(doc, 'li', { class: 'canopus-row', 'data-state': p.state },
      h(doc, 'span', { class: 'canopus-row-text', text: rowText(p, p.number) }),
      h(doc, 'span', { class: 'canopus-row-problem', text: problemText(p, canopus) }),
      h(doc, 'span', { class: 'route-actions' }, ...cardButtons(session, canopus, p)))));
    return h(doc, 'div', { class: 'service-note' }, problemList);
  }

  // Поле с подписью и пояснением мелким серым под ним (пояснение меняется вместе с выбранным пунктом)
  function field(label, control, hint) {
    return h(doc, 'div', { class: 'canopus-field' }, h(doc, 'label', { class: 'canopus-field-label' }, h(doc, 'span', { class: 'canopus-field-name', text: label }), control), hint);
  }

  // Кнопки карточки и строки: действия по состоянию («В работу» либо «Подождать / Параллельно» либо «В очередь / Сверх лимита») и «Это не задача»
  function cardButtons(session, canopus, p) {
    const startTip = wordHint(p, canopus);
    return rowActions(p, chosen(session, canopus, p).way).filter((a) => a.action !== 'discuss').map((a) => {
      const b = button(a.action === 'forget' ? t('canopustask.act_not_task') : actionLabel(a, session), a.primary ? 'primary' : '', () => press(session, canopus, p, a.action === 'forget' ? 'dismiss' : a.action));
      if (a.action === 'forget') b.setAttribute('title', t('canopustask.act_not_task_title'));
      else if (a.primary) b.setAttribute('title', startTip);
      return b;
    });
  }

  // Одиночная карточка: что предложил агент, три выбора с подписями (как оформить, кто делает, режим выполнения), части эпика, кнопки «В работу» и «Только обсуждение»
  function singleCardEl(session, canopus, p) {
    // пересечение и лимит: карточка остаётся карточкой (заголовок, суть, причина, кнопки выбора), меняется только заголовок
    const problem = problemText(p, canopus);
    const { key, way, agent } = chosen(session, canopus, p);
    const open = p.state === 'open';
    let controls = false;
    const rerender = () => { sig = ''; render(current); };
    const wayHintEl = h(doc, 'small', { class: 'canopus-field-hint muted', text: wayHint(way) });
    const waySelect = h(doc, 'select', { class: 'canopus-way', 'aria-label': t('canopustask.way_label') },
      ...wayOptions(p, canopus).map((o) => h(doc, 'option', { value: o.value, text: o.label, selected: o.value === way })));
    waySelect.value = way;
    waySelect.addEventListener('change', () => { ways.set(key, waySelect.value); rerender(); });
    const families = agentList();
    let who = false;
    if (families.length > 1) {
      const sameLabel = session.agent ? t('canopustask.agent_same_named', { name: session.agent }) : t('canopustask.agent_same');
      const sel = h(doc, 'select', { class: 'canopus-agent', 'aria-label': t('canopustask.agent_label'), title: t('canopustask.agent_label') },
        h(doc, 'option', { value: '', text: sameLabel, selected: agent === '' }),
        ...families.map((a) => h(doc, 'option', { value: a, text: a, selected: a === agent })));
      sel.value = agent;
      sel.addEventListener('change', () => { agents.set(key, sel.value); });
      who = field(t('canopustask.who_label'), sel, h(doc, 'small', { class: 'canopus-field-hint muted', text: t('canopustask.who_hint') }));
    }
    const run = runs.get(key) || DEFAULT_RUN;
    const runList = runOptions();
    const runHint = h(doc, 'small', { class: 'canopus-field-hint muted', text: (runList.find((o) => o.value === run) || runList[0]).hint });
    const runSelect = h(doc, 'select', { class: 'canopus-run', 'aria-label': t('canopustask.run_label') },
      ...runList.map((o) => h(doc, 'option', { value: o.value, text: o.label, selected: o.value === run })));
    runSelect.value = run;
    runSelect.addEventListener('change', () => { runs.set(key, runSelect.value); rerender(); });
    const isEpic = parseWay(way).mode === 'epic' && p.children.length > 0;
    const off = kidsOff.get(key) || new Set();
    const kids = !isEpic ? false : h(doc, 'div', { class: 'canopus-children' },
      h(doc, 'strong', { class: 'canopus-children-title', text: t('canopustask.children_title') }),
      h(doc, 'ul', { class: 'canopus-children-list' }, ...p.children.map((c, i) => {
        const box = h(doc, 'input', { type: 'checkbox', 'aria-label': c.title });
        box.checked = !off.has(i);
        box.addEventListener('change', () => {
          const next = new Set(kidsOff.get(key) || []);
          if (box.checked) next.delete(i); else next.add(i);
          kidsOff.set(key, next);
          rerender();
        });
        const runName = (runList.find((o) => o.value === c.mode) || {}).label;
        return h(doc, 'li', { class: 'canopus-child', 'data-index': String(i) },
          h(doc, 'label', {}, box, h(doc, 'span', { class: 'canopus-child-title', text: c.title })),
          c.summary && c.summary !== c.title ? h(doc, 'small', { class: 'canopus-field-hint muted', text: c.summary }) : false,
          runName ? h(doc, 'small', { class: 'canopus-field-hint muted', text: t('canopustask.proposes_run', { run: runName }) }) : false);
      })));
    controls = h(doc, 'div', { class: 'canopus-controls' },
      field(t('canopustask.how_label'), waySelect, wayHintEl),
      who,
      childDaemon(key, way),
      field(t('canopustask.run_label'), runSelect, runHint),
      kids);
    const startTip = wordHint(p, canopus);
    return h(doc, 'section', { class: 'route-card canopus-single', 'data-card': 'canopus-single', 'data-state': p.state },
      h(doc, 'strong', { class: 'route-card-title', text: open ? t('canopustask.single_title', { title: p.title }) : t('canopustask.held_title', { title: p.title }) }),
      h(doc, 'span', { class: 'canopus-proposes', text: proposesText(p) }),
      p.summary ? h(doc, 'span', { class: 'route-card-text muted', text: p.summary }) : false,
      assignment(p),
      controls,
      problem ? h(doc, 'span', { class: 'canopus-row-problem', text: problem }) : false,
      h(doc, 'div', { class: 'route-actions' }, ...cardButtons(session, canopus, p)),
      open ? false : h(doc, 'small', { class: 'route-merge-note', text: startTip }));
  }

  /** Перерисовать по сессии (вызывается из render() view.js). */
  let current = null;
  function render(session) {
    current = session;
    const canopus = (session && session.routeState && session.routeState.canopus) || EMPTY_CREW;
    const problems = problemRows(canopus);
    const single = singleCard(canopus);
    const show = recognizeShown(session);
    let operation = pending.get(session?.id);
    if (operation && (operation.ids.length ? operation.ids.every((id, i) => proposalState(canopus, id) !== operation.before[i]) : session.routeStep !== operation.routeStep)) {
      clearTimeout(operation.timer);
      pending.delete(session.id);
      operation = undefined;
    }
    const next = JSON.stringify([operation?.waiting, session && session.id, session && session.route, show, canopus, [...ways], [...agents], [...runs], [...kidsOff].map(([k, v]) => [k, [...v]]), agentList(), show ? availableDaemons().map(({ id, host, port, status }) => [id, host, port, status]) : []]);
    if (next === sig) return;
    sig = next;
    if (!show) { el.hidden = true; el.replaceChildren(); return }
    const progress = operation && h(doc, 'div', { class: 'canopus-pending muted', role: 'status' },
      operation.waiting ? h(doc, 'span', { class: 'spinner', 'aria-hidden': 'true' }) : false,
      h(doc, 'span', { text: t(operation.waiting ? 'canopustask.applying' : 'canopustask.applying_unconfirmed') }));
    el.replaceChildren(...[problems.length > 0 ? problemCard(session, canopus, problems) : false,
      single ? singleCardEl(session, canopus, single) : false, progress].filter(Boolean));
    if (operation) {
      for (const tag of ['button', 'select', 'input']) {
        for (const control of el.querySelectorAll(tag)) control.disabled = true;
      }
    }
    el.hidden = el.children.length === 0;
  }

  /** Блок правой панели: сколько в работе и кандидаты (нет задач и нет кандидатов — подсказка, как они появляются). */
  function panel(session) {
    const canopus = (session && session.routeState && session.routeState.canopus) || EMPTY_CREW;
    if (!recognizeShown(session)) return false;
    const task = session.routeState && session.routeState.task;
    const hasSubs = Boolean(task) && task.subtasks.length > 0;
    const kids = (session.routeState && session.routeState.kids) || { list: [], merged: 0, total: 0, child: null, epic: false, unmerged: [] };
    // родитель этой сессии: клик открывает его чат
    const parent = kids.child ? h(doc, 'button', { type: 'button', class: 'canopus-parent link-btn', text: t('canopustask.parent_of', { name: kids.child.parentName || kids.child.parent }) }) : false;
    if (parent) parent.addEventListener('click', () => handlers.onSelect(kids.child.parent));
    const list = kids.list.length === 0 ? false : h(doc, 'ul', { class: 'canopus-kids' }, ...kids.list.map((r) => {
      const row = h(doc, 'button', { type: 'button', class: 'canopus-kid', 'data-state': r.state, disabled: r.session === '' },
        h(doc, 'span', { class: 'task-no', text: r.number }),
        h(doc, 'span', { class: 'canopus-kid-title', text: r.title }),
        h(doc, 'span', { class: 'canopus-kid-state muted', text: r.stateText || r.state }),
        r.total > 0 ? h(doc, 'span', { class: 'canopus-kid-progress muted', text: t('route.sub_progress', { done: r.done, total: r.total }) }) : false);
      row.addEventListener('click', () => { if (r.session) handlers.onSelect(r.session); });
      return h(doc, 'li', { class: 'canopus-kid-item' }, row);
    }));
    // эпик — любая открытая задача, у которой есть дочерние: пометка и необязательная кнопка «Влить все дочерние» (дочерние идут в ветку эпика; в main эпик уходит когда захочет)
    const epic = kids.epic ? h(doc, 'p', { class: 'rsub-task canopus-epic-mark', text: t('canopustask.epic_mark') }) : false;
    const unmerged = kids.list.filter((r) => r.state !== 'merged').length;
    const branched = Boolean(task) && Boolean(task.branch);
    const mergeAll = kids.epic && branched && unmerged > 0 ? h(doc, 'button', { type: 'button', class: 'link-btn canopus-merge-all', title: t('canopustask.merge_all_title'), text: t('canopustask.merge_all') }) : false;
    if (mergeAll) mergeAll.addEventListener('click', () => handlers.onChildrenMerge(session.id));
    const note = kids.unmerged.length > 0 ? h(doc, 'p', { class: 'rsub-task canopus-unmerged', text: t('route.children_unmerged', { list: kids.unmerged.join(', ') }) }) : false;
    return h(doc, 'section', { class: 'card canopus-panel' },
      h(doc, 'h3', { class: 'card-title', text: t('canopustask.panel_title') }),
      h(doc, 'p', { class: 'rsub-task', text: activeText(canopus) }),
      canopus.candidates > 0 ? h(doc, 'p', { class: 'rsub-task', text: t('canopustask.candidates', { n: canopus.candidates }) }) : false,
      parent,
      epic,
      list ? h(doc, 'h4', { class: 'canopus-kids-title', text: t('canopustask.kids_title', { merged: kids.merged, total: kids.total }) }) : false,
      list,
      note,
      mergeAll,
      hasSubs || list ? false : h(doc, 'p', { class: 'muted', text: t('canopustask.none') }));
  }

  return { el, render, panel };
}
