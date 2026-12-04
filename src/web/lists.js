// lists.js — чистые функции вокруг модели вида: список потоков, лента разговора, подписи и числа.
// Ни DOM, ни часов (время приходит аргументом). state.js переэкспортирует всё отсюда, поэтому
// тесты и страница берут их из одного места; view.js только рисует результат.

// ---- список потоков: фильтр, закрепление, группы ------------------------------------------

const createdAt = (thread) => thread.createdAt ?? 0;
const byCreation = (a, b) => (createdAt(b) - createdAt(a)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const hasRank = (s) => Number.isFinite(s.rank);

/**
 * Порядок потоков внутри проекта (задача 192): место, которое владелец задал перетаскиванием (rank, меньше — выше), сильнее
 * сортировки по времени создания; потоки без места стоят над всеми, новые выше.
 */
import { t } from './strings.js';
import { needsOwnerReason, attention } from './attention.js';

export const byOrder = (a, b) => {
  if (hasRank(a) && hasRank(b)) return (a.rank - b.rank) || byCreation(a, b);
  if (hasRank(a) !== hasRank(b)) return hasRank(a) ? 1 : -1;
  return byCreation(a, b);
};

/**
 * Список id после перетаскивания: id переезжает перед targetId (after=false) или после него (after=true).
 * Неизвестный id или цель, совпадающая с переносимым, — список не меняется (копия).
 */
export function moveInOrder(ids, id, targetId, after) {
  const list = [...ids];
  if (id === targetId || !list.includes(id) || !list.includes(targetId)) return list;
  const rest = list.filter((x) => x !== id);
  const at = rest.indexOf(targetId);
  rest.splice(after ? at + 1 : at, 0, id);
  return rest;
}

/** Сессии, чьё название содержит запрос (без учёта регистра); пустой запрос — все. */
export function filterThreads(threads, query) {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return [...threads];
  return threads.filter((s) => String(s.name).toLowerCase().includes(q));
}

/** Все потомки сессии (дети, дети детей): им обязан сказать удаляющий родителя. Порядок — от ближних к дальним. */
export function descendantsOf(threads, id, { includeLifecycle = false } = {}) {
  const out = [];
  const seen = new Set([id]);
  let front = [id];
  while (front.length > 0) {
    const next = [];
    for (const s of threads) {
      if (!seen.has(s.id) && (front.includes(s.parent) || (includeLifecycle && front.includes(s.lifecycleOwner)))) {
        seen.add(s.id);
        out.push(s);
        next.push(s.id);
      }
    }
    front = next;
  }
  return out;
}

/** Множество закреплённых id: ручное решение (overrides[id]) важнее данных потока. */
export function effectivePins(threads, overrides = {}) {
  const out = new Set();
  for (const s of threads) {
    const manual = overrides[s.id];
    if (typeof manual === 'boolean' ? manual : s.pinned === true) out.add(s.id);
  }
  return out;
}

/** Статус списка: причина из холодного индекса важнее отсутствующего локального хода. */
export function threadGlyph(thread, ctx = {}) {
  const reason = thread.waitingReason || '';
  const a = attention(thread, ctx).state;
  if (a === 'error' || /сбой транспорта|провайдер отклонил/u.test(reason)) return 'error';
  if (thread.pendingQuestion || reason === 'ждёт ответа владельца') return 'question';
  if (thread.state === 'permission' || reason === 'ждёт разрешения') return 'permission';
  if (a === 'waiting') return 'question';
  if (a === 'question-timeout' || a === 'silent' || reason.startsWith('провайдер молчит')) return 'silent';
  if (a === 'running' || reason === 'занята другим ходом') return 'running';
  return 'done';
}

const glyphPriority = { done: 0, running: 1, silent: 2, permission: 3, question: 4, error: 5 };

/** Свёрнутая ветка сохраняет самый требующий внимания статус всех скрытых потомков. */
export function branchGlyph(thread, descendants = [], ctx = {}) {
  return [thread, ...descendants].map(s => threadGlyph(s, ctx))
    .reduce((worst, status) => glyphPriority[status] > glyphPriority[worst] ? status : worst, 'done');
}

/**
 * Дерево сессий группы: потомки под родителем, сирота и участник цикла — на верхнем уровне. У строки `kids` — сколько у неё прямых дочерних;
 * родитель из `collapsed` (множество id) свёрнут: его потомков в списке нет (`collapsed: true` у строки).
 */
export function buildTree(list, collapsed = new Set(), compare = byOrder) {
  const present = new Set(list.map((s) => s.id));
  const kids = new Map();
  const roots = [];
  for (const s of [...list].sort(compare)) {
    if (s.parent && s.parent !== s.id && present.has(s.parent)) {
      if (!kids.has(s.parent)) kids.set(s.parent, []);
      kids.get(s.parent).push(s);
    } else {
      roots.push(s);
    }
  }
  const rows = [];
  const seen = new Set();
  // потомки свёрнутого родителя в списке не показываются и не всплывают на верхнем уровне
  const hide = (id) => {
    for (const k of kids.get(id) ?? []) {
      if (seen.has(k.id)) continue;
      seen.add(k.id);
      hide(k.id);
    }
  };
  const walk = (s, depth) => {
    if (seen.has(s.id)) return;
    seen.add(s.id);
    const mine = kids.get(s.id) ?? [];
    const folded = mine.length > 0 && collapsed.has(s.id);
    rows.push({ session: s, depth, kids: mine.length, collapsed: folded,
      ...(folded ? { hidden: descendantsOf(list, s.id) } : {}) });
    if (!folded) for (const k of mine) walk(k, depth + 1);
    else hide(s.id);
  };
  for (const r of roots) walk(r, 0);
  for (const s of [...list].sort(compare)) walk(s, 0); // цикл родителей: ничего не теряем
  return rows;
}

/**
 * Группы для левой колонки: { pinned: [{session, depth:0}], projects: [{project, id, rows}] }.
 * Закреплённые вынесены, остальные собраны по проекту (свежие проекты выше).
 * Сессия с projectId — в группе этого проекта; если список проектов известен (projects — массив {id, name}), а такого
 * проекта в нём нет (удалён), сессия уходит в «Без проекта». Сессия только с именем project — в группе по имени (id пуст).
 * includeEmpty добавляет известные проекты без сессий (в конец, по имени): у них тоже есть кнопка «+».
 */
export function groupThreads(threads, { pinned = new Set(), projects = null, includeEmpty = false, collapsed = new Set(), placement = new Map() } = {}) {
  const pinnedList = [];
  const known = projects ? new Map(projects.map((p) => [p.id, p])) : null;
  const byKey = new Map();
  const slot = (key, project, id) => {
    if (!byKey.has(key)) byKey.set(key, { project, id, list: [] });
    return byKey.get(key);
  };
  for (const s of threads) {
    const home = placement.get(s.id) || s;
    if (pinned.has(s.id) || pinned.has(home.id)) { pinnedList.push(s); continue; }
    if (home.projectId && (!known || known.has(home.projectId))) {
      const real = known ? known.get(home.projectId) : undefined;
      slot(`id:${home.projectId}`, real ? real.name : (home.project || home.projectId), home.projectId).list.push(s);
    } else if (home.project && !home.projectId) {
      slot(`name:${home.project}`, home.project, '').list.push(s);
    } else {
      slot('', '', '').list.push(s);
    }
  }
  if (includeEmpty) slot('', '', ''); // «Без проекта» есть всегда: с «+» справа, даже пока в ней пусто
  if (includeEmpty && known) for (const p of known.values()) slot(`id:${p.id}`, p.name, p.id);
  // порядок проектов — тот, что владелец задал перетаскиванием и сервер хранит (порядок списка projects); остальные группы после них, свежие выше
  const place = new Map((projects ?? []).map((p, i) => [p.id, i]));
  const placed = (g) => (g.id !== '' && place.has(g.id) ? place.get(g.id) : Infinity);
  const groups = [...byKey.values()]
    .map((g) => ({ ...g, latest: g.list.length > 0 ? Math.max(...g.list.map(createdAt)) : -1 }))
    .sort((x, y) => {
      if (placed(x) !== placed(y)) return placed(x) < placed(y) ? -1 : 1;
      return (y.latest - x.latest) || (x.project < y.project ? -1 : (x.project > y.project ? 1 : 0));
    })
    .map(({ project, id, list }) => ({ project, id, rows: buildTree(list, collapsed) }));
  return {
    pinned: buildTree(pinnedList, collapsed),
    projects: groups,
  };
}

// ---- лента разговора -----------------------------------------------------------------------

/** Итог группы рабочих строк: сколько действий, сколько с ошибкой, сколько идёт. */
export function workSummary(rows) {
  let failed = 0;
  let running = 0;
  for (const r of rows) {
    if (r.type === 'tool') {
      if (r.status === 'failed') failed += 1;
      if (r.status === 'pending' || r.status === 'in_progress') running += 1;
    } else if (r.type === 'task') {
      if (r.status === 'failed') failed += 1;
      if (r.status === 'running') running += 1;
    }
  }
  return { count: rows.length, failed, running };
}

export function diffTotals(diffs) {
  return diffs.reduce((acc, d) => ({ files: acc.files + 1, added: acc.added + d.added, removed: acc.removed + d.removed }),
    { files: 0, added: 0, removed: 0 });
}

export function taskSummary(tasks) {
  const running = tasks.filter((x) => x.status === 'running').length;
  return { running, finished: tasks.length - running, total: tasks.length };
}

export const isAskTool = title => /^(?:ask[ _-]?user(?:[ _-]?question)?|askuserquestion)$/iu.test(title?.trim() || '');

export function displayQuestions(thread, form) {
  if (thread.agent !== 'qoder' || !form.questions.some(q => /^answer questions[?]?$/iu.test(q.question.trim()))) return form.questions;
  const calls = thread.tools.filter(tool => tool.turn === form.turn
    && (form.toolCall ? tool.id === form.toolCall : isAskTool(tool.title)));
  let source = [];
  if (calls.length === 1) {
    try {
      const payload = JSON.parse(calls[0].detail);
      if (Array.isArray(payload?.questions)) source = payload.questions;
    } catch { /* The provider did not supply structured question text. */ }
  }
  // задача 294: запись, у которой после подмены нет ни текста вопроса, ни вариантов, отбраковывается —
  // пустой карточкой она не показывается. sourceIndex хранит исходный номер: ответ серверу (ask.nv
  // question_response) ищет ответы по индексам исходной формы.
  const mapped = form.questions.map((q, i) => {
    if (!/^answer questions[?]?$/iu.test(q.question.trim())) return { ...q, sourceIndex: i };
    const original = source.length === form.questions.length ? source[i]?.question : '';
    const header = typeof original === 'string' && original.trim() ? original.trim() : q.header.trim();
    return { ...q, question: header && !/^answer questions[?]?$/iu.test(header) ? header : '', sourceIndex: i };
  });
  const kept = mapped.filter(q => q.question.trim() || q.options.length > 0);
  return kept.length > 0 ? kept : form.questions; // пусто всё — оставляем как было: пропуск остаётся доступен
}

export const expiredReplyPrefix = q => t('ask.reply_draft', { question: q.question ? ` «${q.question}»` : '' });

function replayedReply(questions, text) {
  const prefixes = questions.map(expiredReplyPrefix);
  let rest = text;
  const selected = [];
  for (const [i, prefix] of prefixes.entries()) {
    if (!rest.startsWith(prefix)) return null;
    rest = rest.slice(prefix.length);
    const end = i === prefixes.length - 1 ? rest.length : rest.indexOf('\n' + prefixes[i + 1]);
    if (end < 0 || !rest.slice(0, end).trim()) return null;
    selected.push(rest.slice(0, end).trim());
    rest = rest.slice(end + 1);
  }
  return selected;
}

function workRows(thread) {
  const rows = [];
  const questionTurns = new Set(thread.messages.flatMap(m => m.expiredQuestion || m.role === 'answer' ? [m.turn] : []));
  if (thread.pendingQuestion) questionTurns.add(thread.pendingQuestion.turn);
  for (const x of thread.tools) {
    if (questionTurns.has(x.turn) && isAskTool(x.title)) continue;
    rows.push({ ...x, type: 'tool', key: `t:${x.id}` });
  }
  for (const x of thread.tasks) rows.push({ ...x, type: 'task', key: `b:${x.id}` });
  return rows;
}

const HUB_TOOLS = new Set([
  'list_sessions', 'role', 'send_message', 'next_message', 'inbox', 'wait_event', 'spawn',
  'task', 'task_list', 'timer', 'watch', 'doctor', 'step_note', 'branch_note', 'help',
  'progress_line', 'log_line', 'usage_line',
]);
const HUB_LEGACY_NAMES = new Map([
  ['list_sessions', 'canopus_list'], ['send_message', 'canopus_send'],
  ['next_message', 'canopus_next'], ['wait_event', 'canopus_wait'],
]);

function canopusCallNote(chunk) {
  const match = /^▸ (\w+) (\{[^\n]*)(?:\s+— отказ)?$/u.exec(chunk.text);
  if (!match || !(HUB_TOOLS.has(match[1]) || match[1].startsWith('canopus_'))) return null;
  if (!/(?:\}|\(обрезано, всего \d+ байт\))(?:\s+— отказ)?$/u.test(chunk.text)) return null;
  const failed = chunk.text.endsWith(' — отказ');
  return { name: match[1], args: failed ? match[2].slice(0, -8).trimEnd() : match[2], failed };
}

// Parse only the hub's complete service prefix. Quoted owner text stays intact.
export function agentMail(text) {
  const mail = /^\[canopus\] Письмо от ([^\r\n]+?): ([\s\S]*)$/u.exec(text || '');
  if (!mail) return null;
  const qid = / \[вопрос (q\d+)\]/u.exec(mail[1])?.[1] || '';
  const replyTo = / \[ответ на (q\d+)\]/u.exec(mail[1])?.[1] || '';
  const sender = mail[1].replace(/(?: \[(?:вопрос|ответ на) q\d+\])+$/u, '');
  const identified = /^(.+) \(([a-zA-Z0-9_-]+)\)$/u.exec(sender);
  const truncated = /(?:^|\n)\s*…\s*\(обрезано, всего (\d+) байт\)\s*$/u;
  return { sender: identified?.[1] || sender, senderId: identified?.[2] || '', qid, replyTo,
    text: mail[2].replace(truncated, '').trimEnd(), fullBytes: Number(truncated.exec(mail[2])?.[1]) || 0 };
}

/**
 * Лента разговора в порядке шагов: сообщения владельца, куски текста агента, рабочие строки (инструменты,
 * фоновые задачи) сгруппированы подряд, карточка правок хода, заметки об исходе,
 * действия под ответом и строка идущей работы. Ничего не знает о DOM; ключи устойчивы для повторного рисования.
 */
export function timeline(thread) {
  const items = [];
  const rows = workRows(thread);
  const agentTurns = new Set(thread.messages.filter((m) => m.role === 'agent').map((m) => m.turn));
  const lastAgentTurn = [...thread.messages].reverse().find((m) => m.role === 'agent')?.turn;
  const emitted = new Set();
  const lastQuestion = [...thread.messages].reverse().find(m => m.expiredQuestion || m.role === 'answer');

  let expired = null;
  for (const m of thread.messages) {
    if (m.role === 'user') {
      // ct_pump uses these labels to wake the agent. Keep the underlying turn
      // (including its reply), but do not render the hub's launch as owner speech.
      // Match only the complete labels, including those restored from history.
      if (!(m.images?.length) && /^Решение по задаче(?: \(подзадача [1-9]\d*\))?$/u.test(m.text)) continue;
      let reply = null;
      let answeredQuestion;
      if (expired && !expired.selected) {
        expired.selected = replayedReply(expired.questions, m.text);
        if (expired.selected) {
          reply = expired.selected;
          answeredQuestion = expired.questions;
          const prior = items.indexOf(expired);
          if (prior >= 0) items.splice(prior, 1);
        }
      }
      const mail = agentMail(m.text);
      if (mail) {
        // turn_request is transient; archived journals still use the display line.
        // Request turn ordinals are independent of journal turn IDs. Accept only
        // an unambiguous identity with the same sender, body and question tag.
        const candidates = (thread.requests || []).flatMap(r => r.parts || [])
          .filter(p => p.kind === 'owner_message' || p.kind === 'hub_note')
          .map(p => agentMail(/(?:^|\n\n)(\[canopus\] Письмо от [\s\S]*)$/u.exec(p.text)?.[1]))
          .filter(p => p && p.sender === mail.sender && (!mail.qid || mail.qid === p.qid)
            && (p.text === mail.text || p.text.startsWith(`${mail.text}\n(Это вопрос:`)));
        const identities = new Set(candidates.map(p => `${p.senderId}:${p.qid}:${p.replyTo}`));
        const full = identities.size === 1 ? candidates[0] : null;
        items.push({ type: 'agent-mail', key: m.key, ...mail,
          senderId: mail.senderId || full?.senderId || '', qid: mail.qid || full?.qid || '', replyTo: mail.replyTo || full?.replyTo || '',
          urgent: m.urgent === true, turn: m.turn, at: m.at ?? 0 });
        continue;
      }
      items.push({ type: 'user', key: m.key, text: reply ? t('ask.reply_in_feed', { answer: reply.join(' · ') }) : m.text, ...(answeredQuestion ? { answeredQuestion, choices: reply } : {}), turn: m.turn, images: m.images ?? [], at: m.at ?? 0, forkSequence: m.forkSequence });
    } else if (m.role === 'service_note') {
      items.push({ type: 'text', key: m.key, text: m.text, streaming: false });
    } else if (m.role === 'skipped') {
      items.push({ type: 'skipped', key: m.key, agent: m.agent, count: m.count });
    } else if (m.role === 'session_error') {
      items.push({ type: 'note', key: m.key, tone: 'error', reason: m.reason, turn: m.turn,
        userText: thread.messages.find(u => u.role === 'user' && u.turn === m.turn)?.text ?? '' });
    } else if (m.role === 'dropped') {
      items.push({ type: 'dropped', key: m.key, setting: m.setting, value: m.value, used: m.used });
    } else if (m.role === 'switch') {
      if (m.model || m.cut) items.push({ type: 'switch', key: m.key, to: m.to, cut: m.cut, model: m.model, effort: m.effort });
    } else if (m.role === 'answer') {
      items.push({ type: 'answer', key: m.key, skipped: m.skipped, lines: m.lines, questions: m.questions });
    } else if (m.role === 'auto_extend') {
      const x = (thread.routeState?.canopus?.extensions ?? []).find((e) => e.id === m.id);
      if (x) items.push({ type: 'autoext', key: m.key, id: x.id, task: x.task, title: x.title, text: x.text, undone: x.undone });
    } else if (m.role === 'route_note') {
      items.push({ type: 'routenote', key: m.key, n: m.n, action: m.action });
    } else if (m.role === 'agent') {
      const own = rows.filter((r) => r.turn === m.turn);
      const notes = new Set();
      for (const chunk of m.chunks) {
        const note = canopusCallNote(chunk);
        if (!note) continue;
        notes.add(chunk.step);
        const legacyName = HUB_LEGACY_NAMES.get(note.name) ?? `canopus_${note.name}`;
        const existing = own.find(r => {
          if (r.type !== 'tool' || r.toolInput) return false;
          const called = r.title.replace(/^mcp(?:\.canopus\.|__canopus__)/u, '');
          return called === note.name || called === legacyName;
        });
        if (existing) {
          existing.title = note.name;
          existing.toolInput = note.args;
        }
        else own.push({ type: 'tool', kind: 'other', key: 'ctl:' + m.turn + ':' + chunk.step,
          turn: m.turn, step: chunk.step, title: note.name, status: note.failed ? 'failed' : 'completed',
          detail: '', toolInput: note.args });
      }
      own.forEach((r) => emitted.add(r.key));
      const stream = [
        ...m.chunks.filter(c => !notes.has(c.step)).map((c) => ({ chunk: c, step: c.step, order: 0 })),
        ...own.map((r) => ({ row: m.status !== 'streaming' && r.type === 'tool' && ['pending', 'in_progress'].includes(r.status)
          ? { ...r, status: 'unreported' } : r, step: r.step, order: 1 })),
      ].sort((a, b) => (a.step - b.step) || (a.order - b.order));

      const content = [];
      let text = '';
      let group = [];
      let segment = 0;
      const flushText = () => {
        text = text.replace(/(▸ агент не нашёл новых задач)\s*Готово:\s*0 работ\.?\s*$/u, "$1");
        if (text.trim().length > 0) content.push({ type: 'text', key: `${m.key}:s${segment}`, text, streaming: false, turn: m.turn });
        if (text.length > 0) segment += 1;
        text = '';
      };
      const flushGroup = () => {
        if (group.length > 0) {
          const preceding = content.at(-1);
          const purpose = group.length >= 4 && preceding?.type === 'text' && preceding.text.trim().length <= 180
            ? preceding.text.trim().replace(/\s+/g, ' ') : '';
          content.push({ type: 'work', key: `w:${m.turn}:${group[0].key}`, turn: m.turn, rows: group, purpose });
        }
        group = [];
      };
      for (const part of stream) {
        if (part.chunk) {
          if (group.length > 0 && !part.chunk.text.trim()) continue;
          flushGroup();
          text += part.chunk.text;
        } else {
          flushText();
          group.push(part.row);
        }
      }
      flushText();
      flushGroup();
      const last = content[content.length - 1];
      if (m.status === 'streaming' && last?.type === 'text') last.streaming = true;
      if (m.status === 'streaming' && last?.type === 'work' && m.turn === lastAgentTurn) last.active = true;
      if (m.status === 'done' && m.text.trim().length > 0) {
        items.push({ type: 'author', key: `author:${m.turn}`, actual: m.actual || null, turn: m.turn });
      }
      items.push(...content);

      // расход токенов хода (задача 192): строка под ответом агента, только если агент его сообщил
      const used = usageSummary(m.usage);
      if (used && m.status !== 'streaming') items.push({ type: 'usage', key: `tok:${m.turn}`, turn: m.turn, ...used, context: m.turn === lastAgentTurn && thread.usage ? { used: thread.usage.used, size: thread.usage.size } : null });

      const diffs = thread.diffs.filter((d) => d.turn === m.turn);
      if (diffs.length > 0) items.push({ type: 'diffs', key: `d:${m.turn}`, turn: m.turn, rows: diffs, totals: diffTotals(diffs) });

      if (m.status === 'refused' && m.expiredQuestion) {
        expired = { type: 'question-timeout', key: `n:${m.turn}`, turn: m.turn, questions: displayQuestions(thread, m.expiredQuestion), canReply: m === lastQuestion && !thread.pendingQuestion };
        items.push(expired);
      } else if (m.status === 'refused' || m.status === 'error' || m.status === 'cancelled') {
        items.push({ type: 'note', key: `n:${m.turn}`, tone: m.status, reason: m.reason, turn: m.turn, partialAnswer: m.text.trim().length > 0,
          userText: thread.messages.find(u => u.role === 'user' && u.turn === m.turn)?.text ?? '' });
      } else if (m.status === 'done' && m.text.trim().length > 0) {
        const text = m.chunks.filter(c => !notes.has(c.step)).map(c => c.text).join('');
        if (text.trim()) items.push({ type: 'actions', key: `x:${m.turn}`, text, at: m.doneAt, turn: m.turn, forkSequence: m.forkSequence });
      }
    }
  }

  const orphans = rows.filter((r) => !emitted.has(r.key) && !agentTurns.has(r.turn)).sort((a, b) => a.step - b.step);
  if (orphans.length > 0) items.push({ type: 'work', key: `w:orphans:${orphans[0].key}`, rows: orphans, active: thread.state === 'answering' || thread.state === 'permission' });

  if (thread.state === 'answering' && !thread.pendingQuestion && !thread.pending) items.push({ type: 'running', key: 'running', since: thread.turnStartedAt > 0 ? thread.turnStartedAt + (thread.turnPausedMs || 0) : 0, last: Math.max(thread.updatedAt || 0, thread.turnStartedAt || 0) });
  // задача 192.14: ход закончен, а агент ждёт ответа обычным текстом или пунктом чек-листа: полоса под его последним сообщением, пока владелец не ответит
  else if (needsOwnerReason(thread) === 'checklist') items.push({ type: 'needs', key: 'needs' });
  return items;
}

// ---- безопасный разбор абзацев и кода в строке -------------------------------------------------

/** Поддерживаемые элементы Markdown в строке. HTML остаётся текстом. */
export function inlineSpans(text) {
  const spans = [];
  const s = String(text);
  const tokens = /`([^\x60\n]+)`|\*\*([^\n]+?)\*\*|__([^\n]+?)__|\[([^\]\n]+)\]\((<\/?[A-Za-z]:[\\/][^<>\r\n]+>|(?:[^()\s]|\([^()\s]*\))+)\)/gu;
  const pushText = (value) => {
    if (!value) return;
    const last = spans.at(-1);
    if (last && !last.code && !last.strong && !last.href) last.text += value;
    else spans.push({ text: value, code: false });
  };
  let pos = 0;
  for (const match of s.matchAll(tokens)) {
    const [raw, code, stars, underscores, label, destination] = match;
    pushText(s.slice(pos, match.index));
    if (code !== undefined) spans.push({ text: code, code: true });
    else if (stars !== undefined || underscores !== undefined) spans.push({ text: stars ?? underscores, strong: true });
    else if (/^<?\/?[A-Za-z]:[\\/]/u.test(destination)) {
      const path = destination.replace(/^<?\/?|>$/gu, '');
      pushText(label === path ? path : `${label} (${path})`);
    }
    else {
      try {
        const url = new URL(destination);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) pushText(raw);
        else spans.push({ text: label, href: url.href });
      } catch {
        pushText(raw);
      }
    }
    pos = match.index + raw.length;
  }
  pushText(s.slice(pos));
  return spans;
}

function tableCells(line) {
  if (!line?.includes('|')) return null;
  const cells = [];
  let start = 0;
  const cellText = (end) => line.slice(start, end).trim().replace(/\\[\\|]/gu, pair => pair[1] === '|' ? '|' : pair);
  for (const token of line.matchAll(/\\[\\|]|\|/gu)) {
    if (token[0] !== '|') continue;
    cells.push(cellText(token.index));
    start = token.index + 1;
  }
  if (cells.length === 0) return null;
  cells.push(cellText(line.length));
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.length ? cells : null;
}

/** Блоки Markdown. Содержимое остаётся текстом для безопасного построения DOM. */
export function paragraphs(text) {
  const blocks = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    blocks.push(cur.type === 'p' ? { type: 'p', text: cur.lines.join('\n') } : { type: cur.type, items: cur.lines });
    cur = null;
  };
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') { flush(); continue; }
    const headers = tableCells(line);
    const divider = headers && tableCells(lines[i + 1]);
    if (divider && divider.length === headers.length && divider.every(cell => /^:?-+:?$/u.test(cell))) {
      flush();
      const align = divider.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'end') : 'start');
      const rows = [];
      i += 1;
      for (let row = tableCells(lines[i + 1]); row; row = tableCells(lines[i + 1])) {
        rows.push(headers.map((_, col) => row[col] ?? ''));
        i += 1;
      }
      blocks.push({ type: 'table', headers, align, rows });
      continue;
    }
    if (/^▸ (?:list_sessions|canopus_list)\s+\{\s*\}\s*$/u.test(line)) {
      flush();
      blocks.push({ type: 'canopus-list' });
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].replace(/\s+#+$/u, '') });
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    let type = 'p';
    if (bullet) type = 'ul';
    else if (numbered) type = 'ol';
    if (!cur || cur.type !== type) { flush(); cur = { type, lines: [] }; }
    cur.lines.push(bullet ? bullet[1] : numbered ? numbered[1] : line);
  }
  flush();
  return blocks;
}

const JS_KEYWORDS = 'async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield';
const CODE_LANGUAGES = [
  [/^(js|javascript|jsx)$/i, 'slash', JS_KEYWORDS],
  [/^(ts|typescript|tsx)$/i, 'slash', JS_KEYWORDS + ' abstract as declare enum implements infer interface keyof namespace never private protected public readonly satisfies type unknown'],
  [/^(nv|nova)$/i, 'slash', 'assert break case const consume continue do else enum export false fn for if import in match module mut None return ro Some struct true type while with'],
  [/^(py|python)$/i, 'hash', 'and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return True try while with yield'],
  [/^(bash|sh|zsh|shell)$/i, 'hash', 'case do done elif else esac exit export fi for function if in local read return select set then until while'],
  [/^(powershell|pwsh|ps1)$/i, 'hash', 'begin break catch class continue do else elseif end enum exit filter finally for foreach function if in param process return switch throw trap try until using while', true],
  [/^json$/i, 'json', 'false null true'],
].map(([aliases, style, words, ignoreCase]) => ({ aliases, style, words: new Set(words.split(' ')), ignoreCase }));

const CODE_TOKENS = {
  slash: /(?<comment>[/][/][^\n]*|[/][*][\s\S]*?(?:[*][/]|$))|(?<string>"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60)|(?<word>[$\w]+)/gu,
  hash: /(?<comment>#[^\n]*)|(?<string>"{3}[\s\S]*?"{3}|[']{3}[\s\S]*?[']{3}|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')|(?<word>[$\w]+)/gu,
  json: /(?<string>"(?:\\[\s\S]|[^"\\\n])*")|(?<word>[$\w]+)/gu,
};

/** Лёгкая подсветка для явно указанного языка. Все части остаются текстом. */
export function codeSpans(text, lang) {
  const language = CODE_LANGUAGES.find(entry => entry.aliases.test(lang));
  if (!language) return [{ text }];
  const parts = [];
  let start = 0;
  for (const token of text.matchAll(CODE_TOKENS[language.style])) {
    const { comment, string, word } = token.groups;
    const key = language.ignoreCase ? word?.toLowerCase() : word;
    const kind = comment !== undefined ? 'comment' : string !== undefined ? 'string'
      : language.words.has(key) ? 'keyword' : '';
    if (!kind) continue;
    if (token.index > start) parts.push({ text: text.slice(start, token.index) });
    parts.push({ text: token[0], kind });
    start = token.index + token[0].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start) });
  return parts;
}

// ---- числа и подписи -------------------------------------------------------------------------------

/** Доля занятого окна контекста, целые проценты 0..100. */
export function usagePercent(usage) {
  if (!usage || !(usage.size > 0)) return 0;
  return Math.min(100, Math.max(0, Math.round((usage.used / usage.size) * 100)));
}

/** Красная полоска — от 90 %. */
export function usageLevel(percent) {
  return percent >= 90 ? 'high' : 'normal';
}

/** Число токенов для подписи: { value, unit } с unit '' | 'k' | 'm'. */
export function tokenParts(n) {
  if (n < 1000) return { value: n, unit: '' };
  if (n < 1_000_000) return { value: Math.round(n / 1000), unit: 'k' };
  return { value: Math.round(n / 100_000) / 10, unit: 'm' };
}

/** Длительность двумя старшими единицами: [[1,'m'],[36,'s']]; единицы — 'd','h','m','s'. */
export function durationLabel(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const parts = [
    ['d', Math.floor(total / 86400)],
    ['h', Math.floor(total / 3600) % 24],
    ['m', Math.floor(total / 60) % 60],
    ['s', total % 60],
  ];
  const first = parts.findIndex(([, v]) => v > 0);
  if (first < 0) return [[0, 's']];
  const out = [[parts[first][1], parts[first][0]]];
  const next = parts[first + 1];
  if (next && next[1] > 0) out.push([next[1], next[0]]);
  return out;
}

/** «Сколько назад»: { unit: 'now' | 'min' | 'hour' | 'day', n }. */
export function agoParts(ms, now) {
  const diff = now - ms;
  if (diff < 60_000) return { unit: 'now', n: 0 };
  if (diff < 3_600_000) return { unit: 'min', n: Math.floor(diff / 60_000) };
  if (diff < 86_400_000) return { unit: 'hour', n: Math.floor(diff / 3_600_000) };
  return { unit: 'day', n: Math.floor(diff / 86_400_000) };
}

/** Путь файла -> имя и путь-пояснение. */
export function fileParts(path) {
  const p = String(path).split('\\').join('/');
  const i = p.lastIndexOf('/');
  return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i), name: p.slice(i + 1) };
}

export function normalizeTheme(v) {
  return v === 'light' || v === 'dark' ? v : 'dark';
}

export function nextTheme(current) {
  return normalizeTheme(current) === 'light' ? 'dark' : 'light';
}

// ---- выбор модели: поиск и группы по провайдеру (задача 192) -------------------------------

/** Провайдер модели — часть id до первой «/» ('' — у id без неё). */
export function providerOf(id) {
  const at = String(id).indexOf('/');
  return at > 0 ? String(id).slice(0, at) : '';
}

/** Модели, чьи id или название содержат запрос (без учёта регистра, пробелы по краям не считаются); пустой запрос — все. */
export function filterModels(models, query) {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return [...models];
  return models.filter((m) => `${m.id}\n${m.name}`.toLowerCase().includes(q));
}

/** Модели по провайдерам в порядке первого появления: [{ provider, models }]. */
export function groupModels(models) {
  const groups = [];
  for (const m of models) {
    const provider = providerOf(m.id);
    let g = groups.find((x) => x.provider === provider);
    if (!g) { g = { provider, models: [] }; groups.push(g); }
    g.models.push(m);
  }
  return groups;
}

/** Общее первое слово имён значений («Thinking Low / Thinking High» → «Thinking»), если оно у ВСЕХ и после него есть ещё слово; иначе ''. */
export function commonWordPrefix(names) {
  if (names.length < 2) return '';
  const word = (n) => { const at = String(n).indexOf(' '); return at > 0 ? String(n).slice(0, at) : ''; };
  const first = word(names[0]);
  if (!first) return '';
  return names.every((n) => word(n) === first) ? first : '';
}

/** Значения усилия для показа: имя агента без общего первого слова; данные агента не меняются (id те же). */
export function effortChoices(efforts) {
  const prefix = commonWordPrefix(efforts.map((e) => e.name));
  return efforts.map((e) => (prefix ? { ...e, name: e.name.slice(prefix.length + 1) } : e));
}

// ---- расход токенов хода (задача 192) -----------------------------------------------------------

/** Число с узкими неразрывными пробелами между тысячами: 173312 -> «173 312». */
export function groupThousands(n) {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v)) return '';
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
}

/** Форма слова по числу: 'one' (1, 21), 'few' (2-4, 22-24), 'many' (остальное). */
export function ruForm(n) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'one';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'few';
  return 'many';
}

const STOP_LABEL = { end_turn: 'stop', tool_use: 'tool-call' };

/**
 * Расход токенов хода из события turn_usage: { steps, rows, latest, expandable }. rows - строки шагов (из input.steps, если агент
 * присылает расход по шагам; иначе одна строка итога); latest - последняя строка. Нет чисел - null (строки в ленте не будет).
 * «Всего» - то, что вошло в запрос: новые плюс из кэша (так считает и строка-образец); нет обоих - как дал агент.
 */
export function usageSummary(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined);
  const row = (label, r) => {
    const fresh = num(r.new);
    const cached = num(r.cached);
    const given = num(r.total);
    const inputTotal = (fresh ?? 0) + (cached ?? 0);
    const total = inputTotal > 0 ? inputTotal : given;
    return { label, new: fresh, cached, total };
  };
  const listed = Array.isArray(usage.steps) ? usage.steps.filter((x) => x && typeof x === 'object') : [];
  const rows = listed.length > 0
    ? listed.map((x, i) => row(typeof x.label === 'string' && x.label ? x.label : String(i + 1), x))
    : [row(STOP_LABEL[usage.reason] ?? (typeof usage.reason === 'string' && usage.reason ? usage.reason : 'stop'), usage)];
  const latest = rows.findLast((r) => r.total > 0);
  if (!latest) return null;
  return { steps: rows.length, rows, latest, expandable: rows.length > 1 };
}

/** Время сообщения под пузырём: { kind: 'now' | 'today' | 'yesterday' | 'older', clock: 'ЧЧ:ММ', date: 'дд.мм' } (местное время). */
export function messageTime(at, now) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date(at);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const date = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
  if (now - at < 60_000) return { kind: 'now', clock, date };
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date(now)) - midnight(d)) / 86_400_000);
  if (days <= 0) return { kind: 'today', clock, date };
  if (days === 1) return { kind: 'yesterday', clock, date };
  return { kind: 'older', clock, date };
}
