// state.js — чистый редьюсер: событие -> модель вида. Ни DOM, ни часов, ни случайности.
//
// Зачем отдельно: страница только рисует поток событий; всё, что решает «что на экране»,
// живёт здесь и проверяется под Node без браузера (test/state.test.mjs). Один и тот же
// журнал событий всегда даёт один и тот же вид — потому заглушка и настоящий сервер
// взаимозаменяемы, а повтор события (тот же id) безвреден.
//
// Событие самодостаточно: { id, trace, step, kind, input, time }.
//   id     — уникальный код события; повтор с тем же id игнорируется
//   trace  — цепочка событий, для пульта это id сессии
//   step   — номер шага в цепочке; куски ответа склеиваются в порядке step, а не прибытия
//   kind   — вид из KINDS
//   input  — данные вида (объект)
//   time   — момент, миллисекунды эпохи

// Чистые функции списка, ленты и подписей живут в lists.js; снаружи всё берётся отсюда.
export * from './lists.js';
import { imageUrl } from './attachments.js';
import { normalizeQuestions, summarize } from './question.js';
import { INTERACTIVE_STATE, parseRouteState, subtaskNotes } from './routes.js';
import { parseMachineState } from './machines.js';
import { parseTurnRequest, addRequest } from './request.js';
import { t } from './strings.js';
import { safeError } from './delivery.js';

export const KINDS = Object.freeze([
  'agent_auth_result', 'session_created', 'session_setup', 'session_first_request', 'session_workspace_prepared', 'session_worktree_state', 'user_message', 'agent_actual', 'agent_chunk', 'agent_done', 'agent_refused', 'next_suggestion',
  'permission_request', 'permission_decision', 'cancel', 'error', 'turn_resume', 'turn_interrupt_queued', 'turn_stop_failed', 'provider_recovery',
  // задача 094: рабочие события хода (соответствуют ACP session/update)
  'usage_update', 'tool_call', 'tool_call_update', 'output_file', 'file_diff',
  'background_task', 'background_task_update',
  'session_model', 'agent_switched', 'session_renamed', 'session_source', 'agent_selected', 'agent_selection',
  // задача 192.12: набор «роль → семья, модель, усилие», выбранный для сессии
  // задача 192: место сессии в списке проекта (и проект, если её перенесли) и удаление сессии (его шлёт сервер, в журнале его нет)
  'session_parent_changed', 'session_placed', 'session_deleted', 'session_migrated', 'session_archive_state', 'side_chat_forwarded',
  // задача 192t: выбранное владельцем значение больше недоступно у агента — строка в ленте
  'setting_dropped',
  'setting_chosen',
  // задача 192: картинки сообщения и «агент не принимает изображения»
  'message_images', 'images_skipped',
  // форма вопросов агента (задача 192): вопрос, ответ владельца (эхо сервера), снятие вопроса
  'question_request', 'question_answer', 'question_resolved',
  // задача 192o: каталог семьи — последние списки и значения агента, их шлёт хаб всем страницам
  'agent_catalog',
  // задача 192: расход токенов хода (из usage ответа session/prompt)
  'turn_usage',
  // задача 192p: режим работы по методике и его шаги (сервер -> страница)
  'route_state',
  'task_details',
  // задача 192.1: отладочное состояние машины диалога (сервер -> страница); в журнал сессии не пишется и порядок списка не меняет
  'machine_state',
  // задача 192.11: состав запроса к агенту на ход (сервер -> страница); в журнал сессии не пишется
  'turn_request',
]);

export const TOOL_KINDS = Object.freeze(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other']);
// cancelled ставит редьюсер сам при отмене хода; из потока он тоже принимается
export const TOOL_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
export const FILE_KINDS = Object.freeze(['create', 'edit', 'delete']);
export const TASK_STATUSES = Object.freeze(['running', 'completed', 'failed', 'stopped']);

/** Ключ localStorage для выбора темы: 'system' | 'light' | 'dark'. */
export const THEME_KEY = 'canopus-console-theme';

// Ключи подписей состояний в strings.js — полными литералами, чтобы проверка «все ключи
// использованы» видела их без догадок.
export const STATE_KEYS = Object.freeze({
  idle: 'state.idle',
  answering: 'state.answering',
  permission: 'state.permission',
  refused: 'state.refused',
  error: 'state.error',
  cancelled: 'state.cancelled',
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function isEvent(e) {
  return isObject(e)
    && typeof e.id === 'string' && e.id.length > 0
    && typeof e.trace === 'string' && e.trace.length > 0
    && Number.isInteger(e.step) && e.step >= 0
    && typeof e.kind === 'string'
    && isObject(e.input)
    && typeof e.time === 'number' && Number.isFinite(e.time);
}

export function initialModel() {
  return { sessions: {}, seen: {}, catalog: {} };
}

/** Собрать исходящее событие владельца. Часы и генератор id приходят снаружи. */
export function makeEvent(kind, trace, step, input, { newId, now }) {
  return { id: newId(), trace, step, kind, input, time: now() };
}

/** Следующий номер шага в цепочке: сразу за самым большим виденным. */
export function nextStep(model, trace) {
  const s = model.sessions[trace];
  return s ? s.lastStep + 1 : 0;
}

/** Сессии для списка: свежие сверху, при равенстве — по id, чтобы порядок не плавал. */
export function threadList(model) {
  return Object.values(model.sessions).sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? -1 : 1));
}

// ---- ход рассуждения редьюсера -------------------------------------------------------

const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback);

// Выбор, который агент отдаёт по ACP (задача 192): модели, усилие, режимы. Чего агент не отдал — пустой список, кнопки нет.
const choiceList = (v) => (Array.isArray(v)
  ? v.filter((c) => isObject(c) && typeof c.id === 'string' && c.id).map((c) => ({ id: c.id, name: str(c.name, c.id), description: str(c.description) }))
  : []);

export function optionsOf(input) {
  return {
    models: choiceList(input.models),
    modelId: str(input.model_id),
    efforts: choiceList(input.efforts),
    effort: str(input.effort),
    effortName: str(input.effort_name),
    modes: choiceList(input.modes),
    mode: str(input.mode),
  };
}

export const NO_OPTIONS = Object.freeze(optionsOf({}));

/**
 * Картинки сообщения из события message_images: [{ n, name, mime, bytes, src }]. src — адрес на сервере; байтов в событии нет.
 * Чужое (не объект, нет номера) отбрасывается.
 */
export function imageList(trace, v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((i) => isObject(i) && Number.isInteger(i.n) && i.n >= 1)
    .map((i) => ({ n: i.n, name: str(i.name, 'image'), mime: str(i.mime), bytes: count(i.bytes), src: imageUrl(trace, i.n) }));
}

const hasOptions = (o) => o.models.length > 0 || o.efforts.length > 0 || o.modes.length > 0 || o.modelId !== '';

/** Семья, которую страница показывает у сессии: выбранная владельцем при смене (пока сервер не ответил) или текущая. */
export const familyOf = (session) => session.switchingTo || session.agent;

/**
 * Что показать у сессии про модель, режим и усилие (задача 192o). Сперва собственная сводка сессии, но только от той семьи, которая показана
 * (сводка прежнего агента после смены семьи не годится ни на миг); иначе каталог этой семьи; нет и его — пусто, а при смене семьи ещё и loading.
 * Значения каталога — «по умолчанию» семьи, а не выбор другой сессии: поэтому собственная сводка всегда главнее.
 */
export function shownOf(model, session) {
  const agent = familyOf(session);
  if (session.optionsAgent === agent && hasOptions(session.options)) {
    return { agent, model: session.model, options: session.options, loading: false };
  }
  const entry = model.catalog ? model.catalog[agent] : undefined;
  if (entry) return { agent, model: entry.model, options: entry.options, loading: false };
  return { agent, model: '', options: NO_OPTIONS, loading: session.optionsPending === true };
}

function withThread(model, trace, change) {
  const session = model.sessions[trace];
  if (!session) return model;
  const next = change(session);
  if (next === session) return model;
  return { ...model, sessions: { ...model.sessions, [trace]: next } };
}

/**
 * Владелец выбрал другую семью: страница НЕМЕДЛЕННО, не дожидаясь сервера, показывает значения новой семьи (shownOf). Выбор прежней семьи
 * во время смены отменяет её. Событие agent_switched (или ошибка сервера) завершает смену.
 */
export function beginSwitch(model, trace, agent) {
  return withThread(model, trace, (s) => {
    if (typeof agent !== 'string' || agent === '') return s;
    if (agent === s.agent) return s.switchingTo ? { ...s, switchingTo: '', optionsPending: false } : s;
    return s.switchingTo === agent ? s : { ...s, switchingTo: agent, optionsPending: true };
  });
}

/** Отправка смены не удалась: вернуться к показу прежней семьи. */
export function undoSwitch(model, trace) {
  return withThread(model, trace, (s) => (s.switchingTo ? { ...s, switchingTo: '', optionsPending: false } : s));
}

const userKey = (turn) => `u:${turn}`;
const agentKey = (turn) => `a:${turn}`;
const permKey = (turn, request) => `p:${turn}:${request}`;

function newAgentMessage(turn, actual = null) {
  return { key: agentKey(turn), role: 'agent', turn, text: '', chunks: [], actual, status: 'streaming', reason: '', doneAt: 0 };
}

function actualAgentOf(input) {
  const family = str(input.family);
  const model = str(input.model);
  if (!family || !model) return null;
  return { family, model, effort: str(input.effort), role: str(input.role), dispatchId: str(input.dispatch_id) };
}

const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
const count = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

function parseCost(v) {
  if (isObject(v) && Number.isFinite(v.amount)) return { amount: v.amount, currency: str(v.currency) };
  if (Number.isFinite(v)) return { amount: v, currency: '' };
  return null;
}

/** Сообщение агента по ходу: найти или (если его user_message потерялся) завести. */
function agentMessageFor(messages, turn, actual = null) {
  const key = agentKey(turn);
  const i = messages.findIndex((m) => m.key === key);
  return i >= 0 ? { index: i, message: messages[i] } : { index: -1, message: newAgentMessage(turn, actual) };
}

function putMessage(messages, index, message) {
  if (index >= 0) return messages.map((m, i) => (i === index ? message : m));
  return [...messages, message];
}

const live = (session) => session.state === 'answering' || session.state === 'permission';

function lastTurn(session) {
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    if (session.messages[i].role === 'agent') return session.messages[i].turn;
  }
  return '';
}

export function nextSuggestionFor(session) {
  if (!session || session.state !== 'idle' || session.pending || session.pendingQuestion) return null;
  const latest = session.messages.findLast(message => message.role === 'agent');
  return latest?.status === 'done' ? latest.nextSuggestion ?? null : null;
}

function toolCommand(detail) {
  if (!detail.startsWith('{')) return '';
  try { return str(JSON.parse(detail)?.command); }
  catch { return ''; }
}

function apply(session, event) {
  const { input } = event;
  const turn = str(input.turn) || lastTurn(session);

  switch (event.kind) {
    case 'session_model': {
      if (event.step <= session.modelStep) return session;
      return { ...session, model: str(input.model), options: optionsOf(input), optionsAgent: input.adapter === 'canopus-preparation' ? input.adapter : str(input.agent) || session.agent, optionsTime: event.time, optionsPending: false, modelStep: event.step };
    }
    case 'route_state': {
      if (event.step <= session.routeStep) return session;
      const routeState = parseRouteState(input);
      // строки ленты «подзадача N: новая / дополнена» — по смене состояния задачи (routes.js, subtaskNotes)
      const notes = subtaskNotes(session.routeState.task, routeState.task, routeState.stepless)
        .map((x) => ({ role: 'route_note', key: `rn:${event.id}:${x.n}`, n: x.n, action: x.action }));
      // серые строки «Дополнено в задачу K» — по одной на каждое применённое сразу дополнение (задача 192.7); отмена меняет только флаг в routeState
      const known = new Set(session.messages.map((m) => m.key));
      const exts = routeState.canopus.extensions
        .filter((x) => !known.has(`ae:${x.id}`))
        .map((x) => ({ role: 'auto_extend', key: `ae:${x.id}`, id: x.id }));
      const added = [...notes, ...exts];
      return { ...session, route: routeState.route, routeState, routeStep: event.step, messages: added.length ? [...session.messages, ...added] : session.messages };
    }
    case 'side_chat_forwarded':
      return input.turn ? { ...session, sideForwarded: [...new Set([...(session.sideForwarded || []), input.turn])] } : session;
    case 'session_parent_changed': return { ...session, parent: str(input.parent), parentChanged: true };
    case 'session_archive_state': return { ...session, archived: input.archived === true };
    case 'session_renamed': {
      // владелец переименовал сессию в заголовке (задача 192): последнее имя журнала и есть имя
      const name = str(input.name).trim();
      return name ? { ...session, name } : session;
    }
    case 'session_source':
      return { ...session, source: input.pool ? { pool: str(input.pool), level: str(input.level) } : { family: str(input.family), model: str(input.model), effort: str(input.effort) } };
    case 'agent_selected':
      return { ...session, selectedModel: str(input.model), selectedEffort: str(input.effort), selectedPool: str(input.pool), selectedLevel: str(input.level), selectionPending: false };
    case 'agent_selection':
      return { ...session, selectionPending: true, selectedModel: str(input.model), selectedEffort: str(input.effort) };
    case 'agent_actual': {
      const actual = actualAgentOf(input);
      const actualTurn = str(input.turn);
      if (!actual || !actualTurn) return session;
      const { index, message } = agentMessageFor(session.messages, actualTurn);
      if (index < 0) return { ...session, pendingActual: { ...(session.pendingActual || {}), [actualTurn]: actual } };
      // A turn's author is sealed by its first response chunk; later/session-wide state cannot rewrite history.
      if (message.status !== 'streaming' || message.chunks.length > 0) return session;
      return { ...session, messages: putMessage(session.messages, index, { ...message, actual }) };
    }
    case 'agent_auth_result':
      return ['ready', 'failed', 'cancelled'].includes(input.status)
        ? { ...session, authResult: { status: input.status, reason: str(input.reason) } } : session;
    case 'session_setup': {
      const stage = str(input.stage);
      if (!['directory', 'daemon', 'worktree', 'agent'].includes(stage)) return session;
      const setup = session.setup || { stages: [] };
      const detail = { stage, reason: str(input.reason) };
      const stages = setup.stages.some(entry => entry.stage === stage)
        ? setup.stages.map(entry => entry.stage === stage ? detail : entry)
        : [...setup.stages, detail];
      return { ...session, setup: {
        stages, status: str(input.status), daemon: str(input.daemon, setup.daemon), retryable: input.retryable === true,
        path: str(input.path, setup.path), branch: str(input.branch, setup.branch),
        commit: str(input.commit, setup.commit),
        duration: Number.isFinite(input.duration) ? input.duration : null,
      } };
    }
    case 'session_first_request':
      return { ...session, firstRequest: { text: str(input.text), attachments: input.attachments, images: Array.isArray(input.images) ? input.images : [] } };
    case 'session_workspace_prepared':
      return { ...session, workspaceCwd: str(input.path), workspaceBase: str(input.base) };
    case 'session_worktree_state':
      return { ...session, workspaceState: str(input.status) };
    case 'session_placed': {
      // владелец перетащил сессию (задача 192): место в списке; project_id и project — если её перенесли в другой проект ('' — без проекта)
      const out = Number.isFinite(input.rank) ? { ...session, rank: input.rank } : { ...session };
      if (typeof input.project_id === 'string') { out.projectId = input.project_id; out.project = str(input.project); }
      return out;
    }
    case 'agent_switched': {
      // смена семьи в окне (задача 192): тот же разговор, другой агент; строка в ленте говорит, что и как передано
      const key = `sw:${event.id}`;
      if (session.messages.some((m) => m.key === key)) return session;
      const total = Number.isInteger(input.total) ? input.total : 0;
      const shown = Number.isInteger(input.shown) ? input.shown : total;
      return {
        ...session,
        agent: str(input.to, session.agent),
        qoderPlanning: false,
        switchingTo: '',
        optionsPending: session.switchingTo !== '', // это окно выбрало семью: сводка нового агента ещё в пути
        // сводки прежнего агента, что придут позже этого события, не годятся: шаг смены — новая нижняя граница
        modelStep: Math.max(session.modelStep, event.step),
        messages: [...session.messages, { role: 'switch', key, from: str(input.from), to: str(input.to), shown, total, cut: input.cut === 1, model: str(input.model), effort: str(input.effort) }],
      };
    }
    case 'setting_chosen': {
      if (input.setting !== 'mode' || !str(input.agent) || !str(input.value)) return session;
      return { ...session, approvals: { ...(session.approvals || {}), [input.agent]: input.value } };
    }
    case 'setting_dropped': {
      // выбор владельца (режим, модель, усилие) не применён: агент больше его не предлагает (задача 192t)
      const key = `sd:${event.id}`;
      if (session.messages.some((m) => m.key === key)) return session;
      const setting = ['mode', 'model', 'effort'].includes(input.setting) ? input.setting : 'mode';
      return { ...session, messages: [...session.messages, { role: 'dropped', key, setting, value: str(input.value), used: str(input.used) }] };
    }
    case 'message_images': {
      // журнал кладёт запись о картинках прямо перед сообщением, к которому они относятся
      return { ...session, pendingImages: imageList(session.id, input.images) };
    }
    case 'images_skipped': {
      const key = `sk:${event.id}`;
      if (session.messages.some((m) => m.key === key)) return session;
      return { ...session, messages: [...session.messages, { role: 'skipped', key, agent: str(input.agent) || session.agent, count: count(input.count) }] };
    }
    case 'user_message': {
      const userTurn = str(input.turn, event.id);
      const inherited = event.id.startsWith('fork/');
      const user = { key: userKey(userTurn), role: 'user', turn: userTurn, text: str(input.text), images: session.pendingImages ?? [], at: event.time,
        inherited, forkSequence: inherited ? -event.step : event.step };
      if (session.messages.some((m) => m.key === user.key)) return session;
      const pendingActual = { ...(session.pendingActual || {}) };
      const actual = pendingActual[userTurn] || null;
      delete pendingActual[userTurn];
      return {
        ...session,
        pendingActual,
        pendingImages: [],
        state: 'answering',
        waitingReason: '',
        providerPaused: false,
        pending: null,
        turnStartedAt: event.time,
        turnPausedAt: null,
        turnPausedMs: 0,
        messages: [...session.messages, user, { ...newAgentMessage(userTurn, actual), inherited }],
      };
    }

    case 'agent_chunk': {
      if (input.turn === '') {
        const text = str(input.text);
        return text.trim() ? { ...session, messages: [...session.messages, { role: 'service_note', key: `service:${event.id}`, text }] } : session;
      }
      const pendingActual = session.pendingActual && session.pendingActual[turn];
      const { index, message } = agentMessageFor(session.messages, turn, pendingActual || null);
      if (message.status !== 'streaming' && message.status !== 'error' && !message.inherited) return session; // после отмены/отказа/конца — запоздалый
      const incoming = str(input.text);
      // The ACP adapter emits this billing notice as a standalone message chunk.
      const textWithBreak = incoming.startsWith("**Warning:** We're changing auto mode to no longer charge for classifier requests in ")
        ? '\n\n' + incoming : incoming;
      const chunk = { step: event.step, text: textWithBreak };
      const append = message.chunks.length === 0 || message.chunks.at(-1).step < chunk.step;
      if (!append && message.chunks.some((c) => c.step === chunk.step)) return session;
      const chunks = [...message.chunks, chunk];
      if (!append) chunks.sort((a, b) => a.step - b.step);
      const text = append ? message.text + chunk.text : chunks.map((c) => c.text).join('');
      return {
        ...session,
        state: session.state === 'permission' ? 'permission' : 'answering',
        pendingActual: pendingActual ? Object.fromEntries(Object.entries(session.pendingActual).filter(([key]) => key !== turn)) : session.pendingActual,
        messages: putMessage(session.messages, index, { ...message, status: 'streaming', reason: '', chunks, text }),
      };
    }

    case 'agent_done': {
      const { index, message } = agentMessageFor(session.messages, turn);
      if (message.status !== 'streaming' && message.status !== 'error' && !message.inherited) return session;
      return {
        ...session,
        state: 'idle',
        pending: null,
        pendingQuestion: session.pendingQuestion?.persistent ? session.pendingQuestion : null,
        messages: putMessage(session.messages, index, { ...message, status: 'done', doneAt: event.time, forkSequence: message.inherited ? -event.step : event.step }),
      };
    }

    case 'next_suggestion': {
      const { prompt } = input;
      if (input.session !== session.id || !str(input.turn) || !str(prompt).trim()) return session;
      const { index, message } = agentMessageFor(session.messages, turn);
      if (index < 0 || event.step < (message.nextSuggestion?.step ?? -1)) return session;
      const nextSuggestion = { id: event.id, prompt, step: event.step };
      return { ...session, messages: putMessage(session.messages, index, { ...message, nextSuggestion }) };
    }

    case 'agent_refused': {
      if (input.reason === 'StoppedByHuman') {
        return apply(session, { ...event, kind: 'cancel', input: { ...input, source: 'agent' } });
      }
      const { index, message } = agentMessageFor(session.messages, turn);
      if (message.status !== 'streaming') return session;
      const question = session.pendingQuestion;
      const expiredQuestion = input.reason === 'Timeout' && input.turn === question?.turn && !session.pending ? question : null;
      return {
        ...session,
        state: 'refused',
        waitingReason: ['provider_transport_lost', 'provider_content_filtered'].includes(input.reason) ? safeError(input.reason) : '',
        selectionPending: false,
        pending: null,
        pendingQuestion: null,
        messages: putMessage(session.messages, index, { ...message, status: 'refused', reason: str(input.reason), expiredQuestion }),
      };
    }

    case 'question_request': {
      const request = str(input.request, event.id);
      if (session.questionClosed.includes(request)) return session;
      if (session.pendingQuestion && session.pendingQuestion.request === request) return session;
      const questions = normalizeQuestions(input.questions);
      if (questions.length === 0) return session;
      return { ...session, pendingQuestion: { request, turn, questions, persistent: input.persistent === true, toolCall: str(input.tool_call), step: event.step } };
    }

    case 'question_answer': {
      const open = session.pendingQuestion;
      if (!open || open.request !== str(input.request)) return session;
      const cancelled = input.cancelled === true;
      const skipped = !cancelled && input.skipped === true;
      const key = `qa:${open.request}`;
      const lines = skipped || cancelled ? [{ question: open.questions[0].question, choice: '' }] : summarize(open.questions, input);
      return {
        ...session,
        pendingQuestion: null,
        questionClosed: [...session.questionClosed, open.request],
        messages: [...session.messages, { role: 'answer', key, turn: open.turn, request: open.request, skipped, cancelled, lines, questions: open.questions }],
      };
    }

    case 'question_resolved': {
      const open = session.pendingQuestion;
      if (!open || open.request !== str(input.request)) return session;
      return { ...session, pendingQuestion: null, questionClosed: [...session.questionClosed, open.request] };
    }

    case 'permission_request': {
      const request = str(input.request, event.id);
      const key = permKey(turn, request);
      if (session.messages.some((m) => m.key === key)) return session;
      const entry = { request, turn, action: str(input.action), detail: str(input.detail), toolCall: str(input.tool_call), step: event.step };
      return {
        ...session,
        state: 'permission',
        pending: session.pending || entry,
        messages: [...session.messages, { key, role: 'permission', ...entry, decision: null }],
      };
    }

    case 'permission_decision': {
      const request = str(input.request);
      const decision = input.decision;
      if (!['allow', 'deny', 'cancelled'].includes(decision)) return session;
      const i = session.messages.findIndex((m) => m.key === permKey(turn, request));
      if (i < 0 || session.messages[i].decision !== null) return session;
      const messages = session.messages.map((m, j) => (j === i ? { ...m, decision } : m));
      const closes = session.pending !== null && session.pending.request === request && session.pending.turn === turn;
      const next = closes ? messages.find(m => m.role === 'permission' && m.turn === turn && m.decision === null) : null;
      const pending = closes
        ? next && { request: next.request, turn: next.turn, action: next.action, detail: next.detail, toolCall: next.toolCall, step: next.step }
        : session.pending;
      return {
        ...session,
        messages,
        pending: pending || null,
        state: closes ? (pending ? 'permission' : 'answering') : session.state,
      };
    }

    case 'session_migrated': {
      const daemonId = str(input.to_daemon);
      if (!daemonId) return session;
      const text = t('chat.session_migrated', { from: str(input.from_daemon), to: daemonId });
      return { ...session, daemonId, workspaceCwd: str(input.workspace_cwd), workspaceBase: '', usage: null,
        messages: [...session.messages, { role: 'service_note', key: `service:${event.id}`, text }] };
    }

    case 'provider_recovery': {
      if (input.action === 'reset') return session;
      const text = str(input.text);
      return { ...session, providerPaused: input.action === 'pause', waitingReason: text,
        messages: [...session.messages, { role: 'service_note', key: `service:${event.id}`, text }] };
    }

    case 'turn_stop_failed':
      return { ...session, messages: [...session.messages, { role: 'service_note', key: `service:${event.id}`, text: t('chat.stop_failed', { reason: str(input.reason) }) }] };

    case 'turn_resume':
    case 'turn_interrupt_queued': {
      const text = event.kind === 'turn_resume' ? t('chat.urgent_resume')
        : t('chat.urgent_queued', { reason: str(input.reason) });
      const latestUser = session.messages.findLast(m => m.role === 'user');
      const messages = event.kind === 'turn_resume' && latestUser?.turn === str(input.turn)
        && latestUser.text.startsWith('[canopus] Письмо от ')
        ? session.messages.map(m => m === latestUser ? { ...m, urgent: true } : m) : session.messages;
      return { ...session, messages: [...messages, { role: 'service_note', key: `service:${event.id}`, text }] };
    }

    case 'cancel': {
      if (!live(session)) {
        return session.pendingQuestion?.turn === turn || (!input.turn && session.pendingQuestion)
          ? { ...session, pendingQuestion: null } : session;
      }
      const activeTurn = lastTurn(session);
      if (turn && turn !== activeTurn) return session;
      const messages = session.messages.map((m) => {
        if (m.turn !== activeTurn) return m;
        if (m.role === 'agent' && m.status === 'streaming') return { ...m, status: 'cancelled' };
        if (m.role === 'permission' && m.decision === null) return { ...m, decision: 'cancelled' };
        return m;
      });
      const tools = session.tools.map((tool) => {
        if (tool.turn !== activeTurn) return tool;
        const open = tool.status === 'pending' || tool.status === 'in_progress';
        const partial = ['edit', 'delete', 'move'].includes(tool.kind) && ['in_progress', 'completed'].includes(tool.status);
        return { ...tool, ...(open ? { status: 'cancelled', finishedAt: event.time } : {}), ...(partial ? { partial: true } : {}) };
      });
      const tasks = session.tasks.map((x) => (x.status === 'running' ? { ...x, status: 'stopped', finishedAt: event.time } : x));
      const diffs = session.diffs.map(diff => diff.turn === activeTurn ? { ...diff, partial: true } : diff);
      return { ...session, state: 'cancelled', cancelSource: str(input.source), selectionPending: false, pending: null, pendingQuestion: null, messages, tools, tasks, diffs };
    }

    case 'turn_usage': {
      const { index, message } = agentMessageFor(session.messages, turn);
      if (index < 0) return session; // хода нет: цеплять не к чему
      const num = (v) => (Number.isFinite(v) && v >= 0 ? v : undefined);
      const usage = {
        new: num(input.new), cached: num(input.cached), output: num(input.output), total: num(input.total), reason: str(input.reason),
        steps: Array.isArray(input.steps) ? input.steps : undefined,
      };
      return { ...session, messages: putMessage(session.messages, index, { ...message, usage }) };
    }

    case 'usage_update': {
      const { used, size } = input;
      if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size <= 0) return session;
      if (session.usage && event.step < session.usage.step) return session;
      return { ...session, usage: { used, size, cost: parseCost(input.cost), step: event.step } };
    }

    case 'tool_call': {
      const id = str(input.id);
      if (!id || session.tools.some((x) => x.id === id)) return session;
      const detail = str(input.detail);
      const status = pick(input.status, TOOL_STATUSES, 'pending');
      const kind = pick(input.kind, TOOL_KINDS, 'other');
      const tool = {
        id,
        turn,
        step: event.step,
        updatedStep: event.step,
        title: str(input.title, id),
        kind, status, detail,
        query: str(input.query),
        response: str(input.response),
        command: kind === 'execute' ? toolCommand(detail) : '',
        startedAt: status === 'in_progress' ? event.time : null,
        finishedAt: null,
      };
      return { ...session, tools: [...session.tools, tool] };
    }

    case 'tool_call_update': {
      const i = session.tools.findIndex((x) => x.id === str(input.id));
      if (i < 0 || event.step <= session.tools[i].updatedStep) return session;
      const old = session.tools[i];
      const status = pick(input.status, TOOL_STATUSES, old.status);
      const detail = typeof input.detail === 'string' ? input.detail : old.detail;
      const title = str(input.title, old.title);
      const query = str(input.query, old.query);
      const response = str(input.response, old.response);
      if (status === old.status && detail === old.detail && title === old.title && query === old.query && response === old.response) return session;
      const startedAt = old.startedAt ?? (status === 'in_progress' ? event.time : null);
      const finishedAt = old.finishedAt ?? (['completed', 'failed', 'cancelled'].includes(status) ? event.time : null);
      const command = (old.kind === 'execute' && toolCommand(detail)) || old.command;
      const qoderPlanning = session.agent === 'qoder' && status === 'completed' && old.status !== 'completed'
        ? title === 'EnterPlanMode' ? true : title === 'ExitPlanMode' ? false : session.qoderPlanning
        : session.qoderPlanning;
      return { ...session, qoderPlanning, tools: session.tools.map((x, j) => (j === i ? { ...old, status, title, detail, query, response, command, startedAt, finishedAt, updatedStep: event.step } : x)) };
    }

    case 'output_file': {
      const path = str(input.path);
      if (!path) return session;
      const kind = pick(input.kind, FILE_KINDS, 'edit');
      const i = session.outputs.findIndex((x) => x.path === path);
      if (i < 0) return { ...session, outputs: [...session.outputs, { path, kind, step: event.step }] };
      const old = session.outputs[i];
      const merged = old.kind === 'create' && kind === 'edit' ? 'create' : kind;
      if (merged === old.kind) return session;
      return { ...session, outputs: session.outputs.map((x, j) => (j === i ? { ...old, kind: merged } : x)) };
    }

    case 'file_diff': {
      const path = str(input.path);
      if (!path) return session;
      const partial = input.partial === true || agentMessageFor(session.messages, turn).message.status === 'cancelled';
      const entry = { path, added: count(input.added), removed: count(input.removed), ...(partial ? { partial: true } : {}), step: event.step, turn };
      const i = session.diffs.findIndex((x) => x.path === path && x.turn === turn);
      if (i < 0) return { ...session, diffs: [...session.diffs, entry] };
      if (event.step < session.diffs[i].step) return session;
      return { ...session, diffs: session.diffs.map((x, j) => (j === i ? entry : x)) };
    }

    case 'background_task': {
      const id = str(input.id);
      if (!id || session.tasks.some((x) => x.id === id)) return session;
      const status = pick(input.status, TASK_STATUSES, 'running');
      const task = {
        id,
        turn,
        step: event.step,
        updatedStep: event.step,
        title: str(input.title, id),
        status,
        started: Number.isFinite(input.started) ? input.started : event.time,
        finishedAt: status === 'running' ? null : event.time,
      };
      return { ...session, tasks: [...session.tasks, task] };
    }

    case 'background_task_update': {
      const i = session.tasks.findIndex((x) => x.id === str(input.id));
      if (i < 0 || event.step <= session.tasks[i].updatedStep) return session;
      if (!TASK_STATUSES.includes(input.status)) return session;
      const old = session.tasks[i];
      const finishedAt = input.status === 'running' ? null : event.time;
      return { ...session, tasks: session.tasks.map((x, j) => (j === i ? { ...old, status: input.status, finishedAt, updatedStep: event.step } : x)) };
    }

    case 'error': {
      // No explicit turn means a session-level failure, not a failure of an arbitrary previous answer.
      if (!str(input.turn)) return { ...session, state: 'error', selectionPending: false, pending: null, pendingQuestion: null,
        switchingTo: '', optionsPending: false,
        messages: [...session.messages, { role: 'session_error', key: `err:${event.id}`, reason: safeError(input.message) }] };
      const { index, message } = agentMessageFor(session.messages, turn);
      const messages = turn && message.status === 'streaming'
        ? putMessage(session.messages, index, { ...message, status: 'error', reason: safeError(input.message) })
        : [...session.messages, { role: 'session_error', key: `err:${event.id}`, turn: str(input.turn), reason: safeError(input.message) }];
      return { ...session, state: 'error', selectionPending: false, pending: null, pendingQuestion: null, messages, switchingTo: '', optionsPending: false };
    }

    default:
      return session;
  }
}

/**
 * Применить одно событие. Возвращает ту же модель (тот же объект), если событие не
 * годится, уже виделось или ничего не меняет; иначе — новую. Входные данные не меняются.
 */
export function reduce(model, event) {
  if (!isEvent(event) || !KINDS.includes(event.kind)) return model;
  if (model.seen[event.id]) return model;

  const seen = { ...model.seen, [event.id]: true };

  if (event.kind === 'agent_catalog') {
    const agent = str(event.input.agent);
    if (!agent) return { ...model, seen };
    const updated = Number.isFinite(event.input.updated) ? event.input.updated : event.time;
    const old = model.catalog[agent];
    if (old && old.updated > updated) return { ...model, seen };
    const entry = { agent, updated, model: str(event.input.model), options: optionsOf(event.input) };
    return { ...model, seen, catalog: { ...model.catalog, [agent]: entry } };
  }

  if (event.kind === 'session_created') {
    if (model.sessions[event.trace] && !model.sessions[event.trace].draft) return { ...model, seen };
      const session = {
      id: event.trace,
      name: str(event.input.name, event.trace),
      agent: str(event.input.agent),
      daemonId: str(event.input.daemon_id),
      source: isObject(event.input.source) ? event.input.source : null,
      model: '',
      options: NO_OPTIONS,
      optionsAgent: '',
      switchingTo: '',
      optionsPending: false,
      modelStep: event.step,
      route: INTERACTIVE_STATE.route,
      routeState: INTERACTIVE_STATE,
      routeStep: -1,
      indexStatus: str(event.input.list_status),
      indexWaitKey: str(event.input.list_wait_key),
      waitingReason: str(event.input.waiting_reason),
      indexTaskNumber: str(event.input.task_number),
      indexTaskTitle: str(event.input.task_title),
      indexTaskState: str(event.input.task_state),
      machine: null,
      machineAt: 0,
      requests: [],
      state: 'idle',
      createdAt: event.time,
      updatedAt: event.time,
      lastStep: event.step,
      messages: [],
      pendingActual: {},
      pending: null,
      pendingImages: [],
      pendingQuestion: null,
      questionClosed: [],
      project: str(event.input.project),
      projectId: str(event.input.project_id),
      folder: str(event.input.folder),
      threadDataPath: str(event.input.thread_data_path),
      workspaceCwd: str(event.input.workspace_cwd),
      workspaceBase: str(event.input.workspace_base),
      workspaceState: str(event.input.workspace_state),
      branch: str(event.input.branch),
      parent: str(event.input.sidebar_parent ?? event.input.parent),
      parentChanged: typeof event.input.sidebar_parent === 'string',
      sourceThread: str(event.input.source_thread),
      originKind: str(event.input.origin_kind),
      forkSequence: Number.isSafeInteger(event.input.source_seq_end) ? event.input.source_seq_end : undefined,
      lifecycleOwner: str(event.input.lifecycle_owner),
      sideChat: isObject(event.input.side_chat) ? { quote: str(event.input.side_chat.quote) } : null,
      archived: event.input.archived === true,
      pinned: event.input.pinned === true,
      rank: Number.isFinite(event.input.rank) ? event.input.rank : undefined,
      usage: null,
      tools: [],
      outputs: [],
      tasks: [],
      diffs: [],
      turnStartedAt: 0,
      turnPausedAt: null,
      turnPausedMs: 0,
    };
    return { ...model, seen, sessions: { ...model.sessions, [event.trace]: session } };
  }

  if (event.kind === 'session_deleted') {
    // сессию удалили на сервере: её нет ни в списках, ни в разговоре (id события помнится, чтобы повтор был безвреден)
    if (!model.sessions[event.trace]) return { ...model, seen };
    const { [event.trace]: gone, ...rest } = model.sessions;
    return { ...model, seen, sessions: rest };
  }

  const session = model.sessions[event.trace];
  if (!session) return model; // чужая цепочка без session_created: нечего рисовать, и id не запоминаем

  if (event.kind === 'machine_state') {
    // состояние для просмотра, не история: id не запоминается (событий много), запоздавший (старее принятого по времени) отбрасывается; порядок сессий и шаг цепочки не трогает
    if (event.time < session.machineAt) return model;
    return { ...model, sessions: { ...model.sessions, [event.trace]: { ...session, machine: parseMachineState(event.input), machineAt: event.time } } };
  }

  if (event.kind === 'task_details') {
    return { ...model, sessions: { ...model.sessions, [event.trace]: { ...session, taskDetails: event.input } } };
  }

  if (event.kind === 'turn_request') {
    // состав запроса для просмотра, не история: id не запоминается; ход с тем же номером заменяется
    return { ...model, sessions: { ...model.sessions, [event.trace]: { ...session, requests: addRequest(session.requests, parseTurnRequest(event.input)) } } };
  }

  let changed = apply(session, event);
  if (event.id.startsWith('fork/')) {
    const messages = changed.messages.map(message => message.inherited && message.status === 'streaming'
      ? { ...message, status: 'done' } : message);
    return { ...model, seen, sessions: { ...model.sessions, [event.trace]: {
      ...changed, messages, state: session.state, turnStartedAt: session.turnStartedAt,
      pending: null, pendingQuestion: null,
    } } };
  }
  if (session.indexStatus && ['user_message', 'agent_chunk', 'agent_done', 'agent_refused', 'cancel', 'error',
    'permission_request', 'permission_decision', 'question_request', 'question_resolved'].includes(event.kind)) {
    changed = { ...changed, indexStatus: '', indexWaitKey: '', waitingReason: event.kind === 'agent_refused' ? changed.waitingReason : '' };
  }
  const waiting = changed.pendingQuestion || changed.pending;
  const pausedAt = changed.turnPausedAt;
  const resumes = pausedAt != null && !waiting && changed.state === 'answering';
  const turnPausedAt = waiting && changed.turnStartedAt > 0
    ? (pausedAt ?? Math.max(changed.turnStartedAt, event.time)) : null;
  const turnPausedMs = (changed.turnPausedMs || 0) + (resumes ? Math.max(0, event.time - pausedAt) : 0);
  // перестановка владельцем не «событие в сессии»: порядок по активности от неё не меняется
  const quiet = event.kind === 'session_placed' || event.kind === 'session_parent_changed';
  const next = {
    ...changed,
    turnPausedAt,
    turnPausedMs,
    updatedAt: quiet ? session.updatedAt : Math.max(session.updatedAt, event.time),
    lastStep: Math.max(session.lastStep, event.step),
  };
  return { ...model, seen, sessions: { ...model.sessions, [event.trace]: next } };
}

// ---- безопасный текст -------------------------------------------------------------

/**
 * Разбить ответ на текст и блоки кода по ограждениям ```. Ничего не разбирает как HTML:
 * результат view.js кладёт в узлы через textContent. Незакрытый блок (ответ ещё идёт)
 * остаётся кодом до конца текста.
 */
export function splitBlocks(text) {
  const blocks = [];
  let mode = 'text';
  let lang = '';
  let lines = [];
  const flush = () => {
    const body = lines.join('\n');
    if (mode === 'code') blocks.push({ type: 'code', text: body, lang });
    else if (body.trim().length > 0) blocks.push({ type: 'text', text: body });
    lines = [];
  };
  for (const line of String(text).split('\n')) {
    const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      if (mode === 'text') { mode = 'code'; lang = fence[1]; } else { mode = 'text'; lang = ''; }
    } else {
      lines.push(line);
    }
  }
  flush();
  return blocks;
}

// ---- черновик новой сессии (задача 192): живёт только на странице, на сервер уходит с первым сообщением ----

/** Добавить в модель черновик: обычная сессия без событий, помеченная draft; id станет настоящим id сессии при отправке. */
export function addDraft(model, { id, agent, daemonId = '', projectId = '', project = '', folder = '', branch = '', parent = '', sourceThread = '', originKind = '', forkSequence, lifecycleOwner = '', worktree = false, now }) {
  const next = reduce(model, {
    id: `draft-${id}`, trace: id, step: 0, kind: 'session_created', time: now,
    input: { name: '', agent, daemon_id: daemonId, project, project_id: projectId, folder, branch, parent, source_thread: sourceThread, origin_kind: originKind, source_seq_end: forkSequence, lifecycle_owner: lifecycleOwner },
  });
  const session = next.sessions[id];
  if (!session) return model;
  // режим по умолчанию у человека — «Интерактивный»; Worktree по умолчанию выключен (выбор владельца приходит параметром)
  return { ...next, sessions: { ...next.sessions, [id]: { ...session, draft: true, route: INTERACTIVE_STATE.route, worktree: worktree === true, source: null } } };
}

/** Убрать все черновики (кроме `keep`). */
export function dropDrafts(model, keep = '') {
  const kept = {};
  let changed = false;
  for (const [id, s] of Object.entries(model.sessions)) {
    if (s.draft && id !== keep) changed = true; else kept[id] = s;
  }
  return changed ? { ...model, sessions: kept } : model;
}

/** Поменять поля черновика (агент, проект, папка). */
export function patchDraft(model, id, patch) {
  const s = model.sessions[id];
  if (!s || !s.draft) return model;
  const changedFolder = ('folder' in patch && patch.folder !== s.folder) || ('projectId' in patch && patch.projectId !== s.projectId);
  return { ...model, sessions: { ...model.sessions, [id]: { ...s, ...(changedFolder ? { sourceBranch: '', environmentPath: '' } : {}), ...patch } } };
}

/** Название по умолчанию: первые слова первого сообщения; пусто — «Без названия» подставляет вызывающий. */
export function nameFromText(text, maxWords = 6, maxChars = 60) {
  const words = String(text).trim().split(/\s+/).filter(Boolean).slice(0, maxWords).join(' ');
  return words.length > maxChars ? words.slice(0, maxChars).trim() : words;
}
