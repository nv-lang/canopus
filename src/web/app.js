// app.js — вход страницы: связывает транспорт, редьюсер и рисование.
//
// Поток один: событие приходит из transport -> state.reduce даёт новую модель -> view рисует.
// Решения владельца (сообщение, отмена, разрешение, новая сессия) уходят событиями через тот же
// транспорт; сервер остаётся источником истории. Локальная копия delivery.js хранит текст до
// подтверждения, а не выдаёт запись в сокет за принятие сервером.

import { isHubCommand } from './commands.js';
import {
  initialModel, reduce, makeEvent, nextStep, normalizeTheme, nextTheme, THEME_KEY, beginSwitch, undoSwitch,
  addDraft, dropDrafts, patchDraft, nameFromText, agentMail,
} from './state.js';
import { waitingKeys, waitKey, SILENT_DEFAULT_MIN } from './attention.js';
import { createNotifier } from './notify.js';
import { t } from './strings.js';
import { createView } from './view.js';
import { createQueue, isBusy } from './queue.js';
import { uploadImages, messageInput } from './attachments.js';
import { chooseMode, createTransport, parseAgentRegistry, loadModelMetadata } from './transport.js';
import { createDaemonSettings, daemonAgentAllowed, daemonRequest } from './daemon-settings.js';
import { createSettings, createSettingsApi } from './settings.js';
import { createProjectsApi } from './projects-api.js';
import { environmentDaemon, hasDaemonSource, missingDaemonSource } from './projects.js';
import { routeSignal, normalizeRoute, parseRouteState } from './routes.js';
import { canopusSignal } from './canopus-task.js';
import { createLoading } from './loading.js';
import { createSearchUi } from './search-ui.js';
import { createDelivery, retryOffline, safeError } from './delivery.js';

let inventoryRequest;
function refreshDaemons() {
  if (!inventoryRequest) {
    inventoryRequest = daemonRequest((...args) => fetch(...args)).then((data) => {
      if (Array.isArray(data?.daemons)) {
        const byId = new Map();
        const details = data.daemon_details ?? data.machines;
        for (const daemon of Array.isArray(details) ? details : []) {
          if (!daemon || ['expired', 'revoked'].includes(daemon.status)) continue;
          byId.set(daemon.id, daemon);
        }
        ui.daemonsLoaded = true; // инвентарь получен: черновик с проектом можно отправлять, не боясь уйти с хаба мимо демона
        const daemons = data.daemons.filter((id) => typeof id === 'string').map((id) => byId.get(id) || { id, status: 'checking' });
        if (JSON.stringify(daemons) !== JSON.stringify(ui.availableDaemons)) {
          ui.availableDaemons = daemons;
          render();
        }
      }
      return data;
    }).finally(() => { inventoryRequest = null; });
  }
  return inventoryRequest;
}

const FLASH_MS = 4000;
const TICK_MS = 1000;

const timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id),
};

function newId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Тема: выбор владельца живёт в localStorage (без внешних запросов); недоступное хранилище не ломает страницу.
function readTheme() {
  try { return normalizeTheme(globalThis.localStorage.getItem(THEME_KEY)); } catch { return normalizeTheme(); }
}
function saveTheme(value) {
  try {
    globalThis.localStorage.setItem(THEME_KEY, value);
  } catch { /* закрытое хранилище: выбор живёт до перезагрузки */ }
}
// Переключатель Worktree новой сессии: по умолчанию выключен, последний выбор помнится на уровне пульта.
const WORKTREE_KEY = 'canopus-console-draft-worktree';
function readWorktreePref() {
  try { return globalThis.localStorage.getItem(WORKTREE_KEY) === '1'; } catch { return false; }
}
function saveWorktreePref(on) {
  try { globalThis.localStorage.setItem(WORKTREE_KEY, on ? '1' : '0'); } catch { /* закрытое хранилище: выбор живёт до перезагрузки */ }
}
function applyTheme(value) {
  const root = document.documentElement;
  root.setAttribute('data-theme', value);
}

document.title = t('app.title');

// Внимание к сессии (задача 192.14): заголовок «(N) …», значок вкладки, уведомление и «динь»; выключатели помнятся в localStorage.
const notifier = createNotifier({
  doc: document, win: globalThis, storage: (() => { try { return globalThis.localStorage; } catch { return null; } })(),
  timers: { every: (fn, ms) => { const id = setInterval(fn, ms); return () => clearInterval(id); } },
  Notification: globalThis.Notification, AudioContext: globalThis.AudioContext || globalThis.webkitAudioContext,
  baseTitle: t('app.title'), blinkText: t('attn.tab_title'),
});

let model = initialModel();
const delivery = createDelivery((() => { try { return globalThis.localStorage; } catch { return null; } })());
const THREAD_DRAFT_KEY = 'canopus-console-new-thread';
let storedDraft = '';
try { storedDraft = globalThis.sessionStorage.getItem(THREAD_DRAFT_KEY) || ''; } catch { /* this tab can still keep its draft in memory */ }
let restoredDraft = null;
try {
  const saved = JSON.parse(storedDraft || 'null');
  if (typeof saved?.id === 'string' && saved.id) restoredDraft = saved;
} catch { /* ignore damaged draft storage */ }
// Pending first messages must remain reachable even if creation never reached the server.
for (const saved of [...delivery.sessions(), ...(restoredDraft ? [restoredDraft] : [])]) {
  if (model.sessions[saved.id]) continue;
  model = addDraft(model, { ...saved, now: saved.createdAt || Date.now() });
  model = patchDraft(model, saved.id, { route: saved.route, worktree: saved.worktree, sourceBranch: saved.sourceBranch || '', environmentPath: saved.environmentPath || '', source: saved.source || null, approvals: saved.approvals || {} });
}
let status = { state: 'connecting' };
const UNREAD_KEY = 'canopus-console-unread';
const PINS_KEY = 'canopus-console-session-pins';
function readPins() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(PINS_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function savePins(value) {
  try { globalThis.localStorage.setItem(PINS_KEY, JSON.stringify(value)); } catch { /* выбор живёт до перезагрузки */ }
}
function readUnread() {
  try {
    const v = JSON.parse(globalThis.localStorage.getItem(UNREAD_KEY) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}
function saveUnread(value) {
  try { globalThis.localStorage.setItem(UNREAD_KEY, JSON.stringify(value)); } catch { /* закрытое хранилище: пометки живут до перезагрузки */ }
}
// UI viewing state for delivered letters; separate from the agent's mailbox.
const UNVIEWED_MAIL_KEY = 'canopus.unviewed-mail';
function readUnviewedMail() {
  try {
    const value = JSON.parse(globalThis.localStorage.getItem(UNVIEWED_MAIL_KEY) || '{}');
    return Object.fromEntries(Object.entries(value).filter(([, ids]) => Array.isArray(ids))
      .map(([id, ids]) => [id, [...new Set(ids.filter(key => typeof key === 'string'))]]));
  } catch { return {}; }
}
function saveUnviewedMail() {
  try { globalThis.localStorage.setItem(UNVIEWED_MAIL_KEY, JSON.stringify(ui.unviewedMail)); } catch { /* view state still works in memory */ }
}
// ссылка на сессию (#s=<id>): после загрузки журнала страница её открывает
const LAST_THREAD_KEY = 'canopus.last-session';
function readLastThread() {
  try { return globalThis.localStorage.getItem(LAST_THREAD_KEY); } catch { return null; }
}
let savedThreadId = readLastThread();

function linkedThread() {
  const match = /^#s=(.+)$/.exec(globalThis.location?.hash || '');
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}
function replaceThreadHash(trace) {
  const location = globalThis.location;
  if (!location || !globalThis.history?.replaceState) return;
  const hash = trace ? '#s=' + encodeURIComponent(trace) : '';
  if (location.hash === hash) return;
  globalThis.history.replaceState(globalThis.history.state, '', location.pathname + location.search + hash);
}
const ui = {
  interruptPending: new Set(),
  terminalAuth: new Map(),
  historyPending: new Set(),
  historyPreview: new Set(),
  sidePanel: null,
  split: null, // вторая лента рядом с текущей (разделённый вид): { id, turn, role }
  restoreQueued: new Map(),
  selected: null, projects: null, availableDaemons: [], pane: 'list', flash: '', flashTone: 'error', awaiting: linkedThread(), theme: readTheme(), pins: readPins(), unread: readUnread(), unviewedMail: readUnviewedMail(), acked: {}, silentMin: SILENT_DEFAULT_MIN, notify: { bell: notifier.bellOn(), sound: notifier.soundOn(), denied: false },
};
// A failed first create has no server row to select. Reopen its saved local copy on reload;
// an explicit session link always takes precedence. This never resends anything.
if (!ui.awaiting) {
  const recovery = delivery.sessions().at(-1);
  ui.awaiting = restoredDraft?.id || savedThreadId || recovery?.id || null;
}
applyTheme(ui.theme);

const ctx = { newId, now: () => Date.now() };
ui.handoffStatus = new Map();
ui.modelProbes = new Map();
ui.approvalErrors = new Map();
ui.approvalOffers = new Map();
ui.routeResets = new Map();
const pendingHandoffApprovals = new Map();
let view = null;
let queued = false;
let transport = null;
let poolInfo = {};
let agentList = [];
let defaultAgentId = "";
let modelMetadata = { status: 'unavailable', reason: 'metadata_not_loaded', family: '', models: [] };
// fetch берётся при каждом вызове: в режиме ?mock=1 страница подменяет globalThis.fetch уже после старта
const projectsApi = createProjectsApi(() => globalThis.fetch.bind(globalThis), t('projects.offline'));
const loading = createLoading({ timers, projects: () => projectsApi.list(), changed() {
  ui.loading = loading.state;
  ui.projects = loading.state.projects.data;
  if (view) render();
} });
ui.loading = loading.state;

async function loadProjects() {
  await loading.loadProjects();
}

// Сессия, созданная первым сообщением, должна появиться. Таймаут не меняет её id: возможен поздний ответ.
const CREATE_WAIT_MS = 10000;
function watchCreated(trace) {
  timers.set(() => {
    if (model.sessions[trace] && !model.sessions[trace].draft) return;
    flash(t('chat.create_timeout', { n: CREATE_WAIT_MS / 1000 }));
    // Never invent a new session id on timeout: the old create may still arrive.
    ui.awaiting = null;
    ui.selected = trace;
    ui.pane = 'chat';
    render();
  }, CREATE_WAIT_MS);
}

let threadTransportReady = false;
const requestedHistory = new Set();
const warmedHistory = new Set();
const requestedPreview = new Set();
const attemptedPreview = new Set();
const previewVersion = new Map();

function applyThreadIndex(entries, refreshHistory = true) {
  for (const event of entries) {
    if (event?.kind !== 'session_created' || typeof event.trace !== 'string') continue;
    const previous = model.sessions[event.trace];
    if (!previous || previous.draft) model = reduce(model, event);
    else {
      const { name, agent, folder, project_id, rank, task_number, task_title, task_state, list_status, list_wait_key, waiting_reason } = event.input;
      model = { ...model, sessions: { ...model.sessions, [event.trace]: {
        ...previous, name, agent, folder, projectId: project_id, rank,
        archived: event.input.archived === true,
        parent: event.input.sidebar_parent ?? event.input.parent ?? '',
        parentChanged: typeof event.input.sidebar_parent === 'string',
        workspaceBase: event.input.workspace_base || '', workspaceState: event.input.workspace_state || '',
        indexTaskNumber: task_number || '', indexTaskTitle: task_title || '', indexTaskState: task_state || '',
        ...(ui.historyPending.has(event.trace) ? { indexStatus: list_status, indexWaitKey: list_wait_key, waitingReason: waiting_reason || '' } : {}),
        updatedAt: Math.max(previous.updatedAt, event.time),
      } } };
    }
    if (refreshHistory || !previous || previous.draft) ui.historyPending.add(event.trace);
  }
}

function replayHistory(trace, entries) {
  let history = { ...initialModel(), catalog: model.catalog };
  const seen = Object.create(null);
  for (const event of entries) {
    if (event.trace !== trace || seen[event.id]) continue;
    // The reducer normally copies the growing seen map. A replay owns its map
    // and collects only the new marker returned by each event.
    history = reduce({ ...history, seen: {} }, event);
    Object.assign(seen, history.seen);
  }
  const replayed = history.sessions[trace];
  if (!replayed) return false;
  const previous = model.sessions[trace];
  const { indexTaskNumber, indexTaskTitle, indexTaskState, taskDetails } = previous || {};
  model = { ...model, seen: { ...model.seen, ...seen }, sessions: {
    ...model.sessions, [trace]: {
      ...replayed,
      indexTaskNumber: indexTaskNumber || replayed.indexTaskNumber,
      indexTaskTitle: indexTaskTitle || replayed.indexTaskTitle,
      indexTaskState: indexTaskState || replayed.indexTaskState,
      taskDetails: taskDetails || replayed.taskDetails,
    },
  } };
  return true;
}

function requestHistoryPreview(trace) {
  if (attemptedPreview.has(trace) || ui.historyPreview.has(trace)) return;
  attemptedPreview.add(trace);
  requestedPreview.add(trace);
  fetch('/api/session-history/' + encodeURIComponent(trace), { cache: 'no-store', signal: AbortSignal.timeout(3500) })
    .then(response => response.ok ? response.json() : null)
    .then(preview => {
      const entries = Array.isArray(preview) ? preview : preview?.entries;
      if (!ui.historyPending.has(trace) || !model.sessions[trace] || !Array.isArray(entries)) return;
      const previous = model.sessions[trace];
      if (replayHistory(trace, entries)) {
        const session = model.sessions[trace];
        if (previous.routeStep >= 0 || preview?.route) {
          const routeState = previous.routeStep >= 0 ? previous.routeState : parseRouteState(preview.route);
          model = { ...model, sessions: { ...model.sessions, [trace]: { ...session, route: routeState.route, routeState, routeStep: previous.routeStep } } };
        }
        ui.historyPreview.add(trace);
        previewVersion.set(trace, { count: entries.length, last: entries.at(-1)?.id, delta: true });
        render();
      }
    }).catch(() => { /* The authoritative history request remains available. */ })
    .finally(() => {
      requestedPreview.delete(trace);
      if (ui.selected === trace || ui.sidePanel?.id === trace || ui.restoreQueued.has(trace)) requestHistory(trace);
      render();
    });
}

function requestHistory(trace) {
  if (!ui.historyPending.has(trace)) return;
  requestHistoryPreview(trace);
  if (!threadTransportReady || requestedHistory.has(trace)) return;
  if (requestedPreview.has(trace)) {
    // Start authoritative recovery while HTTP still loads the transcript preview.
    if (!warmedHistory.has(trace) && transport.send(makeEvent('session_warm', trace, 0, {}, ctx))) warmedHistory.add(trace);
    return;
  }
  if (transport.send(makeEvent('session_history_get', trace, 0, previewVersion.get(trace) || {}, ctx))) requestedHistory.add(trace);
}

function draw() {
  if (!queued) return;
  queued = false;
  // сессию удалили (здесь или в другом окне): открытый чат закрывается
  if (ui.selected && ui.selected !== ui.awaiting && !model.sessions[ui.selected]) { ui.selected = null; ui.pane = 'list'; }
  if (ui.awaiting && model.sessions[ui.awaiting]) {
    ui.selected = ui.awaiting;
    ui.pane = 'chat';
    ui.awaiting = null;
    replaceThreadHash(ui.selected);
  }
  // открытая и видимая сессия, которая ждёт, считается замеченной: подсветка в списке гаснет
  const viewing = typeof document.hasFocus === 'function' ? document.hasFocus() && !document.hidden : !document.hidden;
  const opened = ui.selected ? model.sessions[ui.selected] : undefined;
  const draftToKeep = opened?.draft ? opened : Object.values(model.sessions).find(session => session.draft);
  const snapshot = draftToKeep ? JSON.stringify(savedThread(draftToKeep.id)) : '';
  if (snapshot !== storedDraft) {
    storedDraft = snapshot;
    try {
      if (snapshot) globalThis.sessionStorage.setItem(THREAD_DRAFT_KEY, snapshot);
      else globalThis.sessionStorage.removeItem(THREAD_DRAFT_KEY);
    } catch { /* the draft is still in the current tab */ }
  }
  if (opened && ui.pane === 'chat' && ui.unviewedMail[opened.id]?.length) {
    ui.unviewedMail = { ...ui.unviewedMail, [opened.id]: [] };
    saveUnviewedMail();
  }
  if (viewing && opened && !opened.draft) {
    const key = waitKey(opened);
    if (key !== '' && ui.acked[opened.id] !== key) ui.acked = { ...ui.acked, [opened.id]: key };
  }
  if (opened && !opened.draft && savedThreadId !== opened.id) {
    savedThreadId = opened.id;
    try { globalThis.localStorage.setItem(LAST_THREAD_KEY, opened.id); } catch { /* storage unavailable */ }
  }
  const all = Object.values(model.sessions);
  for (const x of all) { const m = x.routeState && x.routeState.canopus ? x.routeState.canopus.silentMinutes : -1; if (m >= 0) { ui.silentMin = m; break; } }
  const names = {};
  for (const x of all) names[x.id] = x.name;
  notifier.update(waitingKeys(all, ui.acked), names, ui.selected || '');
  ui.notify = { bell: notifier.bellOn(), sound: notifier.soundOn(), denied: ui.notify.denied };
  requestHistory(ui.selected);
  if (ui.sidePanel && ui.sidePanel.source === ui.selected) requestHistory(ui.sidePanel.id);
  if (ui.split && ui.split.id !== ui.selected) requestHistory(ui.split.id);
  for (const trace of ui.restoreQueued.keys()) if (trace !== ui.selected) requestHistory(trace);
  view.render(model, ui, status);
}

// Перерисовка склеивает близкие события в один кадр. Вторая страховка — таймер: в скрытой
// вкладке requestAnimationFrame не вызывается, и модель, уже обновлённая потоком, не
// доходила бы до экрана; таймер вызывает то же самое, кто первый — тот и рисует.
function render() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(draw);
  timers.set(draw, 60);
}

globalThis.addEventListener('hashchange', () => {
  const trace = linkedThread();
  if (!trace) return;
  if (model.sessions[trace]) handlers.onSelect(trace);
  else { ui.awaiting = trace; render(); }
});

function flash(text, tone = 'error') {
  ui.flash = text;
  ui.flashTone = tone;
  render();
  timers.set(() => { ui.flash = ''; render(); }, FLASH_MS);
}

function send(kind, trace, step, input) {
  const ok = transport.send(makeEvent(kind, trace, step, input, ctx));
  if (!ok) flash(t('conn.send_failed'));
  return ok;
}

const pendingArchives = new Set();

function archiveThread(trace, archived, confirmedDescendants = []) {
  const session = model.sessions[trace];
  if (!session || session.archived === archived || pendingArchives.has(trace)) return;
  if (archived) pendingArchives.add(trace);
  if (!send('session_archive', trace, nextStep(model, trace), { archived, confirmed_descendants: confirmedDescendants })) pendingArchives.delete(trace);
}

function undoArchive(archivedIds) {
  const pending = new Set(archivedIds.filter(id => model.sessions[id]?.archived));
  while (pending.size) {
    const restored = pending.size;
    for (const id of pending) {
      if (pending.has(model.sessions[id].lifecycleOwner)) continue;
      archiveThread(id, false);
      pending.delete(id);
    }
    if (pending.size === restored) break;
  }
}

function savedThread(trace) {
  const s = model.sessions[trace];
  return s ? { id: trace, agent: s.agent, projectId: s.projectId, project: s.project, folder: s.folder, branch: s.branch,
    daemonId: s.daemonId, parent: s.parent || '', sourceThread: s.sourceThread || '', originKind: s.originKind || '', forkSequence: s.forkSequence, lifecycleOwner: s.lifecycleOwner || '',
    route: normalizeRoute(s.route), worktree: s.worktree === true, sourceBranch: s.sourceBranch || '', environmentPath: s.environmentPath || '', source: s.source || null, approvals: s.approvals || {}, createdAt: s.createdAt } : null;
}
// origin — id элемента очереди, из которого ушло сообщение: страница рисует его тем же узлом, что и очередь.
function sendMessage(trace, text, images = [], reserved = null, urgent = false, asText = false, origin = '') {
  if (reserved) return attemptMessage({ ...reserved, trace, text, images, asText });
  const input = messageInput(newId(), text, images);
  if (urgent) input.urgent = true;
  if (asText) input.as_text = true;
  const event = makeEvent('user_message', trace, nextStep(model, trace), input, ctx);
  if (!delivery.add(event, savedThread(trace), 'sending', origin)) {
    flash(t('delivery.storage'));
    return false;
  }
  return attemptMessage({ id: event.id, trace, text, images, clientTurn: event.input.turn, urgent, asText });
}

function attemptMessage(item, attempt = 0) {
  const { trace, id, images } = item;
  function offline() {
    retryOffline(delivery, timers, trace, id, attempt, retryMessage, render);
    render();
    return true;
  }
  function transmit(uploaded) {
    if (!delivery.items(trace).some(r => r.id === id && r.state === 'sending')) return true;
    const input = messageInput(item.clientTurn || newId(), item.text, uploaded);
    if (item.urgent) input.urgent = true;
    if (item.asText) input.as_text = true;
    const event = makeEvent('user_message', trace, nextStep(model, trace), input, ctx);
    event.id = id;
    try {
      if (!transport.send(event)) return offline();
      timers.set(() => {
        if (delivery.items(trace).some(r => r.id === id && r.state === 'sending')) {
          delivery.unknown(id);
          render();
        }
      }, 10000);
    } catch { delivery.unknown(id); }
    render();
    return true;
  }
  if (!images.length) return transmit([]);
  if (!transport.isConnected()) return Promise.resolve(offline());
  delivery.uploading(id);
  return uploadImages(trace, images, postImage, (index, image) => delivery.imageUploaded(id, index, image)).then(up => {
    if (!delivery.uploadComplete(id)) return true;
    if (up.ok) return transmit(up.images);
    delivery.failed(id, up.error);
    flash(t('images.upload_failed', { name: up.name, reason: safeError(up.error) }));
    render();
    return true; // The delivery card owns this message, including one taken from the queue.
  });
}

function canRetryMessage(trace) {
  const session = model.sessions[trace];
  return session && !session.draft && !ui.historyPending.has(trace) && !ui.interruptPending.has(trace) && !isBusy(session.state)
    && !session.pendingQuestion && !['preparing', 'selected', 'deferred', 'applying'].includes(ui.handoffStatus.get(trace)?.phase);
}

function retryMessage(item, attempt = 0) {
  if (canRetryMessage(item.trace)) return attemptMessage(item, attempt);
  retryOffline(delivery, timers, item.trace, item.id, attempt, retryMessage, render);
  render();
}

// The confirmed selection stays local until the owner sends a message.
async function prepareHandoff(trace, choice, text, images, asText = false) {
  const up = images.length ? await uploadImages(trace, images, postImage) : { ok: true, images: [] };
  if (!up.ok) {
    flash(t('images.upload_failed', { name: up.name, reason: safeError(up.error) }));
    return false;
  }
  const event = makeEvent('user_message', trace, nextStep(model, trace), {
    ...messageInput(newId(), text, up.images), handoff: choice.source, ...(asText ? { as_text: true } : {}),
  }, ctx);
  if (!delivery.add(event, savedThread(trace))) {
    flash(t('delivery.storage'));
    return false;
  }
  return new Promise(resolve => {
    const finish = (ok, message, retryable = false) => {
      timers.clear(timer);
      const nextSource = ui.handoffStatus.get(trace)?.nextSource;
      if (ok) ui.handoffStatus.delete(trace);
      else ui.handoffStatus.set(trace, { ...choice, phase: 'error', message, retryable });
      const queued = pendingHandoffApprovals.get(trace);
      pendingHandoffApprovals.delete(trace);
      if (queued) for (const [family, value] of queued) {
        send('session_setting', trace, nextStep(model, trace), { family, setting: 'mode', value });
      }
      if (nextSource) ui.handoffStatus.set(trace, { phase: 'deferred', source: nextSource });
      resolve(ok);
      render();
    };
    const timer = timers.set(() => {
      delivery.unknown(event.id);
      finish(false, t('handoff.unconfirmed'));
    }, 370000);
    ui.handoffStatus.set(trace, { ...choice, phase: 'preparing', clientId: event.id, finish });
    try {
      if (transport.send(event)) { render(); return; }
      delivery.failed(event.id, 'offline');
    } catch { delivery.unknown(event.id); }
    finish(false, t('handoff.unconfirmed'));
  });
}

// Ход, названный хабом, -> id записи доставки (378): страница рисует сообщение истории тем же узлом, что и отправку.
const deliveryTurns = new Map();

// Очередь сообщений (Enter при работающем агенте): живёт только в странице, по сессиям, FIFO.
const queue = createQueue();
let checkoutInProgress = null;
let checkoutChoice = Object.create(null);

function connectDraftDaemon(trace, project, daemonId, worktree) {
  if (checkoutInProgress) return Promise.resolve(false);
  checkoutInProgress = (async () => {
    const path = await view.openDraftCheckout(project, daemonId, checkoutChoice);
    if (!path) {
      flash('Подключение отменено. Черновик сохранён.');
      return false;
    }
    if (model.sessions[trace]?.projectId !== project.id || !model.sessions[trace]?.draft) return false;
    await loadProjects();
    if (model.sessions[trace]?.projectId !== project.id || !model.sessions[trace]?.draft) return false;
    const updated = ui.projects?.find(item => item.id === project.id);
    if (!hasDaemonSource(updated || project, daemonId)) {
      flash('Checkout сохранён. Не удалось обновить список проектов. Повторите запуск.');
      return false;
    }
    handlers.onDraftDaemon(trace, daemonId, worktree);
    return true;
  })().finally(() => { checkoutInProgress = null; });
  return checkoutInProgress;
}

/** Ход закончился — следующее сообщение очереди уходит как обычная отправка; сессии нет в модели — очередь сброшена. */
function restoreTarget(session) {
  return JSON.stringify([session.agent, session.source, normalizeRoute(session.route)]);
}

const waitingRoute = new Set();
function sendAfterRestore(trace, text, images, asText) {
  const session = model.sessions[trace];
  if (!ui.historyPreview.has(trace) || !session || !text || images.length || ui.restoreQueued.has(trace)) return false;
  if (session.source?.family && session.source.family !== session.agent) return false;
  const input = messageInput(newId(), text, []);
  if (asText) input.as_text = true;
  const event = makeEvent('user_message', trace, 0, input, ctx);
  if (!delivery.add(event, savedThread(trace), 'waiting_restore')) {
    flash(t('delivery.storage'));
    return false;
  }
  ui.restoreQueued.set(trace, { id: event.id, target: restoreTarget(session) });
  render();
  return true;
}

function drainRestoreQueue() {
  const sent = new Set();
  for (const [trace, queued] of ui.restoreQueued) {
    if (ui.historyPending.has(trace) || waitingRoute.has(trace) || !threadTransportReady) continue;
    const session = model.sessions[trace];
    if (session && (isBusy(session.state) || session.pendingQuestion || session.workspaceState)) continue;
    ui.restoreQueued.delete(trace);
    if (!session || restoreTarget(session) !== queued.target
        || ['preparing', 'selected'].includes(ui.handoffStatus.get(trace)?.phase)) {
      delivery.failed(queued.id, t('delivery.restore_target_changed'));
      continue;
    }
    const item = delivery.beginRetry(queued.id, 'waiting_restore');
    if (item) { sendMessage(trace, item.text, [], item, false, item.asText); sent.add(trace); }
    else delivery.failed(queued.id, t('delivery.storage'));
  }
  return sent;
}

function applyDeferredSource(trace) {
  const choice = ui.handoffStatus.get(trace);
  if (choice?.phase !== 'deferred') return true;
  const session = model.sessions[trace];
  if (!session) { ui.handoffStatus.delete(trace); return false; }
  if (session.workspaceState || isBusy(session.state) || session.pendingQuestion || ui.historyPending.has(trace) || ui.interruptPending.has(trace)) return false;
  if (needsContextHandoff(session, choice.source)) {
    ui.handoffStatus.set(trace, { ...choice, phase: 'selected', previous: session.agent });
    return true;
  }
  if (!send('session_source', trace, nextStep(model, trace), choice.source)) return false;
  ui.handoffStatus.set(trace, { phase: 'applying', source: choice.source });
  return true;
}

function sendModelProbe(trace, probe) {
  if (!threadTransportReady || probe.request || !model.sessions[trace]) return;
  const request = newId();
  const { family, model: selectedModel } = probe.source;
  if (!transport.send(makeEvent('model_probe', trace, 0, { family, model: selectedModel, request }, ctx))) return;
  probe.request = request;
  timers.set(() => {
    if (ui.modelProbes.get(trace) !== probe || probe.request !== request || probe.status !== 'checking') return;
    probe.status = 'unavailable';
    render();
  }, 35000);
}

function deliveryInFlight(trace) {
  return delivery.items(trace).some(item => ['sending', 'uploading', 'retrying', 'accepted'].includes(item.state));
}

function drain() {
  for (const [trace, probe] of ui.modelProbes) sendModelProbe(trace, probe);
  for (const trace of ui.handoffStatus.keys()) applyDeferredSource(trace);
  const justSent = drainRestoreQueue();
  queue.prune(model.sessions);
  for (const trace of queue.traces()) {
    const session = model.sessions[trace];
    if (justSent.has(trace) || ui.restoreQueued.has(trace) || ui.historyPending.has(trace) || ui.interruptPending.has(trace) ||
      session?.providerPaused || session?.pendingQuestion || session?.workspaceState || session?.routeState?.manualDraft != null || deliveryInFlight(trace)) continue;
    const phase = ui.handoffStatus.get(trace)?.phase;
    if (phase === 'preparing' || phase === 'deferred') continue;
    const item = queue.take(trace, session);
    if (item === undefined) continue;
    // в очереди лежит { text, images }: картинки уходят на сервер при выдаче, а не при постановке
    const images = item.images ?? [];
    const delivered = handlers.onSend(trace, item.text, images, false, item.asText, item.id);
    if (typeof delivered?.then !== 'function') {
      if (!delivered) queue.restore(trace, item);
    } else {
      Promise.resolve(delivered).then((ok) => { if (!ok) { queue.restore(trace, item); render(); } }, () => { queue.restore(trace, item); render(); });
    }
  }
}

// Картинка сообщения уходит на сервер сырыми байтами (не через WebSocket: тот несёт строки, а мегабайт текстом хаб читал бы десятки секунд).
async function postImage(trace, item) {
  const response = await fetch(`/api/session-image/${encodeURIComponent(trace)}`, {
    method: 'POST', headers: { 'Content-Type': item.type }, body: item.blob, cache: 'no-store',
  });
  if (!response.ok) {
    let reason = `${response.status}`;
    try { reason = (await response.json()).error || reason; } catch { /* тело не JSON: остаётся код */ }
    throw new Error(reason);
  }
  const data = await response.json();
  return { n: data.n };
}
const signal = (trace, { kind, input }) => [kind, trace, nextStep(model, trace), input];

function needsContextHandoff(session, source) {
  if (!session || session.draft || !source?.family) return false;
  const preparation = normalizeRoute(session.route) === 'planning';
  const changedModel = source.model && source.model !== (session.source?.model || session.options?.modelId);
  const changedEffort = (source.effort || '') !== (session.source?.effort || session.options?.effort || '');
  const changedFamily = source.family !== session.agent;
  const hasHistory = session.messages.some((message) => message.role === 'user');
  if (preparation) return Boolean(changedFamily || changedModel || changedEffort);
  return Boolean(hasHistory && (changedFamily || (session.state === 'cancelled' && changedModel)));
}

function threadSideChats(source) {
  return Object.values(model.sessions).filter(s => s.sideChat && s.sourceThread === source && !s.archived)
    .sort((a, b) => b.createdAt - a.createdAt);
}

// Диалог глобального поиска (376): создаётся в start(), обработчик кнопки живёт на уровне модуля.
let searchDialog = null;
const handlers = {
  onRetryProjects() { loadProjects(); },
  onRetryThreads() { transport?.retry(); },
  onRetrySetup(trace) { send('session_retry_setup', trace, nextStep(model, trace), {}); },
  /** Id записи доставки, которую хаб записал в этот ход; '' — ход странице не знаком. */
  deliveryTurned(trace, turn) {
    const id = deliveryTurns.get(`${trace}\n${turn}`);
    if (id && deliveryTurns.size > 200) deliveryTurns.delete(deliveryTurns.keys().next().value);
    return id || '';
  },
  deliveryItems(trace) {
    return delivery.items(trace).map(item => ({ ...item, canRetry: delivery.canRetry(item.id) && Boolean(canRetryMessage(trace)) }));
  },
  onRetry(trace, id) {
    if (!canRetryMessage(trace)) return;
    const item = delivery.beginRetry(id);
    if (item) {
      queue.resume(trace);
      retryMessage(item);
    }
  },
  onForgetDelivery(id) {
    if (!delivery.forget(id)) return;
    for (const [trace, item] of ui.restoreQueued) if (item.id === id) ui.restoreQueued.delete(trace);
    render();
  },
  queued(trace) { return queue.count(trace); },
  queuePaused(trace) { return queue.paused(trace); },
  onQueue(trace, text, images = [], asText = false) {
    queue.push(trace, { text, images, asText });
    render();
    drain();
    return true;
  },
  queuedItems(trace) { return queue.items(trace); },
  /** «Вернуть на редактирование»: сообщение уходит из очереди, страница кладёт его в поле. */
  onUnqueueAt(trace, index) {
    const item = queue.removeAt(trace, index);
    render();
    return item;
  },
  onSendNow(trace, index) {
    if (ui.interruptPending.has(trace) || deliveryInFlight(trace)) return;
    const item = queue.removeAt(trace, index);
    if (!item) return;
    const urgent = isBusy(model.sessions[trace]?.state);
    const sent = handlers.onSend(trace, item.text, item.images, urgent, item.asText, item.id);
    const finish = (ok) => {
      if (!ok) queue.restore(trace, item, index);
      render();
    };
    if (typeof sent?.then === 'function') sent.then(finish, () => finish(false));
    else finish(sent);
  },
  onSelect(trace) {
    ui.awaiting = null;
    if (ui.split?.id === trace) ui.split = null; // поток открыт в основной ленте — вторая не нужна
    ui.selected = trace;
    ui.pane = 'chat';
    replaceThreadHash(trace);
    ui.unviewedMail = { ...ui.unviewedMail, [trace]: [] };
    saveUnviewedMail();
    if (ui.unread[trace]) { ui.unread = { ...ui.unread, [trace]: false }; saveUnread(ui.unread); }
    requestHistory(trace);
    render();
  },
  async onBell() {
    const on = await notifier.setBell(!notifier.bellOn());
    ui.notify = { bell: on, sound: notifier.soundOn(), denied: !on && typeof globalThis.Notification === 'function' && globalThis.Notification.permission === 'denied' };
    render();
  },
  onSound() { notifier.setSound(!notifier.soundOn()); render(); },
  onUnread(trace, on) { ui.unread = { ...ui.unread, [trace]: on }; saveUnread(ui.unread); render(); },
  onReparentThread(trace, parent) { return send('session_reparent', trace, nextStep(model, trace), { parent }); },
  onMoveThread(trace, projectId) { send('session_move', trace, nextStep(model, trace), { project_id: projectId }); },
  onWorktreeLifecycle(trace, action) { send('session_worktree_lifecycle', trace, nextStep(model, trace), { action }); },
  onArchiveThread: archiveThread,
  onOwnerAction(trace, action, proposal = 0) {
    return send('owner_action', trace, nextStep(model, trace), { action, proposal });
  },
  onReorderThreads(ids) { if (ids.length > 0) send('session_reorder', ids[0], nextStep(model, ids[0]), { ids }); },
  // порядок проектов: страница показывает его сразу, сервер запоминает для всех страниц
  async onReorderProjects(ids) {
    const byId = new Map((ui.projects || []).map((p) => [p.id, p]));
    ui.projects = [...ids.map((id) => byId.get(id)).filter(Boolean), ...(ui.projects || []).filter((p) => !ids.includes(p.id))];
    render();
    const r = await projectsApi.order(ids);
    if (!r.ok) flash(t('projects.order_failed', { reason: r.error }));
    loadProjects();
  },
  onBack() { ui.pane = 'list'; replaceThreadHash(null); render(); },
  onOpenSearch() { searchDialog?.open(); },
  onCloseSplit() { ui.split = null; render(); },
  // «+» у проекта: пустой чат новой сессии; на сервер она уходит с первым сообщением (задача 192)
  onNewChild(trace) {
    const parent = model.sessions[trace];
    if (parent && !parent.draft) handlers.onNewToggle(true, parent.projectId, parent);
  },
  onContinueThread(trace) {
    const source = model.sessions[trace];
    if (source && !source.draft) handlers.onNewToggle(true, source.projectId, null, source);
  },
  onOpenSideChat(source, sequence, quote = '') {
    if (!model.sessions[source] || model.sessions[source].archived || model.sessions[source].sideChat) return;
    const previous = ui.sidePanel;
    const id = previous?.source === source && previous.error && !model.sessions[previous.id]
      && previous.sequence === sequence && previous.quote === quote ? previous.id : newId();
    ui.sidePanel = { source, id, sequence, quote, pending: true, error: '', notice: '' };
    handlers.onRetrySideChat();
  },
  onRetrySideChat() {
    const panel = ui.sidePanel;
    if (!panel) return;
    panel.pending = true;
    panel.error = '';
    if (!send('side_chat_open', panel.id, 0, {
      source_thread: panel.source, quote: panel.quote, ...(panel.sequence ? { source_seq_end: panel.sequence } : {}),
    })) {
      panel.pending = false;
      panel.error = t('conn.send_failed');
    } else {
      timers.set(() => {
        if (ui.sidePanel !== panel || model.sessions[panel.id] || !panel.pending) return;
        panel.pending = false;
        panel.error = t('chat.create_timeout', { n: 10 });
        render();
      }, 10000);
    }
    render();
  },
  onToggleSideChat(source) {
    if (ui.sidePanel?.source === source) { handlers.onCloseSideChat(); return; }
    const previous = threadSideChats(source)[0];
    if (previous) handlers.onSelectSideChat(source, previous.id);
    else handlers.onOpenSideChat(source);
  },
  onSelectSideChat(source, id) {
    const side = model.sessions[id];
    if (!side?.sideChat || side.sourceThread !== source || side.archived) return;
    ui.sidePanel = { source, id, quote: side.sideChat.quote, pending: false, error: '', notice: '' };
    requestHistory(id);
    render();
  },
  onCloseSideChat() { ui.sidePanel = null; render(); },
  onForwardSideReply(trace, turn) {
    const panel = ui.sidePanel;
    if (panel?.id !== trace) return;
    if (send('side_chat_forward', trace, 0, { turn })) {
      panel.notice = 'Ответ передаётся в основной поток…';
      render();
    }
  },
  onForkThread(trace, sequence) {
    const source = model.sessions[trace];
    if (!source || source.draft || !Number.isSafeInteger(sequence) || !sequence) return;
    handlers.onNewToggle(true, source.projectId, null, source);
    model = patchDraft(model, ui.selected, { originKind: 'fork', forkSequence: sequence });
    render();
  },
  onNewToggle(open, projectId = '', parent = null, continuation = null) {
    checkoutChoice = Object.create(null);
    if (open && picked.mode === 'ws') {
      refreshDaemons().catch(() => {});
      loadProjects();
    }
    if (!open) {
      model = dropDrafts(model);
      if (ui.selected && !model.sessions[ui.selected]) ui.selected = null;
      render();
      return;
    }
    const project = (ui.projects || []).find((p) => p.id === projectId);
    const source = parent || continuation;
    const folder = project?.folders.find(item => item.path === source?.folder) || project?.folders[0];
    const agent = continuation?.agent || project?.defaultAgent || defaultAgentId || agentList.find(a => !a.disabled)?.id || '';
    const id = newId();
    model = addDraft(dropDrafts(model), {
      id, agent, projectId: project ? project.id : '', project: project ? project.name : '', folder: folder ? folder.path : '', branch: folder && folder.branch ? folder.branch : '', worktree: Boolean(project) && (Boolean(parent) || readWorktreePref()), parent: parent?.id || '',
      daemonId: source?.daemonId || '', sourceThread: continuation?.id || '', originKind: continuation ? 'handoff' : '', now: Date.now(),
    });
    if (continuation && project && continuation.daemonId && continuation.workspaceBase && !continuation.workspaceState) {
      model = patchDraft(model, id, { environmentPath: continuation.workspaceCwd, worktree: false });
    }
    ui.awaiting = null;
    ui.selected = id;
    ui.pane = 'chat';
    render();
  },
  onDraftProject(trace, projectId) {
    checkoutChoice = Object.create(null);
    const project = (ui.projects || []).find((p) => p.id === projectId);
    const folder = project && project.folders[0] ? project.folders[0] : null;
    model = patchDraft(model, trace, {
      projectId: project ? project.id : '', project: project ? project.name : '', folder: folder ? folder.path : '', branch: folder && folder.branch ? folder.branch : '', daemonId: '', worktree: Boolean(project) && model.sessions[trace]?.worktree === true,
    });
    render();
  },
  onDraftEnvironmentPath(trace, daemonId, path) {
    model = patchDraft(model, trace, { daemonId, worktree: false, sourceBranch: '', environmentPath: path });
    render();
  },
  onDraftEnvironmentBranch(trace, branch) {
    model = patchDraft(model, trace, { sourceBranch: branch });
    render();
  },
  onDraftDaemon(trace, daemonId, worktree) {
    const draft = model.sessions[trace];
    model = patchDraft(model, trace, {
      daemonId,
      ...(typeof worktree === 'boolean' ? {
        worktree,
        environmentPath: '',
        sourceBranch: draft?.daemonId === daemonId && worktree ? draft.sourceBranch : '',
      } : {}),
    });
    render();
  },
  onConnectDraftDaemon(trace, daemonId, worktree) {
    const project = ui.projects?.find(item => item.id === model.sessions[trace]?.projectId);
    if (project && model.sessions[trace]?.draft) {
      handlers.onDraftDaemon(trace, daemonId, worktree);
      connectDraftDaemon(trace, project, daemonId, worktree);
    }
  },
  onDraftFolder(trace, path) {
    const d = model.sessions[trace];
    const project = d && (ui.projects || []).find((p) => p.id === d.projectId);
    const folder = project && project.folders.find((f) => f.path === path);
    if (folder) { model = patchDraft(model, trace, { folder: folder.path, branch: folder.branch || '' }); render(); }
  },
  onDraftProjectCreated(trace, created) {
    const draft = model.sessions[trace];
    if (!draft || !draft.draft || ui.selected !== trace) return;
    checkoutChoice = Object.create(null);
    loadProjects().then(() => {
      if (ui.selected !== trace || model.sessions[trace] !== draft || !draft.draft) return;
      const project = (ui.projects || []).find((p) => p.id === created.id);
      if (!project) { flash(t('projects.create_failed', { reason: t('daemon.project_missing') })); return; }
      const local = (project.folders || []).find((item) => item.path === created.path);
      model = patchDraft(model, trace, {
        projectId: project.id, project: project.name, folder: local ? local.path : '', branch: local && local.branch ? local.branch : '',
        daemonId: created.daemonId, worktree: false, environmentPath: '', sourceBranch: '',
      });
      render();
    });
  },
  onRename(trace, name) {
    const clean = String(name).trim();
    if (clean) send('session_rename', trace, nextStep(model, trace), { name: clean });
  },
  onProjectsChanged() { loadProjects(); },
  onNotice(text, tone) { flash(text, tone); },
  onPin(trace, pinned) { ui.pins = { ...ui.pins, [trace]: pinned }; savePins(ui.pins); render(); },
  onTheme() {
    ui.theme = nextTheme(ui.theme);
    applyTheme(ui.theme);
    saveTheme(ui.theme);
    render();
  },
  onCopy(text) {
    const clip = globalThis.navigator && globalThis.navigator.clipboard;
    if (!clip || typeof clip.writeText !== 'function') { flash(t('chat.copy_failed')); return; }
    clip.writeText(text).then(() => flash(t('chat.copied'), 'info'), () => flash(t('chat.copy_failed')));
  },
  // Без картинок — как раньше, сразу. С картинками — сначала они на сервер по очереди, потом сообщение с их номерами.
  onSend(trace, text, images = [], urgent = false, asText = false, origin = '') {
    const sent = handlers.sendOwnerMessage(trace, text, images, urgent, asText, false, origin);
    const resume = ok => {
      if (ok && (asText || !isHubCommand(text))) queue.resume(trace);
      return ok;
    };
    if (typeof sent?.then === 'function') return sent.then(resume);
    resume(sent);
    return sent;
  },
  sendOwnerMessage(trace, text, images, urgent, asText, registryWaited = false, origin = '') {
    const draft = model.sessions[trace];
    if (!asText && isHubCommand(text) && draft && !draft.draft) return sendMessage(trace, text);
    if (ui.historyPending.has(trace)) return sendAfterRestore(trace, text, images, asText);
    if (ui.restoreQueued.has(trace) || !applyDeferredSource(trace)) return false;
    const choice = ui.handoffStatus.get(trace);
    if (choice?.phase === 'preparing') return false;
    if (choice?.phase === 'selected') {
      if (!draft || draft.agent !== choice.previous || isBusy(draft.state) || draft.pendingQuestion) return false;
      return prepareHandoff(trace, choice, text, images, asText);
    }
    if (choice?.phase === 'error') {
      if (!choice.retryable) return false;
      if (needsContextHandoff(draft, choice.source)) return prepareHandoff(trace, choice, text, images, asText);
      ui.handoffStatus.delete(trace);
    }
    if (needsContextHandoff(draft, draft?.source)) {
      if (draft.pendingQuestion || isBusy(draft.state)) return false;
      return prepareHandoff(trace, { previous: draft.agent, source: draft.source }, text, images, asText);
    }
    let reserved = null;
    if (draft && draft.draft) {
      // Задача 361: после загрузки страницы проекты и список демонов могут ещё не прийти; отправленный сейчас черновик
      // уйдёт с хаба без проекта и привязки к демону. Ждём их один раз, затем отправляем тем же текстом.
      if (!registryWaited && (draft.projectId || draft.daemonId) && (!ui.projects || !ui.daemonsLoaded)) {
        return Promise.all([ui.projects ? null : loadProjects(), ui.daemonsLoaded ? null : refreshDaemons().catch(() => null)])
          .then(() => handlers.sendOwnerMessage(trace, text, images, urgent, asText, true, origin));
      }
      // Подключение checkout ещё завершается (перечитывается список проектов): отправка ждёт его, а не теряется.
      if (checkoutInProgress) {
        return checkoutInProgress.then(() => handlers.sendOwnerMessage(trace, text, images, urgent, asText, registryWaited, origin));
      }
      const project = ui.projects?.find(item => item.id === draft.projectId);
      const daemonId = environmentDaemon(project, ui.availableDaemons, draft.daemonId);
      const daemon = ui.availableDaemons.find(entry => entry.id === daemonId);
      if (daemon?.status === 'offline' || daemon?.status === 'revoked') {
        flash(t('daemon.unavailable', { id: daemonId }));
        return false;
      }
      if (project && daemon && daemonId !== 'local' && !hasDaemonSource(project, daemonId)) {
        return connectDraftDaemon(trace, project, daemonId, draft.worktree).then(connected =>
          connected && handlers.sendOwnerMessage(trace, text, images, urgent, asText, false, origin));
      }
      if (project && ui.availableDaemons.length && !ui.availableDaemons.some(daemon =>
        (!draft.daemonId || daemon.id === draft.daemonId) && hasDaemonSource(project, daemon.id))) {
        flash(missingDaemonSource);
        return false;
      }
      if (!daemonAgentAllowed(daemon, draft.agent)) {
        flash(daemon.reason || 'Выберите агента, доступного на этом демоне.');
        return false;
      }
      // Protect the first message before even creating its session (creation may fail too).
      const event = makeEvent('user_message', trace, 0, { text, turn: newId(), images, ...(asText ? { as_text: true } : {}) }, ctx);
      if (!delivery.add(event, savedThread(trace))) { flash(t('delivery.storage')); return false; }
      reserved = { id: event.id, clientTurn: event.input.turn };
      // первое сообщение черновика: сначала создаётся сессия (проект, папка, агент), потом уходит сообщение
      const remote = Boolean(project && daemonId && daemonId !== 'local');
      const folderInfo = (((ui.projects || []).find((p) => p.id === draft.projectId) || { folders: [] }).folders).find((f) => f.path === draft.folder);
      const treeOk = !(folderInfo && folderInfo.repo === false); // папка не git: сессия создаётся без дерева
      const input = { name: nameFromText(text) || t('sessions.new_name_placeholder'), agent: draft.agent, route: normalizeRoute(draft.route), worktree: draft.worktree !== false && treeOk };
      if (draft.parent) input.parent = draft.parent;
      if (draft.lifecycleOwner) {
        input.lifecycle_owner = draft.lifecycleOwner;
        input.creation_client = reserved.id;
      }
      if (draft.sourceThread && ['handoff', 'fork'].includes(draft.originKind)) {
        input[draft.originKind === 'fork' ? 'fork_from' : 'continuation_from'] = draft.sourceThread;
        if (draft.originKind === 'fork' && draft.forkSequence) input.source_seq_end = draft.forkSequence;
        input.creation_client = reserved.id;
      }
      if (draft.source) input.source = draft.source;
      input.worktree = Boolean(draft.projectId && draft.folder) && input.worktree;
      input.workspace_explicit = true; // new UI always states the chosen place, unlike old journal defaults
      if (draft.projectId && draft.sourceBranch) input.source_branch = draft.sourceBranch;
      if (draft.daemonId || daemon?.transport === 'direct' || remote || (draft.parent && daemonId)) input.daemon_id = daemonId;
      if (draft.projectId && draft.environmentPath) {
        input.environment_mode = 'reuse';
        input.environment_path = draft.environmentPath;
      } else if (remote) {
        input.worktree = draft.worktree === true && input.route !== 'planning';
        input.environment_mode = input.worktree ? 'worktree' : 'checkout';
      }
      if (draft.approvals) input.approvals = draft.approvals;
      if (draft.projectId) {
        input.project = draft.project;
        input.project_id = draft.projectId;
        if (draft.folder) input.folder = draft.folder;
        if (draft.branch) input.branch = draft.branch;
      }
      model = dropDrafts(model, trace);
      let created = false;
      try { created = send('session_created', trace, 0, input); } catch { delivery.unknown(reserved.id); return false; }
      if (!created) {
        delivery.failed(reserved.id, 'offline');
        model = { ...model, sessions: { ...model.sessions, [trace]: draft } };
        render();
        return false;
      }
      ui.awaiting = trace;
      watchCreated(trace);
    }
    return sendMessage(trace, text, images, reserved, urgent, asText, origin);
  },
  onCancel(trace) {
    queue.pause(trace);
    render();
    const session = model.sessions[trace];
    const open = session ? session.messages.filter((m) => m.role === 'agent' && m.status === 'streaming').pop() : undefined;
    send('cancel', trace, nextStep(model, trace), open ? { turn: open.turn } : {});
  },
  onSwitchAgent(trace, agent) {
    if (model.sessions[trace] && model.sessions[trace].draft) { model = patchDraft(model, trace, { agent, source: null }); render(); return; }
    // Страница не ждёт сервера: сразу показывает значения новой семьи (каталог), а не остатки прежней (задача 192o).
    model = beginSwitch(model, trace, agent);
    render();
    if (!send('session_agent', trace, nextStep(model, trace), { agent })) {
      model = undoSwitch(model, trace);
      render();
    }
  },
  onChoose(trace, setting, value) {
    send('session_setting', trace, nextStep(model, trace), { setting, value });
  },
  onSource(trace, source) {
    const session = model.sessions[trace];
    if (!session || session.draft) return;
    const inFlight = ui.handoffStatus.get(trace);
    if (inFlight?.phase === 'preparing') {
      inFlight.nextSource = source;
      render();
      return;
    }
    const previousProbe = ui.modelProbes.get(trace);
    // The background probe uses the execution adapter. Preparation is
    // validated by the restricted adapter when sending the next message.
    const probeKey = normalizeRoute(session.route) !== 'planning' && source.family && source.model
      ? JSON.stringify([source.family, source.model]) : '';
    if (!probeKey) ui.modelProbes.delete(trace);
    else if (previousProbe?.key !== probeKey) {
      ui.modelProbes.set(trace, { key: probeKey, source, request: '', status: 'checking' });
      sendModelProbe(trace, ui.modelProbes.get(trace));
    }
    if (session.workspaceState || isBusy(session.state) || session.pendingQuestion || ui.historyPending.has(trace)) {
      ui.handoffStatus.set(trace, { phase: 'deferred', source });
      render();
      return;
    }
    if (needsContextHandoff(session, source)) {
      ui.handoffStatus.set(trace, { phase: 'selected', previous: session.agent, source });
      render();
      return;
    }
    if (send('session_source', trace, nextStep(model, trace), source)) {
      ui.handoffStatus.set(trace, { phase: 'applying', source });
      render();
    }
  },
  onApproval(trace, family, value) {
    const session = model.sessions[trace];
    if (!session) return;
    if (session.draft) {
      model = patchDraft(model, trace, { approvals: { ...(session.approvals || {}), [family]: value } });
      render();
      return;
    }
    if (ui.handoffStatus.get(trace)?.phase === 'preparing') {
      const queued = pendingHandoffApprovals.get(trace) || new Map();
      queued.set(family, value);
      pendingHandoffApprovals.set(trace, queued);
      flash(t('handoff.approval_queued'), 'info');
      return;
    }
    send('session_setting', trace, nextStep(model, trace), { family, setting: 'mode', value });
  },
  onTerminalAuth(kind, trace, input) { return send(kind, trace, nextStep(model, trace), input); },
  onAnswer(trace, answer) {
    return send('question_answer', trace, nextStep(model, trace), answer);
  },
  onPrepareTask(trace) {
    const draft = model.sessions[trace];
    if (!draft) return false;
    if (!draft.draft) return send('task_draft_save', trace, nextStep(model, trace), { base: '', text: '' });
    const project = ui.projects?.find(item => item.id === draft.projectId);
    const daemonId = environmentDaemon(project, ui.availableDaemons, draft.daemonId);
    const daemon = ui.availableDaemons.find(entry => entry.id === daemonId);
    if (['offline', 'revoked'].includes(daemon?.status) || !daemonAgentAllowed(daemon, draft.agent)) {
      flash(daemon?.reason || t('daemon.unavailable', { id: daemonId }));
      return false;
    }
    if (project && daemonId && daemonId !== 'local' && draft.worktree) {
      flash(t('taskDraft.remoteWorkspace'));
      return false;
    }
    const input = {
      name: t('taskDraft.title'), agent: draft.agent, route: 'planning', manual_draft: true,
      worktree: Boolean(project && draft.folder && draft.worktree), workspace_explicit: true,
    };
    if (input.worktree && draft.sourceBranch) input.source_branch = draft.sourceBranch;
    if (daemonId) input.daemon_id = daemonId;
    if (draft.projectId) {
      input.project_id = draft.projectId;
      input.project = draft.project;
      input.folder = draft.folder;
      if (draft.environmentPath) {
        input.environment_mode = 'reuse';
        input.environment_path = draft.environmentPath;
      } else if (daemonId && daemonId !== 'local') input.environment_mode = 'checkout';
    }
    if (draft.parent) input.parent = draft.parent;
    if (draft.lifecycleOwner) input.lifecycle_owner = draft.lifecycleOwner;
    if (draft.sourceThread && ['handoff', 'fork'].includes(draft.originKind)) {
      input[draft.originKind === 'fork' ? 'fork_from' : 'continuation_from'] = draft.sourceThread;
      if (draft.originKind === 'fork' && draft.forkSequence) input.source_seq_end = draft.forkSequence;
    }
    if (draft.source) input.source = draft.source;
    if (draft.approvals) input.approvals = draft.approvals;
    if (!send('session_created', trace, 0, input)) return false;
    watchCreated(trace);
    return true;
  },
  onSaveTaskDraft(trace, base, text) {
    return send('task_draft_save', trace, nextStep(model, trace), { base, text });
  },
  onStartTaskDraft(trace, base) {
    return send('task_draft_start', trace, nextStep(model, trace), { base, legacy: base === null, confirmed: true });
  },
  onDraftSource(trace, source) { model = patchDraft(model, trace, { source, ...(source.family ? { agent: source.family } : {}) }); render(); },
  onDraftWorktree(trace, on) { saveWorktreePref(on === true); model = patchDraft(model, trace, { worktree: on === true }); render(); },
  onWorkspace(trace, folder, choice) {
    const s = model.sessions[trace];
    if (!s || s.folder !== folder) return; // the project changed while the read-only dialog was open
    if (s.draft) {
      saveWorktreePref(choice.worktree);
      model = patchDraft(model, trace, choice);
      render();
    } else send('session_workspace', trace, nextStep(model, trace), { worktree: choice.worktree, source_branch: choice.sourceBranch });
  },
  onWorktree(trace, on) { send(...signal(trace, routeSignal.worktree(on))); },
  onResultRepo(trace, repoId) { send(...signal(trace, routeSignal.resultRepo(repoId))); },
  onRouteRun(trace) {
    const choice = ui.handoffStatus.get(trace);
    if (choice?.phase === 'preparing') return;
    const source = choice?.source || model.sessions[trace]?.source;
    send('route_run', trace, nextStep(model, trace), source ? { source } : {});
  },
  onRouteReset(trace, step) {
    if (ui.routeResets.has(trace)) return;
    const reset = { step, timer: timers.set(() => {
      ui.routeResets.delete(trace);
      flash(t('route.reset_unconfirmed'));
      render();
    }, 60000) };
    ui.routeResets.set(trace, reset);
    if (!send('route_reset', trace, nextStep(model, trace), { step })) {
      timers.clear(reset.timer);
      ui.routeResets.delete(trace);
    }
    render();
  },
  onRouteSkip(trace, step) { send(...signal(trace, routeSignal.skip(step))); },
  onRouteStop(trace) { send(...signal(trace, routeSignal.stop())); },
  onRouteSubtaskNew(trace) { send(...signal(trace, routeSignal.subtaskNew())); },
  onRouteSubtaskSame(trace) { send(...signal(trace, routeSignal.subtaskSame())); },
  onRouteSubtaskWorktree(trace, n) { send(...signal(trace, routeSignal.subtaskWorktree(n))); },
  onRouteSubtaskDone(trace, n) { send(...signal(trace, routeSignal.subtaskDone(n))); },
  onRouteNewTask(trace) { send(...signal(trace, routeSignal.newTask())); },
  // «Закрыть задачу» (задача 295): слово владельца о том, что работа завершена; хаб ставит состояние done.
  onTaskClose(trace, n) { send(...signal(trace, routeSignal.taskClose())); },
  // «Слить в main» — слово владельца на push в origin/main (хаб сам коммитит оставленное агентом одним коммитом, тесты не гоняет)
  // Отладочное состояние машины (задача 192.1): явный запрос; ответ вернётся событием machine_state, в журнал оно не пишется.
  onMachineGet(trace) { if (model.sessions[trace] && !model.sessions[trace].draft) send('machine_state_get', trace, nextStep(model, trace), {}); },
  // Состав запроса к агенту (задача 192.11): явный запрос хода; ответ вернётся событием turn_request, в журнал оно не пишется.
  onUsageReportGet(trace, scope) {
    return threadTransportReady && status.state === 'connected' &&
      transport.send(makeEvent('usage_report_get', trace, 0, { scope }, ctx));
  },
  onTaskDetailsGet(trace) { return transport.send(makeEvent('task_details_get', trace, nextStep(model, trace), {}, ctx)); },
  onRequestGet(trace, turn) { if (model.sessions[trace] && !model.sessions[trace].draft) send('request_get', trace, nextStep(model, trace), { turn }); },
  onRouteTestsRun(trace) { send(...signal(trace, routeSignal.testsRun())); },
  onRouteSubtaskParallel(trace, n, on) { send(...signal(trace, routeSignal.subtaskParallel(n, on))); },
  onExtUndo(trace, id) { send(...signal(trace, canopusSignal.extUndo(id))); },
  onCanopusProp(trace, id, action, opts) { return send(...signal(trace, canopusSignal.prop(id, action, opts))); },
  onChildrenMerge(trace) { send(...signal(trace, canopusSignal.childrenMerge())); },
  onNotice(text) { flash(text, 'info'); },
};

// Любая ошибка запуска или обработки события — на экран блоком стража (boot-guard.js), а не молча в консоль.
function reportError(e) {
  const report = globalThis.__canopusBootError;
  if (typeof report === 'function') report(e && e.message ? e.message : String(e));
  if (globalThis.console) globalThis.console.error(e);
}

const picked = chooseMode(location.search, location.protocol, location.host);
async function start() {
  // каркас страницы уже в index.html, модули загружены и выполняются: старт состоялся, а ожидание списка агентов и соединения — не повод для тревоги
  document.documentElement.setAttribute('data-booted', '1');
  // mock.js (заготовленный журнал) грузится ТОЛЬКО в режиме ?mock=1: реальной странице он не нужен, и сбой его загрузки её не роняет.
  let mock = null;
  let agents = [];
  if (picked.mode === 'mock') {
    mock = await import('./mock.js');
    agents = mock.AGENTS;
  }
  const registryFailed = false;
  if (picked.mode === 'mock') globalThis.fetch = mock.mockFetch(globalThis.fetch.bind(globalThis));
  agentList = agents;
  fetch('/api/pools', { cache: 'no-store' }).then(async (response) => {
    if (response.ok) { poolInfo = await response.json(); render(); }
  }).catch(() => {});
  let daemonSettings;
  function openDaemonSettings(add = false) {
    daemonSettings ||= createDaemonSettings(document, {
      refresh: refreshDaemons,
      async mutate(action, input) {
        const result = await daemonRequest((...args) => fetch(...args), action, input);
        await inventoryRequest?.catch(() => {});
        refreshDaemons().then((data) => daemonSettings.render(data.daemon_details ?? data.machines ?? [])).catch(() => {});
        return result;
      },
    });
    if (add === true) return new Promise((resolve) => daemonSettings.open({ add, onClose: resolve }));
    daemonSettings.open();
  }
  let settings;
  function openSettings(id, section) {
    settings ||= createSettings(document, {
      api: createSettingsApi(() => fetch, t('settings.load_failed')),
      projectsApi,
      addDaemon: () => openDaemonSettings(true),
      checkouts: projectsApi.checkouts,
      async changeCheckout(project, daemon, path) {
        const result = path === null ? await projectsApi.removeCheckout(project, daemon)
          : await projectsApi.saveCheckout(project, daemon, path, '');
        if (result.ok) await loadProjects();
        return result;
      },
      async removeProject(id) {
        const result = await projectsApi.remove(id);
        if (result.ok) await loadProjects();
        return result;
      },
      projects: () => ui.projects ?? [],
      refreshProjects: loadProjects,
      projectThreadCount: (id) => Object.values(model.sessions).filter((session) => session.projectId === id && !session.draft).length,
      async reorderProjects(ids) {
        const result = await projectsApi.order(ids);
        await loadProjects();
        return result;
      },
      daemons: () => ui.availableDaemons ?? [],
    });
    settings.open(id, section);
  }
  if (picked.mode === 'ws') {
    refreshDaemons().catch(() => {});
    setInterval(() => {
      const session = model.sessions[ui.selected];
      if (!document.hidden && (session?.draft || session?.routeState?.canopus?.proposals?.length)) {
        refreshDaemons().catch(() => {});
      }
    }, 3000);
  }
  view = createView(document, {
    app: document.getElementById('app'), side: document.getElementById('side'),
    main: document.getElementById('main'), rail: document.getElementById('rail'),
    status: document.getElementById('status'), overlay: document.getElementById('overlay'),
  }, { agents, now: ctx.now, handlers, registryFailed, registryPending: picked.mode === 'ws', imageSrc: mock ? mock.mockImageSrc : undefined, projectsApi, pools: () => poolInfo, availableDaemons: () => ui.availableDaemons, openDaemonSettings: picked.mode === 'ws' ? openDaemonSettings : undefined, openSettings: picked.mode === 'ws' ? openSettings : undefined, modelMetadata: () => modelMetadata });
  // Глобальный поиск потоков (задача 376): Ctrl+K (Cmd+K) открывает диалог поверх страницы; открытое окно настроек не трогаем.
  const threadSearch = searchDialog = createSearchUi(document, { now: ctx.now, timers,
    openThread(item) {
      if (model.sessions[item.id]) handlers.onSelect(item.id);
      else { ui.awaiting = item.id; render(); } // поток ещё не в индексе страницы: откроется, когда индекс придёт
    },
    // «Рядом»: найденный поток открывается второй лентой, текущий остаётся на месте; без текущего потока — обычный переход
    openSplit(item) {
      if (!ui.selected || ui.pane !== 'chat' || ui.split?.id === item.id || ui.selected === item.id) handlers.onSelect(item.id);
      else {
        ui.split = { id: item.id, turn: typeof item.excerpt?.turn === 'string' ? item.excerpt.turn : '', role: typeof item.excerpt?.role === 'string' ? item.excerpt.role : '' };
        requestHistory(item.id);
        render();
      }
    },
  });
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    if (String(event.key).toLowerCase() !== 'k' || event.isComposing) return;
    if (document.querySelector('dialog[open]')) return;
    event.preventDefault();
    threadSearch.toggle();
  }, true);

  let metadataRequest = null;
  function refreshModelMetadata() {
    if (picked.mode !== 'ws' || !agentList.length || metadataRequest) return;
    if (modelMetadata.status === 'ready' && modelMetadata.expiresAt - ctx.now() > 60000) return;
    metadataRequest = loadModelMetadata((...args) => fetch(...args), agentList.map((agent) => agent.id))
      .then((next) => {
        if (next.status === 'ready' || modelMetadata.expiresAt <= ctx.now() || modelMetadata.status !== 'ready') {
          modelMetadata = next;
        }
        render();
      }).finally(() => { metadataRequest = null; });
  }

  if (picked.mode === 'ws') {
    fetch('/api/agents', { cache: 'no-store' }).then(async (response) => {
      if (!response.ok) throw new Error('agent registry unavailable');
      const payload = await response.json();
      defaultAgentId = typeof payload.default_agent === 'string' ? payload.default_agent : '';
      const next = parseAgentRegistry(payload);
      view.setAgents(next, false); agentList = next;
      modelMetadata = next.length ? { status: 'loading', reason: 'metadata_loading', family: '', models: [] }
        : { status: 'unavailable', reason: 'agent_registry_empty', family: '', models: [] };
      refreshModelMetadata();
      render();
    }).catch(() => { view.setAgents([], true); agentList = []; modelMetadata = { status: 'unavailable', reason: 'agent_registry_unavailable', family: '', models: [] }; render(); });
  }
  setInterval(() => view.tick(), TICK_MS);
  setInterval(() => view.tickElapsed(), 100); // «Агент работает 12.3 с» — десятые доли, пока ход меньше минуты
  setInterval(() => { refreshModelMetadata(); render(); }, 30000); // «молчит N мин» в списке обновляется сам
  document.addEventListener('visibilitychange', () => { notifier.visibilityChanged(); refreshModelMetadata(); render(); });
  globalThis.addEventListener('focus', () => { notifier.visibilityChanged(); refreshModelMetadata(); render(); });
  globalThis.addEventListener('blur', () => notifier.visibilityChanged());
  loadProjects();
  let socketUrl = picked.url;
  if (picked.mode === 'ws') {
    try {
      const response = await fetch('/api/sessions-index', { cache: 'no-store', signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const index = await response.json();
        if (index && Object.hasOwn(index, 'entries')) {
          const url = new URL(socketUrl);
          url.searchParams.set('history', 'lazy');
          socketUrl = url.href;
          if (Array.isArray(index.entries)) {
            applyThreadIndex(index.entries);
            loading.threadsReady();
          }
        }
      }
    } catch { /* Older servers and missing indexes fall back to the socket snapshot. */ }
  }
  let socketStarted = false;
  transport = createTransport({
    mode: picked.mode, url: socketUrl,
    server: mock ? mock.createMockServer({ now: ctx.now, machines: true }) : undefined,
    WebSocketImpl: globalThis.WebSocket, timers,
    onEvent(event) {
      try {
        if (event.kind === 'agent_auth_data') {
          view.authData?.(event.trace, event.input);
          return;
        }
        if (event.kind === 'agent_auth') {
          ui.terminalAuth.set(event.trace, event.input);
          if (event.input.status === 'verifying') view.authClose?.(event.trace);
          render();
          return;
        }
        if (event.kind === 'agent_auth_result' && ui.terminalAuth.get(event.trace)?.attempt === event.input.attempt) {
          ui.terminalAuth.delete(event.trace);
          view.authClose?.(event.trace);
        }
        if (event.kind === 'composer_commands') {
          ui.commands = Array.isArray(event.commands) ? event.commands : [];
          render();
          return;
        }
        const handoff = ui.handoffStatus.get(event.trace);
        if (event.kind === 'handoff_progress') {
          if (handoff?.phase === 'preparing' && event.input?.phase === 'compacting') {
            handoff.compacting = true;
            render();
          }
          return;
        }
        const handoffFailed = handoff?.phase === 'preparing' && event.kind === 'error'
          && (event.input?.client_id === handoff.clientId || (!event.input?.turn && !event.input?.client_id));
        if (event.kind === 'turn_interrupt_pending') {
          if (event.input?.pending) {
            ui.interruptPending.add(event.trace);
            if (event.input.manual) queue.pause(event.trace);
          }
          else { ui.interruptPending.delete(event.trace); drain(); }
          render();
          return;
        }
        if (event.kind === 'usage_report') {
          view.usageReceived(event.trace, event.input, event.time);
          return;
        }
        if (event.kind === 'error' && ['session_reparent_refused', 'thread_cascade_changed', 'thread_delete_busy', 'thread_delete_missing_project'].includes(event.input?.code)) {
          pendingArchives.delete(event.trace);
          flash(safeError(event.input.message));
          return;
        }
        if (event.kind === 'route_state') waitingRoute.delete(event.trace);
        if (event.kind === 'session_deleted') {
          const queued = ui.restoreQueued.get(event.trace);
          if (queued) delivery.failed(queued.id, t('delivery.restore_target_changed'));
          ui.restoreQueued.delete(event.trace);
          delete ui.unviewedMail[event.trace];
          saveUnviewedMail();
          ui.interruptPending.delete(event.trace);
        }
        if (event.kind === 'session_created' && event.input?.origin_kind === 'fork') {
          ui.historyPending.add(event.trace);
          if (ui.selected === event.trace) requestHistory(event.trace);
        }
        if (ui.sidePanel?.id === event.trace) {
          if (event.kind === 'session_created' && event.input?.side_chat) {
            ui.sidePanel.pending = false;
            ui.sidePanel.error = '';
            requestHistory(event.trace);
          }
          if (event.kind === 'side_chat_forwarded') {
            ui.sidePanel.notice = 'Ответ в очереди основного потока.';
          }
          if (event.kind === 'error' && !event.input?.client_id && !event.input?.turn) {
            ui.sidePanel.pending = false;
            ui.sidePanel.notice = '';
            ui.sidePanel.error = safeError(event.input?.message);
          }
        }
        if (event.kind === 'route_state' || (event.kind === 'error' && !event.input?.turn)) view.taskDraftReply?.(event.trace);
        if (event.kind === 'error' && event.input?.code?.startsWith('task_draft_')) flash(safeError(event.input.message));
        if (event.kind === 'message_delivery') {
          // (378) хаб называет ход сообщения в квитанции; сверка с историей стирает запись в этом же кадре, до отрисовки —
          // связь хода с записью запоминается здесь, чтобы узел сообщения переехал в сообщение истории, а не пересоздался
          if (event.input?.client_id && event.input.turn) deliveryTurns.set(`${event.trace}\n${event.input.turn}`, event.input.client_id);
          delivery.receipt(event.input);
        }
        if (event.kind === 'error' && event.input) delivery.error(event);
        if (event.kind === 'approval_result') {
          const key = JSON.stringify([event.trace, event.input?.family]);
          if (Array.isArray(event.input?.options?.modes) && event.input.options.modes.length) {
            ui.approvalOffers.set(key, event.input.options.modes);
          }
          if (event.input?.refused) ui.approvalErrors.set(key, true);
          else ui.approvalErrors.delete(key);
          render();
          return;
        }
        if (event.kind === 'model_probe_result') {
          const probe = ui.modelProbes.get(event.trace);
          if (probe?.request === event.input?.request) {
            probe.status = event.input.status;
            render();
          }
          return;
        }
        if (event.kind === 'session_list_status') {
          const session = model.sessions[event.trace];
          if (session && ui.historyPending.has(event.trace)) {
            model = { ...model, sessions: { ...model.sessions, [event.trace]: {
              ...session, indexStatus: event.input.list_status, indexWaitKey: event.input.list_wait_key,
              waitingReason: event.input.waiting_reason || '',
            } } };
            render();
          }
          return;
        }
        const priorMessages = model.sessions[event.trace]?.messages || [];
        const next = reduce(model, event);
        if (event.kind === 'user_message' && agentMail(event.input?.text)) {
          const delivered = next.sessions[event.trace]?.messages.findLast(m => m.role === 'user');
          if (delivered && !priorMessages.some(old => old.key === delivered.key) && !(ui.selected === event.trace && ui.pane === 'chat')) {
            ui.unviewedMail = { ...ui.unviewedMail, [event.trace]: [...new Set([...(ui.unviewedMail[event.trace] || []), delivered.key])] };
            saveUnviewedMail();
          }
        }
        const changed = next !== model;
        model = next;
        const archive = pendingArchives.has(event.trace);
        if (archive && event.kind === 'session_archive_state' && event.input.archived === true) {
          pendingArchives.delete(event.trace);
          const archived = event.input.archived_ids ?? [event.trace];
          view.showArchived(model.sessions[event.trace].name, () => undoArchive(archived));
        }
        if (archive && (event.kind === 'session_deleted' || (event.kind === 'error' && !event.input?.turn))) {
          pendingArchives.delete(event.trace);
        }
        if (event.kind === 'cancel' && event.input?.source === 'owner' &&
          model.sessions[event.trace]?.state === 'cancelled') queue.pause(event.trace);
        const reset = ui.routeResets.get(event.trace);
        if (reset && (event.kind === 'session_deleted' ||
          (event.kind === 'route_state' &&
            model.sessions[event.trace]?.routeState?.steps.find(step => step.n === reset.step)?.state === 'pending'))) {
          timers.clear(reset.timer);
          ui.routeResets.delete(event.trace);
        }
        delivery.reconcile(model);
        const completed = handoff?.phase === 'preparing' && event.kind === 'session_source'
          && event.input?.family === handoff.source.family && event.input?.model === handoff.source.model
          && (event.input?.effort || '') === (handoff.source.effort || '')
          && model.sessions[event.trace]?.agent === handoff.source.family;
        if (['selected', 'deferred'].includes(handoff?.phase) && event.kind === 'session_source'
          && event.input?.family === handoff.source.family && event.input?.model === handoff.source.model
          && (event.input?.effort || '') === (handoff.source.effort || '')
          && model.sessions[event.trace]?.agent === handoff.source.family) ui.handoffStatus.delete(event.trace);
        if (handoff?.phase === 'applying') {
          const source = handoff.source;
          const applied = event.kind === 'session_source' && (source.pool
            ? event.input?.pool === source.pool && event.input?.level === source.level
            : event.input?.family === source.family && event.input?.model === source.model
              && (event.input?.effort || '') === (source.effort || ''));
          if (applied || (event.kind === 'error' && !event.input?.turn)) ui.handoffStatus.delete(event.trace);
        }
        if (completed) handoff.finish(true);
        else if (handoffFailed) {
          const missingProfile = event.input?.code === 'preparation_profile_missing';
          handoff.finish(false, t(missingProfile ? 'handoff.no_preparation' : 'handoff.failed'), true);
        }
        else if (changed || (event.kind === 'message_delivery' && event.input?.accepted === true)) drain();
        if (changed || event.kind === 'message_delivery' || event.kind === 'error') render();
      } catch (e) {
        reportError(e);
      }
    },
    onStatus(next) {
      status = next;
      if (next.state === 'retry') {
        pendingArchives.clear();
        ui.terminalAuth.clear();
        view.authDisconnect?.();
        ui.interruptPending.clear();
        delivery.disconnected();
        for (const [trace, handoff] of ui.handoffStatus) {
          if (handoff.phase === 'applying') ui.handoffStatus.delete(trace);
          if (handoff.phase === 'preparing') handoff.finish(false, t('handoff.unconfirmed'));
        }
      }
      render();
    },
    onThreadsIndex(entries) {
      applyThreadIndex(entries, !threadTransportReady);
      if (threadTransportReady) render();
    },
    onThreadHistory(trace, entries, unchanged, from) {
      if (!requestedHistory.delete(trace)) return;
      const usingPreview = ui.historyPreview.has(trace);
      if (usingPreview && from > 0 && from === previewVersion.get(trace)?.count) {
        for (const event of entries) {
          if (event.trace === trace) model = reduce(model, event);
        }
      } else if (!(unchanged && usingPreview) && !replayHistory(trace, entries)) {
        flash(t('loading.history_error'));
        return;
      }
      if (ui.restoreQueued.has(trace)) waitingRoute.add(trace);
      ui.historyPending.delete(trace);
      warmedHistory.delete(trace);
      ui.historyPreview.delete(trace);
      requestedPreview.delete(trace);
      attemptedPreview.delete(trace);
      previewVersion.delete(trace);
      delivery.reconcile(model);
      drain();
      render();
    },
    onSnapshot(phase, ids) {
      if (phase === 'loading') {
        threadTransportReady = false;
        requestedHistory.clear();
        warmedHistory.clear();
        if (socketStarted) loadProjects();
        if (loading.state.sessions.data === null) loading.threadsStart();
        socketStarted = true;
      }
      else if (phase === 'error') {
        threadTransportReady = false;
        requestedHistory.clear();
        warmedHistory.clear();
        if (loading.state.sessions.data === null) loading.threadsError();
      }
      else {
        // Удалённые за время разрыва сессии исчезают только после полного снимка.
        if (ids) {
          const keep = new Set(ids);
          for (const [trace, queued] of ui.restoreQueued) {
            if (keep.has(trace)) continue;
            delivery.failed(queued.id, t('delivery.restore_target_changed'));
            ui.restoreQueued.delete(trace);
            waitingRoute.delete(trace);
          }
          model = { ...model, sessions: Object.fromEntries(Object.entries(model.sessions).filter(([id, s]) => s.draft || keep.has(id))) };
        }
        for (const trace of ui.modelProbes.keys()) {
          if (!model.sessions[trace]) ui.modelProbes.delete(trace);
        }
        threadTransportReady = true;
        loading.threadsReady();
        drain();
      }
    },
  });
  transport.start();
  render();
  globalThis.addEventListener('pagehide', () => { loading.stop(); transport.stop(); }, { once: true });
}
start().then(() => {
  // страж запуска (boot-guard.js) ждёт этот признак: нет его — показывает «Ошибка запуска», а не пустой экран
  document.documentElement.setAttribute('data-booted', '1');
  try { globalThis.sessionStorage.removeItem('canopus-boot-retry'); } catch { /* хранилища нет: счётчик повтора не нужен */ }
}, reportError);
