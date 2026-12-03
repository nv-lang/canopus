// canopus-task-ui.js — задача 192.2/192.5: рисование карточек распознанных задач (над полем ввода), полоса «Распознать задачи» и блок задач в правой панели.
// Список распознанных — ТАБЛИЦА кандидатов: по строке на кандидата (№, название, краткое содержание, затронет: файлы), три переключателя «В работу / Обсудить / Забыть» (по умолчанию «Обсудить»),
// для «В работу» — выпадающий «Способ», внизу одна кнопка «Применить: N в работу · M обсудить · K забыть». Логика — в canopus-task.js; здесь только DOM. Текст попадает в DOM через h() (textContent).

import { t } from './strings.js';
import { h } from './dom.js';
import { daemonAddress, daemonStatus } from './daemon-settings.js';
import {
  EMPTY_CREW, CHOICES, DEFAULT_CHOICE, singleCard, activeText, tableRows, problemRows, rowText, rowActions, problemText, wordHint, recognizeShown, kindText, defaultWay, wayOptions, parseWay,
  applyCounts, applyLabel, applyPlan, DEFAULT_RUN, runOptions, proposesText, wayHint, childrenPicked,
} from './canopus-task.js';

// подписи переключателей: ключи литералами (проверка strings.test.mjs ищет их в исходниках)
const choiceLabel = (c, preparation = false) => (c === 'work' ? (preparation ? 'Подготовить задание' : t('canopustask.choice_work')) : c === 'forget' ? t('canopustask.choice_forget') : t('canopustask.choice_discuss'));
const actionLabel = (a, session) => session.route === 'planning' && ['start', 'extend', 'wait', 'parallel', 'over', 'queue'].includes(a.action) ? 'Сохранить постановку' : a.label;

/**
 * handlers: { onCanopusProp(trace, id, action, opts), onCanopusRecognize(trace), onCanopusApply(trace, items), onSelect(trace), onChildrenMerge(trace) }.
 * deps: { agents() — семьи агентов, из которых можно выбрать для сессии новой задачи }.
 */
export function createCanopusTaskUi(doc, handlers, deps = {}) {
  const agentList = typeof deps.agents === 'function' ? deps.agents : () => [];
  const daemonMachines = deps.daemonMachines || (() => []);
  const daemons = new Map();
  const ways = new Map(); // «сессия:карточка» -> выбранный способ «способ:номер» (переживает перерисовку)
  const agents = new Map(); // «сессия:карточка» -> семья агента для сессии задачи ('' — как у этой)
  const expandedFiles = new Set();
  const choices = new Map(); // «сессия:карточка» -> work | discuss | forget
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

  function childMachine(key, way) {
    const machines = daemonMachines();
    if (parseWay(way).mode !== 'child' || !machines.length) return false;
    const selected = daemons.get(key) || '';
    const picker = h(doc, 'select', { class: 'canopus-daemon', 'aria-label': t('chat.draft_daemon') },
      h(doc, 'option', { value: '', text: t('daemon.inherit') }),
      ...machines.map(machine => h(doc, 'option', { value: machine.id,
        text: [machine.id, daemonAddress(machine), daemonStatus(machine.status)].filter(Boolean).join(' · ') })));
    const warning = h(doc, 'small', { class: 'canopus-field-hint muted', role: 'status', text: t('daemon.offline_warning') });
    function updateWarning() {
      warning.hidden = machines.find(machine => machine.id === picker.value)?.status !== 'offline';
    }
    if (selected && !machines.some(machine => machine.id === selected)) {
      picker.append(h(doc, 'option', { value: selected, disabled: true, text: t('daemon.unavailable', { id: selected }) }));
    }
    picker.value = selected;
    updateWarning();
    picker.addEventListener('change', () => { daemons.set(key, picker.value); updateWarning(); });
    return field(t('chat.draft_daemon'), picker, warning);
  }

  function wayControls(session, canopus, p) {
    if (p.state !== 'open') return false;
    const { key, way, agent } = chosen(session, canopus, p);
    const select = h(doc, 'select', { class: 'canopus-way', 'aria-label': t('canopustask.way_label') },
      ...wayOptions(p, canopus).map((o) => h(doc, 'option', { value: o.value, text: o.label, selected: o.value === way })));
    select.value = way;
    select.addEventListener('change', () => { ways.set(key, select.value); sig = ''; render(current); });
    const families = agentList();
    const family = families.length > 1 ? h(doc, 'select', { class: 'canopus-agent', 'aria-label': t('canopustask.agent_label'), title: t('canopustask.agent_label') },
      h(doc, 'option', { value: '', text: t('canopustask.agent_same'), selected: agent === '' }),
      ...families.map((a) => h(doc, 'option', { value: a, text: a, selected: a === agent }))) : false;
    if (family) {
      family.value = agent;
      family.addEventListener('change', () => { agents.set(key, family.value); });
    }
    const run = runs.get(key) || DEFAULT_RUN;
    const runSelect = h(doc, 'select', { class: 'canopus-run', 'aria-label': t('canopustask.run_label') },
      ...runOptions().map((o) => h(doc, 'option', { value: o.value, text: o.label, selected: o.value === run })));
    runSelect.value = run;
    runSelect.addEventListener('change', () => { runs.set(key, runSelect.value); });
    return h(doc, 'div', { class: 'canopus-way-row' }, select, session.route === 'planning' ? false : runSelect, family, childMachine(key, way));
  }

  function press(session, canopus, p, action) {
    const { way, agent } = chosen(session, canopus, p);
    const { mode, target } = parseWay(way);
    const work = action === 'start' || action === 'extend';
    if (work) {
      const key = `${session.id}:${p.id}`;
      const opts = { mode, target, agent, run: runs.get(key) || DEFAULT_RUN };
      if (mode === 'child') opts.daemonId = daemons.get(key);
      if (mode === 'epic' && p.children.length > 0) opts.children = childrenPicked(p.children.length, kidsOff.get(key) || new Set());
      submit(session, canopus, [p.id], () => handlers.onCanopusProp(session.id, p.id, action, opts));
    } else submit(session, canopus, [p.id], () => handlers.onCanopusProp(session.id, p.id, action));
  }

  function assignment(p) {
    if (!p.model && !p.effort) return false;
    return h(doc, 'span', { class: 'muted', text: [p.agent, p.model, p.effort].filter(Boolean).join(' · ') });
  }

  // Список кандидатов: одна кнопка внизу применяет решения по всем строкам.
  function proposalCard(session, canopus, rows, problems) {
    const choiceOf = (p) => choices.get(`${session.id}:${p.id}`) || DEFAULT_CHOICE;
    const local = new Map(rows.map((p) => [p.id, choiceOf(p)]));
    const body = rows.map((p) => {
      const key = `${session.id}:${p.id}`;
      const radios = CHOICES.map((c) => {
        const input = h(doc, 'input', { type: 'radio', name: `canopus-choice-${key}`, value: c, 'aria-label': choiceLabel(c, session.route === 'planning') });
        input.checked = choiceOf(p) === c;
        input.addEventListener('change', () => { choices.set(key, c); sig = ''; render(current); });
        return h(doc, 'label', { class: 'canopus-choice', 'data-choice': c }, input, h(doc, 'span', { text: choiceLabel(c, session.route === 'planning') }));
      });
      const fileCount = p.touches.length;
      const files = fileCount > 0 ? h(doc, 'details', { class: 'canopus-files', open: expandedFiles.has(key) },
        h(doc, 'summary', { text: t('canopustask.touches_count', { n: fileCount }) }),
        h(doc, 'ul', {}, ...p.touches.map(path => h(doc, 'li', {}, h(doc, 'code', { text: path }))))) : null;
      files?.addEventListener('toggle', () => {
        if (files.open) expandedFiles.add(key); else expandedFiles.delete(key);
      });
      return h(doc, 'li', { class: 'canopus-proposal', 'data-choice': choiceOf(p), 'data-id': String(p.id) },
        h(doc, 'strong', { class: 'canopus-title', text: p.title }),
        p.summary ? h(doc, 'p', { class: 'canopus-summary muted', text: p.summary }) : false,
        assignment(p),
        h(doc, 'div', { class: 'canopus-choices', role: 'group', 'aria-label': p.title }, ...radios),
        choiceOf(p) === 'work' ? wayControls(session, canopus, p) : false,
        files);
    });
    const counts = applyCounts(rows, local);
    const apply = button(session.route === 'planning' ? 'Применить без запуска исполнения' : applyLabel(counts), 'primary canopus-apply', () => {
      const selectedRuns = new Map(rows.map((p) => [p.id, runs.get(`${session.id}:${p.id}`)]));
      const selectedDaemons = new Map(rows.map((p) => [p.id, daemons.get(`${session.id}:${p.id}`)]));
      submit(session, canopus, rows.filter((p) => choiceOf(p) !== 'discuss' || p.choice !== 'discuss').map((p) => p.id), () => handlers.onCanopusApply(session.id, applyPlan(rows, local, ways_for(session), agents_for(session), canopus, selectedRuns, selectedDaemons)));
    });
    const list = rows.length > 0 ? h(doc, 'ol', { class: 'canopus-proposals' }, ...body) : false;
    const problemList = problems.length === 0 ? false : h(doc, 'ul', { class: 'canopus-rows' }, ...problems.map((p) => h(doc, 'li', { class: 'canopus-row', 'data-state': p.state },
      h(doc, 'span', { class: 'canopus-row-text', text: rowText(p, p.number) }),
      h(doc, 'span', { class: 'canopus-row-problem', text: problemText(p, canopus) }),
      h(doc, 'span', { class: 'route-actions' }, ...rowActions(p, '').map((a) => button(actionLabel(a, session), a.primary ? 'primary' : '', () => press(session, canopus, p, a.action)))))));
    return h(doc, 'section', { class: 'route-card canopus-list', 'data-card': 'canopus-list' },
      h(doc, 'strong', { class: 'route-card-title', text: t('canopustask.list_title') }),
      list, problemList,
      rows.length > 0 ? h(doc, 'div', { class: 'canopus-apply-row' }, apply) : false);
  }

  // выбранные способы и семьи, переведённые из «сессия:карточка» в «карточка» для applyPlan
  function ways_for(session) {
    const out = new Map();
    for (const [k, v] of ways) if (k.startsWith(`${session.id}:`)) out.set(Number.parseInt(k.slice(session.id.length + 1), 10), v);
    return out;
  }
  function agents_for(session) {
    const out = new Map();
    for (const [k, v] of agents) if (k.startsWith(`${session.id}:`)) out.set(Number.parseInt(k.slice(session.id.length + 1), 10), v);
    return out;
  }

  // Поле с подписью и пояснением мелким серым под ним (пояснение меняется вместе с выбранным пунктом)
  function field(label, control, hint) {
    return h(doc, 'div', { class: 'canopus-field' }, h(doc, 'label', { class: 'canopus-field-label' }, h(doc, 'span', { class: 'canopus-field-name', text: label }), control), hint);
  }

  // Одиночная карточка: что предложил агент, три выбора с подписями (как оформить, кто делает, режим выполнения), части эпика, кнопки «В работу» и «Только обсуждение»
  function singleCardEl(session, canopus, p) {
    const problem = problemText(p, canopus);
    const { key, way, agent } = chosen(session, canopus, p);
    const open = p.state === 'open';
    let controls = false;
    if (open) {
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
        childMachine(key, way),
        field(t('canopustask.run_label'), runSelect, runHint),
        kids);
    }
    const startTip = wordHint(p, canopus);
    return h(doc, 'section', { class: 'route-card canopus-single', 'data-card': 'canopus-single', 'data-state': p.state },
      h(doc, 'strong', { class: 'route-card-title', text: t('canopustask.single_title', { title: p.title }) }),
      h(doc, 'span', { class: 'canopus-proposes', text: proposesText(p) }),
      p.summary ? h(doc, 'span', { class: 'route-card-text muted', text: p.summary }) : false,
      assignment(p),
      controls,
      problem ? h(doc, 'span', { class: 'canopus-row-problem', text: problem }) : false,
      h(doc, 'div', { class: 'route-actions' },
        ...rowActions(p, chosen(session, canopus, p).way).filter((a) => a.action !== 'discuss').map((a) => {
          const b = button(a.action === 'forget' ? t('canopustask.act_not_task') : actionLabel(a, session), a.primary ? 'primary' : '', () => press(session, canopus, p, a.action === 'forget' ? 'dismiss' : a.action));
          if (a.action === 'forget') b.setAttribute('title', t('canopustask.act_not_task_title'));
          else if (a.primary) b.setAttribute('title', startTip);
          return b;
        })),
      p.state === 'open' ? false : h(doc, 'small', { class: 'route-merge-note', text: startTip }));
  }

  /** Перерисовать по сессии (вызывается из render() view.js). */
  let current = null;
  function render(session) {
    current = session;
    const canopus = (session && session.routeState && session.routeState.canopus) || EMPTY_CREW;
    const rows = tableRows(canopus);
    const problems = problemRows(canopus);
    const single = singleCard(canopus);
    const show = recognizeShown(session);
    let operation = pending.get(session?.id);
    if (operation && (operation.ids.length ? operation.ids.every((id, i) => proposalState(canopus, id) !== operation.before[i]) : session.routeStep !== operation.routeStep)) {
      clearTimeout(operation.timer);
      pending.delete(session.id);
      operation = undefined;
    }
    const next = JSON.stringify([operation?.waiting, session && session.id, session && session.route, show, canopus, [...ways], [...agents], [...choices], [...runs], [...kidsOff].map(([k, v]) => [k, [...v]]), agentList(), show ? daemonMachines().map(({ id, host, port, status }) => [id, host, port, status]) : []]);
    if (next === sig) return;
    sig = next;
    if (!show) { el.hidden = true; el.replaceChildren(); return }
    const progress = operation && h(doc, 'div', { class: 'canopus-pending muted', role: 'status' },
      operation.waiting ? h(doc, 'span', { class: 'spinner', 'aria-hidden': 'true' }) : false,
      h(doc, 'span', { text: t(operation.waiting ? 'canopustask.applying' : 'canopustask.applying_unconfirmed') }));
    el.replaceChildren(...[rows.length + problems.length > 0 ? proposalCard(session, canopus, rows, problems) : false,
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
      button(t('canopustask.recognize'), '', () => handlers.onCanopusRecognize(session.id)),
      canopus.candidates > 0 ? h(doc, 'p', { class: 'rsub-task', text: t('canopustask.candidates', { n: canopus.candidates }) }) : false,
      button(t('canopustask.recognize'), '', () => handlers.onCanopusRecognize(session.id)),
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
