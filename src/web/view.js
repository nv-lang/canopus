// view.js — рисование DOM по модели. Никакой логики «что произошло»: это в state.js и lists.js.
//
// Правила, на которых держится безопасность и спокойный вид:
//   * текст из событий попадает в DOM ТОЛЬКО через textContent / createTextNode — никакой
//     разметки из данных (проверка страницы ищет innerHTML и родню);
//   * каркас строится один раз; при каждой перерисовке меняется только то, что изменилось,
//     поэтому ответ агента растёт без мерцания, а черновик в поле ввода не пропадает;
//   * прокрутка вниз только если владелец уже был у конца: читающего историю не дёргаем;
//   * значки — один спрайт, встроенный в index.html (<use href="#i-имя">), цвет берут из темы; ширина полоски и кольца контекста
//     ставится свойством --fill / --ring через CSSOM, а не атрибутом style (его запрещает CSP).

import { providerIcon } from './provider-icons.js';
import { terminalAuthView } from './terminal-auth.js';
import { daemonAgentAllowed, daemonAddress, daemonContact, daemonDisplayName, daemonStatus } from './daemon-settings.js';
import { commandName, isHubCommand } from './commands.js';
import { t } from './strings.js';
import { workPhraseNode } from './work-phrase.js';
import { approvalView } from './family-approvals.js';
import { BARS, barHeights, createMeter, recordingView } from './meter.js';
import { createDictation, speechCtor, createMicPress, micTitleKey, clockText } from './voice.js';
import { createLocalDictation } from './recorder.js';
import { createToast } from './toast.js';
import { h, icon } from './dom.js';
import { environmentDaemon, hasDaemonSource, missingDaemonSource, samePath } from './projects.js';
import { createProjectsUi } from './projects-ui.js';
import { isAskTool, displayQuestions, expiredReplyPrefix, moveInOrder, byOrder, branchGlyph } from './lists.js';
import { createSideKit } from './thread-row.js';
import { LANGS, createVoiceSettings, langFor, pageLang } from './stt.js';
import { isBusy, keyAction } from './queue.js';
import { historyStep, NO_HISTORY } from './history.js';
import { canSend, imageUrl } from './attachments.js';
import { createAttachUi } from './attach-ui.js';
import { createViewer } from './viewer-ui.js';
import { createMachinesPanel } from './machines-ui.js';
import { createRequestPanel } from './request-ui.js';
import { createUsageReport } from './usage-report.js';
import { createCanopusTaskUi } from './canopus-task-ui.js';
import { subWaitsText } from './canopus-task.js';
import { labelOf } from './labels-ru.js';
import { createDraftStore, safeError, restoreText, afterSendText } from './delivery.js';
import { deliveryCard, deliveryFacts, deliveryRetryable, deliveryShortState, deliveryLoadingWord } from './delivery-ui.js';
import {
  createForm, selectOption, setOtherText, setCursor, moveCursor, setActive, isAnswered, nextUnanswered, canSubmit,
  markSent, buildAnswer, buildSkip, digitOption, otherIndex,
} from './question.js';
import {
  STATE_KEYS, threadList, splitBlocks, filterThreads, groupThreads, buildTree, descendantsOf, effectivePins, timeline, nextSuggestionFor, paragraphs, inlineSpans, codeSpans, normalizeTheme,
  workSummary, messageTime, groupThousands, ruForm, shownOf, familyOf, filterModels, groupModels, usagePercent, usageLevel, tokenParts, durationLabel, agoParts, fileParts, taskSummary,
} from './state.js';
import { attention, SILENT_DEFAULT_MIN } from './attention.js';
import {
  STEP_STATE_KEY, SUBTASK_STATE_KEY, routeName, taskRouteName, showStrip, stripActions,
  subtaskPercent, subtaskProgressText, showSubtasks, INTERACTIVE_STATE, NOTE_KEY, taskHeading, subtaskActions, hasSubtaskActions, bannerCount, subtaskCountText, taskCloseAvailable,
  mergeLabel, finishPrompt, readyPrompt, overlapPrompt, commitsText, branchTestsText, mainTestsText, testsRunnable, stalePrompt, whereText, wipStalePrompt,
} from './routes.js';

// Shared by the timeline renderer and DOM fixture tests.
export function mailCard(doc, item, { onSelect, content }) {
  const sender = item.senderId ? h(doc, 'a', { class: 'agent-mail-sender',
    href: `#s=${encodeURIComponent(item.senderId)}`, text: `${item.sender} (${item.senderId})` })
    : h(doc, 'span', { class: 'agent-mail-sender', text: t('mail.from', { sender: item.sender }) });
  if (item.senderId) sender.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect?.(item.senderId);
  });
  const kind = item.qid ? t('mail.question', { id: item.qid })
    : item.replyTo ? t('mail.reply', { id: item.replyTo }) : t('mail.heading');
  const body = h(doc, 'details', { class: 'agent-mail' },
    h(doc, 'summary', {}, h(doc, 'span', { class: 'agent-mail-icon', 'aria-hidden': 'true', text: '✉' }),
      h(doc, 'span', { class: 'agent-mail-label', text: kind }), sender,
      item.urgent ? h(doc, 'span', { class: 'agent-mail-urgent', text: t('mail.urgent') }) : false,
      h(doc, 'span', { class: 'agent-mail-expand', 'aria-hidden': 'true' },
        h(doc, 'span', { class: 'mail-show', text: t('mail.show') }),
        h(doc, 'span', { class: 'mail-hide', text: t('mail.hide') }))), content);
  body.open = !item.fullBytes && item.text.length <= 600 && item.text.split('\n').length <= 8;
  return body;
}

const NEAR_BOTTOM_PX = 40;
const FOLD_DIFFS = 3;
const FOLD_OUTPUTS = 4;
const FOLD_TASKS = 3;
const SIDEBAR_PAGE_SIZE = 12;
const WIDE_QUERY = '(min-width: 1101px)';

// Таблицы значков и подписей — литералами, чтобы проверка страницы и проверка строк видели каждый ключ.
const TOOL_LABEL = {
  read: 'tool.read', edit: 'tool.edit', delete: 'tool.delete', move: 'tool.move', search: 'tool.search',
  execute: 'tool.execute', think: 'tool.think', fetch: 'tool.fetch', other: 'tool.other',
};
const TOOL_STATUS = {
  pending: 'status.pending', in_progress: 'status.in_progress', completed: 'status.completed',
  failed: 'status.failed', cancelled: 'status.cancelled', unreported: 'work.unreported',
};
const TASK_STATUS = {
  running: 'task.running', completed: 'task.completed', failed: 'task.failed', stopped: 'task.stopped',
};
const USAGE_STEP_KEY = { one: 'usage.step_one', few: 'usage.step_few', many: 'usage.step_many' };
const TOOL_RESULT_ICON = { pending: 'i-clock', in_progress: 'i-play', completed: 'i-circle-check', failed: 'i-circle-x', cancelled: 'i-stop', unreported: 'i-dot' };
const TASK_ICON = { running: 'i-clock', completed: 'i-check', failed: 'i-x', stopped: 'i-stop' };
const FILE_ICON = { create: 'i-file-plus', edit: 'i-file-edit', delete: 'i-file-x' };
const THEME_ICON = { light: 'i-sun', dark: 'i-moon' };
const THEME_LABEL = { light: 'theme.light', dark: 'theme.dark' };
const UNIT_KEY = { d: 'unit.d', h: 'unit.h', m: 'unit.m', s: 'unit.s' };
const AGO_KEY = { now: 'ago.now', min: 'ago.min', hour: 'ago.hour', day: 'ago.day' };

/**
 * @param doc       document
 * @param refs      { side, main, rail, app, status, overlay } — корневые узлы из index.html
 * @param deps      { agents, now, handlers }
 *   deps.projectsApi — клиент проектов (projects-api.js); handlers.onProjectsChanged() — список проектов изменился, перечитать;
 *   handlers.onNotice(text, tone) — короткая заметка в строке статуса.
 *   handlers: onSelect(trace), onBack(), onNewToggle(open, projectId?) — пустой чат новой сессии, onDraftProject(trace, id), onDraftFolder(trace, path), onRename(trace, name),
 *             onSend(trace, text, images?) -> bool | Promise<bool> (images — вложения: сначала уходят на сервер, потом сообщение), onCancel(trace), onDecide(trace, request, decision),
 *             onPin(trace, pinned), onTheme(), onCopy(text),
 *             onAnswer(trace, answer) -> bool — ответ на вопросы агента (question_answer) или пропуск,
 *             onSwitchAgent(trace, agent) — продолжить этот разговор на другом агенте,
 *             onChoose(trace, setting, value) — выбор режима, модели или усилия (setting: 'mode' | 'model' | 'effort')
 */
export function createView(doc, refs, deps) {
  const {
    agents, now, handlers, imageSrc = (image) => image.src, projectsApi, pools = () => ({}), availableDaemons = () => [], openDaemonSettings, openSettings, modelMetadata = () => null,
    fetchDiff = (id, path) => doc.defaultView.fetch(`/api/session-diff/${encodeURIComponent(id)}${path ? `?path=${encodeURIComponent(path)}` : ''}`, { cache: 'no-store' }).then((r) => r.json()),
    reviewDiff = (id, action) => doc.defaultView.fetch(`/api/session-diff/${encodeURIComponent(id)}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
    }).then(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(body?.message || body?.error || t('diffs.review_error'));
      return body;
    }),
  } = deps;
  let { registryFailed = false, registryPending = false } = deps;
  const win = doc.defaultView;
  const archiveName = h(doc, 'span', { class: 'archive-toast-name' });
  const archiveUndo = h(doc, 'button', { type: 'button', class: 'archive-toast-undo', text: t('session.archive_undo') });
  const archiveClose = h(doc, 'button', { type: 'button', class: 'voice-toast-close', 'aria-label': t('voice.dismiss'), title: t('voice.dismiss') }, icon(doc, 'i-x'));
  const archiveNotice = h(doc, 'div', { class: 'archive-toast', hidden: true },
    icon(doc, 'i-circle-check'),
    h(doc, 'div', { class: 'archive-toast-body' },
      h(doc, 'div', { role: 'status' },
        h(doc, 'strong', { text: t('session.archived_notice') }), archiveName),
      archiveUndo),
    archiveClose);
  refs.app.append(archiveNotice);
  let undoArchive = null;
  const archiveToast = createToast({
    ms: 10000,
    show(name) { archiveName.textContent = name; archiveNotice.hidden = false; },
    hide() { archiveNotice.hidden = true; undoArchive = null; },
  });
  archiveClose.addEventListener('click', () => archiveToast.hide());
  archiveUndo.addEventListener('click', () => {
    const undo = undoArchive;
    archiveToast.hide();
    undo?.();
  });
  const drafts = createDraftStore((() => { try { return win?.localStorage; } catch { return null; } })());
  const attachDrafts = new Map(); // вложения по сессиям: как черновик, живут до отправки
  const workToggles = new Map();
  const workAnimationStarts = new Map(); // preserve the loader phase when sidebar rows are rebuilt
  const open = new Set(); // раскрытые строки и карточки по ключу: переживают перерисовку
  let query = '';
  let railOpen = null; // null — «как задано шириной», true/false — выбор владельца
  let current = { session: undefined, ui: undefined };

  for (const [side, panel, min, max] of [['left', refs.side, 220, 460], ['right', refs.rail, 260, 560]]) {
    const css = side === 'left' ? '--side-width' : '--rail-width';
    const key = `canopus-panel-${side}`;
    const grip = h(doc, 'div', { class: `panel-grip panel-grip-${side}`, role: 'separator', tabindex: '0',
      'aria-orientation': 'vertical', 'aria-label': t(side === 'left' ? 'layout.resize_left' : 'layout.resize_right'), 'aria-valuemin': min, 'aria-valuemax': max });
    const setWidth = (width, save = false) => {
      const size = Math.round(Math.max(min, Math.min(max, width)));
      refs.app.style.setProperty(css, `${size}px`);
      grip.setAttribute('aria-valuenow', String(size));
      if (save) try { win.localStorage.setItem(key, String(size)); } catch {}
    };
    try {
      const stored = Number(win.localStorage.getItem(key));
      if (stored >= min && stored <= max) setWidth(stored);
    } catch {}
    let drag = null;
    grip.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      drag = { x: event.clientX, width: panel.getBoundingClientRect().width };
      grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener('pointermove', event => {
      if (drag) setWidth(drag.width + (event.clientX - drag.x) * (side === 'left' ? 1 : -1));
    });
    grip.addEventListener('lostpointercapture', () => {
      if (drag) setWidth(panel.getBoundingClientRect().width, true);
      drag = null;
    });
    grip.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const direction = event.key === 'ArrowRight' ? 1 : -1;
      setWidth(panel.getBoundingClientRect().width + direction * (side === 'left' ? 16 : -16), true);
    });
    refs.app.append(grip);
  }


  const agentLabel = (id) => {
    const a = agents.find((x) => x.id === id);
    return a ? (a.labelKey ? t(a.labelKey) : (a.label || a.id)) : id;
  };

  // Полное имя источника для сообщений: «Агент Модель» или «Агент · пул · уровень».
  const sourceLabel = (source, models) => {
    if (!source) return '';
    const id = models ? (nameOf(models, source.model) || source.model) : source.model;
    const parts = [source.pool ? agentLabel(source.family) : modelLabel(source.family, id)];
    if (source.pool) parts.push(`${source.pool} · ${source.level}`);
    return parts.filter(Boolean).join(' / ');
  };

  function modelLabel(family, model) {
    const label = agentLabel(family);
    if (!label || !model) return model;
    const name = model.toLocaleLowerCase();
    const prefix = label.toLocaleLowerCase();
    return name === prefix || name.startsWith(prefix + ' ') ? model : `${label} ${model}`;
  }

  function formatTime(ms) {
    const d = new Date(ms);
    const today = new Date(now());
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    return sameDay
      ? d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  const durationText = (ms) => durationLabel(ms).map(([n, u]) => t(UNIT_KEY[u], { n })).join(' ');
  // Ход агента: пока идёт меньше минуты — с десятыми («37.4 с»), дальше — обычная длительность.
  const turnElapsedText = (ms) => ms < 60_000 ? t('unit.s', { n: (Math.max(0, ms) / 1000).toFixed(1) }) : durationText(ms);
  const agoText = (ms) => {
    const a = agoParts(ms, now());
    return t(AGO_KEY[a.unit], { n: a.n });
  };
  function tokensText(n) {
    const { value, unit } = tokenParts(n);
    const shown = String(value).replace('.', ',');
    if (unit === 'k') return t('tokens.k', { n: shown });
    if (unit === 'm') return t('tokens.m', { n: shown });
    return shown;
  }

  // ---------------------------------------------------------------- левая колонка

  const themeButton = h(doc, 'button', { type: 'button', class: 'icon-btn' });
  // задача 192.14: выключатели «колокольчик» (уведомления браузера) и «звук»; по умолчанию выключены, состояние ведёт notify.js
  const bellButton = h(doc, 'button', { type: 'button', class: 'icon-btn attn-toggle', 'data-kind': 'bell', 'aria-pressed': 'false', title: t('attn.bell_off'), 'aria-label': t('attn.bell_off') }, icon(doc, 'i-bell'));
  const soundButton = h(doc, 'button', { type: 'button', class: 'icon-btn attn-toggle', 'data-kind': 'sound', 'aria-pressed': 'false', title: t('attn.sound_off'), 'aria-label': t('attn.sound_off') }, icon(doc, 'i-volume'));
  bellButton.addEventListener('click', () => handlers.onBell && handlers.onBell());
  soundButton.addEventListener('click', () => handlers.onSound && handlers.onSound());
  let toggleSig = '';
  function renderToggles(ui) {
    const n = ui.notify || { bell: false, sound: false, denied: false };
    const sig = JSON.stringify([n.bell, n.sound, n.denied]);
    if (sig === toggleSig) return;
    toggleSig = sig;
    const bellText = n.bell ? t('attn.bell_on') : (n.denied ? t('attn.bell_denied') : t('attn.bell_off'));
    bellButton.setAttribute('aria-pressed', String(Boolean(n.bell)));
    bellButton.title = bellText;
    bellButton.setAttribute('aria-label', bellText);
    soundButton.setAttribute('aria-pressed', String(Boolean(n.sound)));
    soundButton.title = n.sound ? t('attn.sound_on') : t('attn.sound_off');
    soundButton.setAttribute('aria-label', soundButton.title);
  }
  const search = h(doc, 'input', {
    type: 'search', class: 'search-input', autocomplete: 'off', placeholder: t('sessions.search'), 'aria-label': t('sessions.search'),
  });
  const agentNotice = h(doc, 'p', { class: 'empty', text: t(registryFailed ? 'sessions.agents_unavailable' : 'sessions.agents_none'), hidden: agents.length > 0 || registryPending });
  const retryAgents = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('sessions.agents_retry'), hidden: !registryFailed });
  retryAgents.addEventListener('click', () => doc.defaultView.location.reload());
  const groupsBox = h(doc, 'nav', { class: 'groups', 'aria-label': t('sessions.title') });
  const listEmpty = h(doc, 'p', { class: 'empty', text: t('sessions.empty'), hidden: true });
  const loadingBox = h(doc, 'div', { class: 'list-loading', 'aria-live': 'polite', role: 'status' });
  let loadingSig = '';
  const notFound = h(doc, 'p', { class: 'empty', text: t('sessions.not_found'), hidden: true });

  const daemonSettingsButton = openDaemonSettings && h(doc, 'button', {
    type: 'button', class: 'icon-btn', title: t('daemon.title'), 'aria-label': t('daemon.title'), 'aria-haspopup': 'dialog',
  }, icon(doc, 'i-monitor'));
  daemonSettingsButton?.addEventListener('click', openDaemonSettings);
  const settingsButton = openSettings && h(doc, 'button', {
    type: 'button', class: 'icon-btn', title: t('settings.title'), 'aria-label': t('settings.title'), 'aria-haspopup': 'dialog',
  }, icon(doc, 'i-gear'));
  settingsButton?.addEventListener('click', () => openSettings());
  const newChat = h(doc, 'button', { type: 'button', class: 'sidebar-new' }, icon(doc, 'i-chat-plus'), t('sessions.new_chat'));
  newChat.addEventListener('click', () => handlers.onNewToggle(true));
  const globalSearch = handlers.onOpenSearch && h(doc, 'button', {
    type: 'button', class: 'icon-btn small', title: t('search.open'), 'aria-label': t('search.open'), 'aria-haspopup': 'dialog',
  }, icon(doc, 'i-search'));
  globalSearch?.addEventListener('click', () => handlers.onOpenSearch());
  refs.side.replaceChildren(
    h(doc, 'div', { class: 'side-head' }, newChat),
    h(doc, 'div', { class: 'side-tools' },
      globalSearch,
      h(doc, 'label', { class: 'search' }, icon(doc, 'i-search'), search)),
    agentNotice, retryAgents, loadingBox, groupsBox, listEmpty, notFound,
    h(doc, 'footer', { class: 'side-actions' }, bellButton, soundButton, themeButton, daemonSettingsButton, settingsButton),
  );

  themeButton.addEventListener('click', () => handlers.onTheme());
  search.addEventListener('input', () => { query = search.value; if (current.ui) renderList(current.model, current.ui); });

  /** Метка «Нужен ваш ответ»: оранжевая точка и плашка; в списке сессий и в карточке вопросов. */
  function askBadge(text = t('ask.need')) {
    return h(doc, 'span', { class: 'ask-badge' }, h(doc, 'span', { class: 'ask-dot', 'aria-hidden': 'true' }), h(doc, 'span', { class: 'ask-badge-text', text }));
  }

  // ---- проекты: список приходит из страницы (ui.projects), окна живут в projects-ui.js
  let projectsList = null; // null — список ещё не загружен
  let groupMenu = ''; // id проекта, чьё меню «⋯» открыто
  const projectById = (id) => (projectsList ? projectsList.find((p) => p.id === id) : undefined);
  const projectsUi = createProjectsUi(doc, {
    api: projectsApi,
    onChanged: () => handlers.onProjectsChanged(),
    onNotice: (text, tone) => handlers.onNotice(text, tone),
  });

  const parentCandidates = () => threadList(current.model).filter(s => !s.draft && !s.archived && !s.sideChat);
  function canNest(id, parent) {
    const sessions = current.model.sessions;
    if (sessions[id]?.parent === parent) return false;
    const seen = new Set([id]);
    for (let cursor = parent; cursor; cursor = sessions[cursor]?.parent) {
      if (seen.has(cursor)) return false;
      seen.add(cursor);
    }
    return true;
    }
  function reparent(id, parent) {
    if (parent) {
      foldedParents.delete(parent);
      saveSidebar();
    }
    return handlers.onReparentThread(id, parent);
    }
  const sideKit = createSideKit(doc, {
    handlers,
    projects: () => projectsList,
    confirm: (text, words = {}) => projectsUi.confirm({ title: words.title || t('session.delete_title'), text, ok: words.ok || t('session.delete_ok'), cancel: words.cancel || t('session.delete_cancel'), destructive: words.destructive }),
    threads: parentCandidates,
    canNest,
    reparent,
    descendants: (id) => descendantsOf(threadList(current.model).filter(s => !s.draft), id, { includeLifecycle: true }),
    linkFor: (id) => {
      const loc = win && win.location;
      return `${loc ? loc.origin + loc.pathname : ''}#s=${encodeURIComponent(id)}`;
    },
    render: () => { listSig = ''; if (current.ui) renderList(current.model, current.ui); if (typeof syncHeadMenu === 'function') syncHeadMenu(); },
  });
  let listSig = '';
  // The original rows stay inside their subtree. CSS releases each sticky row
  // at the end of that subtree, so scrolling never needs to move or clone controls.
  const stickyRows = [];
  function measureStickyRows() {
    const budget = groupsBox.clientHeight - 64; // leave room for scrolling rows
    const heights = stickyRows.map(({ row }) => row.getBoundingClientRect().height);
    stickyRows.forEach((entry, index) => {
      const { row, parent } = entry;
      const top = parent?.bottom ?? 0;
      const bottom = top + heights[index];
      const fits = (!parent || parent.fits) && heights[index] > 0 && bottom <= budget;
      entry.fits = fits;
      entry.bottom = bottom;
      row.classList.toggle('sidebar-sticky', fits);
      if (fits) row.style.setProperty('--sidebar-sticky-top', `${top}px`);
    });
  }
  const stickyObserver = win?.ResizeObserver ? new win.ResizeObserver(measureStickyRows) : null;
  function stickyRow(row, parent = null) {
    const level = parent ? parent.level + 1 : 0;
    const entry = { row, parent, level };
    stickyRows.push(entry);
    row.style.setProperty('--sidebar-sticky-level', String(level));
    stickyObserver?.observe(row);
    return entry;
  }

  const foldedParents = new Set(); // родители, чьи дочерние свёрнуты в списке
  const expandedGroups = new Set();
  let activeProject = null; // проект выбранной сессии или черновика ('' - без проекта), null - ничего не выбрано
  /** Номер и название задачи сессии, если у неё есть задача с номером; иначе null. */
  function threadTask(s) {
    const task = s.routeState && s.routeState.task;
    return task?.number ? { number: task.number, title: task.title || '' } : null;
  }

  function sidebarTask(s) {
    return threadTask(s) || ((s.routeStep < 0 || s.indexTaskState === 'done') && s.indexTaskNumber
      ? { number: s.indexTaskNumber, title: s.indexTaskTitle } : null);
  }

  function threadProjectHint(session) {
    const parent = current.model.sessions[session.parent];
    const projectId = session.projectId || '';
    if (!parent || projectId === (parent.projectId || '')) return '';
    if (!projectId) return t('chat.project_none');
    return t('session.other_project', { name: projectById(projectId)?.name || session.project || projectId });
  }

  function threadRow({ session: s, depth, kids = 0, collapsed = false, hidden = [] }, ui, pins, gctx, parent) {
    const active = s.id === ui.selected;
    const pinned = pins.has(s.id);
    const unread = Boolean(ui.unread && ui.unread[s.id] === true);
    const mailCount = ui.unviewedMail?.[s.id]?.length || 0;
    const taskInfo = sidebarTask(s);
    const stateLabel = t(STATE_KEYS[s.state]);
    const attn = attention(s, { now: now(), silentMin: ui.silentMin ?? SILENT_DEFAULT_MIN, unread, acked: (ui.acked || {})[s.id] || '' });
    const attnText = attn.state === 'waiting' ? (s.waitingReason || t('attn.waiting')) : attn.state === 'silent' ? t('attn.silent', { n: attn.minutes }) : attn.state === 'error' ? (s.waitingReason || t('attn.error')) : attn.state === 'question-timeout' ? t('attn.timeout_short') : '';
    const task = s.routeState?.task;
    const taskState = task?.number ? currentTaskDetails(s)?.status || (task.number === s.indexTaskNumber ? s.indexTaskState : '') || task.state
      : s.routeStep < 0 ? s.indexTaskState : '';
    const merge = taskState === 'done' ? { kind: 'done', text: t('task.details_done') } : mergeLabel(task);
    const glyph = branchGlyph(s, hidden, { now: now(), silentMin: ui.silentMin ?? SILENT_DEFAULT_MIN });
    const status = glyph !== 'done' ? glyph : merge?.kind || (mailCount || unread ? 'unread' : 'idle');
    const glyphText = { question: '?', permission: '◇', silent: '◷', error: '!', ready: '↥', unmerged: '↗' };
    const glyphLabel = {
      running: t('state.answering'), question: t('ask.need'), permission: t('state.permission'),
      silent: t('attn.silent', { n: attn.minutes }), error: t('attn.error'), done: t('session.done'),
      ready: merge?.text, unmerged: merge?.text, unread: mailCount ? t('mail.unviewed', { n: mailCount }) : t('session.unread'),
    };
    const statusHint = (status === glyph && attnText) || glyphLabel[status];
    const statusIcon = status === 'done' ? icon(doc, 'i-check')
      : status === 'running' ? h(doc, 'span', { class: 'session-loader', 'aria-hidden': 'true' })
      : status === 'unread' && mailCount ? h(doc, 'span', { class: 'mail-count', text: mailCount, 'aria-hidden': 'true' })
      : status === 'unread' ? h(doc, 'span', { class: 'unread', 'aria-hidden': 'true' })
      : glyphText[status] || false;
    const indicator = h(doc, 'span', {
      class: 'session-glyph', 'data-glyph': status, role: statusHint ? 'img' : undefined,
      'aria-label': statusHint, title: statusHint,
    }, statusIcon);
    if (status === 'running') indicator.style.setProperty('--work-delay', `${-Math.max(0, now() - (workAnimationStarts.get(s.id) ?? now()))}ms`);
    const projectHint = threadProjectHint(s);
    const nameText = h(doc, 'span', { class: 'session-name-text', text: s.name });
    const name = h(doc, 'span', { class: 'session-name' }, nameText);
    const sessionId = s.daemonId || 'local';
    const sessionDaemon = daemonDisplayName(availableDaemons().find((daemon) => daemon.id === sessionId) ??
      { id: sessionId, update_mode: sessionId === 'local' ? 'hub-binary' : '' });
    const renaming = sideKit.isRenaming(s.id);
    const item = renaming ? sideKit.renameField(s) : h(doc, 'button', {
      type: 'button',
      class: 'session-item',
      'data-thread-menu-id': s.id,
      'data-attn': attn.state,
      'data-blink': attn.blink ? 'true' : false,
      'aria-current': active ? 'true' : 'false',
      title: [s.name, t('sessions.time_title', { state: stateLabel, time: formatTime(s.updatedAt) }),
        t('daemon.session_host', { id: sessionDaemon }), attnText, merge?.text,
        mailCount ? t('mail.unviewed', { n: mailCount }) : unread ? t('session.unread') : ''].filter(Boolean).join('\n'),
    },
    providerIcon(doc, familyOf(s), agentLabel(familyOf(s)) || t('rail.agent')),
    taskInfo ? h(doc, 'span', { class: 'task-no', text: taskInfo.number, title: taskInfo.title ? t('route.task_no_title', { number: taskInfo.number, title: taskInfo.title }) : t('route.task_head_bare', { number: taskInfo.number }) }) : false,
    name,
    projectHint ? h(doc, 'span', { class: 'session-project-marker', role: 'img', 'aria-label': projectHint, title: projectHint },
      icon(doc, 'i-folder-arrow')) : false,
    h(doc, 'span', { class: 'sr', text: depth > 0 ? `${t('sessions.child')}, ${stateLabel}` : stateLabel }),
    indicator);
    if (!renaming) {
      item.addEventListener('click', () => handlers.onSelect(s.id));
      // Контекстное меню также доступно правой кнопкой по строке.
      item.addEventListener('keydown', (e) => {
        if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
        e.preventDefault();
        sideKit.openRowMenu(s, e);
      });
      item.addEventListener('contextmenu', (e) => { e.preventDefault(); sideKit.openRowMenu(s, e); });
    }
    const cls = ['session', active ? 'is-active' : '', pinned ? 'is-pinned' : '', unread ? 'is-unread' : ''].filter(Boolean).join(' ');
    let fold = false;
    if (kids > 0 && !renaming) {
      const label = collapsed ? t('sessions.unfold', { n: kids }) : t('sessions.fold');
      fold = h(doc, 'button', { type: 'button', class: 'icon-btn small fold-btn', 'aria-expanded': String(!collapsed), 'aria-label': label, title: label }, icon(doc, collapsed ? 'i-chevron-right' : 'i-chevron-down'), h(doc, 'span', { class: 'sr session-child-count', text: String(kids) }));
      fold.addEventListener('click', (e) => {
        e.stopPropagation();
        if (foldedParents.has(s.id)) foldedParents.delete(s.id); else foldedParents.add(s.id);
        saveSidebar();
        listSig = '';
        if (current.ui) renderList(current.model, current.ui);
      });
    }
    const archive = sideKit.archiveButton(s);
    const rowMenu = !renaming && sideKit.rowButton(s);
    const row = h(doc, 'div', { class: `${cls}${fold ? ' has-kids' : ''}${archive ? ' has-archive' : ''}`,
      'data-depth': Math.min(depth, 2) }, item, fold, archive, rowMenu, sideKit.menuFor(s, { pinned, unread }) || false);
    if (fold) {
      row.addEventListener('click', event => { if (event.target === row) handlers.onSelect(s.id); });
      row.addEventListener('contextmenu', event => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        sideKit.openRowMenu(s, event);
      });
    }
    let titleScroll;
    row.addEventListener('pointerenter', () => {
      if (win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const distance = name.scrollWidth - name.clientWidth;
      if (distance <= 1 || !nameText.animate) return;
      name.classList.add('is-scrolling');
      titleScroll = nameText.animate([
        { transform: 'translateX(0)' },
        { transform: 'translateX(0)', offset: 0.12 },
        { transform: `translateX(-${distance}px)`, offset: 0.88 },
        { transform: `translateX(-${distance}px)` },
      ], { duration: Math.max(1800, distance * 22), fill: 'forwards' });
    });
    row.addEventListener('pointerleave', () => {
      titleScroll?.cancel();
      name.classList.remove('is-scrolling');
    });
    sideKit.rowDnd(row, { id: s.id, group: gctx.key, ids: gctx.ids, projectId: s.projectId || '', parent, enabled: gctx.draggable, reorder: gctx.reorder });
    return row;
  }

  function closeGroupMenu() {
    groupMenu = '';
    if (current.ui) renderList(current.model, current.ui);
  }

  function menuAction(label, iconId, onPick, danger = false) {
    const row = h(doc, 'button', { type: 'button', class: danger ? 'menu-item is-danger' : 'menu-item', role: 'menuitem' },
      h(doc, 'span', { class: 'menu-check' }, icon(doc, iconId)),
      h(doc, 'span', { class: 'menu-label' }, h(doc, 'span', { text: label })));
    row.addEventListener('click', onPick);
    return row;
  }

  const sidebarKey = 'canopus.sidebar-layout';
  const defaultSections = ['pinned', 'recent', 'projects'];
  let sidebarLayout;
  try { sidebarLayout = JSON.parse(win?.localStorage?.getItem(sidebarKey) || '{}'); } catch { sidebarLayout = {}; }
  for (const id of Array.isArray(sidebarLayout?.parents) ? sidebarLayout.parents : []) {
    if (typeof id === 'string') foldedParents.add(id);
  }
  const customSections = Array.isArray(sidebarLayout?.custom)
    ? sidebarLayout.custom.filter(section => typeof section?.id === 'string' && section.id.startsWith('custom:') && typeof section.title === 'string')
    : [];
  const sectionIds = [...defaultSections, ...customSections.map(section => section.id)];
  const projectSections = new Map(Array.isArray(sidebarLayout?.projects)
    ? sidebarLayout.projects.filter(entry => Array.isArray(entry) && typeof entry[0] === 'string' && sectionIds.includes(entry[1]))
    : []);
  const threadSections = new Map(Array.isArray(sidebarLayout?.sessions)
    ? sidebarLayout.sessions.filter(entry => Array.isArray(entry) && typeof entry[0] === 'string' && sectionIds.includes(entry[1]))
    : []);
  const sectionRows = new Map(Array.isArray(sidebarLayout?.sessionOrder)
    ? sidebarLayout.sessionOrder.filter(entry => Array.isArray(entry) && sectionIds.includes(entry[0]) && Array.isArray(entry[1]))
    : []);
  const collapsedGroups = new Set(Array.isArray(sidebarLayout?.collapsed) ? sidebarLayout.collapsed : []);
  const hiddenSections = new Set(Array.isArray(sidebarLayout?.hidden)
    ? sidebarLayout.hidden.filter(id => typeof id === 'string' && id.startsWith('custom:') && sectionIds.includes(id)) : []);
  let sectionOrder = [...new Set([
    ...(Array.isArray(sidebarLayout?.order) ? sidebarLayout.order.filter(id => sectionIds.includes(id)) : []),
    ...sectionIds,
  ])];

  function saveSidebar() {
    try { win?.localStorage?.setItem(sidebarKey, JSON.stringify({ order: sectionOrder, parents: [...foldedParents], collapsed: [...collapsedGroups], hidden: [...hiddenSections], custom: customSections, projects: [...projectSections], sessions: [...threadSections], sessionOrder: [...sectionRows] })); }
    catch { /* storage unavailable */ }
  }

  function collapseControl(button, body, id) {
    const apply = () => {
      body.hidden = !query.trim() && collapsedGroups.has(id);
      button.setAttribute('aria-expanded', String(!body.hidden));
    };
    apply();
    button.addEventListener('click', () => {
      if (collapsedGroups.has(id)) collapsedGroups.delete(id); else collapsedGroups.add(id);
      saveSidebar();
      apply();
    });
  }

  function reorderSection(moved, target, after) {
    sectionOrder = moveInOrder(sectionOrder, moved, target, after);
    saveSidebar();
    listSig = '';
    renderList(current.model, current.ui);
  }

  function refreshSidebar() {
    saveSidebar();
    listSig = '';
    renderList(current.model, current.ui);
  }

  function moveThreadToSection(session, section) {
    threadSections.set(session, section);
    collapsedGroups.delete(section);
    refreshSidebar();
  }

  function threadRows(rows, ui, pins, gctx, header = null) {
    const list = h(doc, 'ul', { class: 'group-list' });
    const ancestors = [];
    for (const [index, data] of rows.entries()) {
      while (ancestors.length && ancestors.at(-1).data.depth >= data.depth) ancestors.pop();
      let parent = ancestors.at(-1);
      if (parent && (parent.data.depth + 1 !== data.depth || parent.data.session.id !== data.session.parent)) {
        // Manually ordered sections can split a subtree. Keep their row order.
        ancestors.length = 0;
        parent = undefined;
      }
      const row = threadRow(data, ui, pins, gctx, parent?.data.session.id || '');
      const item = h(doc, 'li', {}, row);
      (parent?.children || list).append(item);
      const next = rows[index + 1];
      if (next?.depth === data.depth + 1 && next.session.parent === data.session.id) {
        const children = h(doc, 'ul', { class: 'thread-children' });
        children.style.setProperty('--thread-indent', `${next.depth * 24}px`);
        item.append(children);
        const sticky = stickyRow(row, parent?.sticky || header);
        ancestors.push({ data, children, sticky });
      }
    }
    return list;
  }

  /** Группа сессий. group.id пуст — «Без проекта» или проект только по имени (меню «⋯» только у настоящих проектов). */
  function sectionToggle(title, { project = false, controls } = {}) {
    return h(doc, 'button', { type: 'button', class: 'sidebar-section-toggle group-toggle', 'aria-controls': controls },
      project ? icon(doc, 'i-folder', 'group-icon') : false, h(doc, 'span', { text: title }), icon(doc, 'i-chevron-down', 'group-chevron'));
  }

  function groupNode(title, rows, ui, pins, group = null, sectionId = '') {
    const isProject = Boolean(group) && group.id !== '';
    // В проектах порядок хранит сервер, внутри разделов — настройки боковой панели.
    const gctx = {
      key: sectionId || `${group?.id}|${title}`, ids: rows.map(r => r.session.id), draggable: sectionId !== 'archive',
      reorder: sectionId ? ids => { sectionRows.set(sectionId, ids); refreshSidebar(); } : undefined,
    };
    const toggle = sectionToggle(title, { project: isProject });
    const head = h(doc, 'div', { class: 'group-head' }, h(doc, 'h3', { class: 'group-title' }, toggle));
    const actions = h(doc, 'div', { class: 'group-actions' });
    if (group) {
      const label = isProject ? t('sessions.group_add', { project: title }) : t('sessions.new_chat');
      const add = h(doc, 'button', { type: 'button', class: 'icon-btn sidebar-primary-action', 'aria-label': label, title: label }, icon(doc, 'i-chat-plus'));
      add.addEventListener('click', () => handlers.onNewToggle(true, group.id));
      actions.append(add);
      if (group.id !== '') {
        const menuLabel = t('projects.menu', { project: title });
        const more = h(doc, 'button', {
          type: 'button', class: 'icon-btn sidebar-menu-action', 'aria-label': menuLabel, title: menuLabel, 'aria-haspopup': 'menu', 'aria-expanded': String(groupMenu === group.id),
        }, icon(doc, 'i-more'));
        more.addEventListener('click', (e) => {
          e.stopPropagation();
          groupMenu = groupMenu === group.id ? '' : group.id;
          if (current.ui) renderList(current.model, current.ui);
        });
        actions.append(more);
        if (groupMenu === group.id) {
          const project = projectById(group.id);
          head.append(h(doc, 'div', { class: 'menu group-menu', role: 'menu', 'data-side': 'right' },
            ...[{ id: 'projects', title: t('projects.title') }, ...customSections]
              .filter(section => section.id !== (projectSections.get(group.id) || 'projects'))
              .map(section => menuAction(t('sidebar.move_section', { title: section.title }), 'i-folder', () => {
                if (section.id === 'projects') projectSections.delete(group.id);
                else projectSections.set(group.id, section.id);
                saveSidebar();
                listSig = '';
                closeGroupMenu();
              })),
            menuAction(t('projects.edit'), 'i-pencil', () => { closeGroupMenu(); projectsUi.openEditor(group.id); }),
            project && projectsApi?.saveCheckout && availableDaemons().some(daemon => daemon.id !== 'local')
              ? menuAction('Checkout на демонах', 'i-folder', () => {
                closeGroupMenu();
                projectsUi.editCheckout(project, '', availableDaemons().filter(daemon => daemon.id !== 'local'));
              })
              : false,
            menuAction(t('projects.delete'), 'i-trash', () => { closeGroupMenu(); if (project) projectsUi.removeProject(project); }, true)));
        }
      }
    }
    if (sectionId && !isProject) bindSectionMenu(head, toggle, actions, { id: sectionId, title });
    head.append(actions);
    const header = rows.length > 0 && group ? stickyRow(head) : null;
    const body = rows.length === 0 && current.ui?.loading && current.ui.loading.sessions.phase !== 'ready'
      ? h(doc, 'p', { class: 'group-empty', text: t('loading.sessions') })
      : rows.length === 0
      ? h(doc, 'p', { class: 'group-empty', text: t('projects.group_empty') })
      : (() => {
        const expanded = expandedGroups.has(group ? group.id : title);
        const visible = expanded ? rows : rows.slice(0, SIDEBAR_PAGE_SIZE);
        const list = threadRows(visible, ui, pins, gctx, header);
        if (rows.length > SIDEBAR_PAGE_SIZE) {
          const label = expanded ? t('sessions.show_less') : t('sessions.show_more', { n: rows.length - SIDEBAR_PAGE_SIZE });
          const more = h(doc, 'button', { type: 'button', class: 'link-btn group-show-more', text: label });
          more.addEventListener('click', () => {
            const key = group ? group.id : title;
            if (expandedGroups.has(key)) expandedGroups.delete(key); else expandedGroups.add(key);
            listSig = '';
            if (current.ui) renderList(current.model, current.ui);
          });
          return h(doc, 'div', { class: 'group-content' }, list, more);
        }
        return list;
      })();
    const active = Boolean(group) && activeProject !== null && group.id === activeProject;
    const section = h(doc, 'section', { class: 'group', 'aria-label': sectionId === 'recent' ? t('sessions.recent') : title, 'data-active': active ? 'true' : false, 'data-project': isProject ? 'true' : false }, head, body);
    collapseControl(toggle, body, sectionId || `project:${group.id || title}`);
    if (isProject) sideKit.projectDnd({ section, head, projectId: group.id, isPlaced: session => threadSections.has(session) || pins.has(session), moveThread: (session, project) => {
      threadSections.delete(session);
      if (pins.has(session)) handlers.onPin(session, false);
      handlers.onMoveThread(session, project);
      refreshSidebar();
    } });
    if (sectionId) sideKit.sectionDnd(section, head, sectionId, reorderSection, moveThreadToSection);
    return section;
  }

  const projectsHeadNew = h(doc, 'button', { type: 'button', class: 'icon-btn sidebar-primary-action', title: t('projects.new'), 'aria-label': t('projects.new') }, icon(doc, 'i-folder-plus'));
  projectsHeadNew.addEventListener('click', () => projectsUi.createByFolder((projectsList || []).map((p) => p.name)));
  const projectsToggle = sectionToggle(t('projects.title'), { controls: 'sidebar-projects' });
  const projectGroups = h(doc, 'div', { id: 'sidebar-projects' });
  async function addSection(after = '') {
    const title = await projectsUi.askSectionName();
    if (!title) return;
    const id = 'custom:' + globalThis.crypto.randomUUID();
    customSections.push({ id, title });
    const index = sectionOrder.indexOf(after);
    sectionOrder.splice(index < 0 ? sectionOrder.length : index + 1, 0, id);
    refreshSidebar();
  }

  let sectionPopup = null;
  function closeSectionPopup(restoreFocus = false) {
    if (!sectionPopup) return;
    const { popup, anchor } = sectionPopup;
    sectionPopup = null;
    popup.remove();
    anchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus && doc.contains(anchor)) anchor.focus({ preventScroll: true });
  }
  function openSectionPopup(anchor, rows, point) {
    if (sectionPopup?.anchor === anchor && !point) { closeSectionPopup(true); return; }
    closeSectionPopup();
    const popup = h(doc, 'div', { class: 'menu section-popup', role: 'menu', 'aria-label': anchor.getAttribute('aria-label') }, ...rows);
    sectionPopup = { popup, anchor };
    anchor.setAttribute('aria-expanded', 'true');
    refs.app.append(popup);
    if (typeof popup.showPopover === 'function') {
      popup.setAttribute('popover', 'manual');
      popup.showPopover();
    }
    const box = anchor.getBoundingClientRect?.();
    const size = popup.getBoundingClientRect?.();
    if (box && size && win) {
      popup.style.left = `${Math.max(6, Math.min(point?.x ?? box.right, win.innerWidth - size.width - 6))}px`;
      popup.style.top = `${Math.max(6, Math.min(point?.y ?? box.top, win.innerHeight - size.height - 6))}px`;
    }
    popup.querySelector('.menu-item')?.focus({ preventScroll: true });
  }
  function sectionAction(label, iconId, action, danger = false) {
    return menuAction(label, iconId, () => { closeSectionPopup(true); action(); }, danger);
  }
  function sectionMenu(section, anchor, point) {
    const rows = [sectionAction(t('sidebar.new_section'), 'i-plus', () => addSection(section.id))];
    if (section.id.startsWith('custom:')) rows.push(
      h(doc, 'div', { class: 'menu-sep', role: 'separator' }),
      sectionAction(t('sidebar.rename_section'), 'i-pencil', async () => {
        const title = await projectsUi.askSectionName(section.title);
        if (!title) return;
        section.title = title;
        refreshSidebar();
      }),
      sectionAction(t('sidebar.hide_section'), 'i-eye', () => { hiddenSections.add(section.id); refreshSidebar(); }),
      h(doc, 'div', { class: 'menu-sep', role: 'separator' }),
      sectionAction(t('sidebar.remove_section'), 'i-trash', async () => {
        const ok = await projectsUi.confirm({
          title: t('sidebar.remove_section'), text: t('sidebar.remove_section_description', { title: section.title }),
          ok: t('sidebar.remove_section'), cancel: t('project.cancel'),
        });
        if (!ok) return;
        customSections.splice(customSections.indexOf(section), 1);
        sectionOrder = sectionOrder.filter(id => id !== section.id);
        collapsedGroups.delete(section.id);
        hiddenSections.delete(section.id);
        sectionRows.delete(section.id);
        for (const placements of [threadSections, projectSections]) {
          for (const [id, destination] of placements) if (destination === section.id) placements.delete(id);
        }
        refreshSidebar();
      }, true),
    );
    openSectionPopup(anchor, rows, point);
  }
  function bindSectionMenu(head, toggle, actions, section) {
    const label = t('sidebar.section_actions', { title: section.title });
    const more = h(doc, 'button', { type: 'button', class: 'icon-btn sidebar-menu-action', title: label,
      'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon(doc, 'i-more'));
    actions.append(more);
    more.addEventListener('click', () => sectionMenu(section, more));
    head.addEventListener('contextmenu', event => {
      event.preventDefault();
      sectionMenu(section, more, { x: event.clientX, y: event.clientY });
    });
    toggle.addEventListener('keydown', event => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      sectionMenu(section, more);
    });
  }
  doc.addEventListener('click', (event) => {
    if (sectionPopup && !sectionPopup.popup.contains(event.target) && !sectionPopup.anchor.contains(event.target)) closeSectionPopup();
  });
  doc.addEventListener('keydown', (event) => {
    if (!sectionPopup || projectsUi.openCount()) return;
    if (event.key === 'Escape') { event.preventDefault(); closeSectionPopup(true); return; }
    const { popup } = sectionPopup;
    if (!popup.contains(event.target) || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...popup.querySelectorAll('.menu-item')];
    const currentItem = items.indexOf(event.target);
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (currentItem + step + items.length) % items.length;
    items[next]?.focus({ preventScroll: true });
  });
  const showHiddenSections = h(doc, 'button', {
    type: 'button', class: 'link-btn sidebar-hidden-sections', 'aria-label': t('sidebar.hidden_sections'),
    'aria-haspopup': 'menu', 'aria-expanded': 'false', text: t('sidebar.hidden_sections'),
  });
  showHiddenSections.addEventListener('click', () => openSectionPopup(showHiddenSections,
    customSections.filter(section => hiddenSections.has(section.id)).map(section =>
      sectionAction(section.title, 'i-eye', () => { hiddenSections.delete(section.id); refreshSidebar(); }))));
  const projectActions = h(doc, 'div', { class: 'group-actions' }, projectsHeadNew);
  const projectsHead = h(doc, 'div', { class: 'projects-head' }, h(doc, 'h3', { class: 'group-title' }, projectsToggle), projectActions);
  bindSectionMenu(projectsHead, projectsToggle, projectActions, { id: 'projects', title: t('projects.title') });
  const projectsSection = h(doc, 'section', { class: 'sidebar-projects-section' }, projectsHead, projectGroups);
  collapseControl(projectsToggle, projectGroups, 'projects');
  sideKit.sectionDnd(projectsSection, projectsHead, 'projects', reorderSection);

  function renderList(model, ui) {
    const loading = ui.loading;
    const sources = loading ? Object.values(loading) : [];
    const initialLoad = sources.some(source => source.phase === 'loading' && source.data === null)
      && !sources.some(source => source.phase === 'error');
    const slow = sources.some(source => source.slow);
    const loadSig = initialLoad ? `initial:${slow}`
      : JSON.stringify(sources.map(({ phase, slow, refreshing }) => [phase, slow, refreshing]));
    if (loadSig !== loadingSig) {
      loadingSig = loadSig;
      const nodes = [];
      if (initialLoad) {
        const row = h(doc, 'div', { class: 'load-source' }, h(doc, 'p', { text: t('loading.all') }),
          ...Array.from({ length: 4 }, () => h(doc, 'div', { class: 'load-skeleton', 'aria-hidden': 'true' })));
        if (slow) row.append(h(doc, 'p', { text: t('loading.slow') }));
        nodes.push(row);
      } else if (loading) {
        const entries = [
          ['projects', 'loading.projects', 'projects.load_failed', handlers.onRetryProjects],
          ['sessions', 'loading.sessions', 'loading.sessions_error', handlers.onRetryThreads],
        ];
        for (const [key, label, errorLabel, retry] of entries) {
          const source = loading[key];
          if (source.phase === 'ready' || (source.phase === 'loading' && source.refreshing)) continue;
          const text = source.phase === 'error' ? t(errorLabel, { reason: t('projects.offline') }) : t(label);
          const row = h(doc, 'div', { class: 'load-source', 'data-source': key }, h(doc, 'p', { text }));
          if (source.phase === 'error') {
            const button = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('loading.retry'), 'aria-label': `${t('loading.retry')}: ${t(label)}` });
            button.addEventListener('click', () => retry?.()); row.append(button);
          } else {
            if (source.slow) row.append(h(doc, 'p', { text: t('loading.slow') }));
            row.append(h(doc, 'div', { class: 'load-skeleton', 'aria-hidden': 'true' }), h(doc, 'div', { class: 'load-skeleton', 'aria-hidden': 'true' }));
          }
          nodes.push(row);
        }
      }
      loadingBox.replaceChildren(...nodes);
      loadingBox.hidden = nodes.length === 0;
    }
    groupsBox.hidden = initialLoad;
    if (initialLoad) {
      listEmpty.hidden = true;
      notFound.hidden = true;
      return;
    }
    projectGroups.hidden = !query.trim() && collapsedGroups.has('projects');
    projectsToggle.setAttribute('aria-expanded', String(!projectGroups.hidden));
    projectsList = ui.projects ?? null;
    const visible = threadList(model).filter((x) => !x.draft && !x.sideChat);
    const archived = filterThreads(visible.filter(s => s.archived), query).map(session => ({ session, depth: 0, kids: 0 }));
    const all = visible.filter(s => !s.archived);
    const working = new Set(all.filter(s => s.state === 'answering').map(s => s.id));
    for (const id of workAnimationStarts.keys()) if (!working.has(id)) workAnimationStarts.delete(id);
    for (const id of working) if (!workAnimationStarts.has(id)) workAnimationStarts.set(id, now());
    const selectedThread = ui.selected ? model.sessions[ui.selected] : undefined;
    activeProject = selectedThread ? (selectedThread.projectId || '') : null;
    const pins = effectivePins(all, ui.pins);
    const matches = filterThreads(all, query);
    // A manually nested branch follows the parent's sidebar placement, including another project.
    const byId = new Map(all.map(s => [s.id, s]));
    const placement = new Map();
    function homeOf(session, seen) {
      if (placement.has(session.id)) return placement.get(session.id);
      if (seen.has(session.id)) return session;
      seen.add(session.id);
      const parent = byId.get(session.parent);
      const parentHome = parent && homeOf(parent, seen);
      const home = parentHome && (session.parentChanged || parentHome !== parent) ? parentHome : session;
      placement.set(session.id, home);
      return home;
    }
    for (const session of all) homeOf(session, new Set());
    const filtered = matches.filter(s => !threadSections.has(placement.get(s.id).id));
    const groups = groupThreads(filtered, { pinned: pins, projects: projectsList, placement, includeEmpty: query.trim() === '', collapsed: query.trim() ? new Set() : foldedParents });
    const placedRows = new Map();
    for (const session of matches) {
      const section = threadSections.get(placement.get(session.id).id);
      if (!section) continue;
      const rows = placedRows.get(section) || [];
      rows.push({ session });
      placedRows.set(section, rows);
    }
    const rowsIn = (section, natural = []) => {
      const placed = placedRows.get(section) || [];
      const order = new Map((sectionRows.get(section) || []).map((id, index) => [id, index]));
      if (!placed.length && !order.size) return natural;
      const members = new Set([...natural, ...placed].map(row => row.session.id));
      for (const row of natural) for (const child of row.hidden ?? []) members.add(child.id);
      return buildTree(matches.filter(s => members.has(s.id)), query.trim() ? new Set() : foldedParents,
        (a, b) => ((order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity)) || byOrder(a, b));
    };
    const rowSig = (r) => [branchGlyph(r.session, r.hidden, { now: now(), silentMin: ui.silentMin ?? SILENT_DEFAULT_MIN }), r.depth, r.kids, r.collapsed, r.session.parent, r.session.id, r.session.name, familyOf(r.session), r.session.daemonId, r.session.state, r.session.updatedAt, ui.unviewedMail?.[r.session.id]?.length || 0, r.session.rank, r.session.projectId, threadProjectHint(r.session), (sidebarTask(r.session) || {}).number, ui.unread ? ui.unread[r.session.id] : undefined, Boolean(r.session.pendingQuestion), r.session.waitingReason, r.session.routeState?.task?.state, r.session.indexTaskState, r.session.taskDetails?.status, (mergeLabel(r.session.routeState?.task) || {}).text, (() => { const a = attention(r.session, { now: now(), silentMin: ui.silentMin ?? SILENT_DEFAULT_MIN, unread: Boolean(ui.unread && ui.unread[r.session.id] === true), acked: (ui.acked || {})[r.session.id] || '' }); return `${a.state}:${a.blink}:${a.minutes}`; })()];
    const sig = JSON.stringify([loading?.sessions.phase, ui.selected, activeProject, query, archived.map(rowSig), groupMenu, [...placedRows].map(([id, rows]) => [id, rows.map(rowSig)]), [...expandedGroups], sideKit.sig(), groups.pinned.map(rowSig), groups.projects.map((p) => [p.project, p.id, p.rows.map(rowSig)])]);
    const shown = groups.pinned.length + groups.projects.length + placedRows.size + archived.length;
    listEmpty.hidden = Boolean(loading && (loading.projects.phase !== 'ready' || loading.sessions.phase !== 'ready')) || visible.length > 0 || (projectsList !== null && projectsList.length > 0);
    notFound.hidden = Boolean(loading && (loading.sessions.phase !== 'ready' || loading.projects.phase !== 'ready')) || !(visible.length > 0 && shown === 0);
    if (sig === listSig) return;
    if (sideKit.isDragging()) { sideKit.deferRender(); return; } // пока тащат, список не пересобирается
    listSig = sig;
    const named = groups.projects.filter((p) => p.project !== '');
    const recent = groups.projects.find((p) => p.project === '');
    stickyObserver?.disconnect();
    stickyObserver?.observe(groupsBox);
    stickyRows.length = 0;
    sideKit.rebuild(() => {
      const sections = { projects: projectsSection };
      const pinned = rowsIn('pinned', groups.pinned);
      if (pinned.length) sections.pinned = groupNode(t('sessions.pinned'), pinned, ui, pins, null, 'pinned');
      if (recent || placedRows.has('recent')) sections.recent = groupNode(t('sessions.no_project'), rowsIn('recent', recent?.rows), ui, pins, { id: '', free: true }, 'recent');
      const projectNodes = (id) => named.filter(p => (projectSections.get(p.id) || 'projects') === id)
        .map(p => groupNode(p.project, p.rows, ui, pins, { id: p.id }));
      projectGroups.replaceChildren(...projectNodes('projects'));
      for (const custom of customSections) {
        const { id, title } = custom;
        if (hiddenSections.has(id)) continue;
        const toggle = sectionToggle(title);
        const actions = h(doc, 'div', { class: 'group-actions' });
        const head = h(doc, 'div', { class: 'projects-head custom-section-head' }, h(doc, 'h3', { class: 'group-title' }, toggle), actions);
        bindSectionMenu(head, toggle, actions, custom);
        const rows = rowsIn(id);
        const gctx = { key: id, ids: rows.map(row => row.session.id), draggable: true, reorder: ids => { sectionRows.set(id, ids); refreshSidebar(); } };
        const body = h(doc, 'div', {}, ...projectNodes(id), rows.length ? threadRows(rows, ui, pins, gctx) : false);
        const section = h(doc, 'section', { class: 'sidebar-projects-section' }, head, body);
        collapseControl(toggle, body, id);
        sideKit.sectionDnd(section, head, id, reorderSection, moveThreadToSection);
        sections[id] = section;
      }
      const archive = archived.length ? groupNode('Архив', archived, ui, pins, null, 'archive') : null;
      groupsBox.replaceChildren(...sectionOrder.map(id => sections[id]).filter(Boolean), ...(archive ? [archive] : []),
        ...(hiddenSections.size ? [showHiddenSections] : []));
      if (sectionPopup && !sectionPopup.anchor.isConnected) closeSectionPopup();
    });
    if (stickyObserver) measureStickyRows();
    sideKit.afterRender(groupsBox);
  }

  // меню «⋯» закрывается кликом в стороне и Esc
  doc.addEventListener('click', (e) => {
    if (groupMenu === '' || e.composedPath().some((n) => n && n.classList && n.classList.contains('group-menu'))) return;
    closeGroupMenu();
  });
  doc.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || groupMenu === '' || projectsUi.openCount() > 0) return;
    closeGroupMenu();
  });

  // ---------------------------------------------------------------- центр: заголовок и разговор

  const backButton = h(doc, 'button', { type: 'button', class: 'icon-btn chat-back', 'aria-label': t('chat.back'), title: t('chat.back') }, icon(doc, 'i-back'));
  // Заголовок переименовывается на месте (задача 192): поле лежит поверх текста тех же размеров, ничего не прыгает
  const titleText = h(doc, 'span', { class: 'title-text', title: t('chat.rename'), tabindex: '0', role: 'button' });
  const titleInput = h(doc, 'input', { class: 'title-input', type: 'text', maxlength: '200', autocomplete: 'off', 'aria-label': t('chat.rename'), hidden: true });
  // номер задачи сессии (если есть): приглушённо рядом с названием, без решётки
  const taskNo = h(doc, 'button', { type: 'button', class: 'task-no link-btn', hidden: true });
  taskNo.addEventListener('click', () => openTaskDetails(current.session));
  // «родитель › ребёнок» (задача 192.3): у дочерней сессии перед названием стоит название родителя, клик открывает его чат
  const crumb = h(doc, 'button', { type: 'button', class: 'title-parent', hidden: true });
  const crumbSep = h(doc, 'span', { class: 'title-sep', 'aria-hidden': 'true', text: '›', hidden: true });
  crumb.addEventListener('click', () => { if (crumb.dataset.parent) handlers.onSelect(crumb.dataset.parent); });
  const continuationLink = h(doc, 'button', { type: 'button', class: 'title-parent', hidden: true });
  continuationLink.addEventListener('click', () => { const origin = current.session?.sourceThread || current.session?.lifecycleOwner; if (!current.session?.draft && origin) handlers.onSelect(origin); });
  const title = h(doc, 'h2', { class: 'title' }, crumb, crumbSep, taskNo, titleText, titleInput);
  title.append(continuationLink);
  let renaming = false;
  function finishRename(save) {
    if (!renaming) return;
    renaming = false;
    title.classList.remove('is-editing');
    titleInput.hidden = true;
    const session = current.session;
    const name = titleInput.value.trim();
    if (save && session && name !== '' && name !== session.name) {
      titleText.textContent = name;
      handlers.onRename(session.id, name);
    }
  }
  function startRename() {
    const session = current.session;
    if (renaming || !session || session.draft) return;
    renaming = true;
    titleInput.value = session.name;
    title.classList.add('is-editing');
    titleInput.hidden = false;
    titleInput.focus();
    titleInput.select();
  }
  titleText.addEventListener('click', startRename);
  titleText.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startRename(); } });
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finishRename(true); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishRename(false); }
  });
  titleInput.addEventListener('blur', () => finishRename(true));
  // Настройка нового потока перед первой отправкой: проект — чипом в ряду редактора (задача 361, по образцу BB).
  let browseTicket = 0;
  const invalidateBrowse = () => { browseTicket += 1; };
  const baseName = (path) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  // У проекта с несколькими папками — какая из них; иначе выбор не показывается.
  const draftFolder = h(doc, 'select', { class: 'status-btn draft-folder', 'aria-label': t('chat.draft_folder'), hidden: true });
  draftFolder.addEventListener('change', () => { invalidateBrowse(); if (currentTrace) handlers.onDraftFolder(currentTrace, draftFolder.value); });
  // папка черновика из списка проектов страницы (с признаком repo) или null
  function draftFolderInfo(session) {
    const project = (projectsList ?? []).find((p) => p.id === session.projectId);
    return project ? project.folders.find((f) => f.path === session.folder) || null : null;
  }
  let folderSig = '';
  function syncDraftFolder(session) {
    const project = (projectsList ?? []).find((p) => p.id === session.projectId);
    const folders = project ? project.folders : [];
    const sig = JSON.stringify([folders.map((f) => f.path), session.folder]);
    if (sig === folderSig) return;
    folderSig = sig;
    draftFolder.hidden = !session.draft || folders.length < 2;
    draftFolder.replaceChildren(...folders.map((f) => h(doc, 'option', { value: f.path, text: baseName(f.path) })));
    draftFolder.value = session.folder || folders[0]?.path || '';
    draftFolder.title = draftFolder.value;
  }
  // Шапка чата (задача 192.6): только название (с «родитель ›» и номером задачи) и шеврон ⌄ с меню действий сессии
  const headMenu = h(doc, 'span', { class: 'head-menu' });
  let headCtx = null; // { session, pinned, unread } показанной сессии
  function syncHeadMenu() {
    if (!headCtx) { headMenu.replaceChildren(); return; }
    const open = sideKit.menuFor(headCtx.session, { pinned: headCtx.pinned, unread: headCtx.unread, rename: startRename }, 'head');
    headMenu.replaceChildren(...[sideKit.headButton(headCtx.session), open].filter(Boolean));
    sideKit.positionMenus(headMenu);
  }
  const titleBlock = h(doc, 'div', { class: 'title-block', hidden: true }, title, headMenu);
  const railButton = h(doc, 'button', { type: 'button', class: 'icon-btn', 'aria-label': t('rail.toggle'), title: t('rail.toggle'), 'aria-pressed': 'true' }, icon(doc, 'i-panel'));
  const sideToggle = h(doc, 'button', { type: 'button', class: 'icon-btn', 'aria-label': 'Боковые чаты', title: 'Боковые чаты', 'aria-pressed': 'false', hidden: true }, icon(doc, 'i-panel'));
  sideToggle.addEventListener('click', () => handlers.onToggleSideChat(currentTrace));
  const waitingThreads = h(doc, 'details', { class: 'waiting-threads', hidden: true });
  const waitingCount = h(doc, 'summary', { 'aria-label': 'Ожидающие вопросы' });
  const waitingList = h(doc, 'ul');
  waitingThreads.append(waitingCount, waitingList);
  const topbar = h(doc, 'header', { class: 'topbar' }, backButton, titleBlock, waitingThreads, sideToggle, railButton);
  let waitingSignature = '';

  function renderWaitingThreads(model) {
    const threads = Object.values(model.sessions).filter(s => !s.archived &&
      (s.pendingQuestion || s.indexWaitKey?.startsWith('q:')));
    const signature = JSON.stringify(threads.map(s => [s.id, s.name, s.pendingQuestion?.questions.length || 1]));
    if (signature === waitingSignature) return;
    waitingSignature = signature;
    waitingThreads.hidden = threads.length === 0;
    if (!threads.length) waitingThreads.open = false;
    const count = threads.reduce((sum, s) => sum + (s.pendingQuestion?.questions.length || 1), 0);
    waitingCount.textContent = 'Вопросы · ' + count;
    waitingList.replaceChildren(...threads.map(s => {
      const link = h(doc, 'a', { href: '#s=' + encodeURIComponent(s.id), text: s.name });
      link.addEventListener('click', event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button > 0) return;
        event.preventDefault();
        waitingThreads.open = false;
        handlers.onSelect(s.id);
      });
      return h(doc, 'li', {}, link);
    }));
  }

  const pick = h(doc, 'p', { class: 'pick', text: t('chat.pick') });
  const thread = h(doc, 'div', { class: 'thread' });
  const historyLoading = h(doc, 'p', { class: 'history-loading', role: 'status', hidden: true, text: t('loading.history') });
  const taskReport = h(doc, 'div', { class: 'service-note task-report', hidden: true });
  const askCard = h(doc, 'div', { class: 'ask', role: 'dialog', hidden: true });
  const askWrap = h(doc, 'div', { class: 'ask-wrap', hidden: true }, askCard);
  const canopusUi = createCanopusTaskUi(doc, handlers, { agents: () => Object.keys((current.model && current.model.catalog) || {}).sort(), availableDaemons });
  const log = h(doc, 'div', { class: 'log', role: 'log', 'aria-live': 'off' }, thread, historyLoading, taskReport, canopusUi.el, askWrap);
  const emptyChat = h(doc, 'p', { class: 'empty', text: t('chat.empty') });

  // поле ввода
  const input = h(doc, 'textarea', {
    id: 'composer-input', rows: 1, placeholder: t('composer.placeholder'), 'aria-label': t('chat.input_label'),
  });
  const ghost = h(doc, 'div', { id: 'composer-ghost', class: 'composer-ghost', hidden: true });
  const commandMenu = h(doc, 'div', { class: 'composer-commands', hidden: true, 'aria-label': t('command.menu') });
  const field = h(doc, 'div', { class: 'composer-field' }, input, ghost, commandMenu);
  const dismissedSuggestions = new Map();
  // Кнопки круглые, без видимого текста: имя — для чтения с экрана, подсказка о клавишах — в title (задача 192).
  const micButton = h(doc, 'button', { type: 'button', class: 'mic-btn', 'data-tip': `${t('voice.start')} · ${t('voice.right_click')}`, 'aria-label': `${t('voice.label')}: ${t('voice.start')}`, 'data-state': 'idle' }, icon(doc, 'i-mic'));
  const wave = h(doc, 'div', { class: 'wave', 'aria-hidden': 'true', hidden: true }, ...Array.from({ length: BARS }, () => h(doc, 'i')));
  const micTimer = h(doc, 'span', { class: 'mic-timer', 'aria-hidden': 'true', hidden: true });
  // стрелка рядом с микрофоном открывает меню: провайдер распознавания, язык, микрофон
  const micMore = h(doc, 'button', { type: 'button', class: 'mic-more', title: t('voice.menu'), 'aria-label': t('voice.menu'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon(doc, 'i-chevron-down'));
  const voiceMenu = h(doc, 'div', { class: 'menu voice-menu', role: 'menu', 'data-side': 'right', hidden: true });
  const voiceList = h(doc, 'div', { class: 'menu-list' });
  voiceMenu.append(voiceList);
  const micWrap = h(doc, 'div', { class: 'mic-wrap' }, micButton, micMore, voiceMenu);
  // Ошибки голоса — красная плашка над полем: position absolute, место в потоке не занимает, макет не прыгает
  const voiceToastText = h(doc, 'span', { class: 'voice-toast-text' });
  const voiceToastClose = h(doc, 'button', { type: 'button', class: 'voice-toast-close', title: t('voice.dismiss'), 'aria-label': t('voice.dismiss') }, icon(doc, 'i-x'));
  const voiceHint = h(doc, 'div', { class: 'voice-toast', role: 'alert', hidden: true }, voiceToastText, voiceToastClose);
  const voiceToast = createToast({
    show(text) { voiceToastText.textContent = text; voiceHint.hidden = false; },
    hide() { voiceHint.hidden = true; voiceToastText.textContent = ''; },
    timers: { setTimeout: (f, ms) => globalThis.setTimeout(f, ms), clearTimeout: (id) => globalThis.clearTimeout(id) },
  });
  voiceHint.addEventListener('click', () => voiceToast.hide());
  const cancelButton = h(doc, 'button', { type: 'button', class: 'cancel-btn', hidden: true, 'data-tip': t('chat.cancel'), 'aria-label': t('chat.cancel') }, icon(doc, 'i-stop'), h(doc, 'span', { class: 'sr-only', text: t('chat.cancel') }));
  const sendButton = h(doc, 'button', { type: 'button', class: 'send-btn', 'data-tip': t('composer.hint'), disabled: true }, icon(doc, 'i-return'), h(doc, 'span', { class: 'sr-only', text: t('chat.send') }));
  const urgentInput = h(doc, 'input', { type: 'checkbox' });
  const urgentLabel = h(doc, 'label', { class: 'composer-urgent', title: t('composer.urgent_hint'), hidden: true },
    urgentInput, t('composer.urgent'));
  // картинки сообщения: полоска превью — первой строкой карточки (задача 192)
  const viewer = createViewer(doc, { h, icon });
  const attach = createAttachUi(doc, {
    h, icon, showError: (text) => voiceToast.show(text), onChange: () => fitInput(),
    onView: (images, at, from) => viewer.open(images, at, from),
  });
  // панель записи (таймер и дорожка) лежит поверх карточки справа от места микрофона: ширина поля не меняется
  const recPanel = h(doc, 'div', { class: 'rec-panel' }, micTimer, wave);
  const plusButton = h(doc, 'button', { type: 'button', class: 'plus-btn', title: t('images.add'), 'aria-label': t('images.add') }, icon(doc, 'i-plus'));
  const box = h(doc, 'div', { class: 'box' }, attach.row, field, recPanel);
  attach.bindPicker(plusButton);
  attach.bindPaste(input);
  attach.bindDrop(box);
  // счётчик очереди (Enter при работающем агенте); клик убирает последнее сообщение

  // строка статуса под полем: слева режим (когда агент его сообщает), справа модель и спиннер хода
  // Голосовой ввод (задача 192): нажать и держать — пишет, отпустить — стоп; короткое нажатие и Пробел/Enter — переключатель.
  let storage = null;
  try { storage = win && win.localStorage ? win.localStorage : null; } catch { storage = null; }
  const page = pageLang(doc);
  const voiceSettings = createVoiceSettings({
    storage,
    fetchFn: (...args) => win.fetch(...args),
    mediaDevices: win && win.navigator ? win.navigator.mediaDevices : undefined,
    page,
  });
  const voiceChange = () => { fitInput(); if (currentTrace) drafts.set(currentTrace, input.value); };
  // Запись: «Слушаю…» вместо подсказки, дорожка уровня, «↵» вместо отправки (задача 192)
  function meterForWave(track) {
    const bars = [...track.children];
    return createMeter({
      mediaDevices: win?.navigator?.mediaDevices,
      AudioCtx: win ? (win.AudioContext || win.webkitAudioContext) : undefined,
      getMic: () => voiceSettings.state.mic,
      onLevels: levels => {
        const heights = barHeights(levels, 3, 22);
        bars.forEach((bar, i) => { bar.style.height = `${heights[i]}px`; });
      },
    });
  }
  const meter = meterForWave(wave);
  let recordingNow = false;
  function paintRecording(state) {
    const v = recordingView(state);
    input.placeholder = t(v.placeholderKey);
    box.classList.toggle('recording', v.showWave);
    const micUse = micButton.querySelector('use');
    if (micUse) micUse.setAttribute('href', v.showWave ? '#i-mic-fill' : '#i-mic');
    wave.hidden = !v.showWave;
    recordingNow = v.hideSend;
    input.spellcheck = !v.showWave; // красные волны орфографии при записи не нужны
    syncSend();
    if (v.showWave) meter.start(); else meter.stop();
  }
  // Таймер записи «0:07» рядом с кнопкой, пока идёт запись
  let micClock = null;
  let micStartedAt = 0;
  const paintMicTimer = () => { micTimer.textContent = clockText((now() - micStartedAt) / 1000); };
  function setMicTimer(on) {
    if (on && micClock === null) {
      micStartedAt = now();
      paintMicTimer();
      micTimer.hidden = false;
      micClock = setInterval(paintMicTimer, 500);
    } else if (!on && micClock !== null) {
      clearInterval(micClock);
      micClock = null;
      micTimer.hidden = true;
      micTimer.textContent = '';
    }
  }
  // Состояние кнопки и подсказка под полем: «недоступно» (серая: браузер без распознавания) и «ошибка» (можно повторить)
  const voiceStatus = (s) => {
    micButton.dataset.state = s.state;
    const hint = t(micTitleKey(s.state));
    micButton.dataset.tip = s.state === 'recording' || s.state === 'processing' ? hint : `${hint} · ${t('voice.right_click')}`;
    micButton.setAttribute('aria-label', `${t('voice.label')}: ${hint}`);
    setMicTimer(s.state === 'recording');
    paintRecording(s.state);
    if (s.state === 'unavailable') voiceToast.show(t('voice.unavailable', { reason: s.reason }));
    else if (s.state === 'error') voiceToast.show(t('voice.failed', { reason: s.reason }));
    else if (s.state === 'processing' && s.reason) voiceToast.show(t('voice.processing_note', { note: s.reason }));
    else if (s.state !== 'processing') voiceToast.hide();
  };
  const makeBrowserDictation = (field, onChange, onStatus) => createDictation({
    Ctor: speechCtor(win),
    field,
    lang: () => langFor('browser', voiceSettings.state.lang, page),
    onChange,
    onStatus,
  });
  const makeLocalDictation = (field, onChange, onStatus) => createLocalDictation({
    field,
    mediaDevices: win && win.navigator ? win.navigator.mediaDevices : undefined,
    AudioCtx: win ? (win.AudioContext || win.webkitAudioContext) : undefined,
    fetchFn: (...args) => win.fetch(...args),
    getLang: () => langFor('local', voiceSettings.state.lang),
    getMic: () => voiceSettings.state.mic,
    workletUrl: new URL('./rec-worklet.js', import.meta.url).href,
    onChange,
    onStatus,
  });
  const browserDictation = makeBrowserDictation(input, voiceChange, voiceStatus);
  const localDictation = makeLocalDictation(input, voiceChange, voiceStatus);
  // Одна ручка на два распознавателя: какой работает, решает выбор в меню на момент нажатия.
  let currentDictation = browserDictation;
  const dictation = {
    start() { currentDictation = voiceSettings.provider() === 'local' ? localDictation : browserDictation; return currentDictation.start(); },
    stop() { currentDictation.stop(); },
    cancel() { if (currentDictation.cancel) currentDictation.cancel(); },
    toggle() { if (currentDictation.active()) currentDictation.stop(); else this.start(); },
    active() { return browserDictation.active() || localDictation.active(); },
  };
  // серая кнопка — только если работать будет браузерный распознаватель, а его в этом браузере нет
  const syncMicIdle = () => {
    if (micButton.dataset.state !== 'idle' && micButton.dataset.state !== 'unavailable') return;
    micButton.dataset.state = voiceSettings.provider() === 'browser' && !speechCtor(win) ? 'unavailable' : 'idle';
  };
  syncMicIdle();
  voiceSettings.refreshStatus().then(syncMicIdle);

  // ---- меню голосового ввода
  const voiceRow = ({ name, description, checked, disabled, onPick }) => {
    const row = menuRow({ name, description, checked, onPick: disabled ? () => {} : onPick });
    if (disabled) row.setAttribute('aria-disabled', 'true');
    return row;
  };
  function renderVoiceMenu() {
    const st = voiceSettings.state;
    const provider = voiceSettings.provider();
    const offline = st.available === false;
    const rows = [
      h(doc, 'div', { class: 'menu-head', text: t('voice.provider_head') }),
      voiceRow({ name: t('voice.p_browser'), checked: provider === 'browser', onPick: () => { voiceSettings.setProvider('browser'); syncMicIdle(); renderVoiceMenu(); } }),
      voiceRow({
        name: t('voice.p_local'), description: offline ? t('voice.not_running') : false, checked: provider === 'local', disabled: offline,
        onPick: () => { voiceSettings.setProvider('local'); syncMicIdle(); renderVoiceMenu(); },
      }),
      ...(openSettings ? [voiceRow({
        name: t('voice.hub_settings'),
        onPick: () => { closeVoiceMenu(); openSettings('hub', 'voice'); },
      })] : []),
      h(doc, 'div', { class: 'menu-sep', role: 'separator' }),
      h(doc, 'div', { class: 'menu-head', text: t('voice.lang_head') }),
      ...LANGS.map((l) => voiceRow({
        name: l.id === 'auto' ? t('voice.lang_auto') : l.name, checked: st.lang === l.id,
        onPick: () => { voiceSettings.setLang(l.id); renderVoiceMenu(); },
      })),
      h(doc, 'div', { class: 'menu-sep', role: 'separator' }),
      h(doc, 'div', { class: 'menu-head', text: provider === 'local' ? t('voice.mic_head') : t('voice.mic_head_browser') }),
      voiceRow({ name: t('voice.mic_default'), checked: st.mic === '' || !st.mics.devices.some((d) => d.id === st.mic), onPick: () => { voiceSettings.setMic(''); renderVoiceMenu(); } }),
      ...st.mics.devices.filter((d) => d.id !== 'default').map((d, i) => voiceRow({
        name: d.label || t('voice.mic_n', { n: i + 1 }), checked: st.mic === d.id, onPick: () => { voiceSettings.setMic(d.id); renderVoiceMenu(); },
      })),
    ];
    if (!st.mics.labelled) {
      rows.push(voiceRow({
        name: t('voice.mic_allow'),
        onPick: async () => {
          try {
            const stream = await win.navigator.mediaDevices.getUserMedia({ audio: true });
            for (const track of stream.getTracks()) track.stop();
          } catch (e) {
            voiceStatus({ state: 'error', reason: e && e.name === 'NotAllowedError' ? t('voice.err_denied') : t('voice.err_no_mic') });
          }
          await voiceSettings.refreshMics();
          renderVoiceMenu();
        },
      }));
    }
    voiceList.replaceChildren(...rows);
    voiceMenu.hidden = false;
    micMore.setAttribute('aria-expanded', 'true');
  }
  function closeVoiceMenu() {
    voiceMenu.hidden = true;
    micMore.setAttribute('aria-expanded', 'false');
  }
  const toggleVoiceMenu = () => {
    if (!voiceMenu.hidden) { closeVoiceMenu(); return; }
    renderVoiceMenu();
    // статус сервера и список микрофонов узнаём при открытии: сервер могли запустить или остановить
    Promise.all([voiceSettings.refreshStatus(), voiceSettings.refreshMics()]).then(() => { if (!voiceMenu.hidden) renderVoiceMenu(); syncMicIdle(); });
  };
  micMore.addEventListener('click', toggleVoiceMenu);
  // правый клик на микрофоне — то же меню (провайдер, язык, микрофон), как и по стрелке рядом
  micButton.addEventListener('contextmenu', (e) => { e.preventDefault(); if (voiceMenu.hidden) toggleVoiceMenu(); });
  doc.addEventListener('click', (e) => { if (!voiceMenu.hidden && !e.composedPath().includes(micWrap)) closeVoiceMenu(); });
  doc.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !voiceMenu.hidden) closeVoiceMenu(); });
  const micPress = createMicPress({ dictation, now, onStart: () => { voiceSettings.refreshStatus().then(syncMicIdle); } });
  micButton.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    micPress.down();
  });
  doc.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dictation.active()) { e.preventDefault(); dictation.cancel(); } });
  micButton.addEventListener('pointerup', () => micPress.up());
  micButton.addEventListener('pointercancel', () => micPress.up());
  micButton.addEventListener('pointerleave', () => micPress.up());
  micButton.addEventListener('click', (e) => { if (e.detail === 0) micPress.key(); });

  const statusModel = h(doc, 'span', { class: 'status-model' });
  const familyButton = h(doc, 'button', { type: 'button', class: 'status-btn agent-picker-button', hidden: true, title: t('status.agent'), 'aria-label': t('status.agent'), 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
  const modeError = h(doc, 'span', { class: 'approval-error', role: 'status', hidden: true });
  const modeButton = h(doc, 'button', { type: 'button', class: 'status-btn', hidden: true, title: t('menu.agent_permissions'), 'aria-label': t('menu.agent_permissions'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  const modelButton = h(doc, 'button', { type: 'button', class: 'status-btn', hidden: true, title: t('status.model'), 'aria-label': t('status.model'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  const effortButton = h(doc, 'button', { type: 'button', class: 'status-btn effort-picker-button', hidden: true, title: t('menu.effort'), 'aria-label': t('menu.effort'), 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  const taskRouteLabel = h(doc, 'span', { class: 'task-route-label muted', hidden: true });
  const prepareTaskButton = h(doc, 'button', { type: 'button', class: 'status-btn', text: t('taskDraft.prepare') });
  prepareTaskButton.addEventListener('click', () => {
    if (currentTrace && !taskDraftPending.has(currentTrace) && handlers.onPrepareTask(currentTrace)) {
      taskDraftPending.add(currentTrace);
      prepareTaskButton.disabled = true;
    }
  });
  // Под полем новой сессии: Worktree · режим · агент · модель · усилие; проект выбирается только списком посреди пустого чата (задача 192.6).
  const worktreeButton = h(doc, 'button', { type: 'button', class: 'status-btn worktree-chip', hidden: true, 'aria-pressed': 'true', title: t('route.worktree_on') },
    icon(doc, 'i-branch'), h(doc, 'span', { text: t('route.worktree') }));
  worktreeButton.addEventListener('click', async () => {
    if (worktreeButton.disabled || !currentTrace) return;
    const s = current.session;
    if (!s || s.id !== currentTrace) return;
    const rs = s.routeState;
    const choice = await projectsUi.pickWorkspace({ folder: s.projectId ? s.folder : '',
      worktree: s.draft ? s.worktree !== false : rs && rs.useTree !== false,
      sourceBranch: s.draft ? (s.sourceBranch || '') : (rs && rs.sourceBranch || '') });
    if (choice) handlers.onWorkspace(s.id, s.folder, choice);
  });
  // Задача 192.12: набор «роль → семья, модель, усилие» — выбор под полем новой сессии и у открытой сессии
  // Задача 265: чип «Результат» — кнопка с общим меню, а не select (его ширина была по самой длинной строке):
  // чип ограничен и сокращает текст многоточием, полный текст — в title и aria-label, меню ограничено и слева.
  const resultRepoButton = h(doc, 'button', { type: 'button', class: 'status-btn result-chip', hidden: true, title: 'Репозиторий результата', 'aria-label': 'Репозиторий результата', 'aria-haspopup': 'menu', 'aria-expanded': 'false' });
  let resultRepoRecords = [];
  let resultRepoShown = { selected: '', label: '' };
  function fillResultRepos(selected = '', label = '') {
    resultRepoShown = { selected, label };
    const record = resultRepoRecords.find((p) => p.id === selected);
    const text = selected ? `Сдача в: ${record ? `${record.dir} → ${record.remote}/${record.branch}` : (label || selected)}` : 'Сдача в репозиторий проекта';
    resultRepoButton.replaceChildren(h(doc, 'span', { text }));
    resultRepoButton.title = text;
    resultRepoButton.setAttribute('aria-label', text);
  }
  async function refreshResultRepos() {
    if (!projectsApi || !projectsApi.listResultRepos) return;
    const r = await projectsApi.listResultRepos();
    if (r.ok) {
      resultRepoRecords = (r.body && r.body.repositories) || [];
      fillResultRepos(resultRepoShown.selected, resultRepoShown.label);
      if (menuKind === 'result') renderMenu();
    }
  }
  async function registerResultRepo() {
    const trace = currentTrace;
    if (!trace) return;
    const path = await projectsUi.pickFolder();
    if (!path) return;
    const inspected = await projectsApi.inspectResultRepo(path);
    if (!inspected.ok) { handlers.onNotice(inspected.error, 'error'); return; }
    const target = inspected.body;
    const confirmed = await projectsUi.confirm({ title: 'Подтвердить репозиторий результата', text: `${target.dir}\n${target.common}\n${target.url}\n${target.remote}/${target.branch}\nКарточка проекта Canopus не создаётся.`, ok: 'Подтверждаю', cancel: 'Отмена' });
    if (!confirmed || trace !== currentTrace) return;
    const registered = await projectsApi.registerResultRepo(target);
    if (!registered.ok) { handlers.onNotice(registered.error, 'error'); return; }
    resultRepoRecords.push(registered.body);
    fillResultRepos(registered.body.id);
    handlers.onResultRepo(trace, registered.body.id);
  }
  resultRepoButton.addEventListener('click', () => toggleMenu('result'));
  const daemonName = h(doc, 'span', { class: 'daemon-picker-name' });
  const daemonButton = h(doc, 'button', { type: 'button', class: 'status-btn daemon-picker', hidden: true,
    'aria-haspopup': 'menu', 'aria-expanded': 'false' }, h(doc, 'span', { class: 'daemon-dot', 'aria-hidden': 'true' }), daemonName);
  const daemonWarning = h(doc, 'small', { class: 'daemon-picker-warning', hidden: true, role: 'status' });
  daemonButton.addEventListener('click', () => toggleMenu('daemon'));
  const daemonBranch = h(doc, 'select', { class: 'status-btn', 'aria-label': 'Создать от ветки', hidden: true });
  // Задача 361, по образцу BB: в ряду редактора нового потока — Проект, среда (демон, папка или рабочее дерево), ветка.
  const projectChipName = h(doc, 'span', { class: 'chip-name' });
  const projectButton = h(doc, 'button', { type: 'button', class: 'status-btn project-chip', hidden: true, 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
    icon(doc, 'i-folder'), projectChipName, icon(doc, 'i-chevron-down'));
  projectButton.addEventListener('click', () => toggleMenu('project'));
  daemonBranch.addEventListener('change', () => handlers.onDraftEnvironmentBranch(currentTrace, daemonBranch.value));
  // Задача 192.4: где идёт работа (main, ветка папки проекта или своя ветка wip/задачи)
  const whereNote = h(doc, 'p', { class: 'where-note', hidden: true });
  const menu = h(doc, 'div', { class: 'menu composer-menu', role: 'menu', hidden: true });
  const modelProbe = h(doc, 'span', { class: 'model-probe item-handoff', role: 'status', hidden: true });
  const agentAnchor = h(doc, 'div', { class: 'agent-picker-anchor' }, modelProbe, familyButton, effortButton, menu);
  // The model picker owns its anchor; the lower mode selector is the only visible mode control.
  const statusGroup = h(doc, 'div', { class: 'status-group' }, agentAnchor);
  // Композиция нижней панели по макету 268 (task/design/new-chat.png): режим, семья, модель и усилие —
  // пилюли одной строкой ВНУТРИ карточки композера, а не отдельной строкой под ней.
  const boxBar = h(doc, 'div', { class: 'box-bar', 'data-empty': 'true' },
    plusButton, projectButton, daemonButton, worktreeButton, daemonBranch, draftFolder, prepareTaskButton, taskRouteLabel, h(doc, 'span', { class: 'grow' }), modeButton, modeError, statusGroup, modelButton,
    h(doc, 'div', { class: 'box-row' }, urgentLabel, micWrap, cancelButton, sendButton));
  box.append(boxBar, daemonWarning);
  const status = h(doc, 'div', { class: 'composer-status', 'data-empty': 'true' }, whereNote,
    h(doc, 'div', { class: 'env-row env-result' }, icon(doc, 'i-branch'), h(doc, 'span', { class: 'muted', text: t('rail.result_repo') }), resultRepoButton));
  const workspaceDiffButton = h(doc, 'button', { type: 'button', class: 'link-btn workspace-diff-btn', text: 'Показать изменения', hidden: true });
  const workspaceDiffPanel = h(doc, 'div', { class: 'workspace-diff-panel', hidden: true });
  status.append(workspaceDiffButton, workspaceDiffPanel);
  workspaceDiffButton.addEventListener('click', () => {
    const trace = currentTrace;
    const key = 'workspace-diff:' + trace;
    if (open.delete(key)) {
      renderWorkspaceDiff();
      return;
    }
    open.add(key);
    const refresh = () => { if (currentTrace === trace) renderWorkspaceDiff(); };
    loadDiffPatch(trace, '', key).finally(refresh);
    refresh();
  });
  function renderWorkspaceDiff() {
    const key = 'workspace-diff:' + currentTrace;
    workspaceDiffButton.hidden = !currentThread?.workspaceCwd || Boolean(currentThread.workspaceState);
    const expanded = !workspaceDiffButton.hidden && open.has(key);
    workspaceDiffButton.textContent = expanded ? 'Скрыть изменения' : 'Показать изменения';
    workspaceDiffButton.setAttribute('aria-expanded', String(expanded));
    workspaceDiffPanel.hidden = !expanded;
    workspaceDiffPanel.replaceChildren(...(expanded ? diffPanelNodes(key) : []));
  }


  // Меню выбора режима, модели и усилия (задача 192): показывает только то, что агент отдал по ACP.
  // Задача 265: сюда же меню репозитория результата ('result').
  const MENU_MODELS = 4;
  let menuKind = null;
  let selectedDaemon = '';
  let daemonProject;
  let remoteGitKey = '';
  let remoteGit;
  let reuseGitKey = '';
  let reuseGit;
  function renderReuseGit(project, daemon, reuse) {
    const key = reuse && project && projectsApi?.daemonGit ? JSON.stringify([project.id, daemon, reuse]) : '';
    if (key === reuseGitKey) return;
    reuseGitKey = key;
    reuseGit = null;
    if (key) projectsApi.daemonGit(project.id, daemon, reuse).then(result => {
      if (reuseGitKey !== key) return;
      reuseGit = result;
      updateReuseGit(reuse);
    });
  }
  function updateReuseGit(path) {
    const branch = reuseGit?.ok && reuseGit.branch;
    worktreeButton.textContent = branch ? 'Существующая среда · ' + branch : 'Существующая среда';
    worktreeButton.title = reuseGit?.error || path;
    if (reuseGit?.dirty) {
      daemonWarning.hidden = false;
      daemonWarning.textContent = 'В выбранном рабочем дереве есть незакоммиченные изменения.';
    }
  }
  function renderRemoteGit(project, daemon) {
    const path = project?.daemonSources?.[daemon];
    const key = path && projectsApi?.daemonGit ? JSON.stringify([project.id, daemon, path]) : '';
    if (key !== remoteGitKey) {
      remoteGitKey = key;
      remoteGit = null;
      if (key) projectsApi.daemonGit(project.id, daemon).then(result => {
        if (remoteGitKey !== key) return;
        remoteGit = result;
        updateRemoteGit(path);
        if (menuKind === "daemon") renderMenu();
      });
    }
    if (daemon !== 'local') updateRemoteGit(path);
  }
  function updateRemoteGit(path) {
    const branch = remoteGit?.ok ? remoteGit.branch : '';
    const worktree = currentThread?.draft && currentThread.worktree;
    const reuse = currentThread?.environmentPath;
    const sources = remoteGit?.sources || [];
    daemonBranch.hidden = !worktree || currentThread.route === 'planning' || !remoteGit?.ok || remoteGit.isRepo === false;
    if (!daemonBranch.hidden) {
      daemonBranch.replaceChildren(h(doc, 'option', { value: '', text: 'Создать от текущей ветки' }),
        ...sources.map(source => h(doc, 'option', { value: source, text: 'Создать от ' + source.replace(/^refs\/(heads|remotes)\//, '') })));
      daemonBranch.value = currentThread.sourceBranch || '';
    }
    worktreeButton.textContent = reuse ? 'Существующая среда' : worktree ? 'Рабочее дерево' : branch ? 'Папка проекта · ' + branch : 'Папка проекта';
    worktreeButton.title = reuse || (remoteGit?.ok ? remoteGit.path : remoteGit?.error || path || missingDaemonSource);
    if (reuse) updateReuseGit(reuse);
  }
  // «Новый проект» из списка проектов нового потока: демон → его папка → имя; затем черновик получает проект и демона.
  async function newProject() {
    const trace = currentTrace;
    if (!trace || current.session?.draft !== true || typeof projectsUi.createProject !== 'function') return;
    closeMenu();
    const ticket = ++browseTicket;
    const created = await projectsUi.createProject({ names: (projectsList || []).map((p) => p.name), daemons: [{ id: 'local', status: 'online' }, ...availableDaemons().filter((daemon) => daemon.id !== 'local')], daemon: selectedDaemon === 'local' ? '' : selectedDaemon });
    if (!created || ticket !== browseTicket || currentTrace !== trace || current.session?.draft !== true) return;
    handlers.onDraftProjectCreated?.(trace, created);
    input.focus({ preventScroll: true });
  }
  let options = null;
  let currentAgent = '';
  let currentThread = null;
  let currentRoute = INTERACTIVE_STATE.route;
  let menuQuery = '';
  let menuSig = '';
  let menuTrigger = null;
  const menuSearch = h(doc, 'input', { type: 'search', class: 'menu-search', placeholder: t('menu.search'), 'aria-label': t('menu.search'), autocomplete: 'off', hidden: true });
  const familyFilter = h(doc, 'select', { class: 'menu-family-filter', 'aria-label': 'Семья моделей', hidden: true });
  const menuList = h(doc, 'div', { class: 'menu-list' });
  menu.append(h(doc, 'div', { class: 'menu-controls' }, familyFilter, menuSearch), menuList);
  let familyFilterSignature = '';
  const nameOf = (list, id) => (list.find((c) => c.id === id) || { name: '' }).name;
  // Режимы и усилие — по-русски там, где перевод известен; оригинал агента остаётся в title (labels-ru.js).
  const labelFor = (kind, list, id) => labelOf(kind, list.find((c) => c.id === id) || { name: '' });
  function directModelsFor(family) {
    const session = currentThread;
    const metadata = modelMetadata();
    const catalogModels = metadata?.status === 'ready' && metadata.expiresAt > now() ? metadata.families?.[family] : undefined;
    if (family === 'codex' && catalogModels?.length) return catalogModels;
    if (!session?.draft && session?.agent === family && session.optionsAgent === family && session.options.models.length > 0) {
      const threadModels = session.options.models.map((model) => ({ ...model, efforts: session.options.efforts }));
      if (family !== 'zai' || !catalogModels?.length) return threadModels;
      // ZCode 0.97 advertises Coding Plan models under the account namespace.
      const modelKey = (id) => id.replace(/^account:zai-individual-coding-plan\\/i, '').toLowerCase();
      const knownModels = new Set(threadModels.map((model) => modelKey(model.id)));
      return [...threadModels, ...catalogModels.filter((model) => !knownModels.has(modelKey(model.id)))];
    }
    if (catalogModels) return catalogModels;
    if (metadata && metadata.status === 'ready' && metadata.family === family && Number.isFinite(metadata.expiresAt) && metadata.expiresAt > now()) return metadata.models;
    const cached = current.model?.catalog?.[family];
    return Number.isFinite(cached?.updated) && cached.options.models.length
      ? cached.options.models.map(model => ({ ...model, efforts: cached.options.efforts })) : null;
  }

  const codexModelVariant = (id) => /^(.*)\[(low|medium|high|xhigh|max|ultra)\]$/.exec(id);

  // The legacy Codex catalog encodes effort in model IDs; modern ACP sets it separately.
  function pickerModelsFor(family, models) {
    const entries = new Map();
    for (const model of models || []) {
      const variant = family === 'codex' && codexModelVariant(model.id);
      if (!variant) {
        entries.set(model.id, { ...model, family, efforts: model.efforts || [] });
        continue;
      }
      const [, id, effort] = variant;
      if (!entries.has(id)) {
        entries.set(id, { id, family, name: (model.name || id).replace(/ \((low|medium|high|xhigh|max|ultra)\)$/i, ''), efforts: [], aliases: [] });
      }
      const entry = entries.get(id);
      entry.aliases?.push(model.id);
      if (!entry.efforts.some((option) => option.id === effort)) {
        entry.efforts.push(model.efforts?.find((option) => option.id === effort) || { id: effort, name: effort });
      }
    }
    return [...entries.values()];
  }

  function modelMenuRow(m, source) {
    const chosen = source && !source.pool && source.family === m.family
      && (source.model === m.id || m.aliases?.includes(source.model));
    const chosenEffort = chosen && (m.aliases?.includes(source.model) ? codexModelVariant(source.model)?.[2] : source.effort);
    const currentEffort = m.efforts.find((option) => option.id === chosenEffort);
    const effort = currentEffort?.id || m.efforts[0]?.id || '';
    return menuRow({ name: m.name || m.id, family: agentLabel(m.family), checked: chosen,
      onPick: () => pickSource({ family: m.family, model: m.id, effort }) });
  }

  let activeEffortModel;
  let pickerSource;
  let activeEffort = '';
  let canChooseEffort = false;
  let syncEffortMenu;
  const effortMenuSignature = () => JSON.stringify(activeEffortModel);

  function closeMenu() {
    menuKind = null;
    syncEffortMenu = undefined;
    menu.hidden = true;
    modeButton.setAttribute('aria-expanded', 'false');
    modelButton.setAttribute('aria-expanded', 'false');
    effortButton.setAttribute('aria-expanded', 'false');
    familyButton.setAttribute('aria-expanded', 'false');
    projectButton.setAttribute('aria-expanded', 'false');
    resultRepoButton.setAttribute('aria-expanded', 'false');
    daemonButton.setAttribute('aria-expanded', 'false');
  }

  function choose(setting, value) {
    if (currentTrace) handlers.onChoose(currentTrace, setting, value);
    closeMenu();
  }

  function pickSource(source, { keepMenu = false } = {}) {
    if (!currentTrace || !currentThread) return;
    if (currentThread.draft) handlers.onDraftSource?.(currentTrace, source);
    else if (typeof handlers.onSource === 'function') handlers.onSource(currentTrace, source);
    else handlers.onNotice?.('Этот сервер не поддерживает выбор источника агента');
    if (!keepMenu) closeMenu();
  }

  function positionMenu() {
    if (menu.hidden || !menuTrigger?.getBoundingClientRect || !menu.getBoundingClientRect) return;
    const trigger = menuTrigger.getBoundingClientRect();
    const viewportWidth = win?.innerWidth || doc.documentElement?.clientWidth;
    const viewportHeight = win?.innerHeight || doc.documentElement?.clientHeight;
    if (!viewportWidth || !viewportHeight) return;
    const bounds = ['mode', 'result'].includes(menuKind) ? { left: 0, right: viewportWidth } : chat.getBoundingClientRect();
    const gap = 8;
    const minLeft = Math.max(gap, bounds.left + gap);
    const right = Math.min(viewportWidth, bounds.right) - gap;
    menu.style.maxWidth = `${Math.max(0, right - minLeft)}px`;
    if (menuKind === 'project') menu.style.maxWidth = `${Math.max(0, Math.min(320, right - minLeft))}px`;
    menu.style.minWidth = menuKind === 'project' ? `${Math.min(208, right - minLeft)}px` : menuKind === 'agent' || menuKind === 'effort' ? '0' : `${Math.min(250, right - minLeft)}px`;
    const above = trigger.top - gap * 2;
    const below = viewportHeight - trigger.bottom - gap * 2;
    const openBelow = above < 180 && below > above;
    menu.style.top = openBelow ? `${trigger.bottom + gap}px` : 'auto';
    menu.style.bottom = openBelow ? 'auto' : `${viewportHeight - trigger.top + gap}px`;
    menu.style.maxHeight = `${Math.max(0, openBelow ? below : above)}px`;
    const width = menu.getBoundingClientRect().width;
    const desiredLeft = ['agent', 'effort', 'model', 'more'].includes(menuKind) ? trigger.right - width : trigger.left;
    menu.style.left = `${Math.max(minLeft, Math.min(desiredLeft, right - width))}px`;
  }

  function menuRow({ name, description, family, checked, number, arrow, tip, daemon, disabled = false, onPick }) {
    const row = h(doc, 'button', { type: 'button', class: 'menu-item', role: 'menuitem', 'aria-checked': checked ? 'true' : 'false', 'aria-disabled': disabled ? 'true' : undefined, disabled: disabled || undefined, title: tip || false },
      h(doc, 'span', { class: 'menu-check' }, checked ? icon(doc, 'i-check') : false),
      family ? h(doc, 'span', { class: 'menu-family', text: family }) : false,
      h(doc, 'span', { class: 'menu-label' }, h(doc, 'span', {}, daemon ? h(doc, 'span', { class: 'daemon-dot', 'aria-hidden': 'true' }) : false, name), description ? h(doc, 'small', { text: description }) : false),
      arrow ? h(doc, 'span', { class: 'menu-end' }, icon(doc, 'i-chevron-right')) : h(doc, 'span', { class: 'menu-end menu-num', text: number ? String(number) : '' }));
    if (daemon) {
      row.setAttribute('role', 'menuitemradio');
      row.dataset.daemonId = daemon.id;
      row.dataset.status = daemon.status;
    }
    if (!disabled) row.addEventListener('click', onPick);
    return row;
  }

  const daemonMenuSignature = () => JSON.stringify([selectedDaemon, availableDaemons(), daemonProject, currentThread?.worktree, currentThread?.folder]);
  const projectMenuSignature = () => JSON.stringify([(projectsList ?? []).map((p) => [p.id, p.name]), currentThread?.projectId]);
  function renderMenu() {
    const focusedDaemon = doc.activeElement?.dataset?.daemonId;
    menuList.replaceChildren();
    menu.dataset.kind = menuKind || '';
    familyFilter.hidden = menuKind !== 'agent';
    if (menuKind === 'daemon') {
      menuSearch.hidden = true;
      menu.dataset.side = 'left';
      const rows = availableDaemons().flatMap(daemon => {
        const missingSource = !hasDaemonSource(daemonProject, daemon.id);
        const offline = daemon.status === 'offline' || daemon.status === 'revoked';
        const canConnect = missingSource && daemon.id !== 'local' && Boolean(projectsApi?.checkoutFolders);
        const remoteWithoutGit = daemon.id === selectedDaemon && remoteGit?.isRepo === false;
        const treeSupported = daemon.id === 'local' ? daemonProject?.folders
          .some(folder => folder.path === currentThread?.folder && folder.repo !== false)
          : Boolean(projectsApi?.daemonGit) && !remoteWithoutGit && currentRoute === 'interactive';
        const heading = h(doc, 'div', { class: 'menu-head' },
          daemonDisplayName(daemon), ' · ', h(doc, 'span', { class: 'daemon-status', 'data-status': daemon.status, text: daemonStatus(daemon.status) }));
        const choices = (daemonProject ? [false, true] : [false]).map(worktree => {
          const disabled = (missingSource && (!canConnect || offline)) || (worktree && !treeSupported);
          const reason = missingSource ? missingDaemonSource
            : disabled ? (daemon.id === 'local' || remoteWithoutGit ? 'В выбранной папке нет Git'
              : currentRoute === 'planning' ? 'Рабочее дерево недоступно в режиме подготовки'
              : 'Рабочие деревья на этом демоне пока недоступны') : '';
          return menuRow({
            name: daemonProject ? (worktree ? 'Рабочее дерево' : 'Папка проекта') : daemonDisplayName(daemon),
            daemon,
            checked: daemon.id === selectedDaemon && (currentThread?.worktree === true) === worktree,
            disabled,
            // Плотность как в BB (361): адрес и время контакта — в подсказке строки; отсутствие папки у выбранного демона
            // сказано один раз строкой предупреждения под полем, у прочих демонов причина остаётся в строке.
            description: reason && !(reason === missingDaemonSource && daemon.id === selectedDaemon && !hasDaemonSource(daemonProject, selectedDaemon)) ? reason : '',
            tip: [daemonAddress(daemon), daemonStatus(daemon.status), daemonContact(daemon.last_contact)].filter(Boolean).join(' · '),
            onPick: () => {
              closeMenu();
              daemonButton.focus();
              if (canConnect) handlers.onConnectDraftDaemon(currentTrace, daemon.id, worktree);
              else handlers.onDraftDaemon(currentTrace, daemon.id, worktree);
            },
          });
        });
        if (daemonProject && !missingSource && daemon.id !== 'local' && projectsApi?.saveCheckout) {
          choices.push(menuRow({ name: 'Изменить checkout',
            disabled: offline,
            description: daemonProject.daemonSources?.[daemon.id],
            onPick: () => { closeMenu(); daemonButton.focus(); projectsUi.editCheckout(daemonProject, daemon.id); } }));
        }
        return [heading, ...choices];
      });
      const inventory = remoteGit?.worktreeInventory ?? remoteGit?.worktrees?.map(path => ({ path }));
      if (inventory?.length) {
        rows.push(h(doc, 'div', { class: 'menu-head', text: 'Рабочие деревья · ' + selectedDaemon }));
        for (const tree of inventory) {
          const disabled = tree.available === false;
          const threads = Object.values(current.model?.sessions || {}).filter(thread =>
            !thread.draft && thread.projectId === daemonProject?.id && thread.daemonId === selectedDaemon &&
            thread.workspaceCwd === tree.path);
          const description = [tree.branch || tree.commit?.slice(0, 12),
            disabled ? 'Папка недоступна' : tree.dirty ? 'Есть изменения' : '',
            tree.locked ? 'Защищено Git' : '', ...threads.map(thread => thread.name)].filter(Boolean).join(' · ');
          rows.push(menuRow({ name: tree.path, checked: currentThread?.environmentPath === tree.path, disabled, description,
            onPick: () => { closeMenu(); handlers.onDraftEnvironmentPath(currentTrace, selectedDaemon, tree.path); } }));
        }
      }
      menuList.append(...rows);
      menu.hidden = false;
      rows.find(row => row.dataset.daemonId === focusedDaemon)?.focus();
      return;
    }
    if (menuKind === 'project') {
      // Как в BB: поиск показывается, когда проектов больше пяти; список прокручивается; внизу — действия.
      const list = projectsList ?? [];
      const project = list.find(p => p.id === currentThread?.projectId);
      const query = menuQuery.trim().toLocaleLowerCase();
      menu.dataset.side = 'left';
      menuSearch.hidden = list.length <= 5;
      menuSearch.placeholder = t('chat.project_search');
      menuSearch.setAttribute('aria-label', t('chat.project_search'));
      const pick = (id) => { invalidateBrowse(); closeMenu(); input.focus({ preventScroll: true }); handlers.onDraftProject(currentTrace, id); };
      const rows = list.filter(p => p.name.toLocaleLowerCase().includes(query))
        .map(p => menuRow({ name: p.name, checked: p.id === project?.id, onPick: () => pick(p.id) }));
      menuList.classList.toggle('is-project-list', true);
      if (list.length) {
        if (!rows.length) rows.push(h(doc, 'div', { class: 'menu-head', text: t('chat.project_not_found') }));
        menuList.append(h(doc, 'div', { class: 'menu-head', text: t('chat.project_heading') }), ...rows);
      }
      if (!query || !list.length) {
        if (list.length) menuList.append(h(doc, 'div', { class: 'menu-sep', role: 'separator' }));
        menuList.append(
          menuRow({ name: t('chat.project_new'), onPick: () => newProject() }),
          menuRow({ name: t('chat.project_none'), checked: !project, onPick: () => pick('') }));
      }
      menu.hidden = false;
      menu.querySelector('.menu-item[aria-checked="true"]')?.focus();
      return;
    }
    if (menuList.classList.contains('is-project-list')) menuList.classList.remove('is-project-list');
    if (menuKind === 'agent') {
      const daemon = availableDaemons().find(entry => entry.id === selectedDaemon);
      if (daemon?.transport === 'direct') {
        const query = menuQuery.trim().toLocaleLowerCase();
        menuSearch.hidden = false;
        menuSearch.placeholder = 'Поиск агента';
        menuSearch.setAttribute('aria-label', 'Поиск агента');
        familyFilter.hidden = true;
        menu.dataset.side = 'right';
        const configuredAgents = [...(daemon.agents || [])].sort((a, b) =>
          (a.label || a.id).localeCompare(b.label || b.id, 'ru', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
        const rows = configuredAgents.flatMap(agent => {
          const available = daemonAgentAllowed(daemon, agent.id);
          const liveOptions = !currentThread?.draft && currentThread?.agent === agent.id && currentThread?.optionsAgent === agent.id
            ? currentThread.options.models.map(model => ({ ...model, efforts: currentThread.options.efforts })) : [];
          const models = available
            ? pickerModelsFor(agent.id, daemon.id === 'local' ? directModelsFor(agent.id) : liveOptions) : [];
          if (models.length) return models
            .filter(model => `${agent.id} ${agent.label} ${model.name} ${model.id}`.toLocaleLowerCase().includes(query))
            .map(model => modelMenuRow(model, pickerSource));
          if (!`${agent.id} ${agent.label}`.toLocaleLowerCase().includes(query)) return [];
          return [menuRow({ name: agent.label, checked: currentThread?.agent === agent.id,
            disabled: !available,
            description: !available ? 'Недоступен службе демона' : '',
            onPick: () => { closeMenu(); handlers.onSwitchAgent(currentTrace, agent.id); } })];
        });
        if (!rows.length) rows.push(h(doc, 'div', { class: 'menu-head',
          text: query && daemon.agents?.length ? 'Ничего не найдено' : daemon.reason || (daemon.status === 'online' ? 'Нет агентов' : daemonStatus(daemon.status)) }));
        menuList.append(...rows);
        menu.hidden = false;
        positionMenu();
        return;
      }
      menuSearch.hidden = false;
      menuSearch.placeholder = 'Поиск модели или пула';
      menuSearch.setAttribute('aria-label', 'Поиск модели или пула');
      menu.dataset.side = 'right';
      const signature = JSON.stringify(agents.map(agent => [agent.id, agentLabel(agent.id)]));
      if (signature !== familyFilterSignature) {
        const previous = familyFilter.value;
        familyFilter.replaceChildren(h(doc, 'option', { value: '', text: 'Семья' }),
          ...agents.map(agent => h(doc, 'option', { value: agent.id, text: agentLabel(agent.id) })));
        familyFilter.value = agents.some(agent => agent.id === previous) ? previous : '';
        familyFilterSignature = signature;
      }
      familyFilter.hidden = agents.length < 2;
      const family = familyFilter.hidden ? '' : familyFilter.value;
      const query = menuQuery.trim().toLocaleLowerCase();
      const rows = [];
      if (!query && !currentThread?.draft && !currentThread?.archived && handlers.onContinueThread) {
        rows.push(menuRow({ name: 'Продолжить в новом потоке', onPick: () => { closeMenu(); handlers.onContinueThread(currentTrace); } }));
      }
      const configuredPools = pools();
      const source = pickerSource;
      const rawMetadata = modelMetadata() || {};
      const metadata = rawMetadata.status === 'ready' && rawMetadata.expiresAt <= now()
        ? { ...rawMetadata, status: 'unavailable', reason: 'metadata_expired' }
        : rawMetadata;
      if (metadata.status === 'ready' && metadata.complete === false) rows.push(h(doc, 'div', { class: 'menu-head menu-catalog-partial', text: 'Каталог неполный: доступны только подтверждённые модели.' }));
      const familyModels = new Map(agents.map((agent) => [agent.id, directModelsFor(agent.id)]));
      const allModels = agents.flatMap((agent) => pickerModelsFor(agent.id, familyModels.get(agent.id)))
        .filter((m) => (!family || m.family === family)
          && (!query || `${m.family} ${agentLabel(m.family)} ${m.name} ${m.id}`.toLocaleLowerCase().includes(query)));
      rows.push(...allModels.map(model => modelMenuRow(model, source)));
      for (const agent of agents) {
        if ((family && agent.id !== family) || (familyModels.get(agent.id) || []).length) continue;
        const reason = metadata.status === 'loading' ? 'Каталог загружается'
          : metadata.status === 'unavailable' ? metadata.family === agent.id ? `Каталог недоступен: ${metadata.reason || 'не подтверждён'}` : 'Источник этой семьи не подтверждён'
            : metadata.status === 'ready' ? 'Для этой семьи нет подтверждённого каталога'
              : 'Каталог не подтверждён';
        if (!query || `${agent.id} ${agentLabel(agent.id)} ${reason}`.toLocaleLowerCase().includes(query)) rows.push(menuRow({ name: reason, family: agentLabel(agent.id), disabled: true }));
      }
      for (const [poolName, levels] of Object.entries(configuredPools)) for (const level of ['light', 'medium', 'heavy']) {
        const choices = Array.isArray(levels && levels[level]) ? levels[level] : [];
        for (const choice of choices) {
          if (choice.active === false || (family && choice.family !== family) || (query && !`${poolName} ${level} ${choice.family} ${choice.model}`.toLocaleLowerCase().includes(query))) continue;
          rows.push(menuRow({ name: `${poolName} · ${level}`, description: choice.model, family: agentLabel(choice.family), checked: Boolean(source && source.pool === poolName && source.level === level), onPick: () => pickSource({ pool: poolName, level }) }));
        }
      }
      if (!rows.some(row => row.classList.contains('menu-item'))) rows.push(h(doc, 'div', { class: 'menu-head', text: 'Ничего не найдено' }));
      menuList.append(...rows);
      menu.hidden = false;
      positionMenu();
      return;
    }
    if (menuKind === 'result') {
      menuSearch.hidden = true;
      menu.dataset.side = 'left';
      const { selected, label } = resultRepoShown;
      const rows = [
        h(doc, 'div', { class: 'menu-head', text: 'Репозиторий результата' }),
        menuRow({ name: 'Свой репозиторий', checked: selected === '', onPick: () => { if (currentTrace && selected !== '') handlers.onResultRepo(currentTrace, ''); closeMenu(); } }),
        ...resultRepoRecords.map((p) => menuRow({
          name: p.dir, description: `→ ${p.remote}/${p.branch}`, tip: `${p.dir} → ${p.remote}/${p.branch}`, checked: p.id === selected,
          onPick: () => { if (currentTrace && p.id !== selected) handlers.onResultRepo(currentTrace, p.id); closeMenu(); },
        })),
      ];
      if (selected && !resultRepoRecords.some((p) => p.id === selected)) rows.push(menuRow({ name: label || selected, checked: true, onPick: () => closeMenu() }));
      rows.push(h(doc, 'div', { class: 'menu-sep', role: 'separator' }),
        menuRow({ name: 'Подтвердить другой репозиторий…', onPick: () => { closeMenu(); registerResultRepo(); } }));
      menuList.append(...rows);
      menu.hidden = false;
      return;
    }
    if (menuKind === 'effort') {
      if (!activeEffortModel || activeEffortModel.efforts.length < 2) { closeMenu(); return; }
      menuSearch.hidden = true;
      menu.dataset.side = 'right';
      const levels = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
      const rank = (option) => levels.indexOf(option.id.toLowerCase());
      const efforts = activeEffortModel.efforts.every(option => rank(option) >= 0)
        ? [...activeEffortModel.efforts].sort((a, b) => rank(a) - rank(b))
        : activeEffortModel.efforts;
      const index = Math.max(0, efforts.findIndex((effort) => effort.id === activeEffort));
      const slider = h(doc, 'input', { type: 'range', class: 'effort-slider', min: '0', max: String(efforts.length - 1), step: '1', value: String(index), disabled: !canChooseEffort, 'aria-label': t('menu.effort') });
      const control = h(doc, 'div', { class: 'effort-control' });
      const ticks = efforts.map((_, step) => {
        const tick = h(doc, 'span', { class: 'effort-tick' });
        tick.style.setProperty('--effort-stop', String(100 * step / (efforts.length - 1)) + '%');
        return tick;
      });
      const tickLayer = h(doc, 'span', { class: 'effort-ticks', 'aria-hidden': 'true' }, ...ticks);
      const sparkleLayer = h(doc, 'span', { class: 'effort-sparkles', 'aria-hidden': 'true' });
      const caption = h(doc, 'div', { class: 'menu-head' });
      const paintEffort = (at) => {
        const name = labelOf('effort', efforts[at]).name;
        const captionName = name.replace(/(?:ое|ее)$/u, (ending) => ending === 'ое' ? 'ая' : 'яя');
        caption.textContent = `${modelLabel(activeEffortModel.family, activeEffortModel.name || activeEffortModel.id)}: ${captionName}`;
        slider.setAttribute('aria-valuetext', name);
        const effortText = effortButton.querySelector('span');
        if (effortText) effortText.textContent = name;
        const ratio = efforts.length < 2 ? 1 : at / (efforts.length - 1);
        control.style.setProperty('--effort-fill', String(ratio * 100) + '%');
        ticks.forEach((tick, step) => {
          tick.hidden = step === at;
          tick.dataset.filled = String(step < at);
        });
        sparkleLayer.dataset.active = String(ratio >= 0.5);
      };
      for (let n = 0; n < 8; n += 1) {
        const star = h(doc, 'span', { class: 'effort-sparkle', text: '✦' });
        star.style.setProperty('--star-height', String(10 + (n * 3 % 7) * 13) + '%');
        star.style.setProperty('--star-offset', String(n * 11) + 'px');
        star.style.setProperty('--star-delay', String(-1.5 * n / 8) + 's');
        sparkleLayer.append(star);
      }
      let shownEffort = activeEffort;
      paintEffort(index);
      syncEffortMenu = () => {
        slider.disabled = !canChooseEffort;
        if (shownEffort === activeEffort) return;
        shownEffort = activeEffort;
        const at = Math.max(0, efforts.findIndex((effort) => effort.id === activeEffort));
        slider.value = String(at);
        paintEffort(at);
      };
      slider.addEventListener('input', () => { const at = Number(slider.value); paintEffort(at); });
      slider.addEventListener('change', () => {
        if (!canChooseEffort) return;
        const at = Number(slider.value);
        paintEffort(at);
        pickSource({ family: activeEffortModel.family, model: activeEffortModel.id, effort: efforts[at].id }, { keepMenu: true });
      });
      control.append(slider, sparkleLayer, tickLayer);
      menuList.append(caption, control);
      menu.hidden = false;
      return;
    }
    if (menuKind === 'mode' && current.session) {
      menuSearch.hidden = true;
      const { groups } = approvalView(current.model, current.session, agents, pickerSource, current.ui?.approvalOffers);
      for (const group of groups) {
        menuList.append(h(doc, 'div', { class: 'menu-head', text: agentLabel(group.family) }));
        if (group.unavailable) menuList.append(h(doc, 'div', { class: 'menu-head', text: group.unavailable }));
        for (const mode of group.modes) {
          const label = labelOf('mode', mode);
          menuList.append(menuRow({
            name: label.name, description: label.description, checked: mode.id === group.selected,
            onPick: () => {
              handlers.onApproval(current.session.id, group.family, mode.id);
              closeMenu();
            },
          }));
        }
      }
      menu.hidden = false;
      return;
    }
    if (!options || !menuKind) { menu.hidden = true; return; }
    const rows = [];
    const searchable = menuKind === 'model' || menuKind === 'more';
    menuSearch.hidden = !searchable;
    const searching = searchable && menuQuery.trim().length > 0;
    const numbered = (list, setting, current) => list.map((c, i) => {
      const l = setting === 'model' ? { name: c.name, description: c.description, title: '' } : labelOf(setting, c);
      return menuRow({
        name: l.name, description: l.description, tip: l.title, checked: c.id === current, number: i < 9 ? i + 1 : 0, onPick: () => choose(setting, c.id),
      });
    });
    menu.dataset.side = 'right';
    if (searching) {
      const found = filterModels(options.models, menuQuery);
      if (found.length === 0) rows.push(h(doc, 'div', { class: 'menu-head', text: t('menu.none') }));
      rows.push(...found.map((c) => menuRow({ name: c.name, description: c.description, checked: c.id === options.modelId, onPick: () => choose('model', c.id) })));
    } else if (menuKind === 'model') {
      rows.push(...numbered(options.models.slice(0, MENU_MODELS), 'model', options.modelId));
      if (options.models.length > MENU_MODELS) rows.push(h(doc, 'div', { class: 'menu-sep', role: 'separator' }));
      if (options.models.length > MENU_MODELS) rows.push(menuRow({ name: t('menu.more_models'), arrow: true, onPick: () => openMenu('more') }));
    } else if (menuKind === 'more') {
      rows.push(menuRow({ name: t('menu.back'), onPick: () => openMenu('model') }));
      const groups = groupModels(options.models);
      for (const g of groups) {
        if (g.provider) rows.push(h(doc, 'div', { class: 'menu-head', text: g.provider }));
        rows.push(...g.models.map((c) => menuRow({
          name: g.provider ? c.name.replace(`${g.provider}/`, '') : c.name, description: c.description, checked: c.id === options.modelId, onPick: () => choose('model', c.id),
        })));
      }
    }
    menuList.append(...rows);
    menu.hidden = false;
    menuList.querySelector('[aria-checked="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }

  // Задача 265: меню не открывается, когда выбирать не из чего или чип выключен; причина — в подсказке чипа.
  const hasOpts = (key) => Boolean(options && options[key].length > 0);
  function openMenu(kind) {
    if (kind === 'agent' && agents.length === 0 && Object.keys(pools()).length === 0) return;
    if (kind === 'result' && resultRepoButton.disabled) return;
    if (kind === 'daemon' && (daemonButton.hidden || availableDaemons().length === 0)) return;
    if (kind === 'mode' && !current.session) return;
    if ((kind === 'model' || kind === 'more') && !hasOpts('models')) return;
    if (kind === 'effort' && !canChooseEffort) return;
    menuKind = kind;
    menuTrigger = { project: projectButton, agent: familyButton, daemon: daemonButton, result: resultRepoButton, mode: modeButton, model: modelButton, more: modelButton, effort: effortButton }[kind] || null;
    if (kind === 'agent' || kind === 'effort') agentAnchor.append(menu); else if (kind === 'result') status.append(menu); else boxBar.append(menu);
    menuQuery = '';
    menuSearch.value = '';
    menuSig = kind === 'project' ? projectMenuSignature() : kind === 'daemon' ? daemonMenuSignature() : kind === 'effort' ? effortMenuSignature() : kind === 'result' ? JSON.stringify(resultRepoShown) : JSON.stringify(options);
    familyButton.setAttribute('aria-expanded', kind === 'agent' ? 'true' : 'false');
    projectButton.setAttribute('aria-expanded', kind === 'project' ? 'true' : 'false');
    daemonButton.setAttribute('aria-expanded', kind === 'daemon' ? 'true' : 'false');
    resultRepoButton.setAttribute('aria-expanded', kind === 'result' ? 'true' : 'false');
    modeButton.setAttribute('aria-expanded', kind === 'mode' ? 'true' : 'false');
    modelButton.setAttribute('aria-expanded', kind === 'model' || kind === 'more' ? 'true' : 'false');
    effortButton.setAttribute('aria-expanded', kind === 'effort' ? 'true' : 'false');
    renderMenu();
    positionMenu();
    if (kind === 'result') refreshResultRepos();
    if (kind === 'project' && !menuSearch.hidden) menuSearch.focus();
    else if (kind === 'model' || kind === 'more' || kind === 'agent') menuSearch.focus();
    else menu.querySelector(kind === 'effort' ? '.effort-slider' : '.menu-item')?.focus();
  }

  menuSearch.addEventListener('input', () => { menuQuery = menuSearch.value; renderMenu(); });
  familyFilter.addEventListener('change', () => renderMenu());
  win?.addEventListener?.('resize', positionMenu);
  win?.addEventListener?.('scroll', positionMenu, true);
  // стрелки ходят по строкам, Enter в поиске берёт первую найденную
  menu.addEventListener('keydown', (e) => {
    const items = [...menuList.querySelectorAll('.menu-item')].filter((item) => !item.disabled);
    const at = items.indexOf(doc.activeElement);
    if (e.target === familyFilter || e.target?.classList?.contains('effort-slider')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      (items[at + 1] || items[0])?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (at <= 0 && !menuSearch.hidden) menuSearch.focus(); else (items[at - 1] || items[items.length - 1])?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      (e.key === 'Home' ? items[0] : items[items.length - 1])?.focus();
    } else if (e.key === 'Enter' && doc.activeElement === menuSearch && items.length > 0) {
      e.preventDefault();
      items[0].click();
    }
  });

  const toggleMenu = (kind) => {
    const button = { agent: familyButton, mode: modeButton, model: modelButton, effort: effortButton }[kind];
    // aria-disabled оставляет кнопку доступной с клавиатуры: Enter/Space, как и клик,
    // объясняют отсутствие выбора через общую доступную строку уведомлений.
    if (kind === 'agent' && (familyButton.getAttribute('aria-disabled') === 'true' || familyButton.dataset.noChoices === 'true')) {
      closeMenu();
      handlers.onNotice?.(familyButton.title);
      return;
    }
    if (button?.getAttribute('aria-disabled') === 'true' && kind !== 'agent') {
      closeMenu();
      handlers.onNotice?.(button.title);
      return;
    }
    if (menuKind === kind) closeMenu(); else openMenu(kind);
  };
  familyButton.addEventListener('click', () => toggleMenu('agent'));
  modeButton.addEventListener('click', () => toggleMenu('mode'));
  modelButton.addEventListener('click', () => toggleMenu('model'));
  effortButton.addEventListener('click', () => toggleMenu('effort'));
  // номера строк — горячие клавиши; у строк без номера (Назад, подменю) их нет
  doc.addEventListener('keydown', (e) => {
    if (!menuKind) return;
    if (e.key === 'Escape') { const trigger = menuTrigger; closeMenu(); trigger?.focus(); return; }
    if (/^[1-9]$/.test(e.key)) {
      const rows = [...menuList.querySelectorAll('.menu-num')].filter((n) => !n.closest('.menu-item')?.disabled);
      const at = rows.findIndex((n) => n.textContent === e.key);
      if (at >= 0) { e.preventDefault(); rows[at].closest('.menu-item').click(); }
    }
  });
  // Клик вне меню и его кнопки закрывает меню.
  doc.addEventListener('click', (e) => {
    if (!menuKind) return;
    const path = e.composedPath();
    if (path.includes(menu) || path.includes(menuTrigger)) return;
    if (menuKind === 'effort' && path.includes(askCard)) return;
    closeMenu();
  });

  function taskRouteProgress(session, ui) {
    const route = session.routeState;
    if (!showStrip(route)) return false;
    const actions = stripActions(route);
    const reset = ui?.routeResets?.get(session.id);
    const current = route.steps.find(step => step.state === 'running');
    const next = route.steps.find(step => step.state === 'pending');
    const done = route.steps.filter(step => step.state === 'done').length;
    const skipped = route.steps.filter(step => step.state === 'skipped').length;
    const action = (text, run, style = '') => {
      const button = h(doc, 'button', { type: 'button', class: 'route-btn ' + style, text });
      button.disabled = Boolean(reset);
      button.addEventListener('click', () => {
        button.disabled = true;
        run();
        win.setTimeout(() => { button.disabled = false; }, 1000);
      });
      return button;
    };
    const candidate = current || next;
    const skip = candidate?.required === false
      ? action(t('route.skip_named', { title: candidate.title }), () => handlers.onRouteSkip(session.id, candidate.n)) : false;
    const stageHelp = {
      'Красная проба': t('route.help_red'),
      'Независимая приёмка': t('route.help_review'),
      'Регистр и документы': t('route.help_docs'),
    };
    return h(doc, 'section', { class: 'task-route-progress' },
      h(doc, 'h4', { text: t('route.progress_title') }),
      reset ? h(doc, 'p', { role: 'status', class: 'route-actions' }, h(doc, 'span', { class: 'spinner', 'aria-hidden': 'true' }), t('route.reset_pending')) : false,
      h(doc, 'p', { text: [t('route.counter', { done, total: route.steps.length }), skipped ? t('route.skipped_total', { n: skipped }) : ''].filter(Boolean).join(' · ') }),
      current ? false : next ? h(doc, 'p', { text: t('route.next_stage', { title: next.title }) }) : false,
      h(doc, 'div', { class: 'route-actions task-route-actions' },
        actions.run ? action(t(done || skipped ? 'route.resume_route' : 'route.start_route'), () => handlers.onRouteRun(session.id), 'primary') : false,
        actions.stop ? action(t('route.pause_route'), () => handlers.onRouteStop(session.id)) : false, skip),
      h(doc, 'ol', { class: 'task-route-stages' }, ...route.steps.map(step =>
        h(doc, 'li', { 'data-state': step.state, 'aria-current': step === current ? 'step' : undefined },
          h(doc, 'span', { text: step.title }),
          h(doc, 'small', { text: [t(STEP_STATE_KEY[step.state]), stageHelp[step.title]].filter(Boolean).join(' · ') }),
          !route.running && step.state === 'done' && route.task ? action(t('route.reset_step'), async () => {
            const yes = await projectsUi.confirm({ title: t('route.reset_step'), text: t('route.reset_step_detail', { title: step.title }), ok: t('route.reset_step'), cancel: t('session.delete_cancel') });
            if (yes) handlers.onRouteReset(session.id, step.n);
          }) : false))));
  }

  // Баннер «Задача разрослась»: над полем, рядом с полосой шагов; «Продолжить» запоминается до следующей подзадачи.
  const routeBanner = h(doc, 'section', { class: 'route-banner', hidden: true, role: 'status' });
  const bannerDismissed = new Map(); // «сессия:задача» -> число подзадач на момент «Продолжить»
  let bannerSig = '';
  function renderRouteBanner(session) {
    const rs = session.routeState;
    const task = rs && rs.task;
    const count = bannerCount(rs, task ? bannerDismissed.get(`${session.id}:${task.id}`) : undefined);
    const sig = JSON.stringify([session.id, count, task && task.id]);
    if (sig === bannerSig) return;
    bannerSig = sig;
    if (count === 0) { routeBanner.hidden = true; routeBanner.replaceChildren(); return; }
    const close = h(doc, 'button', { type: 'button', class: 'route-btn primary', text: t('route.banner_close') });
    const keep = h(doc, 'button', { type: 'button', class: 'route-btn', text: t('route.banner_keep') });
    close.addEventListener('click', () => confirmDetachTask(session));
    keep.addEventListener('click', () => {
      bannerDismissed.set(`${session.id}:${task.id}`, count);
      bannerSig = '';
      renderRouteBanner(session);
    });
    routeBanner.replaceChildren(
      h(doc, 'span', { class: 'route-banner-text', text: t('route.banner', { count: subtaskCountText(count) }) }),
      h(doc, 'div', { class: 'route-actions' }, close, keep));
    routeBanner.hidden = false;
  }

  const numberOf = (task) => task.number || task.id;
  let taskReportSignature = '';

  function renderTaskReport(session) {
    const route = session.routeState;
    const task = route?.task;
    const criterion = route?.criterion;
    const finish = finishPrompt(task) || readyPrompt(task);
    const stale = stalePrompt(task) || wipStalePrompt(route);
    const overlap = overlapPrompt(task);
    const signature = JSON.stringify([session.id, task, criterion, stale, overlap, session.state]);
    if (signature === taskReportSignature) return;
    taskReportSignature = signature;
    const ask = (label, action, n) => {
      const button = h(doc, 'button', { type: 'button', class: 'link-btn', text: label });
      button.addEventListener('click', () => handlers.onOwnerAction?.(session.id, action, n));
      return button;
    };
    const result = finish ? [
      h(doc, 'p', { text: readyPrompt(task) ? t('route.ready_title', { number: numberOf(task) }) : t('route.task_branch', { branch: task.branch }) }),
      h(doc, 'p', { text: branchTestsText(task.tests.branch, now()) }),
      h(doc, 'p', { text: mainTestsText(task.tests.main, now()) }),
      task.number ? taskDetailsButton(session) : false,
      ask(t('route.finish_title', { number: numberOf(task) }), 'finish_task'),
    ] : [];
    taskReport.replaceChildren(...[
      ...result,
      criterion?.reason ? h(doc, 'p', { text: criterion.reason }) : false,
      criterion?.stopped && !isBusy(session.state) ? ask(t('route.criterion_resume'), 'resume_check') : false,
      criterion && !criterion.stopped && !criterion.passed ? ask(t('route.criterion_pause'), 'pause_check') : false,
      stale ? ask(t('route.stale_title', { days: task?.idleDays ?? route.where.idleDays }), 'stale_tree') : false,
      overlap ? ask(t('route.overlap', { n: overlap.n, with: overlap.with, files: overlap.files.join(', ') }), 'subtask_tree', overlap.n) : false,
    ].filter(Boolean));
    taskReport.hidden = taskReport.children.length === 0;
  }

  const routeOver = h(doc, 'div', { class: 'route-over' }, routeBanner);

  const auth = terminalAuthView(doc, (kind, trace, input) => handlers.onTerminalAuth?.(kind, trace, input));
  const worktreeLabel = h(doc, 'span', { class: 'route-card-text', role: 'status' });
  const worktreeAction = h(doc, 'button', { type: 'button', class: 'primary' });
  worktreeAction.addEventListener('click', () => {
    const session = current.session;
    if (session?.workspaceState) handlers.onWorktreeLifecycle?.(session.id, session.workspaceState === 'closing' ? 'close' : 'open');
  });
  const worktreeStatus = h(doc, 'div', { class: 'route-card', hidden: true }, worktreeLabel,
    h(doc, 'div', { class: 'route-actions' }, worktreeAction));
  const taskDraftEdits = new Map();
  const taskDraftPending = new Set();
  const taskDraftText = h(doc, 'textarea', { rows: 5, maxlength: 65536, 'aria-label': t('taskDraft.text') });
  const taskDraftSave = h(doc, 'button', { type: 'button', class: 'route-btn', text: t('taskDraft.save') });
  const taskDraftStart = h(doc, 'button', { type: 'button', class: 'route-btn primary', text: t('taskDraft.start') });
  const taskDraftHint = h(doc, 'p', { class: 'muted', role: 'status' });
  const taskDraftCard = h(doc, 'section', { class: 'task-draft-card', hidden: true, 'aria-label': t('taskDraft.title') },
    h(doc, 'strong', { text: t('taskDraft.title') }), taskDraftText, taskDraftHint,
    h(doc, 'div', { class: 'task-draft-actions' }, taskDraftSave, taskDraftStart));

  function renderTaskDraft(session, busy) {
    const saved = session.routeState?.manualDraft ?? null;
    const manual = saved !== null;
    const legacy = !manual && session.route === 'planning';
    const pending = taskDraftPending.has(session.id);
    let edit = taskDraftEdits.get(session.id);
    if (edit?.text === saved || !manual) {
      taskDraftEdits.delete(session.id);
      edit = undefined;
    }
    const conflict = edit && edit.base !== saved;
    prepareTaskButton.hidden = manual || legacy || session.archived || Boolean(session.routeState?.task);
    prepareTaskButton.disabled = pending || busy || Boolean(session.workspaceState);
    taskDraftCard.hidden = !manual && !legacy;
    taskDraftText.hidden = !manual;
    taskDraftText.disabled = pending || session.archived;
    const value = edit?.text ?? saved ?? '';
    if (taskDraftText.value !== value) taskDraftText.value = value;
    taskDraftSave.hidden = !manual;
    taskDraftSave.disabled = pending || session.archived || !edit;
    taskDraftHint.textContent = legacy ? t('taskDraft.legacy')
      : conflict ? t('taskDraft.conflict') : edit ? t('taskDraft.unsaved') : t('taskDraft.saved');
    taskDraftStart.disabled = pending || busy || session.archived || Boolean(edit) || (manual && !saved.trim());
    taskDraftStart.textContent = t(legacy ? 'taskDraft.leave' : 'taskDraft.start');
    box.hidden = manual || Boolean(session.workspaceState);
  }
  taskDraftText.addEventListener('input', () => {
    const session = current.session;
    if (!session) return;
    const saved = session.routeState?.manualDraft;
    const base = taskDraftEdits.get(session.id)?.base ?? saved;
    taskDraftEdits.set(session.id, { base, text: taskDraftText.value });
    renderTaskDraft(session, isBusy(session.state));
  });
  taskDraftSave.addEventListener('click', async () => {
    const trace = currentTrace;
    const edit = taskDraftEdits.get(trace);
    if (!edit) return;
    const saved = current.session.routeState.manualDraft;
    if (edit.base !== saved) {
      const confirmed = await projectsUi.confirm({
        title: t('taskDraft.save'), text: t('taskDraft.conflict'), ok: t('taskDraft.save'), cancel: t('session.delete_cancel'),
      });
      if (!confirmed || currentTrace !== trace || current.session.routeState.manualDraft !== saved ||
          taskDraftEdits.get(trace) !== edit || taskDraftSave.disabled) return;
    }
    if (handlers.onSaveTaskDraft(trace, saved, edit.text)) {
      taskDraftPending.add(trace);
      renderTaskDraft(current.session, isBusy(current.session.state));
    }
  });
  taskDraftStart.addEventListener('click', async () => {
    const trace = currentTrace;
    const saved = current.session?.routeState?.manualDraft ?? null;
    const label = taskDraftStart.textContent;
    const yes = await projectsUi.confirm({
      title: label, ok: label, cancel: t('session.delete_cancel'),
      text: t(saved === null ? 'taskDraft.confirmLegacy' : 'taskDraft.confirm'),
    });
    if (!yes || currentTrace !== trace || (current.session?.routeState?.manualDraft ?? null) !== saved ||
        taskDraftStart.disabled || !handlers.onStartTaskDraft(trace, saved)) return;
    taskDraftPending.add(trace);
    renderTaskDraft(current.session, isBusy(current.session.state));
  });

  const composer = h(doc, 'div', { class: 'composer' }, routeOver, auth.node, worktreeStatus, box, taskDraftCard, voiceHint);

  // Кнопка «вниз»: круглая, по центру над полем; есть, только когда лента не в самом низу; точка — пришло новое, пока читали выше.
  const jumpButton = h(doc, 'button', { type: 'button', class: 'jump-btn', hidden: true, title: t('chat.to_bottom'), 'aria-label': t('chat.to_bottom') },
    icon(doc, 'i-arrow-down'), h(doc, 'span', { class: 'jump-dot', hidden: true, 'aria-hidden': 'true' }));
  const jumpDot = jumpButton.querySelector('.jump-dot');
  const jumpWrap = h(doc, 'div', { class: 'jump-wrap' }, jumpButton);
  let followTail = true;
  let lastScrollTop = 0;
  let unseen = false; // пока лента не в самом низу, что-то появилось или дописалось
  const distanceFromBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight;
  function syncJump() {
    const away = distanceFromBottom() > (followTail ? NEAR_BOTTOM_PX : 1);
    if (!away) unseen = false;
    jumpButton.hidden = !away;
    jumpDot.hidden = !(away && unseen);
    jumpButton.setAttribute('aria-label', unseen ? t('chat.to_bottom_new') : t('chat.to_bottom'));
    jumpButton.title = unseen ? t('chat.to_bottom_new') : t('chat.to_bottom');
  }
  function followLatest() {
    if (followTail && currentTrace) {
      log.scrollTop = log.scrollHeight;
      lastScrollTop = log.scrollTop;
    }
    syncJump();
  }
  log.addEventListener('scroll', () => {
    if (distanceFromBottom() <= 1) followTail = true;
    else if (log.scrollTop < lastScrollTop) followTail = false;
    lastScrollTop = log.scrollTop;
    syncJump();
  });
  jumpButton.addEventListener('click', () => {
    followTail = true;
    if (typeof log.scrollTo === 'function') log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });
    else followLatest();
  });
  const chat = h(doc, 'section', { class: 'chat', hidden: true }, log, jumpWrap, composer);
  if (win?.ResizeObserver) {
    const watchFeedSize = new win.ResizeObserver(() => {
      const gutters = String(log.offsetWidth - log.clientWidth) + 'px';
      if (chat.style.getPropertyValue('--log-gutters') !== gutters) chat.style.setProperty('--log-gutters', gutters);
      followLatest();
    });
    watchFeedSize.observe(log);
    watchFeedSize.observe(thread);
  }
  const closeSide = h(doc, 'button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Закрыть боковой чат' }, icon(doc, 'i-x'));
  closeSide.addEventListener('click', () => handlers.onCloseSideChat());
  const newSide = h(doc, 'button', { type: 'button', class: 'icon-btn small', 'aria-label': 'Начать боковой чат' }, icon(doc, 'i-plus'));
  newSide.addEventListener('click', () => handlers.onOpenSideChat(currentTrace));
  const sidePicker = h(doc, 'select', { 'aria-label': 'Выбрать боковой чат', hidden: true });
  sidePicker.addEventListener('change', () => handlers.onSelectSideChat(currentTrace, sidePicker.value));
  const sideRecipient = h(doc, 'a', { class: 'side-chat-recipient', hidden: true });
  const sideQuote = h(doc, 'blockquote', { class: 'side-chat-quote', hidden: true });
  const sideNotice = h(doc, 'p', { class: 'side-chat-notice', role: 'status', hidden: true });
  const sideRetry = h(doc, 'button', { class: 'link-btn', type: 'button', hidden: true, text: 'Повторить открытие' });
  sideRetry.addEventListener('click', () => handlers.onRetrySideChat());
  const sideFeed = h(doc, 'div', { class: 'side-chat-feed', role: 'log', 'aria-label': 'Сообщения бокового чата' });
  const sideInput = h(doc, 'textarea', { rows: 2, 'aria-label': 'Сообщение в боковой чат' });
  const sideSend = h(doc, 'button', { type: 'submit', class: 'primary', text: 'Отправить' });
  const sideForm = h(doc, 'form', { class: 'side-chat-form' }, sideInput, sideSend);
  const side = h(doc, 'section', { class: 'side-chat-panel', 'aria-label': 'Боковой чат', hidden: true },
    h(doc, 'header', { class: 'side-chat-head' }, h(doc, 'h3', { text: 'Боковой чат' }), sidePicker, newSide, closeSide),
    sideRecipient, sideQuote, sideNotice, sideRetry, sideFeed, sideForm);
  let sideTrace = '';
  let sideSignature = '';
  let sideSubmitting = false;
  sideInput.addEventListener('input', () => { if (sideTrace) drafts.set(sideTrace, sideInput.value); });
  sideForm.addEventListener('submit', async event => {
    event.preventDefault();
    const id = sideTrace;
    const target = current.model?.sessions[id];
    const text = sideInput.value.trim();
    if (!text || sideSubmitting || sideSend.disabled || !target) return;
    sideSubmitting = true;
    try {
      const queued = isBusy(target.state) || Boolean(target.pendingQuestion);
      const accepted = await (queued ? handlers.onQueue(id, text, [], true) : handlers.onSend(id, text, [], false, true));
      if (accepted && drafts.get(id)?.trim() === text) {
        drafts.set(id, '');
        if (sideTrace === id) sideInput.value = '';
      }
    } finally { sideSubmitting = false; }
  });
  // Вторая лента (разделённый вид, задача 376): найденный поиском поток читается рядом с текущим.
  const splitTitle = h(doc, 'h3', { class: 'split-title' });
  const splitOpen = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('split.open') });
  const splitOpenListener = () => { if (current.ui?.split) handlers.onSelect(current.ui.split.id); };
  splitOpen.addEventListener('click', splitOpenListener);
  const splitClose = h(doc, 'button', { type: 'button', class: 'icon-btn small', 'aria-label': t('split.close') }, icon(doc, 'i-x'));
  const splitCloseListener = () => handlers.onCloseSplit?.();
  splitClose.addEventListener('click', splitCloseListener);
  const splitNotice = h(doc, 'p', { class: 'split-notice', role: 'status', hidden: true });
  const splitFeed = h(doc, 'div', { class: 'split-feed', role: 'log', 'aria-label': t('split.label') });
  // как и у образца, вторая лента — обычный поток: в него можно писать; очередь и вопрос идут теми же обработчиками, что и в основной ленте
  const splitInput = h(doc, 'textarea', { rows: 2, 'aria-label': t('split.input') });
  const splitSend = h(doc, 'button', { type: 'submit', class: 'primary', text: t('split.send') });
  const splitForm = h(doc, 'form', { class: 'split-form' }, splitInput, splitSend);
  const split = h(doc, 'section', { class: 'split-pane', 'aria-label': t('split.label'), hidden: true },
    h(doc, 'header', { class: 'split-head' }, splitTitle, splitOpen, splitClose), splitNotice, splitFeed, splitForm);
  let splitSignature = '';
  let splitTrace = '';
  let splitSubmitting = false;
  // черновик второй ленты хранится отдельно от черновика основной: одно и то же слово в двух полях не смешивается
  const splitDrafts = new Map();
  splitInput.addEventListener('input', () => { if (splitTrace) splitDrafts.set(splitTrace, splitInput.value); });
  splitForm.addEventListener('submit', async event => {
    event.preventDefault();
    const id = splitTrace;
    const target = current.model?.sessions[id];
    const text = splitInput.value.trim();
    if (!text || splitSubmitting || splitSend.disabled || !target) return;
    splitSubmitting = true;
    try {
      const queued = isBusy(target.state) || Boolean(target.pendingQuestion);
      const accepted = await (queued ? handlers.onQueue(id, text, [], true) : handlers.onSend(id, text, [], false, true));
      if (accepted && splitDrafts.get(id)?.trim() === text) {
        splitDrafts.set(id, '');
        if (splitTrace === id) splitInput.value = '';
      }
    } finally { splitSubmitting = false; }
  });
  function renderSplit(model, ui) {
    const panel = ui.split;
    split.hidden = !panel;
    if (!panel) { splitSignature = ''; splitTrace = ''; return; }
    const target = model.sessions[panel.id];
    if (splitTrace !== panel.id) {
      splitTrace = panel.id;
      splitInput.value = splitDrafts.get(panel.id) || '';
    }
    splitOpen.hidden = !target;
    splitTitle.textContent = target?.name || panel.id;
    splitTitle.title = target?.project || '';
    const loading = !target || ui.historyPending?.has(panel.id);
    const messages = target?.messages.filter(m => !m.inherited && ['user', 'agent'].includes(m.role) && m.text) || [];
    const notice = target?.archived ? t('split.archived') : (loading ? t('loading.history') : (!messages.length ? t('split.empty') : ''));
    splitNotice.textContent = notice;
    splitNotice.hidden = !notice;
    const pendingQuestion = target?.pendingQuestion;
    splitForm.hidden = Boolean(target?.archived);
    splitSend.disabled = !target || loading || Boolean(target.archived);
    splitInput.disabled = !target || Boolean(target?.archived);
    const signature = JSON.stringify([panel.id, panel.turn, panel.role, messages.map(m => [m.key, m.role, m.status, m.text]), loading]);
    if (signature !== splitSignature) {
      splitSignature = signature;
      const follow = messages.length > 0 && splitFeed.scrollHeight - splitFeed.scrollTop - splitFeed.clientHeight < 48;
      const rows = messages.map(message => {
        const hit = Boolean(panel.turn) && message.turn === panel.turn && message.role === (panel.role === 'user' ? 'user' : 'agent');
        return h(doc, 'article', { class: 'split-message', 'data-role': message.role, 'data-hit': hit ? 'true' : 'false' },
          h(doc, 'div', { class: 'split-meta' },
            h(doc, 'span', { class: 'split-who', text: message.role === 'user' ? t('chat.you') : (target?.agent || t('chat.agent')) }),
            message.at ? h(doc, 'time', { text: formatTime(message.at) }) : null),
          h(doc, 'div', { class: 'prose' }, ...proseNodes(message.text)));
      });
      // ход идёт — его видно; вопрос агента и очередь — как в основной ленте, через те же обработчики
      if (target && isBusy(target.state)) rows.push(h(doc, 'p', { class: 'split-pending', role: 'status', text: t('split.pending') }));
      for (const item of handlers.queuedItems?.(panel.id) || []) rows.push(h(doc, 'p', { class: 'muted split-queued', text: t('split.queued', { text: item.text }) }));
      splitFeed.replaceChildren(...rows);
      const hitNode = splitFeed.querySelector('.split-message[data-hit="true"]');
      if (hitNode && !panel.scrolled) { panel.scrolled = true; hitNode.scrollIntoView?.({ block: 'start' }); }
      else if (follow || !messages.length) splitFeed.scrollTop = splitFeed.scrollHeight;
    }
  }
  const workspace = h(doc, 'div', { class: 'chat-workspace' }, pick, chat, side, split);
  refs.main.replaceChildren(topbar, workspace);

  function renderSideChat(model, ui, source) {
    sideToggle.hidden = !handlers.onToggleSideChat || !source || source.draft || source.archived || Boolean(source.sideChat);
    const panel = ui.sidePanel;
    const open = Boolean(source && panel?.source === source.id);
    sideToggle.setAttribute('aria-pressed', String(open));
    side.hidden = !open;
    if (!open) return;
    const target = model.sessions[panel.id];
    sideRecipient.hidden = !target;
    if (target) {
      sideRecipient.href = '#s=' + encodeURIComponent(target.id);
      sideRecipient.textContent = target.name;
    }
    const idChanged = sideTrace !== panel.id;
    if (idChanged) {
      sideTrace = panel.id;
      sideInput.value = drafts.get(panel.id) || '';
      sideSignature = '';
    }
    const chats = Object.values(model.sessions).filter(s => s.sideChat && s.sourceThread === source.id && !s.archived);
    const choices = chats.map(s => [s.id, s.sideChat.quote.split(/\r?\n/, 1)[0].slice(0, 60) || s.name]);
    if (JSON.stringify(choices) !== sidePicker.dataset.choices) {
      sidePicker.dataset.choices = JSON.stringify(choices);
      sidePicker.replaceChildren(...choices.map(([id, name]) => h(doc, 'option', { value: id, text: name })));
    }
    sidePicker.value = panel.id;
    sidePicker.hidden = chats.length < 2;
    sideQuote.textContent = panel.quote;
    sideQuote.hidden = !panel.quote;
    const loading = panel.pending || ui.historyPending?.has(panel.id) || target?.setup?.status === 'pending';
    const blocked = target?.setup?.status === 'blocked';
    const messages = target?.messages.filter(m => !m.inherited && ['user', 'agent'].includes(m.role) && m.text) || [];
    const queued = handlers.queuedItems?.(panel.id) || [];
    const delivery = handlers.deliveryItems?.(panel.id) || [];
    const notice = panel.error || panel.notice || target?.setup?.stages?.at(-1)?.reason
      || (loading ? 'Открываем боковой чат…' : target?.archived ? 'Боковой чат в архиве.' : '');
    sideNotice.textContent = notice;
    sideNotice.hidden = !notice;
    sideRetry.hidden = !panel.error || Boolean(target);
    sideSend.disabled = !target || loading || blocked || Boolean(target.archived);
    sideInput.disabled = !target || Boolean(target?.archived);
    sideForm.hidden = Boolean(target?.archived);
    const signature = JSON.stringify([messages, queued, delivery, target?.pending, target?.pendingQuestion, target?.sideForwarded, blocked]);
    if (signature === sideSignature) return;
    sideSignature = signature;
    const follow = idChanged || sideFeed.scrollHeight - sideFeed.scrollTop - sideFeed.clientHeight < 24;
    const rows = messages.map(message => {
      const forward = message.role === 'agent' && message.status === 'done'
        ? h(doc, 'button', { type: 'button', class: 'link-btn', text: 'Отправить в основной поток', disabled: target.sideForwarded?.includes(message.turn) }) : null;
      if (forward) forward.addEventListener('click', () => handlers.onForwardSideReply(panel.id, message.turn));
      return h(doc, 'div', { class: message.role === 'user' ? 'side-chat-user' : 'side-chat-agent' },
        h(doc, 'div', { class: 'prose' }, ...proseNodes(message.text)), forward);
    });
    const pendingQuestion = target?.pendingQuestion;
    if (pendingQuestion?.questions.length === 1 && !pendingQuestion.questions[0].multiSelect) {
      const question = pendingQuestion.questions[0];
      const options = question.options.map(option => {
        const button = h(doc, 'button', { type: 'button', class: 'link-btn', text: option.label, title: option.description });
        button.addEventListener('click', () => {
          if (handlers.onAnswer(panel.id, { request: pendingQuestion.request, skipped: false,
            answers: [{ index: 0, selected: [option.label], other: '' }] })) {
            for (const choice of options) choice.disabled = true;
          }
        });
        return button;
      });
      rows.push(h(doc, 'div', { class: 'side-chat-question' }, h(doc, 'p', { text: question.question }), ...options));
    }
    if (target?.pending || pendingQuestion || blocked) {
      const openChat = h(doc, 'button', { type: 'button', class: 'link-btn', text: 'Открыть боковой поток для ответа' });
      openChat.addEventListener('click', () => handlers.onSelect(panel.id));
      rows.push(openChat);
    }
    for (const queuedItem of queued) rows.push(h(doc, 'p', { class: 'muted', text: 'В очереди: ' + queuedItem.text }));
    for (const item of delivery) {
      if (!item.reason && !['not_sent', 'unknown'].includes(item.state)) continue;
      rows.push(deliveryCard(doc, { ...item, collapsed: false }, {
        canRetry: item.canRetry, retry: id => handlers.onRetry(panel.id, id),
        restore: text => { sideInput.value = text; drafts.set(panel.id, text); sideInput.focus(); },
        copy: text => handlers.onCopy(text), forget: id => handlers.onForgetDelivery(id),
      }));
    }
    sideFeed.replaceChildren(...rows);
    if (follow) sideFeed.scrollTop = sideFeed.scrollHeight;
  }

  backButton.addEventListener('click', () => handlers.onBack());
  railButton.addEventListener('click', () => {
    const wide = Boolean(win && win.matchMedia && win.matchMedia(WIDE_QUERY).matches);
    railOpen = !(railOpen === null ? wide : railOpen);
    if (current.ui) refs.app.dataset.rail = railOpen ? 'open' : 'closed';
    railButton.setAttribute('aria-pressed', String(railOpen));
  });

  let currentTrace = null;
  const nodes = new Map(); // key элемента ленты -> { node, sig, item }
  const outgoingTurns = new Map(); // ход -> ключ узла сообщения в пути (задача 378)
  const carried = new Map(); // исходящие узлы первого сообщения черновика: поток получает id сессии, узел переезжает (378)

  let historyState = NO_HISTORY; // где мы в истории отправленных сообщений (↑ и ↓ в поле)
  let uploading = false; // картинки уходят на сервер: второй отправки пока нет
  let commandDismissed = '';
  let unknownCommand = '';
  let commandMenuKey = '';
  function fillCommand(name) {
    input.value = `/${name}`;
    commandDismissed = input.value;
    unknownCommand = '';
    drafts.set(currentTrace, input.value);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    fitInput();
  }
  function commandButton(className, action, ...children) {
    const button = h(doc, 'button', { type: 'button', class: className }, ...children);
    button.addEventListener('click', action);
    return button;
  }
  function syncCommands() {
    const text = input.value;
    const name = commandName(text);
    const active = currentTrace && !recordingNow && isHubCommand(text) && commandDismissed !== text;
    const unknown = active && unknownCommand === text;
    const matches = active && !unknown && text === `/${name}`
      ? (current.ui?.commands || []).filter(command => command.name.startsWith(name)) : [];
    const signature = JSON.stringify([currentTrace, unknown ? name : '', matches]);
    if (signature === commandMenuKey) return;
    commandMenuKey = signature;
    const choices = matches.map(command => commandButton('command-choice', () => fillCommand(command.name),
      h(doc, 'span', { class: 'command-name', text: `/${command.name}` }),
      h(doc, 'span', { class: 'muted', text: command.description }),
      h(doc, 'span', { class: 'muted', text: command.arguments }),
      command.source === 'user' && h(doc, 'span', { class: 'command-source', text: t('command.user') })));
    if (unknown) choices.push(
      h(doc, 'div', { role: 'status', text: t('command.unknown', { name: `/${name}` }) }),
      h(doc, 'div', { class: 'command-actions' },
        commandButton('', () => {
          unknownCommand = '';
          commandDismissed = text;
          input.focus();
          input.setSelectionRange(1, name.length + 1);
          syncCommands();
        }, t('command.fix')),
        commandButton('command-send-text', () => { input.focus(); submit(true); }, t('command.send_text'))));
    commandMenu.replaceChildren(...choices);
    commandMenu.hidden = choices.length === 0;
  }
  function submit(asText = false) {
    const originalText = input.value;
    const suggestion = nextSuggestionFor(current.session);
    const text = suggestion?.prompt === originalText || originalText.trim().startsWith('/') ? originalText : originalText.trim();
    const images = attach.items();
    if (!currentTrace || current.session?.routeState?.manualDraft != null || current.session?.workspaceState || uploading || (text.length === 0 && images.length === 0)) return;
    if (!asText && isHubCommand(text)) {
      if (!(current.ui?.commands || []).some(command => command.name === commandName(text))) {
        commandDismissed = '';
        unknownCommand = text;
        syncCommands();
        return;
      }
      if (handlers.onSend(currentTrace, text)) {
        input.value = '';
        drafts.delete(currentTrace);
        fitInput();
      }
      return;
    }
    // пока вопрос агента ждёт ответа, обычное сообщение не уходит: форма просит ответить или пропустить
    const urgent = !urgentLabel.hidden && urgentInput.checked;
    if (current.session?.pendingQuestion && !urgent) { nudgeAsk(); return; }
    const trace = currentTrace;
    historyState = NO_HISTORY; // после отправки история с пустого поля: новое сообщение в её конце, ↑ показывает его первым
    // агент занят ходом: сообщение (и его картинки) встаёт в очередь страницы и уходит, когда ход закончится
    if (!urgent && current.session && !current.ui?.historyPending?.has(trace) && (isBusy(current.session.state) || current.ui?.interruptPending?.has(trace))) {
      if (asText ? handlers.onQueue(trace, text, images, true) : handlers.onQueue(trace, text, images)) {
        input.value = '';
        attach.clear();
        drafts.delete(trace);
        attachDrafts.delete(trace);
        fitInput();
      }
      return;
    }
    const result = asText ? handlers.onSend(trace, text, images, urgent, true)
      : urgent ? handlers.onSend(trace, text, images, true)
      : images.length ? handlers.onSend(trace, text, images) : handlers.onSend(trace, text);
    if (typeof result?.then !== 'function') {
      if (result) {
        urgentInput.checked = false;
        input.value = '';
        fitInput();
        drafts.delete(trace);
      }
      return;
    }
    uploading = true;
    fitInput();
    const finish = (ok) => {
      uploading = false;
      if (ok) {
        if (currentTrace === trace) {
          urgentInput.checked = false;
          input.value = afterSendText(originalText, input.value);
          if (input.value) drafts.set(trace, input.value); else drafts.delete(trace);
          const remaining = attach.take().filter(item => !images.some(sent => sent.id === item.id));
          attach.restore(remaining);
          if (remaining.length) attachDrafts.set(trace, remaining); else attachDrafts.delete(trace);
        } else {
          const keep = afterSendText(originalText, drafts.get(trace) || '');
          if (keep) drafts.set(trace, keep); else drafts.delete(trace);
          attachDrafts.set(trace, (attachDrafts.get(trace) || []).filter(item => !images.some(sent => sent.id === item.id)));
        }
      }
      fitInput();
    };
    result.then(finish, () => finish(false));
  }
  function composerSuggestion() {
    if (!currentTrace || current.ui?.historyPending?.has(currentTrace)
      || current.ui?.interruptPending?.has(currentTrace) || recordingNow) return null;
    const suggestion = nextSuggestionFor(current.session);
    return suggestion?.id === dismissedSuggestions.get(currentTrace) ? null : suggestion;
  }
  function syncGhost() {
    const prompt = input.value === '' ? composerSuggestion()?.prompt ?? '' : '';
    if (ghost.textContent === prompt) return;
    ghost.textContent = prompt;
    ghost.hidden = prompt === '';
    input.style.height = 'auto';
    if (prompt) {
      input.setAttribute('aria-describedby', ghost.id);
      input.setAttribute('aria-keyshortcuts', 'Tab');
    } else {
      input.removeAttribute('aria-describedby');
      input.removeAttribute('aria-keyshortcuts');
    }
  }
  function syncSend() {
    const can = canSend(input.value, attach.items(), uploading);
    const restoring = current.ui?.historyPending?.has(currentTrace);
    const unavailable = Boolean(current.session?.workspaceState || current.session?.archived) || current.ui?.restoreQueued?.has(currentTrace) || (restoring
      && (!current.ui.historyPreview?.has(currentTrace) || attach.items().length > 0));
    sendButton.hidden = !isHubCommand(input.value) && current.session && isBusy(current.session.state) && (urgentLabel.hidden || !urgentInput.checked);
    sendButton.disabled = !can || recordingNow || unavailable;
    syncGhost();
    syncCommands();
  }
  // Авторазмер: высота по содержимому, не выше 5 строк (дальше — внутренняя прокрутка, см. max-height в app.css).
  function fitInput() {
    syncSend();
    input.style.height = 'auto';
    if (ghost.hidden && input.scrollHeight > 0) input.style.height = `${input.scrollHeight}px`; // 0 — чат скрыт: оставить auto
  }
  sendButton.addEventListener('click', () => submit());
  urgentInput.addEventListener('change', syncSend);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && !commandMenu.hidden) {
      e.preventDefault();
      commandDismissed = input.value;
      syncCommands();
      return;
    }
    if (e.key === 'Tab' && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !commandMenu.hidden) {
      const first = commandMenu.querySelector('button');
      if (first) { e.preventDefault(); first.focus(); return; }
    }
    if (e.key === 'Tab' && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !ghost.hidden) {
      const suggestion = composerSuggestion();
      if (suggestion && input.value === '') {
        e.preventDefault();
        dismissedSuggestions.set(currentTrace, suggestion.id);
        input.value = suggestion.prompt;
        input.setSelectionRange(input.value.length, input.value.length);
        drafts.set(currentTrace, input.value);
        fitInput();
        return;
      }
    }
    // в записи Enter останавливает её и вставляет текст, а не отправляет сообщение
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && dictation.active()) { e.preventDefault(); dictation.stop(); return; }
    if (keyAction(e)) { e.preventDefault(); submit(); return; }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && current.session) {
      const texts = current.session.messages.filter((m) => m.role === 'user' && m.text.trim().length > 0).map((m) => m.text);
      const step = historyStep({ texts, state: historyState, value: input.value, caret: input.selectionStart, key: e.key });
      if (step.handled) {
        e.preventDefault();
        historyState = step.state;
        input.value = step.value;
        input.setSelectionRange(step.value.length, step.value.length);
        fitInput();
        if (currentTrace) drafts.set(currentTrace, input.value);
      }
    }
  });
  input.addEventListener('input', () => {
    commandDismissed = '';
    unknownCommand = '';
    const suggestion = composerSuggestion();
    if (suggestion) dismissedSuggestions.set(currentTrace, suggestion.id);
    // правка текста историю не сбрасывает: ↑ и ↓ ходят по ней и с изменённым текстом (history.js)
    fitInput();
    if (currentTrace) drafts.set(currentTrace, input.value);
  });
  cancelButton.addEventListener('click', () => { if (currentTrace) handlers.onCancel(currentTrace); });

  // ---- элементы ленты

  function spans(text) {
    return inlineSpans(text).map((span) => {
      if (span.code) return h(doc, 'code', { class: 'inline', text: span.text });
      if (span.strong) return h(doc, 'strong', {}, ...spans(span.text));
      if (span.href) return h(doc, 'a', { class: 'md-link', href: span.href, target: '_blank', rel: 'noopener noreferrer', text: span.text });
      return doc.createTextNode(span.text);
    });
  }

  function proseNodes(text) {
    const out = [];
    for (const b of splitBlocks(text)) {
      if (b.type === 'code') {
        const code = codeSpans(b.text, b.lang).map(part => part.kind
          ? h(doc, 'span', { class: 'code-' + part.kind, text: part.text })
          : doc.createTextNode(part.text));
        out.push(h(doc, 'pre', {}, h(doc, 'code', { 'data-lang': b.lang || undefined }, ...code)));
        continue;
      }
      for (const p of paragraphs(b.text)) {
        if (p.type === 'p') out.push(h(doc, 'p', {}, ...spans(p.text)));
        else if (p.type === 'table') {
          const header = h(doc, 'tr', {}, ...p.headers.map((cell, col) =>
            h(doc, 'th', { scope: 'col', 'data-align': p.align[col] }, ...spans(cell))));
          const rows = p.rows.map(row => h(doc, 'tr', {}, ...row.map((cell, col) =>
            h(doc, 'td', { 'data-align': p.align[col] }, ...spans(cell)))));
          out.push(h(doc, 'div', { class: 'md-table-scroll' },
            h(doc, 'table', { class: 'md-table' }, h(doc, 'thead', {}, header), h(doc, 'tbody', {}, ...rows))));
        }
        else if (p.type === 'heading') out.push(h(doc, 'h' + p.level, { class: 'md-heading' }, ...spans(p.text)));
        else if (p.type === 'canopus-list') out.push(h(doc, 'div', { class: 'canopus-list-note' }, icon(doc, 'i-file'), h(doc, 'span', { text: t('work.canopus_list') })));
        else out.push(h(doc, p.type, {}, ...p.items.map((item) => h(doc, 'li', {}, ...spans(item)))));
      }
    }
    return out;
  }

  // Каретка стрима (задача 293): span в конце последнего текстового блока — внутри пункта
  // списка, ячейки таблицы, блока кода, — а не псевдоэлементом после блока-контейнера
  // (`ul::after` вставал отдельной строкой после списка, а текст продолжал приходить внутри него).
  function appendStreamCaret(root) {
    let target = root;
    for (;;) {
      const last = target.lastElementChild;
      if (!last || /^(BR|HR|IMG|INPUT)$/.test(last.tagName)) break;
      const children = Array.from(target.childNodes);
      const after = children.slice(children.indexOf(last) + 1)
        .some((n) => (n.textContent || '').trim().length > 0);
      if (after) break;
      target = last;
    }
    target.append(h(doc, 'span', { class: 'stream-caret' }));
  }

  const summaryText = (sum) => [
    t('work.summary', { n: sum.count }),
    sum.failed > 0 ? t('work.failed', { n: sum.failed }) : '',
    sum.running > 0 ? t('work.running', { n: sum.running }) : '',
  ].filter(Boolean).join(' · ');

  function rowLabel(r) {
    if (r.type === 'tool') {
      const search = r.kind === 'search' && /^web search(?::|$)/iu.test(r.title);
      const tool = /^(?:mcp\.canopus\.)?(canopus_\w+)$/u.exec(r.title);
      if (search) return [t('work.web_search'), r.query || r.title.replace(/^web search:?\s*/iu, '')];
      if (tool) return [tool[1], ''];
      const name = t(TOOL_LABEL[r.kind]);
      return [name, r.title.toLowerCase() === name.toLowerCase() ? '' : r.title];
    }
    return [t('work.task', { status: t(TASK_STATUS[r.status]), title: r.title }), ''];
  }

  function rowIcon(r) {
    if (r.type === 'tool') return icon(doc, TOOL_RESULT_ICON[r.status], 'row-leading');
    return icon(doc, TASK_ICON[r.status], 'row-leading');
  }

  function rowStatus(r) {
    if (r.type === 'tool') {
      const started = r.startedAt > 0;
      const live = r.status === 'in_progress' && started;
      const elapsed = started && r.finishedAt >= r.startedAt;
      return h(doc, 'span', { class: 'row-status' },
        (r.status === 'completed' || r.status === 'in_progress')
          ? h(doc, 'span', { class: 'sr-only', text: t(TOOL_STATUS[r.status]) })
          : h(doc, 'span', { text: t(TOOL_STATUS[r.status]) }),
        r.partial ? h(doc, 'span', { text: t('work.edit_partial') }) : false,
        live || elapsed ? h(doc, 'span', { class: 'row-duration', 'data-since': live ? r.startedAt : undefined,
          text: durationText((live ? now() : r.finishedAt) - r.startedAt) }) : false);
    }
    if (r.type === 'task') {
      return r.finishedAt === null
        ? h(doc, 'span', { class: 'row-status', 'data-since': r.started, text: durationText(now() - r.started) })
        : h(doc, 'span', { class: 'row-status', text: durationText(r.finishedAt - r.started) });
    }
    return false;
  }

  function workRowDetails(r) {
    const isCommand = r.type === 'tool' && r.kind === 'execute' && !r.title.startsWith('mcp.');
    const detail = r.type === 'task' ? '' : r.detail;
    const output = isCommand ? detail.split('\n').filter(line => !/^terminal: (?:exec-[\da-f-]+|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|\?)\s*$/iu.test(line)).join('\n') : detail;
    const command = isCommand ? (r.command || (r.title !== r.id && !/^(?:bash|shell|terminal|command|execute|powershell|pwsh|cmd)$/iu.test(r.title.trim()) ? r.title : '')) : '';
    const rawResult = r.response || (output && (!r.command || output !== JSON.stringify({ command: r.command })) ? output : '');
    const result = rawResult.replace(/^\s*\x60{3}(?:[\w+-]+)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}[ \t]*\s*$/iu, '$1');
    const readableResult = /^unknown tool: (?:canopus_)?task$/iu.test(result.trim()) ? t('work.canopus_task_unavailable') : result;
    const distinctResult = command && readableResult.trim() === command.trim() ? '' : readableResult;
    const [label, secondary] = rowLabel(r);
    const webSearch = r.kind === 'search' && /^web search(?::|$)/iu.test(r.title);
    const query = r.query || (webSearch ? secondary : '');
    const sameCommand = (text) => {
      if (!command || !text) return false;
      try {
        const value = JSON.parse(text);
        return value && Object.keys(value).length === 1 && value.command === command;
      } catch { return false; }
    };
    const input = sameCommand(r.toolInput) ? '' : r.toolInput || (query ? JSON.stringify({ query }, null, 2) : '');
    const resultText = sameCommand(distinctResult) ? '' : distinctResult;
    return { r, label, secondary, command, input, result: resultText, webSearch,
      expandable: Boolean(command || input || resultText || webSearch), key: `${currentTrace}:row:${r.key}` };
  }

  function workDetails({ r, command, input, result, webSearch, key }) {
    const clipped = [command, input, result].filter(Boolean).join('\n').trimEnd().split('\n').length > 11;
    const toolOutput = r.type === 'tool';
    return h(doc, 'div', { class: 'row-content', tabindex: '0', 'data-work-detail': key, 'data-clipped': clipped ? 'true' : undefined },
      command ? h(doc, 'code', { class: 'row-command', text: command }) : false,
      input ? h(doc, 'div', { class: 'row-detail-label', text: t('work.input') }) : false,
      input ? h(doc, 'pre', { class: 'row-detail row-output', text: input }) : false,
      (input || webSearch) && result ? h(doc, 'div', { class: 'row-detail-label', text: t('work.response') }) : false,
      result || webSearch ? h(doc, toolOutput ? 'pre' : 'div', {
        class: toolOutput ? 'row-detail row-output' : 'row-detail',
        'aria-label': toolOutput ? t('work.output') : undefined, text: result || t('work.no_search_response'),
      }) : false);
  }

  function workRow(row, automatic, refresh) {
    const { r, label, secondary, expandable, key } = row;
    const expanded = workToggles.get(key) ?? automatic;
    const heading = h(doc, expandable ? 'button' : 'div', expandable
      ? { type: 'button', class: 'row-label row-toggle', 'aria-expanded': String(expanded) }
      : { class: 'row-label row-heading' },
    h(doc, 'span', { text: label }), secondary ? h(doc, 'span', { class: 'row-secondary', text: '· ' + secondary }) : false);
    if (expandable) heading.addEventListener('click', () => {
      workToggles.set(key, !expanded);
      refresh();
    });
    return h(doc, 'div', { class: 'work-row', 'data-state': r.status },
      rowIcon(r), heading, rowStatus(r), expandable && expanded && !automatic ? workDetails(row) : false);
  }

  function updateWorkPreview(entry, row, visible) {
    const preview = entry.workPreview ??= h(doc, 'div', { class: 'work-preview' });
    const signature = row && JSON.stringify([row.key, row.command, row.input, row.result, row.webSearch]);
    if (entry.previewSignature === signature) return () => {};
    const old = preview.firstElementChild;
    const from = preview.getBoundingClientRect?.().height || 0;
    const previousGroupHeight = entry.node.getBoundingClientRect?.().height || 0;
    const sameAction = entry.previewKey === row?.key;
    entry.previewKey = row?.key;
    entry.previewSignature = signature;
    const detail = row && workDetails(row);
    preview.replaceChildren(...(detail ? [detail] : []));
    return () => {
      entry.previewAnimation?.cancel();
      if (!visible || !preview.animate || win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const to = preview.getBoundingClientRect().height;
      // Компенсируем появление новой строки, чтобы высота группы менялась вместе с панелью.
      const groupHeight = entry.node.getBoundingClientRect().height;
      const startHeight = old && detail && !sameAction ? Math.max(0, previousGroupHeight - (groupHeight - to)) : from;
      if (Math.abs(startHeight - to) > 1) entry.previewAnimation = preview.animate(
        [{ height: `${startHeight}px` }, { height: `${to}px` }], { duration: 200, easing: 'ease-out' });
      if (detail && old && !sameAction) detail.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    };
  }

  function toggleOpen(key, button, body) {
    const next = !open.has(key);
    if (next) open.add(key); else open.delete(key);
    button.setAttribute('aria-expanded', String(next));
    if (body) body.hidden = !next;
  }

  // Подробности по умолчанию скрыты. Раскрытие сохраняется при перерисовке по ключу карточки.
  function toggleCard(key, button, body) {
    const detailKey = `delivery-detail:${key}`;
    const next = open.has(detailKey);
    if (next) open.delete(detailKey); else open.add(detailKey);
    button.setAttribute('aria-expanded', String(!next));
    body.hidden = next;
  }

  function fillWork(entry, item) {
    const positions = entry.workScroll ??= new Map();
    const prior = entry.node.querySelector('.work-body');
    const saveScroll = body => {
      for (const detail of body.querySelectorAll('.row-content')) {
        positions.set(detail.getAttribute('data-work-detail'), [detail.scrollTop, detail.scrollLeft]);
      }
    };
    if (prior && !prior.hidden) saveScroll(prior);
    const restoreScroll = body => {
      for (const detail of body.querySelectorAll('.row-content')) {
        const position = positions.get(detail.getAttribute('data-work-detail'));
        if (position) [detail.scrollTop, detail.scrollLeft] = position;
      }
    };
    const single = item.rows.length === 1;
    const key = `${currentTrace}:${item.key}`;
    const override = workToggles.get(key);
    const active = item.rows.some(r => ['pending', 'in_progress', 'running'].includes(r.status));
    const isOpen = single || (override ?? (item.active === true));
    const label = active ? t('work.current', { n: item.rows.length })
      : summaryText(workSummary(item.rows));
    const toggle = single ? null : h(doc, 'button', { type: 'button', class: 'disclosure', 'aria-expanded': String(isOpen), 'data-state': 'group' },
      icon(doc, 'i-chevron-right', 'chev'),
      h(doc, 'span', { class: 'disc-text', text: label }),
      item.purpose ? h(doc, 'span', { class: 'work-purpose', text: item.purpose, title: item.purpose }) : false);
    const rows = item.rows.map(workRowDetails);
    const latest = item.active ? rows.findLast(row => row.expandable) : undefined;
    const automatic = latest && !workToggles.has(latest.key)
      && !isAskTool(latest.r.title) ? latest : undefined;
    const animate = updateWorkPreview(entry, automatic, isOpen);
    const refresh = (index) => {
      const focused = doc.activeElement === entry.node.querySelectorAll('.work-row')[index]?.querySelector('.row-toggle');
      fillWork(entry, item);
      if (focused) entry.node.querySelectorAll('.work-row')[index]?.querySelector('.row-toggle')?.focus({ preventScroll: true });
    };
    const body = h(doc, 'div', { class: single ? 'work-body work-single' : 'work-body', hidden: !isOpen },
      ...rows.map((row, index) => workRow(row, row === automatic, () => refresh(index))), entry.workPreview);
    toggle?.addEventListener('click', () => {
      const next = toggle.getAttribute('aria-expanded') !== 'true';
      workToggles.set(key, next);
      toggle.setAttribute('aria-expanded', String(next));
      if (!next) saveScroll(body);
      body.hidden = !next;
      if (next) restoreScroll(body);
    });
    entry.node.replaceChildren(...(toggle ? [toggle, body] : [body]));
    if (isOpen) restoreScroll(body);
    animate();
  }

  // задача 323: просмотр диффа — патч запрашивается у хаба по кнопке; кеш по сессии и пути переживает перерисовку
  const diffPatches = new Map();
  const diffReviews = new Map();
  const diffViewKey = (trace, item, path) => JSON.stringify([trace, item.key, path]);

  function reviewState(trace) {
    if (!diffReviews.has(trace)) {
      let kept = [];
      try {
        const saved = JSON.parse(win?.localStorage?.getItem(`canopus.diff-review.${trace}`) || '[]');
        if (Array.isArray(saved)) kept = saved;
      } catch {}
      diffReviews.set(trace, { kept: new Set(kept), undo: '', busy: false, generation: 0, error: '', notice: '' });
    }
    return diffReviews.get(trace);
  }

  function redrawDiffViews(trace) {
    if (currentTrace !== trace) return;
    const scroll = new Map([...doc.querySelectorAll('.diff-patch[data-diff-view]')].map((panel) =>
      [panel.getAttribute('data-diff-view'), [panel.scrollTop, panel.scrollLeft]]));
    renderWorkspaceDiff();
    for (const entry of nodes.values()) {
      if (entry.item.type === 'diffs') {
        entry.sig = null;
        fillDiffs(entry, entry.item);
      }
    }
    for (const panel of doc.querySelectorAll('.diff-patch[data-diff-view]')) {
      const previous = scroll.get(panel.getAttribute('data-diff-view'));
      if (previous) [panel.scrollTop, panel.scrollLeft] = previous;
    }
  }

  async function refreshDiffViews(trace) {
    const loads = [];
    for (const [key, entry] of diffPatches) {
      if (entry.trace !== trace) continue;
      if (open.has(key)) loads.push(loadDiffPatch(trace, entry.path, key));
      else diffPatches.delete(key);
    }
    await Promise.all(loads);
  }

  async function actOnDiff(trace, action) {
    const state = reviewState(trace);
    if (state.busy) return;
    state.busy = true;
    state.generation += 1;
    state.error = '';
    state.notice = '';
    redrawDiffViews(trace);
    try {
      if (action) {
        const result = await reviewDiff(trace, action);
        if (result?.error) throw new Error(result.error);
        state.undo = result?.undo || '';
        state.notice = t(action.action === 'reject' ? 'diffs.rejected' : 'diffs.restored');
      }
      await refreshDiffViews(trace);
    } catch (error) {
      state.error = error?.message || t('diffs.review_error');
    } finally {
      state.busy = false;
      redrawDiffViews(trace);
    }
  }

  function diffPanelNodes(viewKey) {
    const cached = diffPatches.get(viewKey);
    if (!cached || cached.state === 'loading') return [h(doc, 'p', { class: 'muted diff-patch-status', role: 'status', text: t('diffs.loading') })];
    const { trace } = cached;
    const state = reviewState(trace);
    const nodes = [];
    if (cached.state === 'error') nodes.push(h(doc, 'p', { class: 'muted diff-patch-status', role: 'status', text: cached.error }));
    if (state.error || state.notice || state.undo || cached.reviewable) {
      const refresh = h(doc, 'button', { type: 'button', class: 'link-btn diff-refresh', disabled: state.busy, text: t('diffs.refresh') });
      refresh.addEventListener('click', () => actOnDiff(trace));
      const undo = state.undo ? h(doc, 'button', { type: 'button', class: 'link-btn diff-undo', disabled: state.busy || !!state.error, text: t('diffs.undo') }) : null;
      undo?.addEventListener('click', () => actOnDiff(trace, { action: 'undo', token: state.undo }));
      nodes.push(h(doc, 'div', { class: 'diff-review-bar' }, refresh, undo,
        state.error ? h(doc, 'span', { role: 'alert', class: 'diff-review-error', text: state.error }) : false,
        state.notice ? h(doc, 'span', { role: 'status', text: state.notice }) : false));
    }
    if (cached.state === 'error') return nodes;
    if (cached.patch.length === 0) {
      nodes.push(h(doc, 'p', { class: 'muted diff-patch-status', role: 'status', text: t('diffs.empty') }));
      return nodes;
    }
    const hunks = new Map(cached.hunks.map((hunk) => [hunk.row, hunk]));
    let inHunk = false;
    const lines = cached.patch.replace(/\n$/, '').split('\n').map((line, row) => {
      if (line.startsWith('diff --git ')) inHunk = false;
      if (line.startsWith('@@ ')) inHunk = true;
      const cls = line.startsWith('@@ ') ? 'hunk'
        : !inHunk && /^(?:diff --git |index |--- |\+\+\+ )/.test(line) ? 'meta'
          : line.startsWith('+') ? 'add'
            : line.startsWith('-') ? 'del' : 'ctx';
      const diffLine = h(doc, 'div', { class: `diff-line ${cls}`, text: line });
      const hunk = hunks.get(row);
      if (!hunk || cls !== 'hunk') return diffLine;
      const kept = state.kept.has(hunk.key);
      const keep = h(doc, 'button', { type: 'button', class: 'link-btn diff-keep', 'aria-pressed': String(kept), 'data-hunk-key': hunk.key,
        disabled: state.busy || !!state.error, text: t(kept ? 'diffs.kept' : 'diffs.keep') });
      keep.addEventListener('click', () => {
        const pressed = !state.kept.delete(hunk.key);
        if (pressed) state.kept.add(hunk.key);
        try { win?.localStorage?.setItem(`canopus.diff-review.${trace}`, JSON.stringify([...state.kept])); } catch {}
        for (const button of doc.querySelectorAll('.diff-keep')) {
          if (button.getAttribute('data-hunk-key') !== hunk.key) continue;
          button.setAttribute('aria-pressed', String(pressed));
          button.textContent = t(pressed ? 'diffs.kept' : 'diffs.keep');
        }
      });
      const reject = h(doc, 'button', { type: 'button', class: 'link-btn diff-reject', disabled: state.busy || !!state.error, text: t('diffs.reject') });
      reject.addEventListener('click', () => actOnDiff(trace, { action: 'reject', file: hunk.file, token: hunk.token }));
      return h(doc, 'div', { class: 'diff-hunk-head' }, diffLine, h(doc, 'div', { class: 'diff-hunk-actions' }, keep, reject));
    });
    nodes.push(h(doc, 'div', { class: 'diff-patch', 'data-diff-view': viewKey }, ...lines));
    if (cached.truncated) nodes.push(h(doc, 'p', { class: 'muted diff-patch-status', text: t('diffs.truncated') }));
    return nodes;
  }

  async function loadDiffPatch(trace, path, key) {
    const state = reviewState(trace);
    const generation = state.generation;
    const loading = { state: 'loading', trace, path };
    diffPatches.set(key, loading);
    let entry;
    try {
      const body = await fetchDiff(trace, path);
      entry = typeof body?.patch === 'string'
        ? { state: 'ok', patch: body.patch, truncated: body.truncated === true,
          reviewable: Array.isArray(body.hunks), hunks: Array.isArray(body.hunks) ? body.hunks : [] }
        : { state: 'error', error: typeof body?.error === 'string' && body.error.length > 0 ? t('diffs.error_why', { why: body.error }) : t('diffs.error') };
      if (diffPatches.get(key) !== loading) return;
      if (generation === state.generation && typeof body?.undo === 'string') state.undo = body.undo;
    } catch {
      entry = { state: 'error', error: t('diffs.error') };
    }
    if (diffPatches.get(key) === loading) diffPatches.set(key, { ...entry, trace, path });
  }

  function toggleDiffPanel(entry, item, path, viewKey) {
    if (open.has(viewKey)) {
      open.delete(viewKey);
    } else {
      open.add(viewKey);
      const cached = diffPatches.get(viewKey);
      if (!cached || cached.state === 'error') {
        const trace = currentTrace;
        loadDiffPatch(trace, path, viewKey).finally(() => redrawDiffViews(trace));
      }
    }
    entry.sig = null;
    fillDiffs(entry, item);
  }

  function diffViewButton(entry, item, path, viewKey) {
    const isOpen = open.has(viewKey);
    const button = h(doc, 'button', { type: 'button', class: 'link-btn diff-view-btn', text: isOpen ? t('diffs.hide_diff') : t('diffs.show_diff'), 'aria-expanded': String(isOpen) });
    button.addEventListener('click', () => toggleDiffPanel(entry, item, path, viewKey));
    return button;
  }

  function fillDiffs(entry, item) {
    const key = `more:${item.key}`;
    const all = open.has(key);
    // у сессии без дерева (projectless, use_tree false) диффа нет — кнопки прячутся; остальные отказы хаба честно показываются
    const rs = current.session?.routeState;
    const hasTree = Boolean(current.session?.workspaceBase) || !rs || rs.useTree !== false;
    const rows = all ? item.rows : item.rows.slice(0, FOLD_DIFFS);
    const list = h(doc, 'ul', { class: 'diff-list' }, ...rows.map((d) => {
      const fp = fileParts(d.path);
      const viewKey = diffViewKey(currentTrace, item, d.path);
      const isOpen = open.has(viewKey);
      return h(doc, 'li', { class: isOpen ? 'diff-row open' : 'diff-row' },
        icon(doc, 'i-file'),
        h(doc, 'span', { class: 'file-name', text: fp.name }),
        fp.dir ? h(doc, 'span', { class: 'file-dir', text: fp.dir }) : h(doc, 'span', { class: 'file-dir' }),
        h(doc, 'span', { class: 'counts' },
          h(doc, 'span', { class: 'plus', text: `+${d.added}` }),
          h(doc, 'span', { class: 'minus', text: `−${d.removed}` })),
        hasTree ? diffViewButton(entry, item, d.path, viewKey) : false,
        ...(isOpen ? diffPanelNodes(viewKey) : []));
    }));
    const more = item.rows.length > FOLD_DIFFS
      ? h(doc, 'button', { type: 'button', class: 'link-btn', text: all ? t('diffs.hide') : t('diffs.show_all', { n: item.rows.length }) })
      : h(doc, 'span');
    more.addEventListener('click', () => {
      if (all) open.delete(key); else open.add(key);
      entry.sig = null;
      fillDiffs(entry, item);
    });
    const allKey = diffViewKey(currentTrace, item, '');
    const allOpen = open.has(allKey);
    entry.node.replaceChildren(...[
      h(doc, 'div', { class: 'card-title', text: t('diffs.title', { n: item.totals.files }) }),
      item.rows.some(d => d.partial) ? h(doc, 'p', { class: 'muted', text: t('diffs.partial') }) : false,
      list,
      ...(allOpen ? diffPanelNodes(allKey) : []),
      h(doc, 'div', { class: 'diff-foot' },
        h(doc, 'span', { class: 'diff-foot-btns' }, more, hasTree ? diffViewButton(entry, item, '', allKey) : false),
        h(doc, 'span', { class: 'counts' },
          h(doc, 'span', { class: 'plus', text: `+${item.totals.added}` }),
          h(doc, 'span', { class: 'minus', text: `−${item.totals.removed}` }))),
    ].filter(Boolean));
  }

  function fillItem(entry, item) {
    const { node } = entry;
    switch (item.type) {
      case 'setup': {
        const expanded = node.firstChild?.open;
        const status = item.status === 'ready' ? t('setup.ready')
          : ['failed', 'blocked'].includes(item.status) ? t('setup.failed') : t('setup.pending');
        const stageLabels = { directory: 'setup.directory', daemon: 'setup.daemon', worktree: 'setup.worktree', agent: 'setup.agent' };
        const detailLabels = { daemon: 'setup.value_daemon', path: 'setup.value_path', branch: 'setup.value_branch', commit: 'setup.value_commit' };
        const duration = item.duration == null ? '' : ` · ${item.duration < 1000 ? t('setup.ms', { n: item.duration }) : durationText(item.duration)}`;
        const details = h(doc, 'details', { class: 'setup-card' },
          h(doc, 'summary', { text: t('setup.title', { status }) + duration }),
          h(doc, 'ol', {}, ...item.stages.map(stage => h(doc, 'li', {
            text: t(stageLabels[stage.stage]) + (stage.reason ? ` — ${stage.reason}` : ''),
          }))),
          ...Object.keys(detailLabels).filter(key => item[key]).map(key =>
            h(doc, 'p', {}, t(detailLabels[key]), ' ', h(doc, 'code', { text: item[key] }))));
        if (item.retryable && handlers.onRetrySetup) {
          const retry = h(doc, 'button', { type: 'button', text: 'Повторить подготовку' });
          retry.addEventListener('click', () => handlers.onRetrySetup(currentTrace));
          details.append(retry);
        }
        details.open = Boolean(expanded || item.retryable);
        node.replaceChildren(details);
        break;
      }
      case 'delivery': {
        // с пузырём — всегда исходящее сообщение: в пути, при проверке доставки и при сбое узел и пузырь те же
        if (withBubble(item)) { fillOutgoing(entry, item); break; }
        entry.outgoing = false;
        entry.content = null;
        node.className = 'item item-delivery';
        node.dataset.state = item.state;
        node.classList.toggle('item-user', item.state !== 'error' && !item.hasUserMessage);
        node.replaceChildren(...[
          item.state !== 'error' && !item.hasUserMessage ? outgoingBubble(item, entry) : null,
          deliveryCard(doc, { ...item, collapsed: !open.has(`delivery-detail:${item.key}`) }, {
            canRetry: item.retryAllowed,
            retry: id => handlers.onRetry(currentTrace, id),
            restore: text => putInField(text),
            copy: text => handlers.onCopy(text),
            forget: id => handlers.onForgetDelivery(id),
            toggle: (head, body) => toggleCard(item.key, head, body),
          })].filter(Boolean));
        break;
      }
      case 'user':
        fillOutgoing(entry, item);
        break;
      case 'setup-request': {
        // картинки сообщения — миниатюры над текстом; клик открывает просмотрщик (стрелки листают картинки этого сообщения)
        const shown = item.images.map((image) => ({ src: imageSrc(image), name: image.name }));
        const thumbs = shown.length > 0
          ? h(doc, 'div', { class: 'thumbs' }, ...shown.map((image, at) => {
            const label = t('images.open', { name: image.name });
            const button = h(doc, 'button', { type: 'button', class: 'thumb', title: label, 'aria-label': label },
              h(doc, 'img', { class: 'thumb-img', src: image.src, alt: t('images.alt', { name: image.name }), loading: 'lazy' }));
            button.addEventListener('click', () => viewer.open(shown, at, button));
            return button;
          }))
          : false;
        const question = item.answeredQuestion ? answeredQuestions(item.answeredQuestion, item.choices) : null;
        node.replaceChildren(h(doc, 'span', { class: 'sr', text: t('chat.you') }),
          h(doc, 'div', { class: 'bubble' }, thumbs, ...(item.text.trim().length > 0 ? proseNodes(item.text) : []), question,
            item.attachments > shown.length ? h(doc, 'p', { class: 'muted', text: t('setup.attachments', { n: item.attachments }) }) : null));
        break;
      }
      case 'queued':
        // сообщение в очереди: тот же пузырь и ряд действий, что у отправленного; в ряду — состояние и действия очереди
        fillOutgoing(entry, item);
        break;
      case 'handoff':
        node.dataset.phase = item.phase;
        node.setAttribute('role', 'status');
        node.replaceChildren(...(item.phase === 'preparing' ? [h(doc, 'span', { class: 'work-pulsar', 'aria-hidden': 'true' }, h(doc, 'i'), h(doc, 'i'), h(doc, 'i'), h(doc, 'b'))] : []), h(doc, 'span', { text: item.text }));
        break;
      case 'skipped':
        node.replaceChildren(h(doc, 'span', { text: t('chat.images_skipped', { agent: agentLabel(item.agent) }) }));
        break;
      case 'text': {
        node.dataset.streaming = String(item.streaming);
        const prose = h(doc, 'div', { class: 'prose' }, ...proseNodes(item.text));
        if (item.streaming) appendStreamCaret(prose);
        node.replaceChildren(h(doc, 'span', { class: 'sr', text: t('chat.agent') }), prose);
        break;
      }
      case 'author': {
        const actual = item.actual;
        let label = 'Агент не подтверждён';
        if (actual) {
          const variant = actual.family === 'codex' ? codexModelVariant(actual.model) : null;
          const id = variant?.[1] || actual.model;
          const models = pickerModelsFor(actual.family, directModelsFor(actual.family) ?? current.model.catalog[actual.family]?.models);
          const model = modelLabel(actual.family, nameOf(models, id) || id) || agentLabel(actual.family);
          const effort = actual.effort || variant?.[2];
          label = t('chat.agent_signature', { model, effort: effort ? ' / ' + effort[0].toUpperCase() + effort.slice(1) : '' });
        }
        node.replaceChildren(h(doc, 'span', { class: 'agent-signature', text: label }));
        break;
      }
      case 'permission':
        break;
      case 'work':
        fillWork(entry, item);
        break;
      case 'diffs':
        fillDiffs(entry, item);
        break;
      case 'usage': {
        const n = item.steps;
        const parts = [
          item.latest.new !== undefined ? t('usage.new', { n: groupThousands(item.latest.new) }) : '',
          item.latest.cached !== undefined ? t('usage.cached', { n: groupThousands(item.latest.cached) }) : '',
          item.latest.total !== undefined ? t('usage.total', { n: groupThousands(item.latest.total) }) : '',
        ].filter(Boolean);
        if (item.context) parts.push(t('usage.context', { used: groupThousands(item.context.used), size: groupThousands(item.context.size) }));
        const text = t('usage.line', { steps: t(USAGE_STEP_KEY[ruForm(n)], { n }), parts: parts.join(' · ') });
        if (!item.expandable) {
          node.replaceChildren(h(doc, 'span', { class: 'usage-line', text }));
          break;
        }
        const key = `usage:${item.key}`;
        const isOpen = open.has(key);
        const toggle = h(doc, 'button', { type: 'button', class: 'usage-toggle', 'aria-expanded': String(isOpen), title: t('usage.toggle') },
          h(doc, 'span', { class: 'usage-sign', 'aria-hidden': 'true', text: isOpen ? '\u2212' : '+' }), h(doc, 'span', { text: ` ${text}` }));
        toggle.addEventListener('click', () => {
          if (open.has(key)) open.delete(key); else open.add(key);
          entry.sig = null;
          fillItem(entry, item);
        });
        const table = isOpen
          ? h(doc, 'table', { class: 'usage-table' },
            h(doc, 'thead', {}, h(doc, 'tr', {}, ...['usage.col_step', 'usage.col_new', 'usage.col_cached', 'usage.col_total'].map((key) => h(doc, 'th', { text: t(key) })))),
            h(doc, 'tbody', {}, ...item.rows.map((r) => h(doc, 'tr', {},
              h(doc, 'td', { text: r.label }),
              h(doc, 'td', { text: r.new === undefined ? '' : groupThousands(r.new) }),
              h(doc, 'td', { text: r.cached === undefined ? '' : groupThousands(r.cached) }),
              h(doc, 'td', { text: r.total === undefined ? '' : groupThousands(r.total) })))))
          : false;
        node.replaceChildren(...(table ? [toggle, table] : [toggle]));
        break;
      }
      case 'dropped':
        node.replaceChildren(h(doc, 'span', {
          text: t({ mode: 'chat.dropped_mode', model: 'chat.dropped_model', effort: 'chat.dropped_effort' }[item.setting] ?? 'chat.dropped_mode', { value: item.value, used: item.used }),
        }));
        break;
      case 'switch': {
        const models = pickerModelsFor(item.to, directModelsFor(item.to) ?? current.model.catalog[item.to]?.models);
        const model = item.model ? modelLabel(item.to, nameOf(models, item.model) || item.model) : agentLabel(item.to);
        const effort = item.effort ? ' / ' + labelOf('effort', { id: item.effort, name: item.effort }).name : '';
        const text = t('chat.agent_signature', { model, effort });
        node.replaceChildren(h(doc, 'span', { text: item.cut ? `${text} · ${t('chat.switched_summary')}` : text }));
        break;
      }
      case 'agent-mail': {
        const trace = currentTrace;
        const matches = Object.values(current.model?.sessions || {}).filter(session => session.name === item.sender);
        const senderId = item.senderId || (matches.length === 1 ? matches[0].id : '');
        const content = h(doc, 'div', { class: 'agent-mail-body' }, ...proseNodes(item.text));
        const body = mailCard(doc, { ...item, senderId }, { onSelect: handlers.onSelect, content });
        if (item.fullBytes) {
          const status = h(doc, 'p', { class: 'muted', role: 'status', hidden: true });
          const load = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('mail.load_full') });
          const loadFull = async () => {
            if (load.disabled) return;
            load.disabled = true;
            try {
              const response = await win.fetch(`/api/session-trace/${encodeURIComponent(trace)}?mail_at=${item.at}&mail_bytes=${item.fullBytes}`);
              const result = response.ok ? await response.json() : null;
              if (typeof result?.text !== 'string') throw new Error();
              content.replaceChildren(...proseNodes(result.text));
              status.remove();
              load.remove();
            } catch {
              status.hidden = false;
              status.textContent = t('mail.full_unavailable');
              load.hidden = false;
              load.disabled = false;
            }
          };
          load.addEventListener('click', loadFull);
          body.append(status, load);
          if (item.fullBytes <= 1024) {
            load.hidden = true;
            body.addEventListener('toggle', () => {
              if (body.open && load.hidden && !load.disabled) void loadFull();
            });
          }
        }
        node.replaceChildren(body);
        break;
      }
      case 'answer': {
        const lines = item.skipped || item.cancelled
          ? [t(item.cancelled ? 'ask.cancelled' : 'ask.skipped', { question: item.lines.length > 0 ? item.lines[0].question : '' })]
          : item.lines.map((l) => item.questions?.length ? t('ask.reply_in_feed', { answer: l.choice }) : t('ask.answer', { question: l.question, choice: l.choice }));
        node.replaceChildren(h(doc, 'div', { class: 'bubble' }, ...lines.map((text) => h(doc, 'div', { text })),
          !item.skipped && !item.cancelled && item.questions?.length ? answeredQuestions(item.questions, item.lines.map(l => l.choice)) : false));
        break;
      }
      case 'autoext': {
        const label = t(item.undone ? 'route.ext_undone' : 'route.ext_line', { task: item.task, title: item.title, text: item.text });
        const undo = item.undone ? false : h(doc, 'button', { type: 'button', class: 'link-btn', text: t('route.ext_undo') });
        if (undo) undo.addEventListener('click', () => { if (currentTrace) handlers.onExtUndo(currentTrace, item.id); });
        node.replaceChildren(h(doc, 'span', { text: label }), ...(undo ? [undo] : []));
        break;
      }
      case 'routenote':
        node.replaceChildren(h(doc, 'span', { text: t(NOTE_KEY[item.action], { n: item.n }) }));
        break;
      case 'question-timeout':
        fillExpiredQuestion(node, item);
        break;
      case 'note': {
        let text = t('chat.cancelled');
        if (item.tone === 'refused') text = item.reason ? t('chat.refused', { reason: safeError(item.reason) }) : t('chat.refused_plain');
        if (item.tone === 'error') text = item.reason ? t('chat.error', { message: safeError(item.reason) }) : t('chat.error_plain');
        node.dataset.tone = item.tone;
        if (item.tone === 'error' || item.tone === 'refused') {
          const failureState = item.turn ? (item.tone === 'refused' ? 'agent_refused' : 'agent_error') : 'error';
          node.replaceChildren(deliveryCard(doc, { id: item.key, state: failureState, text: item.userText || '', images: [], reason: item.reason, partialAnswer: item.partialAnswer, checking: item.checking, collapsed: !open.has(`delivery-detail:${item.key}`) }, {
            copy: text => handlers.onCopy(text), restore: text => putInField(text),
            toggle: (head, body) => toggleCard(item.key, head, body),
          }));
        } else node.replaceChildren(h(doc, 'span', { text }));
        break;
      }
      case 'needs': {
        node.dataset.needs = 'true';
        node.replaceChildren(askBadge(t('attn.need_reply')));
        break;
      }
      case 'actions': {
        const copy = h(doc, 'button', { type: 'button', class: 'icon-btn small', 'aria-label': t('chat.copy'), title: t('chat.copy') }, icon(doc, 'i-copy'));
        copy.addEventListener('click', () => handlers.onCopy(item.text));
        node.dataset.row = 'hover';
        if (hotTurn === item.turn) node.dataset.hot = 'on';
        else node.removeAttribute('data-hot');
        node.replaceChildren(copy, h(doc, 'span', { class: 'ago', 'data-ago': item.at, text: agoText(item.at) }));
        const forkMenu = forkMessageMenu(item);
        if (forkMenu) node.append(forkMenu);
        break;
      }
      default: {
        const pulsar = h(doc, 'span', { class: 'work-pulsar', 'aria-hidden': 'true' }, h(doc, 'i'), h(doc, 'i'), h(doc, 'i'), h(doc, 'b'));
        node.replaceChildren(pulsar, workPhraseNode(doc),
          ...(item.since > 0 ? [h(doc, 'span', { class: 'elapsed', 'data-since': item.since, text: durationText(now() - item.since) })] : []),
          h(doc, 'span', { class: 'silent-note', hidden: true, 'data-last': item.last || 0 },
            h(doc, 'span', { class: 'silent-text' }),
            (() => { const b = h(doc, 'button', { type: 'button', class: 'link-btn silent-cancel', text: t('attn.interrupt') }); b.addEventListener('click', () => { if (currentTrace) handlers.onCancel(currentTrace); }); return b; })()));
      }
    }
  }

  // Ряд под ответом агента показывается при наведении на любую часть этого ответа (и по касанию): items одного хода несут data-turn
  let hotTurn = '';
  function setHot(turn) {
    if (turn === hotTurn) return;
    hotTurn = turn;
    for (const row of thread.querySelectorAll('[data-row="hover"]')) {
      if (turn && row.dataset.turn === turn) row.dataset.hot = 'on'; else row.removeAttribute('data-hot');
    }
  }
  thread.addEventListener('mouseover', (e) => {
    const item = e.target.closest?.('.item');
    if (item) setHot(item.dataset.turn || '');
  });
  thread.addEventListener('mouseleave', () => setHot(''));
  // Ряд иконок под сообщением владельца раскрывается по касанию пузыря только пальцем: клик мышью (и по самим кнопкам ряда) его не «залипает».
  function clearTaps(except) {
    for (const n of thread.querySelectorAll('[data-tap="on"]')) if (n !== except) delete n.dataset.tap;
  }
  thread.addEventListener('click', (e) => {
    const item = e.target.closest ? e.target.closest('.item-user, .item-text') : null;
    if (!item) { clearTaps(null); return; }
    const touch = e.pointerType === 'touch';
    if (item.classList.contains('item-user')) {
      if (!touch || (e.target.closest && e.target.closest('button'))) return;
      clearTaps(item);
      item.dataset.tap = item.dataset.tap === 'on' ? '' : 'on';
    } else if (touch && !e.target.closest?.('a, button')) setHot(hotTurn === item.dataset.turn ? '' : item.dataset.turn);
  });
  thread.addEventListener('mouseleave', () => clearTaps(null));

  // ---- сообщения владельца: ряд мелких иконок под пузырём (при наведении; в очереди — всегда)
  function timeText(at) {
    if (!at) return '';
    const m = messageTime(at, now());
    if (m.kind === 'now') return t('msg.time_now');
    if (m.kind === 'today') return m.clock;
    if (m.kind === 'yesterday') return t('msg.time_yesterday', { clock: m.clock });
    return t('msg.time_older', { date: m.date, clock: m.clock });
  }
  function iconButton(doc2, id, label, onClick) {
    const b = h(doc2, 'button', { type: 'button', class: 'msg-btn', title: label, 'aria-label': label }, icon(doc2, id));
    b.addEventListener('click', onClick);
    return b;
  }
  /** Текст сообщения в поле ввода: перед тем, что уже набрано (через пустую строку); фокус в поле, курсор после вставленного, ничего не уходит. */
  function putInField(text, images = []) {
    const keep = input.value;
    input.value = restoreText(text, keep);
    if (images.length > 0) attach.restore([...attach.items(), ...images]);
    fitInput();
    if (currentTrace) drafts.set(currentTrace, input.value);
    input.focus();
    input.setSelectionRange(text.length, text.length);
  }
  function forkMessageMenu(item) {
    if (!handlers.onForkThread || !item.forkSequence) return null;
    const label = 'Действия сообщения';
    const action = h(doc, 'button', { type: 'button', role: 'menuitem', class: 'menu-item', text: 'Ответвить в новый поток' });
    const details = h(doc, 'details', { class: 'message-more' },
      h(doc, 'summary', { class: 'icon-btn small', 'aria-label': label, title: label }, icon(doc, 'i-more')),
      h(doc, 'div', { class: 'menu', role: 'menu' }, action));
    if (handlers.onOpenSideChat && !current.session?.sideChat && !current.session?.archived) {
      const reply = h(doc, 'button', { type: 'button', role: 'menuitem', class: 'menu-item', text: 'Ответить в боковом чате' });
      let selectedText = '';
      details.querySelector('summary').addEventListener('pointerdown', () => {
        const selection = doc.getSelection?.();
        const container = selection?.anchorNode?.parentElement?.closest('[data-turn]');
        const end = selection?.focusNode?.parentElement?.closest('[data-turn]');
        selectedText = container?.dataset.turn === item.turn && end?.dataset.turn === item.turn
          ? selection.toString().trim() : '';
      });
      details.querySelector('[role=menu]').append(reply);
      reply.addEventListener('click', () => {
        details.open = false;
        handlers.onOpenSideChat(currentTrace, item.forkSequence, selectedText || item.text);
      });
    }
    action.addEventListener('click', () => {
      details.open = false;
      handlers.onForkThread(currentTrace, item.forkSequence);
    });
    details.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && details.open) { details.open = false; details.querySelector('summary').focus(); }
    });
    return details;
  }

  // ---- исходящее сообщение владельца (задача 378): очередь, отправка и запись в истории — один узел ----
  // Пузырь (миниатюры и текст) и ряд действий, место которого занято всегда. От постановки в очередь до записи
  // в историю меняется только содержимое ряда, поэтому у сообщения окончательная геометрия с первого кадра.
  const IN_FLIGHT = ['uploading', 'sending', 'retrying', 'received', 'accepted'];
  // запись доставки с ожиданием восстановления — отдельная строка карточки, не сообщение
  const FAILED_ROW = ['not_sent', 'unknown', 'received', 'agent_error', 'agent_refused', 'error'];
  const objectUrls = new WeakMap(); // blob вложения -> адрес превью; живёт, пока сообщение в ленте
  const inFlight = item => !item.checking && !item.reason && IN_FLIGHT.includes(item.state);
  // карточка доставки с пузырём (кроме ожидания восстановления и ошибки без текста) — исходящее сообщение
  const withBubble = item => item.type === 'delivery' && item.state !== 'error' && item.state !== 'waiting_restore' && !item.hasUserMessage;
  function previewUrl(blob) {
    if (!blob) return '';
    if (!objectUrls.has(blob)) {
      let url = '';
      try { url = (doc.defaultView?.URL ?? globalThis.URL).createObjectURL(blob); } catch { /* не файл: превью не показывается */ }
      objectUrls.set(blob, url);
    }
    return objectUrls.get(blob);
  }
  function releaseOutgoing(entry) {
    for (const blob of entry.blobs ?? []) {
      const url = objectUrls.get(blob);
      if (url) (doc.defaultView?.URL ?? globalThis.URL).revokeObjectURL(url);
      objectUrls.delete(blob);
    }
    entry.blobs = [];
  }
  function swapImage(img, src) {
    // адрес миниатюры меняется без пустого кадра: новая картинка сначала грузится в фоне
    const win = doc.defaultView;
    if (!win) { img.setAttribute('src', src); return; }
    const preload = doc.createElement('img');
    preload.onload = () => img.setAttribute('src', src);
    preload.src = src;
  }
  /** Пузырь исходящего сообщения: миниатюры над текстом; клик открывает просмотрщик (стрелки листают картинки этого сообщения). */
  function outgoingBubble(item, entry) {
    const shown = item.images.map((image) => ({ src: imageSrc(image) || previewUrl(image.blob) || (image.n ? imageUrl(currentTrace, image.n) : ''), name: image.name }));
    entry.imgs = [];
    const thumbs = shown.length > 0
      ? h(doc, 'div', { class: 'thumbs' }, ...shown.map((image, at) => {
        const label = t('images.open', { name: image.name });
        const preview = h(doc, 'img', { class: 'thumb-img', src: image.src, alt: t('images.alt', { name: image.name }), loading: 'lazy' });
        entry.imgs.push(preview);
        const button = h(doc, 'button', { type: 'button', class: 'thumb', title: label, 'aria-label': label }, preview);
        button.addEventListener('click', () => viewer.open(shown, at, button));
        return button;
      }))
      : false;
    const question = item.answeredQuestion ? answeredQuestions(item.answeredQuestion, item.choices) : null;
    return h(doc, 'div', { class: 'bubble' }, thumbs, ...(item.text.trim().length > 0 ? proseNodes(item.text) : []), question,
      item.attachments > shown.length ? h(doc, 'p', { class: 'muted', text: t('setup.attachments', { n: item.attachments }) }) : null);
  }
  function fillOutgoing(entry, item) {
    const { node } = entry;
    const state = item.type === 'user' ? 'sent' : item.type === 'queued' ? 'queued'
      : item.checking ? 'checking'
      : inFlight(item) ? (item.state === 'retrying' || item.attempt > 0 ? 'retrying' : item.state)
      : FAILED_ROW.includes(item.state) ? 'failed' : item.state;
    node.className = `item item-user${item.type === 'queued' ? ' item-queued' : item.type === 'delivery' ? ' item-delivery' : ''}`;
    node.dataset.state = state;
    if (item.turn) node.dataset.turn = item.turn; else node.removeAttribute('data-turn');
    entry.outgoing = true;
    const content = JSON.stringify([item.text, item.images.length, item.answeredQuestion, item.choices, item.attachments]);
    if (entry.content !== content) {
      entry.content = content;
      entry.actions ??= h(doc, 'div', { class: 'msg-actions' });
      node.replaceChildren(h(doc, 'span', { class: 'sr', text: t('chat.you') }), outgoingBubble(item, entry), entry.actions);
    }
    item.images.forEach((image, at) => { if (image.src && entry.imgs[at]?.getAttribute('src') !== image.src) swapImage(entry.imgs[at], image.src); });
    entry.blobs = item.images.map(image => image.blob).filter(Boolean);
    const sig = JSON.stringify([state, item.paused, item.at, item.index, item.turn, item.forkSequence, item.id, item.reason, item.canRetry, item.httpStatus]);
    if (sig === entry.stateSig) return;
    entry.stateSig = sig;
    entry.actions.dataset.state = state;
    entry.actions.replaceChildren(...outgoingActions(item, state));
  }
  /** Содержимое ряда под пузырём по состоянию сообщения: очередь → в пути → отправлено. Высота ряда одна и та же. */
  function outgoingActions(item, state) {
    const copy = iconButton(doc, 'i-copy', t('msg.copy'), () => handlers.onCopy(item.text));
    // место меню «⋯» (действия сообщения) занято с первого кадра: ряд не растёт, когда сообщение отправлено
    const moreSlot = () => handlers.onForkThread ? h(doc, 'span', { class: 'msg-slot', 'aria-hidden': 'true' }) : null;
    if (state === 'queued') {
      const chip = h(doc, 'span', { class: 'msg-state', text: item.paused ? t('msg.queue_paused') : t('msg.queued') });
      if (item.paused) chip.title = t('msg.queue_paused_hint');
      const back = iconButton(doc, 'i-x', t('msg.unqueue'), () => {
        const back = handlers.onUnqueueAt(currentTrace, item.index);
        if (back) putInField(back.text, back.images ?? []);
      });
      const now2 = h(doc, 'button', { type: 'button', class: 'msg-now', text: t('msg.send_now') });
      now2.addEventListener('click', () => handlers.onSendNow(currentTrace, item.index));
      return [chip, copy, back, now2, moreSlot()].filter(Boolean);
    }
    if (state === 'checking') {
      // проверка доставки после перезагрузки: живое слово статуса, как у прежней карточки
      return [h(doc, 'span', { class: 'msg-state msg-progress', role: 'status', 'data-delivery-loading': '', 'aria-label': t('delivery.checking'),
        text: deliveryLoadingWord(doc.defaultView?.navigator?.language) }), copy, moreSlot()].filter(Boolean);
    }
    if (state === 'failed') {
      // сбой: то же место, что ряд отправки; подпись, повтор и подробности в ряду, тело подробностей — вне потока
      const canRetry = deliveryRetryable(item, item.canRetry);
      const retry = h(doc, 'button', { type: 'button', class: 'msg-now', text: t('delivery.retry'), disabled: !canRetry, title: canRetry ? t('delivery.retry_hint') : deliveryFacts(item, false).explanation });
      retry.addEventListener('click', () => {
        if (!canRetry || retry.disabled) return;
        retry.disabled = true;
        handlers.onRetry(currentTrace, item.id);
        retry.disabled = !canRetry; // повтор не принят: кнопка снова доступна
      });
      return [h(doc, 'span', { class: 'msg-state msg-failed', role: 'status', text: deliveryShortState(item) }), retry, failureDetails(item)];
    }
    if (state !== 'sent') {
      // статус хода отправки — в ряду, без отдельной строки под пузырём; подпись состояния, без смены слова и анимации
      return [h(doc, 'span', { class: 'msg-state msg-progress', role: 'status', text: OUTGOING_LABEL[state] ?? OUTGOING_LABEL.sending }), copy, moreSlot()].filter(Boolean);
    }
    const more = forkMessageMenu(item);
    return [h(doc, 'span', { class: 'msg-check', title: t('msg.delivered'), 'aria-label': t('msg.delivered') }, icon(doc, 'i-check2')),
      h(doc, 'span', { class: 'msg-time', 'data-at': item.at || undefined, text: timeText(item.at) }),
      copy, iconButton(doc, 'i-undo', t('msg.restore'), () => putInField(item.text)), more ?? moreSlot()].filter(Boolean);
  }
  /** Подробности сбоя доставки: раскрываются из ряда вверх, вне потока ленты — геометрия сообщения не меняется. */
  function failureDetails(item) {
    const canRetry = deliveryRetryable(item, item.canRetry);
    const { labels, timestamp, reason, partial, outgoing, explanation, detail } = deliveryFacts(item, canRetry);
    const label = t('msg.failure_details');
    const restore = h(doc, 'button', { type: 'button', text: t('delivery.restore_request') });
    restore.addEventListener('click', () => putInField(item.text));
    const resume = h(doc, 'button', { type: 'button', text: t('delivery.resume') });
    resume.addEventListener('click', () => putInField(t('delivery.resume_draft')));
    const copy = h(doc, 'button', { type: 'button', text: t('delivery.copy') });
    copy.addEventListener('click', () => handlers.onCopy(detail));
    const forget = h(doc, 'button', { type: 'button', text: t('delivery.forget'), title: t('delivery.forget_hint') });
    forget.addEventListener('click', () => handlers.onForgetDelivery(item.id));
    const details = h(doc, 'details', { class: 'message-more failure-more' },
      h(doc, 'summary', { class: 'icon-btn small', 'aria-label': label, title: label }, icon(doc, 'i-more')),
      h(doc, 'div', { class: 'failure-popover' },
        timestamp ? h(doc, 'time', { datetime: new Date(item.at).toISOString(), text: timestamp }) : null,
        !partial || reason ? h(doc, 'p', { class: 'delivery-reason', text: reason || labels[item.state] || labels.unknown }) : false,
        h(doc, 'p', { class: 'delivery-guidance', text: explanation }),
        item.images.length ? h(doc, 'p', { text: t('delivery.images') }) : false,
        outgoing ? h(doc, 'p', { class: 'delivery-request', text: t('delivery.request_preview', { text: outgoing.length > 160 ? outgoing.slice(0, 160) + '…' : outgoing }) }) : null,
        h(doc, 'div', { class: 'delivery-actions' }, ...(item.state === 'error' ? [] : [...(partial ? [resume] : []), ...(outgoing ? [restore] : [])]), forget,
          copy, h(doc, 'details', {}, h(doc, 'summary', { text: t('delivery.details') }), h(doc, 'pre', { text: detail })))));
    // панели — не больше места над рядом: длинная ошибка прокручивается внутри, а не уходит за верх ленты
    details.addEventListener('toggle', () => {
      if (!details.open) return;
      const above = details.getBoundingClientRect().top - log.getBoundingClientRect().top - 14;
      details.querySelector('.failure-popover').style.maxHeight = `${Math.max(96, Math.floor(above))}px`;
    });
    details.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && details.open) { details.open = false; details.querySelector('summary').focus(); }
    });
    return details;
  }
  const OUTGOING_LABEL = {
    uploading: t('msg.uploading'), sending: t('msg.sending'), retrying: t('msg.retrying'),
    received: t('msg.received'), accepted: t('msg.accepted'),
  };

  function makeEntry(item) {
    const cls = { diffs: 'item card diffs', work: 'item item-work', 'setup-request': 'item item-user' }[item.type] ?? `item item-${item.type}`;
    return { node: h(doc, 'div', { class: cls, 'data-key': item.key, 'data-turn': item.turn || undefined }), sig: null, item };
  }

  // Напоминание при открытии сессии: в задаче есть не влитые коммиты (один раз за сессию страницы).
  const reminded = new Set();
  function remindUnmerged(session) {
    const task = session.routeState && session.routeState.task;
    const label = mergeLabel(task);
    if (!label || label.kind !== 'unmerged' || reminded.has(session.id)) return;
    reminded.add(session.id);
    if (handlers.onNotice) handlers.onNotice(t('route.remind_unmerged', { number: numberOf(task), commits: commitsText(task.unmergedCommits) }));
  }

  function renderChat(model, ui) {
    const session = ui.selected ? model.sessions[ui.selected] : undefined;
    pick.hidden = Boolean(session);
    chat.hidden = !session;
    titleBlock.hidden = !session;
    if (currentTrace && currentTrace !== session?.id) activeAnswerMic?.();
    if (!session) { browseTicket += 1; currentTrace = null; closeMenu(); return; }
    chat.dataset.draft = String(Boolean(session.draft));
    const awaitingHistory = Boolean(ui.historyPending?.has(session.id));
    chat.dataset.historyPending = String(awaitingHistory);
    const preview = ui.historyPreview?.has(session.id);
    chat.dataset.historyPreview = String(Boolean(preview));
    historyLoading.textContent = preview ? t('loading.history_connect') : t('loading.history');
    historyLoading.hidden = !awaitingHistory;

    const changedTrace = currentTrace !== session.id;
    if (changedTrace) {
      browseTicket += 1;
      if (currentTrace) {
        drafts.set(currentTrace, input.value);
        attachDrafts.set(currentTrace, attach.take());
      }
      currentTrace = session.id;
      urgentInput.checked = false;
      setHot('');
      followTail = true;
      unseen = false;
      historyState = NO_HISTORY;
      carried.clear();
      for (const [key, entry] of nodes) {
        // первое сообщение черновика ещё в пути, когда черновик становится сессией: его узел продолжает жить в новой ленте
        if (entry.outgoing && key.startsWith('delivery:')) carried.set(key, entry); else releaseOutgoing(entry);
      }
      nodes.clear();
      outgoingTurns.clear();
      thread.replaceChildren();
      commandDismissed = '';
      unknownCommand = '';
      input.value = drafts.get(session.id) ?? '';
      attach.restore(attachDrafts.get(session.id));
      fitInput();
      finishRename(false);
      closeMenu();
      remindUnmerged(session);
    }
    title.hidden = Boolean(session.draft && !session.sourceThread && !session.lifecycleOwner);
    titleText.hidden = Boolean(session.draft);
    const origin = session.sourceThread || session.lifecycleOwner;
    continuationLink.hidden = !origin;
    continuationLink.disabled = session.draft || !model.sessions[origin];
    continuationLink.textContent = origin ? (session.originKind === 'fork' ? 'Копия ' : session.sourceThread ? 'Продолжение ' : 'Владелец жизненного цикла · ') + (model.sessions[origin]?.name || origin) : '';
    headMenu.hidden = Boolean(session.draft);
    headCtx = session.draft ? null : { session, pinned: effectivePins(threadList(model).filter((x) => !x.draft), ui.pins).has(session.id), unread: Boolean(ui.unread && ui.unread[session.id] === true) };
    syncHeadMenu();
    if (!renaming) titleText.textContent = session.name;
    const parentThread = session.parent ? model.sessions[session.parent] : undefined;
    crumb.hidden = !parentThread;
    crumbSep.hidden = !parentThread;
    crumb.textContent = parentThread ? parentThread.name : '';
    crumb.dataset.parent = parentThread ? parentThread.id : '';
    crumb.title = parentThread ? t('chat.parent_crumb', { name: parentThread.name }) : '';
    const taskInfo = sidebarTask(session);
    taskNo.hidden = !taskInfo;
    taskNo.textContent = taskInfo ? taskInfo.number : '';
    taskNo.title = taskInfo ? (taskInfo.title ? t('route.task_no_title', { number: taskInfo.number, title: taskInfo.title }) : t('route.task_head_bare', { number: taskInfo.number })) : '';
    // Что показать про семью, модель, режим и усилие: данные показанной семьи (собственная сводка сессии, иначе каталог семьи)
    const shown = shownOf(model, session);
    const busy = isBusy(session.state);
    const handoff = ui.handoffStatus?.get(session.id);
    const handoffText = handoff?.phase === 'error' ? handoff.message
      : handoff?.compacting ? t('handoff.compacting')
      : handoff?.phase === 'preparing' ? t('handoff.preparing', { agent: sourceLabel(handoff.source, pickerModelsFor(handoff.source.family, directModelsFor(handoff.source.family))) }) : '';
    const workspaceState = session.workspaceState || '';
    box.hidden = Boolean(workspaceState);
    worktreeStatus.hidden = !workspaceState;
    if (workspaceState) {
      worktreeLabel.textContent = workspaceState === 'closing' ? t('session.worktree_closing')
        : workspaceState === 'opening' ? t('session.worktree_opening') : t('session.worktree_closed');
      worktreeAction.textContent = t(workspaceState === 'closing' ? 'session.worktree_retry_close'
        : workspaceState === 'opening' ? 'session.worktree_retry_open' : 'session.worktree_open');
    }
    cancelButton.hidden = !busy;
    urgentLabel.hidden = !busy || awaitingHistory || Boolean(session.draft)
      || ['preparing', 'selected', 'deferred', 'applying'].includes(handoff?.phase);
    if (urgentLabel.hidden) urgentInput.checked = false;
    syncSend();
    options = shown.options;
    currentAgent = shown.agent;
    currentThread = session;
    renderWorkspaceDiff();
    const executionRoute = session.route || INTERACTIVE_STATE.route;
    currentRoute = executionRoute === 'planning' ? 'planning' : 'interactive';
    taskRouteLabel.hidden = !session.routeState?.task || executionRoute === 'planning' || showStrip(session.routeState);
    taskRouteLabel.textContent = t('route.task_path', { name: taskRouteName(executionRoute) });
    renderTaskDraft(session, busy);
    // проект и Worktree: у черновика — выбор; у открытой сессии без дерева — переключатель на следующую задачу
    const task = session.routeState && session.routeState.task;
    const hasTree = Boolean((task && task.worktree) || (session.routeState && session.routeState.where && session.routeState.where.kind === 'wip'));
    const resultRepo = session.routeState ? session.routeState.resultRepo : '';
    const resultLabel = session.routeState ? session.routeState.resultLabel : '';
    resultRepoButton.disabled = Boolean(task) || hasTree || busy || Boolean(session.routeState && session.routeState.where && session.routeState.where.kind === 'preparing');
    resultRepoButton.hidden = Boolean(session.draft) || currentRoute === 'planning' || !session.projectId
      || (resultRepoButton.disabled && !resultRepo);
    fillResultRepos(resultRepo || '', resultLabel);
    const treeOn = session.draft ? session.worktree !== false : (session.routeState ? session.routeState.useTree !== false : true);
    worktreeButton.hidden = currentRoute === 'planning' || !session.projectId;
    worktreeButton.dataset.draft = String(Boolean(session.draft));
    worktreeButton.setAttribute('aria-pressed', String(treeOn || hasTree));
    // задача 192.6: папка проекта не git-репозиторий — дерево сделать нельзя, переключатель выключен и недоступен
    const draftFolder0 = draftFolderInfo(session);
    const noRepo = !session.projectId || !session.folder || (Boolean(draftFolder0) && draftFolder0.repo === false);
    worktreeButton.setAttribute('aria-pressed', String((treeOn && !noRepo) || hasTree));
    const preparingTree = Boolean(session.routeState && session.routeState.where && session.routeState.where.kind === 'preparing');
    worktreeButton.disabled = hasTree || preparingTree || Boolean(task && task.id !== 'draft') || busy || noRepo;
    const sourceBranch = session.draft ? session.sourceBranch : (session.routeState && session.routeState.sourceBranch);
    const noProject = !session.projectId;
    const location = session.routeState?.where;
    const folder = session.workspaceCwd || task?.worktree || location?.worktree || session.folder;
    const branch = (task?.branch || location?.branch || session.branch || sourceBranch || '').replace(/^refs\/(heads|remotes)\//, '');
    const workspaceText = noProject ? t('where.projectless_workspace') : hasTree ? 'Отдельная копия' : treeOn && !noRepo ? 'Отдельная копия при запуске' : 'Папка проекта';
    worktreeButton.textContent = workspaceText;
    const workspaceHint = noRepo ? t('route.worktree_not_repo') : hasTree || preparingTree
      ? t('route.worktree_locked') : session.draft && !treeOn ? t('where.draft_off') : whereText(session);
    worktreeButton.title = [folder, branch, workspaceHint].filter(Boolean).join(' · ') || workspaceText;
    if (resultRepo) resultRepoButton.title = `Учёт: ${session.folder || session.project} → результат: ${resultLabel || resultRepo}`;
    worktreeButton.setAttribute('aria-label', workspaceText);
    worktreeButton.setAttribute('aria-haspopup', 'dialog');
    const daemons = availableDaemons();
    const project = ui.projects?.find((p) => p.id === session.projectId);
    daemonProject = project;
    projectButton.hidden = !session.draft;
    if (session.draft) {
      const label = project ? project.name : t('chat.project_none');
      projectChipName.textContent = label;
      projectButton.title = label;
      projectButton.setAttribute('aria-label', `${t('chat.draft_project')}: ${label}`);
      projectButton.replaceChildren(icon(doc, project ? 'i-folder' : 'i-folder-minus'), projectChipName, icon(doc, 'i-chevron-down'));
    }
    selectedDaemon = environmentDaemon(project, daemons, session.daemonId);
    const daemon = daemons.find((entry) => entry.id === selectedDaemon);
    if (selectedDaemon && selectedDaemon !== 'local') {
      worktreeButton.disabled = true;
      worktreeButton.setAttribute('aria-pressed', 'false');
      if (!session.draft && session.workspaceCwd) {
        daemonBranch.hidden = true;
        remoteGitKey = '';
        remoteGit = null;
        worktreeButton.textContent = project?.daemonSources?.[selectedDaemon] === session.workspaceCwd
          ? 'Папка проекта' : 'Рабочее дерево';
        worktreeButton.title = session.workspaceCwd;
      } else {
        renderRemoteGit(project, selectedDaemon);
      }
    } else {
      daemonBranch.hidden = true;
      renderRemoteGit(project, selectedDaemon);
    }
    const missing = selectedDaemon && !daemon;
    daemonButton.hidden = !session.draft || !selectedDaemon;
    // Демон — в чипе среды; папка или рабочее дерево — в соседнем чипе, без повтора.
    const displayName = daemonDisplayName(daemon ?? { id: selectedDaemon, update_mode: selectedDaemon === 'local' ? 'hub-binary' : '' });
    daemonName.textContent = displayName;
    const unbound = selectedDaemon && !hasDaemonSource(project, selectedDaemon);
    daemonButton.dataset.status = daemon?.status || 'offline';
    daemonButton.title = unbound ? missingDaemonSource : missing ? t('daemon.unavailable', { id: displayName }) : daemonStatus(daemon?.status);
    daemonButton.setAttribute('aria-label', `${t('chat.draft_daemon')} · ${displayName} · ${daemonButton.title}`);
    const refusedDaemon = daemon?.status === 'refused';
    daemonWarning.hidden = daemonButton.hidden || (!unbound && !missing && !refusedDaemon && daemon?.status !== 'offline');
    daemonWarning.textContent = unbound || missing ? daemonButton.title
      : refusedDaemon ? daemon.reason || daemonStatus(daemon.status) : t('daemon.offline_warning');
    const existing = session.draft ? session.environmentPath : '';
    renderReuseGit(project, selectedDaemon, existing);
    if (existing) updateReuseGit(existing);
    // Задача 265: текущий агент виден при любом числе доступных. Выбора нет (0/1 агент) — чип приглушён,
    // а подсказка называет фактическую причину, а не прячет чип.
    // session_source confirms the current pin. agent_selected may describe an earlier turn.
    pickerSource = handoff?.nextSource || handoff?.source || session.source;
    const directSource = pickerSource && !pickerSource.pool ? pickerSource : undefined;
    const selectedModel = directSource?.model || session.selectedModel || options.modelId || shown.model;
    // задача 292: пустой effort источника (session_source из job.source) — не выбор, берём прежнее усилие сессии
    const selectedEffort = directSource?.effort ? directSource.effort : session.selectedEffort || options.effort;
    const selectedFamily = directSource?.family || shown.agent;
    activeEffortModel = pickerSource?.pool || (!directSource && session.selectedPool) ? undefined
      : pickerModelsFor(selectedFamily, directModelsFor(selectedFamily))
        .find((m) => m.id === selectedModel || m.aliases?.includes(selectedModel));
    const legacyEffort = activeEffortModel?.aliases?.includes(selectedModel)
      ? codexModelVariant(selectedModel)?.[2] : '';
    activeEffort = legacyEffort || selectedEffort;
    const hasEfforts = Boolean(activeEffortModel?.efforts.length > 1);
    canChooseEffort = hasEfforts;
    const selectedPool = directSource ? '' : session.selectedPool ? `${session.selectedPool} · ${session.selectedLevel}` : session.source && session.source.pool ? `${session.source.pool} · ${session.source.level}` : '';
    const modelName = modelLabel(selectedFamily, activeEffortModel?.name || selectedModel);
    const probe = ui.modelProbes?.get(session.id);
    modelProbe.hidden = !probe || probe.key !== JSON.stringify([selectedFamily, selectedModel]) || probe.status === 'ready';
    modelProbe.dataset.phase = probe?.status === 'checking' ? 'preparing' : 'error';
    modelProbe.textContent = modelProbe.hidden ? '' : probe.status === 'checking' ? 'Проверяем модель…' : 'Модель не ответила на проверку';
    const daemonAgentLabel = daemon?.transport === 'direct' ? daemon.agents?.find(agent => agent.id === session.agent)?.label : '';
    const pickerLabel = [modelName || daemonAgentLabel || (shown.loading ? t('session.loading') : t('session.model_unknown')), selectedPool].filter(Boolean).join(' / ');
    familyButton.hidden = false;
    familyButton.replaceChildren(h(doc, 'span', { text: pickerLabel || 'Выбрать агента' }));
    const availablePools = Object.values(pools()).some((levels) => Object.values(levels).some((entries) => entries.some((entry) => entry.active !== false)));
    const hasConfiguredFamilies = agents.length > 0;
    const canChoose = Boolean(hasConfiguredFamilies || availablePools);
    familyButton.setAttribute('aria-disabled', 'false');
    familyButton.dataset.noChoices = String(!canChoose);
    familyButton.title = busy && canChoose ? t('handoff.choose_next') : canChoose ? t('menu.agent') : registryPending ? t('status.agents_loading') : t(registryFailed ? 'sessions.agents_unavailable' : (agents.length === 1 ? 'status.agent_one' : 'sessions.agents_none'));
    familyButton.setAttribute('aria-label', `Агент: ${pickerLabel || 'не выбран'}`);
    const hasModels = Boolean(options && options.models.length > 0);
    // Причина отсутствия вариантов — по факту: грузятся; у черновика без записи каталога появятся после запуска; агент не предоставляет.
    const catalogEntry = model.catalog ? model.catalog[shown.agent] : undefined;
    const paramWhy = (unsupported) => (shown.loading ? t('status.options_loading')
      : !catalogEntry && session.draft ? t('status.options_after_start') : unsupported);
    modeButton.hidden = false;
    const approval = approvalView(model, session, agents, pickerSource, ui.approvalOffers);
    const refused = ui.approvalErrors?.has(JSON.stringify([session.id, pickerSource?.family || session.agent]));
    const unsupported = !approval.pool && approval.groups.some(group =>
      group.requested && group.modes.length > 0 && !group.modes.some(mode => mode.id === group.requested));
    modeError.hidden = !refused && !unsupported;
    modeError.textContent = refused ? t('status.approval_refused')
      : unsupported ? t('status.approval_choose_supported') : '';
    const approvalLabel = approval.label;
    modeButton.textContent = session.agent === 'qoder' && session.qoderPlanning
      ? t('chat.qoder_planning', { permissions: approvalLabel }) : approvalLabel;
    modelButton.hidden = true;
    effortButton.hidden = !hasEfforts;
    effortButton.setAttribute('aria-disabled', String(!canChooseEffort));
    const effortLabel = labelFor('effort', activeEffortModel?.efforts || [], activeEffort);
    effortButton.title = !hasEfforts ? paramWhy(t('status.effort_unsupported'))
      : canChooseEffort ? effortLabel.title || t('menu.effort') : familyButton.title;
    effortButton.replaceChildren(h(doc, 'span', { text: effortLabel.name || t('menu.effort') }));
    statusModel.hidden = true;
    statusModel.textContent = shown.model || (shown.loading ? t('session.loading') : t('session.model_unknown'));
    statusModel.title = hasModels ? '' : paramWhy(t('status.model_unsupported'));
    resultRepoButton.parentNode.hidden = resultRepoButton.hidden;
    whereNote.hidden = !worktreeButton.hidden;
    whereNote.textContent = whereNote.hidden ? '' : whereText(session);
    whereNote.title = whereNote.textContent;
    status.dataset.empty = String(worktreeButton.hidden && !whereNote.textContent && resultRepoButton.hidden);
    boxBar.dataset.empty = 'false';
    if (menuKind === 'agent') renderMenu();
    else if (menuKind === 'effort') {
      const sig = effortMenuSignature();
      if (sig !== menuSig) renderMenu();
      else syncEffortMenu?.();
      menuSig = sig;
    }
    else if (menuKind === 'daemon') {
      if (daemonButton.hidden || daemons.length === 0) closeMenu();
      else {
        const sig = daemonMenuSignature();
        if (sig !== menuSig) renderMenu();
        menuSig = sig;
      }
    } else if (menuKind === 'project') {
      // Список проектов не зависит от ответов агента: перерисовка только при смене проектов или выбора.
      if (projectButton.hidden) closeMenu();
      else {
        const sig = projectMenuSignature();
        if (sig !== menuSig) renderMenu();
        menuSig = sig;
      }
    } else if (menuKind === 'result') {
      if (resultRepoButton.disabled || resultRepoButton.hidden) closeMenu();
      else {
        const sig = JSON.stringify([resultRepoShown, resultRepoRecords]);
        if (sig !== menuSig) renderMenu();
        menuSig = sig;
      }
    } else if (menuKind === 'mode') {
      const sig = JSON.stringify([session.approvals, options, model.catalog]);
      if (sig !== menuSig) renderMenu();
      menuSig = sig;
    } else if ((menuKind === 'model' || menuKind === 'more') && !hasModels) closeMenu();
    else if (menuKind) {
      const sig = JSON.stringify(options);
      if (sig !== menuSig) renderMenu();
      menuSig = sig;
    }

    renderRouteBanner(session);
    renderTaskReport(session);
    canopusUi.render(session);

    const checking = ui.loading?.sessions.phase === 'loading';
    const items = timeline(session).filter(item => item.type !== 'running' || handoff?.phase !== 'preparing').map(item => checking && item.type === 'note' && ['error', 'refused'].includes(item.tone)
      ? { ...item, checking } : item);
    const localDelivery = handlers.deliveryItems?.(session.id) || [];
    // сообщения в очереди — там, где они останутся в истории: перед строкой идущей работы, в порядке постановки
    const queuePaused = handlers.queuePaused?.(session.id) === true;
    handlers.queuedItems(session.id).forEach((q, index) => {
      const at = items.findIndex(item => item.type === 'running' || item.type === 'needs');
      items.splice(at < 0 ? items.length : at, 0, { type: 'queued', key: `queued:${q.id}`, text: q.text, images: q.images ?? [], index, paused: queuePaused });
    });
    for (let i = items.length - 1; i >= 0; i--) {
      if (localDelivery.some(r => r.errorId && items[i].key === `err:${r.errorId}`)) items.splice(i, 1);
    }
    const echoed = new Set(); // ходы сообщений истории, узнанные по записи в пути (378)
    // эхом может быть только свежий хвост истории: столько последних сообщений, сколько записей в пути
    const fresh = session.messages.filter(m => m.role === 'user').slice(-localDelivery.filter(inFlight).length);
    for (const saved of localDelivery) {
      if (saved.state === 'error' && model.seen[saved.id]) continue;
      // хаб называет ход иначе, чем страница, и присылает сообщение истории раньше квитанции с этим ходом:
      // пока запись в пути, такое же текстом сообщение — его эхо; узел переезжает к нему, дубля и замены нет
      if (inFlight(saved)) {
        const echo = fresh.find(m => !echoed.has(m.turn) && m.text === saved.text
          && m.turn !== saved.turn && m.turn !== saved.clientTurn);
        if (echo) { echoed.add(echo.turn); outgoingTurns.set(echo.turn, `delivery:${saved.id}`); }
      }
      if (saved.state === 'error' && saved.turn && session.messages.some(m => m.role === 'agent' && m.turn === saved.turn && m.status === 'done' && m.doneAt >= saved.at)) continue;
      if (saved.state !== 'error' && (session.messages.some(m => m.role === 'user' && m.turn === (saved.turn || saved.clientTurn)) || [...echoed].some(turn => outgoingTurns.get(turn) === `delivery:${saved.id}`))) continue;
      const user = saved.state === 'error' && saved.turn ? session.messages.find(m => m.role === 'user' && m.turn === saved.turn) : null;
      const card = { ...saved, checking: checking && saved.restored, ...(user ? { state: 'agent_error', text: user.text, hasUserMessage: true, partialAnswer: session.messages.some(m => m.role === 'agent' && m.turn === saved.turn && m.text.trim().length > 0) } : {}), retryAllowed: !session.draft && !isBusy(session.state), type: 'delivery', key: `delivery:${saved.id}` };
      const userIndex = user ? items.findIndex(item => item.type === 'user' && item.turn === saved.turn) : -1;
      // сообщение в пути стоит после всей истории и перед оставшейся очередью: там, где оно останется после
      // подтверждения сервером, в порядке отправки (378)
      const next = inFlight(card) ? items.findIndex(item => ['queued', 'running', 'needs'].includes(item.type)) : -2;
      if (userIndex >= 0) items.splice(userIndex + 1, 0, card);
      else if (saved.restored && saved.state === 'error') items.unshift(card);
      else if (next >= -1) items.splice(next < 0 ? items.length : next, 0, card);
      else {
        const next = items.findIndex(item => (item.type === 'user' && item.at > saved.at)
          || item.type === 'running' || item.type === 'needs');
        items.splice(next < 0 ? items.length : next, 0, card);
      }
    }
    if (session.firstRequest && !session.messages.some(m => m.role === 'user' && m.text === session.firstRequest.text && m.images?.length === session.firstRequest.attachments) && !localDelivery.some(saved => saved.text === session.firstRequest.text)) {
      items.unshift({ ...session.firstRequest, type: 'setup-request', key: 'setup-request' });
    }
    if (session.setup) {
      const first = items.findIndex(item => ['user', 'setup-request', 'delivery'].includes(item.type));
      items.splice(first < 0 ? 0 : first + 1, 0, { ...session.setup, type: 'setup', key: 'session-setup' });
    }
    if (handoffText) items.push({ type: 'handoff', key: 'handoff', phase: handoff.phase, text: handoffText });
    // Задача 378: одно сообщение проходит ключи «элемент очереди» → «карточка доставки» → «сообщение истории».
    // Связи — id элемента очереди в записи доставки и ход, названный сервером; узел переезжает за своим ключом.
    const live = new Set(items.map(item => item.key));
    const userKeys = new Map(items.filter(item => item.type === 'user' && item.turn).map(item => [item.turn, item.key]));
    const links = new Map();
    for (const saved of localDelivery) {
      const card = `delivery:${saved.id}`;
      if (saved.origin && !live.has(`queued:${saved.origin}`)) links.set(card, `queued:${saved.origin}`);
      const userKey = userKeys.get(saved.turn || saved.clientTurn);
      if (userKey && !live.has(card)) links.set(userKey, card);
      // запись доставки стирается по сверке с историей до отрисовки: узел ждёт свой ход и без неё
      if (inFlight(saved) && (saved.turn || saved.clientTurn)) outgoingTurns.set(saved.turn || saved.clientTurn, card);
    }
    // Новый поток без сообщений: лента пуста, редактор прижат к низу, выбор проекта — чипом в его ряду (задача 361).
    const choosingProject = Boolean(session.draft && items.length === 0);
    jumpWrap.hidden = choosingProject;
    if (choosingProject) thread.replaceChildren();
    syncDraftFolder(session);
    if (!session.draft && items.length === 0) {
      if (!emptyChat.parentNode) thread.replaceChildren(emptyChat);
    } else if (emptyChat.parentNode) emptyChat.remove();
    if (changedTrace && session.draft) input.focus({ preventScroll: true });
    let changed = false;
    const alive = new Set();
    items.forEach((item, i) => {
      let entry = nodes.get(item.key);
      if (!entry && (item.type === 'user' || item.type === 'queued' || withBubble(item))) {
        const turned = item.type === 'user' ? handlers.deliveryTurned?.(session.id, item.turn) : '';
        const prior = links.get(item.key) ?? (item.type === 'user' ? outgoingTurns.get(item.turn) : undefined) ?? (turned ? `delivery:${turned}` : undefined);
        if (prior && nodes.get(prior)?.outgoing) { entry = nodes.get(prior); nodes.delete(prior); nodes.set(item.key, entry); }
      }
      if (!entry && carried.size && (item.type === 'user' || item.type === 'setup-request')) {
        // первый ответ хаба на сообщение черновика: то же текстом и вложениями сообщение (или его заготовка) новой ленты
        const [key, kept] = carried.entries().next().value;
        if (kept.item?.type === 'delivery' && kept.item.text === item.text && kept.item.images.length === item.images.length) {
          carried.delete(key); entry = kept; nodes.set(item.key, entry);
        }
      }
      if (!entry) { entry = makeEntry(item); nodes.set(item.key, entry); }
      alive.add(item.key);
      entry.item = item;
      const sig = JSON.stringify(item);
      if (sig !== entry.sig) { entry.sig = sig; fillItem(entry, item); changed = true; }
      if (thread.children[i] !== entry.node) thread.insertBefore(entry.node, thread.children[i] ?? null);
    });
    for (const [key, entry] of nodes) if (!alive.has(key)) { releaseOutgoing(entry); entry.node.remove(); nodes.delete(key); }
    for (const [turn, key] of outgoingTurns) if (!nodes.has(key)) outgoingTurns.delete(turn);
    for (const [key, entry] of carried) if (!nodes.has(key)) { releaseOutgoing(entry); carried.delete(key); }
    if (!followTail && changed) unseen = true;
    if (usageTarget?.trace === session.id && !awaitingHistory) {
      const match = [...nodes.values()].find(entry => entry.item.type === 'user' && entry.item.turn === usageTarget.turn);
      usageTarget = undefined;
      if (match) {
        thread.querySelector('[data-usage-target]')?.removeAttribute('data-usage-target');
        match.node.setAttribute('data-usage-target', '');
        match.node.setAttribute('tabindex', '-1');
        match.node.focus({ preventScroll: true });
        match.node.scrollIntoView?.({ block: 'center' });
        followTail = false;
      } else {
        handlers.onNotice?.('Ход недоступен в истории потока.');
      }
    }
  }

  // ---------------------------------------------------------------- правая колонка

  function card(titleText, ...children) {
    return h(doc, 'section', { class: 'card' }, h(doc, 'h3', { class: 'card-title', text: titleText }), ...children);
  }

  function fileRow(path, iconId) {
    const fp = fileParts(path);
    return h(doc, 'li', { class: 'file-row', title: path },
      icon(doc, iconId),
      h(doc, 'span', { class: 'file-name', text: fp.name }),
      h(doc, 'span', { class: 'file-dir', text: fp.dir }));
  }

  function foldButton(key, total, fold) {
    if (total <= fold) return false;
    const showAll = open.has(key);
    const button = h(doc, 'button', { type: 'button', class: 'link-btn', text: showAll ? t('rail.show_less') : t('rail.show_more', { n: total - fold }) });
    button.addEventListener('click', () => {
      if (showAll) open.delete(key); else open.add(key);
      railSig = '';
      renderRail(current.session);
    });
    return button;
  }

  function environmentProject(s) {
    const assigned = projectById(s.projectId)?.name || s.project || s.projectId;
    if (assigned || !s.folder) return assigned;
    const matches = projectsList?.filter(project => project.folders?.some(folder => samePath(folder.path, s.folder)));
    return matches?.length === 1 ? matches[0].name : '';
  }

  function threadInfo(s, project) {
    const worktree = s.routeState?.task?.worktree || s.routeState?.where?.worktree;
    const daemonId = s.daemonId || (s.draft ? environmentDaemon(projectById(s.projectId), availableDaemons()) : 'local');
    const daemon = availableDaemons().find(entry => entry.id === daemonId);
    const daemonName = daemonId && daemonDisplayName(daemon ?? { id: daemonId, update_mode: daemonId === 'local' ? 'hub-binary' : '' });
    const checkout = daemonId === 'local' ? s.folder : projectById(s.projectId)?.daemonSources?.[daemonId];
    const folder = s.workspaceCwd || worktree || checkout || (s.draft ? s.folder : '');
    const inTree = Boolean(s.workspaceBase || worktree);
    const environment = inTree ? t('rail.tree') : project && folder && checkout && samePath(folder, checkout)
      ? t('rail.checkout') : '';
    const task = s.routeState?.task;
    const where = s.routeState?.where;
    const branch = task?.branch || (where?.kind === 'wip' ? 'HEAD' : where?.branch || s.branch);
    const unmerged = task?.unmergedCommits ?? where?.unmergedCommits;
    return [
      ['i-folder', 'rail.project', project],
      ['i-folder', 'rail.env', environment],
      ['i-monitor', 'rail.daemon', daemonName],
      ['i-folder-arrow', 'rail.directory', folder],
      ['i-branch', 'rail.branch', branch?.replace(/^refs\/(heads|remotes)\//, '')],
      ['i-git-status', 'rail.git_status', unmerged > 0 ? t('rail.git_unmerged', { commits: commitsText(unmerged) }) : ''],
    ];
  }

  function envCard(s, info, parent, candidates) {
    const row = (iconId, labelKey, value) => h(doc, 'div', { class: 'thread-info-row' },
      h(doc, 'dt', {}, icon(doc, iconId), h(doc, 'span', { text: t(labelKey) })),
      h(doc, 'dd', { title: typeof value === 'string' ? value : undefined }, value || '—'));
    const parentName = parent?.name || s.parent || t('rail.parent_none');
    let parentValue = parentName;
    if (candidates) {
      const editable = h(doc, 'select', { 'aria-label': t('rail.parent'), title: parentName },
        h(doc, 'option', { value: '', text: t('rail.parent_none') }),
        s.parent && !candidates.some(entry => entry.id === s.parent)
          ? h(doc, 'option', { value: s.parent, text: parentName }) : false,
        ...candidates.map(entry => h(doc, 'option', { value: entry.id, text: entry.name })));
      editable.value = s.parent || '';
      editable.addEventListener('change', () => {
        const picked = editable.value;
        editable.value = s.parent || '';
        reparent(s.id, picked);
      });
      parentValue = h(doc, 'span', { class: 'thread-info-select' }, editable, icon(doc, 'i-chevron-down'));
    }
    if (parent) {
      const jump = h(doc, 'button', { type: 'button', class: 'link-btn', title: parentName,
        'aria-label': t('chat.parent_crumb', { name: parentName }) }, icon(doc, 'i-chevron-right'));
      jump.addEventListener('click', () => handlers.onSelect(parent.id));
      parentValue = h(doc, 'div', { class: 'thread-info-parent' },
        typeof parentValue === 'string' ? h(doc, 'span', { text: parentValue }) : parentValue, jump);
    }
    return h(doc, 'section', { class: 'card thread-info' }, h(doc, 'dl', {},
      row('i-user', 'rail.parent', parentValue), ...info.map(args => row(...args))), status);
  }

  function childThreadsCard(s, children) {
    const fold = 5;
    const key = 'more:children:' + s.id;
    const rows = (open.has(key) ? children : children.slice(0, fold)).map(([id, name, state, updatedAt]) => {
      const status = t(STATE_KEYS[state]);
      const glyph = ['error', 'refused', 'cancelled'].includes(state) ? 'i-circle-x'
        : isBusy(state) ? 'i-clock' : 'i-dot';
      const button = h(doc, 'button', { type: 'button', class: 'thread-info-child', title: name },
        h(doc, 'span', { class: 'thread-info-child-status', 'data-state': state, role: 'img', 'aria-label': status, title: status }, icon(doc, glyph)),
        h(doc, 'span', { class: 'thread-info-child-name', text: name }),
        h(doc, 'time', { class: 'muted', datetime: new Date(updatedAt).toISOString(), 'data-ago': updatedAt, title: formatTime(updatedAt), text: agoText(updatedAt) }));
      button.addEventListener('click', () => handlers.onSelect(id));
      return h(doc, 'li', {}, button);
    });
    const toggle = foldButton(key, children.length, fold);
    if (toggle) {
      toggle.textContent = open.has(key) ? t('rail.show_less') : t('rail.children_more', { n: children.length - fold });
      toggle.setAttribute('aria-expanded', String(open.has(key)));
    }
    return card(t('rail.children', { n: children.length }),
      h(doc, 'ul', { class: 'thread-info-children' }, ...rows), toggle);
  }

  function meterNode(pct) {
    const meter = h(doc, 'span', { class: 'meter', 'data-level': usageLevel(pct), 'aria-hidden': 'true' }, h(doc, 'span', { class: 'meter-fill' }));
    meter.style.setProperty('--fill', `${pct}%`);
    return meter;
  }

  function contextCard(s) {
    const closed = open.has('ctx-closed');
    const pct = usagePercent(s.usage);
    const head = h(doc, 'button', { type: 'button', class: 'card-head', 'aria-expanded': String(!closed) },
      icon(doc, 'i-chevron-down', 'chev'),
      h(doc, 'span', { class: 'card-title', text: t('rail.context') }),
      h(doc, 'span', { class: 'grow' }),
      s.usage ? h(doc, 'span', { class: 'pct', 'data-level': usageLevel(pct), text: `${pct} %` }) : false,
      s.usage ? meterNode(pct) : false);
    const lines = [];
    if (s.usage) {
      lines.push(h(doc, 'p', { text: t('rail.ctx_detail', { used: tokensText(s.usage.used), size: tokensText(s.usage.size) }) }));
      if (s.usage.cost) {
        const cost = `${s.usage.cost.amount.toFixed(2)} ${s.usage.cost.currency}`.trim();
        lines.push(h(doc, 'p', { text: t('rail.ctx_cost', { cost }) }));
      }
    } else {
      lines.push(h(doc, 'p', { class: 'muted', text: t('rail.ctx_unknown') }));
    }
    const body = h(doc, 'div', { class: 'card-body', hidden: closed }, ...lines);
    head.addEventListener('click', () => {
      toggleOpen('ctx-closed', head, null);
      const nowClosed = open.has('ctx-closed');
      head.setAttribute('aria-expanded', String(!nowClosed));
      body.hidden = nowClosed;
    });
    return h(doc, 'section', { class: 'card card-context' }, head, body);
  }

  function outputsCard(s) {
    const key = 'more:outputs';
    const rows = open.has(key) ? s.outputs : s.outputs.slice(0, FOLD_OUTPUTS);
    return card(t('rail.outputs'),
      s.outputs.length === 0
        ? h(doc, 'p', { class: 'muted', text: t('rail.outputs_empty') })
        : h(doc, 'ul', { class: 'file-list' }, ...rows.map((o) => fileRow(o.path, FILE_ICON[o.kind]))),
      foldButton(key, s.outputs.length, FOLD_OUTPUTS));
  }

  function tasksCard(s) {
    const key = 'more:tasks';
    const sum = taskSummary(s.tasks);
    const ordered = [...s.tasks].sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1));
    const rows = open.has(key) ? ordered : ordered.slice(0, FOLD_TASKS);
    const list = h(doc, 'ul', { class: 'task-list' }, ...rows.map((x) => h(doc, 'li', { class: 'task-row', 'data-state': x.status, title: x.title },
      icon(doc, TASK_ICON[x.status]),
      h(doc, 'span', { class: 'task-title', text: x.title }),
      x.finishedAt === null
        ? h(doc, 'span', { class: 'task-time', 'data-since': x.started, text: durationText(now() - x.started) })
        : h(doc, 'span', { class: 'task-time', text: durationText(x.finishedAt - x.started) }))));
    return card(t('rail.tasks'),
      s.tasks.length === 0 ? h(doc, 'p', { class: 'muted', text: t('rail.tasks_empty') }) : list,
      foldButton(key, s.tasks.length, FOLD_TASKS),
      sum.finished > 0 ? h(doc, 'p', { class: 'finished', text: t('rail.tasks_finished', { n: sum.finished }) }) : false);
  }

  // Задача режима (задача 192p): заголовок с номером и веткой, подзадачи с прогрессом done/total; клик раскрывает чекбоксы (только чтение),
  // меню «⋯» отдаёт серверу сигналы по подзадаче.
  let subMenu = null; // ключ подзадачи с открытым меню «⋯»
  const subKey = (task, sub) => `sub:${task.id}:${sub.n}`;
  function subtaskMenu(sessionId, sub) {
    const acts = subtaskActions(sub);
    const row = (text, run) => {
      const b = h(doc, 'button', { type: 'button', class: 'menu-item', role: 'menuitem' }, h(doc, 'span', { class: 'menu-label', text }));
      b.addEventListener('click', () => { subMenu = null; run(); railSig = ''; renderRail(current.session); });
      return b;
    };
    return h(doc, 'div', { class: 'rsub-menu', role: 'menu' },
      acts.same ? row(t('route.sub_act_same'), () => handlers.onRouteSubtaskSame(sessionId)) : false,
      acts.fresh ? row(t('route.sub_act_new'), () => handlers.onRouteSubtaskNew(sessionId)) : false,
      acts.worktree ? row(t('route.sub_act_worktree'), () => handlers.onRouteSubtaskWorktree(sessionId, sub.n)) : false,
      acts.done ? row(t('route.sub_act_done'), () => handlers.onRouteSubtaskDone(sessionId, sub.n)) : false);
  }
  function subtaskRow(s, task, sub) {
    const key = subKey(task, sub);
    const isOpen = open.has(key);
    const pct = subtaskPercent(sub);
    const meter = h(doc, 'span', { class: 'meter route-meter', 'data-level': sub.state === 'done' ? 'done' : 'part', 'aria-hidden': 'true' }, h(doc, 'span', { class: 'meter-fill' }));
    meter.style.setProperty('--fill', `${pct}%`);
    const toggle = h(doc, 'button', { type: 'button', class: 'rsub-head', 'aria-expanded': String(isOpen), title: t(SUBTASK_STATE_KEY[sub.state]) },
      icon(doc, 'i-chevron-right', 'chev'),
      h(doc, 'span', { class: 'rsub-title', text: t('route.sub_title', { n: sub.n, title: sub.title }) }),
      sub.merged ? h(doc, 'span', { class: 'rsub-merged', text: t('route.sub_merged') }) : false,
      sub.merging ? h(doc, 'span', { class: 'rsub-merging', text: t('route.sub_merging') }) : false,
      h(doc, 'span', { class: 'rsub-count', text: subWaitsText(sub) || subtaskProgressText(sub) }));
    const items = sub.items.length === 0
      ? [h(doc, 'li', { class: 'rsub-item muted', text: t('route.sub_items_empty') })]
      : sub.items.map((x) => h(doc, 'li', { class: 'rsub-item', 'data-done': String(x.done) },
        h(doc, 'span', { class: 'rsub-box', 'aria-hidden': 'true' }, x.done ? icon(doc, 'i-check') : false),
        h(doc, 'span', { text: x.text })));
    const body = h(doc, 'ul', { class: 'rsub-items', hidden: !isOpen }, ...items);
    toggle.addEventListener('click', () => {
      const next = !open.has(key);
      if (next) open.add(key); else open.delete(key);
      toggle.setAttribute('aria-expanded', String(next));
      body.hidden = !next;
      railSig = '';
    });
    const more = hasSubtaskActions(sub)
      ? h(doc, 'button', { type: 'button', class: 'rsub-more', text: '⋯', title: t('route.sub_more'), 'aria-label': t('route.sub_more'), 'aria-haspopup': 'menu', 'aria-expanded': String(subMenu === key) })
      : false;
    if (more) {
      more.addEventListener('click', () => { subMenu = subMenu === key ? null : key; railSig = ''; renderRail(current.session); });
    }
    const where = [sub.branch ? t('route.sub_branch', { branch: sub.branch }) : '', sub.worktree ? t('route.sub_tree', { worktree: sub.worktree }) : ''].filter(Boolean).join(' · ');
    return h(doc, 'li', { class: 'rsub', 'data-state': sub.state, 'data-merged': String(sub.merged) },
      h(doc, 'div', { class: 'rsub-row' }, toggle, more),
      where || sub.worktree ? h(doc, 'div', { class: 'rsub-where' }, sub.worktree ? h(doc, 'span', { class: 'rsub-own', text: t('route.sub_own_tree') }) : false, where) : false,
      sub.needsOwner ? h(doc, 'div', { class: 'rsub-owner', role: 'alert', text: sub.ownerText || t('route.sub_owner') }) : false,
      meter, body,
      more && subMenu === key ? subtaskMenu(s.id, sub) : false);
  }

  function panelTestsButton(s) {
    const b = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('route.tests_run') });
    b.addEventListener('click', () => handlers.onRouteTestsRun(s.id));
    return b;
  }

  async function confirmDetachTask(session) {
    const yes = await projectsUi.confirm({
      title: t('route.detach_title'), text: t('route.detach_explain'),
      ok: t('route.new_task'), cancel: t('session.delete_cancel'),
    });
    if (yes) handlers.onRouteNewTask(session.id);
  }

  function answeredQuestions(questions, answers) {
    return h(doc, 'details', { class: 'answered-questions' },
      h(doc, 'summary', { text: t('ask.reply_question_link') }),
      ...questions.map((q, i) => {
        const answer = answers[i] || '';
        const checked = option => answer === option.label || (q.multiSelect && answer.split(', ').includes(option.label));
        return h(doc, 'section', {},
          h(doc, 'p', { class: 'answered-question-title', text: q.question }),
          h(doc, 'ol', {}, ...q.options.map(option => h(doc, 'li', { 'data-selected': String(checked(option)) },
            askOptionText(option.label, option.description),
            checked(option) ? h(doc, 'span', { class: 'answered-selected', 'aria-label': t('ask.selected_option') }, icon(doc, 'i-check')) : false))),
          answer && !q.options.some(checked) ? h(doc, 'p', { text: t('ask.reply_in_feed', { answer }) }) : false);
      }));
  }

  function subtasksCard(s) {
    const task = s.routeState && s.routeState.task;
    if (!task) return false;
    const newTask = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('route.new_task') });
    newTask.addEventListener('click', () => confirmDetachTask(s));
    const session = s;
    const stage = session.routeState.steps.find(step => step.state === 'running');
    const details = currentTaskDetails(session);
    const entries = details?.progress?.trim().split(/\r?\n/).filter(line => line.trim()) || [];
    const lastHeading = entries.findLast(line => /^#{2,6}\s+/.test(line));
    const latest = lastHeading?.replace(/^#{2,6}\s+/, '') || entries.findLast(line => !line.startsWith('#'));
    const progress = stage ? t('route.current_stage', { n: stage.n, total: session.routeState.steps.length, title: stage.title }) : [taskStatusLabel(details?.status || session.routeState.task.state), latest, showStrip(session.routeState) ? routeName(session.route) + ' · ' + t('route.counter', { done: session.routeState.steps.filter(step => step.state === 'done').length, total: session.routeState.steps.length }) : ''].filter(Boolean).join(' · ');
    const label = mergeLabel(task);
    return card(taskHeading(task),
      progress ? h(doc, 'p', { class: 'rsub-task', text: progress }) : false,
      task.number ? taskDetailsButton(s) : false,
      label ? h(doc, 'p', { class: 'rsub-label', 'data-kind': label.kind, text: label.text }) : false,
      task.branch ? h(doc, 'p', { class: 'rsub-task', text: t('route.task_branch', { branch: task.branch }) }) : false,
      task.worktree ? h(doc, 'p', { class: 'rsub-task', text: t('route.task_tree', { worktree: task.worktree }) }) : false,
      task.worktree ? h(doc, 'p', { class: 'rsub-tests', 'data-state': task.tests.branch.state, text: branchTestsText(task.tests.branch, now()) }) : false,
      task.worktree ? h(doc, 'p', { class: 'rsub-tests', 'data-state': task.tests.main.state, text: mainTestsText(task.tests.main, now()) }) : false,
      task.worktree && testsRunnable(task) ? panelTestsButton(s) : false,
      task.worktree && task.testsRunning ? h(doc, 'p', { class: 'rsub-tests muted', text: t('route.tests_running') }) : false,
      task.stale ? h(doc, 'p', { class: 'rsub-label', 'data-kind': 'unmerged', text: t('route.stale_title', { days: task.idleDays }) }) : false,
      newTask);
  }

  // Вкладки правой колонки (задача 192.1): «Сведения» и «Машины» в той же колонке; выбор помнится в localStorage (без него — «Сведения»).
  const RAIL_TAB_KEY = 'canopus-rail-tab';
  let railTab = 'info';
  try { if (win && win.localStorage) { const saved = win.localStorage.getItem(RAIL_TAB_KEY); if (saved === 'machines' || saved === 'request') railTab = saved; } } catch (e) { railTab = 'info'; }
  const machinesPanel = createMachinesPanel(doc, {
    now,
    durationText,
    onCopy: (text) => handlers.onCopy(text),
    onGet: (id) => { if (handlers.onMachineGet) handlers.onMachineGet(id); },
    rerender: () => { railSig = ''; renderRail(current.session); },
  });
  const requestPanel = createRequestPanel(doc, {
    onCopy: (text) => handlers.onCopy(text),
    onGet: (id, turn) => { if (handlers.onRequestGet) handlers.onRequestGet(id, turn); },
    fetchTrace: (id, from, to) => win.fetch(`/api/session-trace/${encodeURIComponent(id)}?from=${from}&to=${to}`, { cache: 'no-store' }).then((r) => r.json()),
    rerender: () => { railSig = ''; renderRail(current.session); },
  });
  function taskDetailsButton(session) {
    const button = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('task.details') });
    button.addEventListener('click', () => openTaskDetails(session));
    return button;
  }

  function openTaskDetails(session) {
    if (!session || !sidebarTask(session)) return;
    railOpen = true;
    refs.app.dataset.rail = 'open';
    railButton.setAttribute('aria-pressed', 'true');
    if (railTab === 'task') handlers.onTaskDetailsGet?.(session.id);
    else pickRailTab('task');
  }

  function currentTaskDetails(session) {
    const details = session.taskDetails;
    return !details?.number || details.number === sidebarTask(session)?.number ? details : undefined;
  }

  function taskStatusLabel(status) {
    if (status === 'done') return t('task.details_done');
    return status === 'running' || status === 'active' ? t('task.details_active') : status;
  }

  function taskDetailsCard(session) {
    const task = session.routeState?.task?.number ? session.routeState.task : sidebarTask(session);
    if (!task?.number) return card(t('task.details'), h(doc, 'p', { text: t('task.details_missing') }));
    const details = currentTaskDetails(session);
    const step = session.routeState?.steps?.find((item) => item.state === 'running');
    const status = details?.status || task.state || session.indexTaskState;
    const stage = details?.stage || (step && t('route.current_stage', { n: step.n, total: session.routeState.steps.length, title: step.title }));
    const progress = details?.progress?.trim().split('\n').slice(-24).join('\n');
    // «Закрыть задачу» (задача 295): слово владельца, сервер ставит состояние done
    const closeButton = taskCloseAvailable({ state: status })
      ? h(doc, 'button', { type: 'button', class: 'link-btn task-close-btn', text: t('task.details_close'), title: t('task.details_close') })
      : false;
    if (closeButton) closeButton.addEventListener('click', () => handlers.onTaskClose(session.id));
    return card(taskHeading(task),
      h(doc, 'p', { class: 'task-status-row' }, `${t('task.details_status')} · ${taskStatusLabel(status)}`,
        closeButton),
      threadTask(session) ? h(doc, 'p', { text: t('route.task_path', { name: taskRouteName(session.route) }) }) : false,
      stage ? h(doc, 'p', { text: `${t('task.details_stage')} · ${stage}` }) : false,
      threadTask(session) ? taskRouteProgress(session, current.ui) : false,
      threadTask(session) && showSubtasks(session.routeState) && task.subtasks.length ? h(doc, 'section', {},
        h(doc, 'h4', { text: t('task.checklist') }),
        h(doc, 'ul', { class: 'rsub-list' }, ...task.subtasks.map(sub => subtaskRow(session, task, sub)))) : false,
      h(doc, 'h4', { text: t('task.details_review') }),
      details?.review ? h(doc, 'details', {},
        h(doc, 'summary', { text: t('task.details_review_report') }), ...proseNodes(details.review)) :
        h(doc, 'p', { text: t(details ? 'task.details_review_missing' : 'task.details_loading') }),
      h(doc, 'h4', { text: t('task.details_deployment') }),
      h(doc, 'p', { text: t(details ? 'task.details_deployment_unknown' : 'task.details_loading') }),
      details?.log ? h(doc, 'details', {},
        h(doc, 'summary', { text: t('task.details_log') }), ...proseNodes(details.log)) : false,
      h(doc, 'h4', { text: t('task.details_statement') }),
      h(doc, 'div', { class: 'task-details-prose' }, ...proseNodes(details?.message || t(details ? 'task.details_missing' : 'task.details_loading'))),
      h(doc, 'h4', { text: t('task.details_progress') }),
      h(doc, 'div', { class: 'task-details-prose' }, ...proseNodes(progress || t(details ? 'task.details_missing' : 'task.details_loading'))));
  }

  const railTabTask = h(doc, 'button', { type: 'button', class: 'rail-tab', role: 'tab', 'data-tab': 'task', text: t('task.tab'), hidden: true });
  const railTabInfo = h(doc, 'button', { type: 'button', class: 'rail-tab', role: 'tab', 'data-tab': 'info', text: t('rail.tab_info') });
  const railTabMachines = h(doc, 'button', { type: 'button', class: 'rail-tab', role: 'tab', 'data-tab': 'machines', text: t('rail.tab_machines') });
  const railTabRequest = h(doc, 'button', { type: 'button', class: 'rail-tab', role: 'tab', 'data-tab': 'request', text: t('rail.tab_request') });
  const railTabs = h(doc, 'div', { class: 'rail-tabs', role: 'tablist', 'aria-label': t('rail.tabs') }, railTabInfo, railTabMachines, railTabRequest, railTabTask);
  function pickRailTab(tab) {
    if (railTab === tab) return;
    if (menuKind === 'mode') closeMenu();
    railTab = tab;
    try { if (win && win.localStorage) win.localStorage.setItem(RAIL_TAB_KEY, tab); } catch (e) { /* выбор вкладки не сохранится */ }
    if (tab === 'machines' && current.session && handlers.onMachineGet) handlers.onMachineGet(current.session.id);
    if (tab === 'request' && current.session && current.session.requests.length === 0 && handlers.onRequestGet) handlers.onRequestGet(current.session.id, 0);
    railSig = '';
    renderRail(current.session);
  }
  railTabTask.addEventListener('click', () => openTaskDetails(current.session));
  railTabInfo.addEventListener('click', () => pickRailTab('info'));
  railTabMachines.addEventListener('click', () => pickRailTab('machines'));
  railTabRequest.addEventListener('click', () => pickRailTab('request'));

  let usageContext;
  let usageResponse;
  let usageNext = 0;
  let usageTarget;
  const usage = createUsageReport(doc, {
    openTurn(trace, turn) {
      usageTarget = { trace, turn };
      if (!win?.matchMedia?.(WIDE_QUERY).matches) {
        railOpen = false;
        refs.app.dataset.rail = 'closed';
      }
      handlers.onSelect(trace);
    },
  });
  refs.app.append(usage.dialog);

  function requestUsage() {
    if (!usageContext || usage.dialog.open || now() < usageNext ||
        current.ui?.pane !== 'chat' || refs.rail.offsetWidth === 0 || !handlers.onUsageReportGet) return;
    if (handlers.onUsageReportGet(usageContext.trace, usageContext.scope)) usageNext = now() + 15000;
  }

  function showUsage(session, task) {
    const scope = railTab === 'task' ? 'task' : 'thread';
    const available = session && !session.draft && (railTab === 'info' || (railTab === 'task' && task));
    const key = available ? JSON.stringify([session.id, scope, scope === 'task' ? task.number : '']) : '';
    if (key !== (usageContext?.key || '')) {
      usageContext = key ? { key, scope, trace: session.id, name: session.name, task: task?.number } : undefined;
      usageResponse = undefined;
      usageNext = 0;
      usage.update(usageContext, undefined);
    }
    return available ? usage.compact : false;
  }

  let railSig = '';
  let requestedTask = '';
  function renderRail(raw) {
    // при смене семьи правая панель называет уже новую (задача 192o)
    const session = raw ? { ...raw, agent: familyOf(raw) } : raw;
    if (!session) {
      showUsage();
      requestedTask = '';
      if (railSig !== 'none') { railSig = 'none'; refs.rail.replaceChildren(h(doc, 'p', { class: 'rail-pick', text: t('rail.pick') })); }
      return;
    }
    const queued = handlers.queuedItems ? handlers.queuedItems(session.id) : [];
    const taskInfo = sidebarTask(session);
    if (railTab === 'task' && !taskInfo) railTab = 'info';
    railTabTask.hidden = !taskInfo;
    const usageCard = showUsage(session, taskInfo);
    const task = session.routeState?.task;
    const needsDetails = task?.number && (railTab === 'task' || !session.routeState.steps.some(step => step.state === 'running'));
    const taskKey = needsDetails || (railTab === 'task' && taskInfo) ? `${session.id}:${taskInfo?.number}:${session.state}` : '';
    if (taskKey !== requestedTask) {
      requestedTask = taskKey && handlers.onTaskDetailsGet?.(session.id) !== false ? taskKey : '';
    }
    const info = railTab === 'info' ? threadInfo(session, environmentProject(session)) : [];
    const parent = info.length ? current.model.sessions[session.parent] : undefined;
    const candidates = info.length && !session.archived && !session.draft && !session.sideChat && handlers.onReparentThread
      ? parentCandidates().filter(entry => entry.id === session.parent || canNest(session.id, entry.id)) : null;
    const children = info.length ? threadList(current.model)
      .filter(entry => entry.parent === session.id && !entry.draft)
      .map(entry => [entry.id, entry.name, entry.state, entry.updatedAt]) : [];
    const sig = JSON.stringify([railTab, railTab === 'task' ? session.taskDetails : null, session.routeState?.steps, railTab === 'machines' ? machinesPanel.signature(session, queued) : '', railTab === 'request' ? requestPanel.signature(session) : '', session.id, info, session.parent, parent?.name, candidates?.map(entry => [entry.id, entry.name]), children, session.routeState?.where, session.usage, session.outputs,
      session.tasks.map((x) => [x.id, x.title, x.status, x.started, x.finishedAt]), session.routeState && session.routeState.task, session.routeState && session.routeState.canopus,
      [...open].filter((k) => k.startsWith('more:') || k.startsWith('sub:') || k === 'ctx-closed'), subMenu]);
    if (sig === railSig) return;
    railSig = sig;
    for (const b of [railTabInfo, railTabMachines, railTabRequest, railTabTask]) {
      const on = b.dataset.tab === railTab;
      b.setAttribute('aria-selected', String(on));
      b.classList.toggle('on', on);
    }
    const cards = railTab === 'task' ? [usageCard, taskDetailsCard(session)].filter(Boolean) : railTab === 'machines'
      ? machinesPanel.render(session, queued)
      : railTab === 'request'
        ? requestPanel.render(session)
        : [envCard(session, info, parent, candidates), childThreadsCard(session, children), usageCard, canopusUi.panel(session), subtasksCard(session), contextCard(session), outputsCard(session), tasksCard(session)].filter(Boolean);
    refs.rail.replaceChildren(railTabs, ...cards);
  }

  // ---------------------------------------------------------------- форма вопросов агента (задача 192)

  const askForms = new Map(); // `${сессия}:${запрос}` -> форма (question.js); переживает переключение сессий
  let askShown = null;
  let askUi = null; // { key, sync, focusFirst, nudge } построенной сейчас карточки

  askCard.addEventListener('keydown', (e) => { if (askUi) askUi.onKey(e); });
  function nudgeAsk() { if (askUi) askUi.nudge(); }

  const expiredReplies = new Map();

  function fillExpiredQuestion(node, item) {
    const trace = currentTrace;
    const key = `${trace}:${item.key}`;
    const card = h(doc, 'div', { class: 'ask ask-expired' });
    const selected = () => item.selected || expiredReplies.get(key);
    const status = h(doc, 'div', { class: 'ask-status ask-expired-status', hidden: Boolean(selected()) }, askBadge(t('ask.timeout')));
    node.replaceChildren(card, status);

    function sections(interactive) {
      return item.questions.map((q, qi) => {
        const choices = q.options.map((o, index) => {
          const number = h(doc, 'span', { class: 'ask-key', 'aria-hidden': 'true', text: String(index + 1) });
          const text = askOptionText(o.label, o.description);
          const input = interactive ? h(doc, 'input', {
            type: q.multiSelect ? 'checkbox' : 'radio', class: 'ask-input', name: `expired-answer-${qi}`, value: o.label,
          }) : null;
          return { input, row: h(doc, interactive ? 'label' : 'li', { class: 'ask-opt' }, input, number, text) };
        });
        const answer = interactive ? h(doc, 'textarea', { class: 'ask-text-input', rows: 1,
          placeholder: t('ask.other_placeholder'), 'aria-label': t('ask.other_label') }) : null;
        const title = q.question || t('ask.question');
        const section = h(doc, 'section', {}, h(doc, 'h3', { class: 'ask-q', text: title }),
          !interactive && selected()?.[qi] ? h(doc, 'div', { class: 'ask-opt', 'data-on': 'true' },
            icon(doc, 'i-check'), askOptionText(selected()[qi], '')) :
            h(doc, interactive ? 'div' : 'ol', { class: 'ask-options' }, ...choices.map(choice => choice.row)));
        return { section, title, answer, choices, multiSelect: q.multiSelect };
      });
    }

    const renderPreview = () => card.replaceChildren(...sections(false).map(q => q.section));
    renderPreview();
    if (!item.canReply || expiredReplies.has(key)) return;
    const reply = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('ask.reply_new') });
    status.append(reply);
    reply.addEventListener('click', () => {
      status.hidden = true;
      card.classList.remove('ask-expired');
      const questions = sections(true);
      const send = h(doc, 'button', { type: 'submit', class: 'primary ask-send', text: t('ask.send'), disabled: true });
      const cancel = h(doc, 'button', { type: 'button', class: 'ask-skip', text: t('ask.reply_cancel') });
      const feedback = h(doc, 'span', { class: 'muted', role: 'status' });
      const form = h(doc, 'form', {}, ...questions.map(q => q.section), feedback);
      card.replaceChildren(form);
      const values = () => questions.map(q => {
        const selected = q.choices.filter(choice => choice.input.checked).map(choice => choice.input.value);
        const own = q.answer.value.trim();
        return own && !q.multiSelect ? [own] : [...selected, ...(own ? [own] : [])];
      });
      const sync = () => {
        for (const q of questions) {
          for (const choice of q.choices) {
            choice.row.dataset.on = String(choice.input.checked && (q.multiSelect || !q.answer.value.trim()));
          }
        }
        send.disabled = expiredReplies.has(key) || values().some(value => !value.length);
      };
      const microphones = questions.map((q, i) => {
        const mic = h(doc, 'button', { type: 'button', class: 'icon-btn ask-mic', title: t('voice.label'),
          'aria-label': t('voice.label') }, icon(doc, 'i-mic'));
        const stop = bindAnswerMic(mic, q.answer, sync);
        const last = i === questions.length - 1;
        q.section.append(h(doc, 'div', { class: 'ask-foot' }, icon(doc, 'i-pencil'), q.answer, mic,
          last ? cancel : false, last ? send : false));
        return stop;
      });
      const stopMicrophones = () => microphones.forEach(stop => stop());
      form.addEventListener('input', sync);
      cancel.addEventListener('click', () => {
        stopMicrophones();
        card.classList.add('ask-expired');
        renderPreview();
        status.hidden = false;
        reply.focus({ preventScroll: true });
      });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (currentTrace !== trace || microphones.some(stop => stop(true))) return;
        if (send.disabled || expiredReplies.has(key)) return;
        if (isBusy(current.session.state) || current.session.pendingQuestion) {
          feedback.textContent = t('ask.reply_busy');
          return;
        }
        const selectedValues = values().map(value => value.join(', '));
        const text = selectedValues.map((value, i) => expiredReplyPrefix(item.questions[i]) + value).join('\n');
        expiredReplies.set(key, selectedValues);
        sync();
        cancel.disabled = true;
        let sent = false;
        try { sent = await handlers.onSend(trace, text); } catch { /* The send path reports delivery separately. */ }
        finally {
          if (sent) {
            card.classList.add('ask-expired');
            renderPreview();
          } else {
            expiredReplies.delete(key);
            feedback.textContent = t('conn.send_failed');
            cancel.disabled = false;
            sync();
          }
        }
      });
      (questions[0].choices[0]?.input || questions[0].answer).focus({ preventScroll: true });
    });
  }

  let activeAnswerMic = null;

  function bindAnswerMic(mic, answer, sync) {
    let voice = null;
    const wave = h(doc, 'span', { class: 'wave ask-wave', hidden: true, 'aria-hidden': 'true' },
      ...Array.from({ length: BARS }, () => h(doc, 'i')));
    const meter = meterForWave(wave);
    const stop = (finish = false) => {
      if (!voice?.active()) return false;
      if (finish) voice.stop(); else voice.cancel?.();
      return true;
    };
    mic.addEventListener('click', () => {
      if (voice?.active()) { voice.stop(); return; }
      if (dictation.active()) return;
      activeAnswerMic?.();
      activeAnswerMic = stop;
      mic.parentNode?.insertBefore(wave, mic);
      const status = ({ state, reason }) => {
        const recording = recordingView(state).showWave;
        if (recording === wave.hidden) {
          wave.hidden = !recording;
          if (recording) meter.start(); else meter.stop();
        }
        if (state !== 'recording' && state !== 'processing' && activeAnswerMic === stop) activeAnswerMic = null;
        mic.dataset.state = state;
        mic.setAttribute('aria-pressed', String(state === 'recording'));
        mic.title = reason || t(micTitleKey(state));
        if (state === 'error' || state === 'unavailable') voiceToast.show(t('voice.failed', { reason }));
      };
      voice = voiceSettings.provider() === 'local'
        ? makeLocalDictation(answer, sync, status) : makeBrowserDictation(answer, sync, status);
      answer.focus();
      voice.start();
    });
    return stop;
  }

  function askOptionText(name, description) {
    return h(doc, 'span', { class: 'ask-text' },
      h(doc, 'span', { class: 'ask-name', text: name }),
      description ? h(doc, 'span', { class: 'ask-desc', text: description }) : false);
  }

  function buildAsk(trace, pq, key) {
    const questions = displayQuestions(current.session, pq);
    const get = () => askForms.get(key);
    const multi = questions.length > 1;
    let panels = [];
    let tabs = [];
    let badge = null;
    let badgeText = null;
    let skip = null;
    let send = null;
    const answer = h(doc, 'textarea', { class: 'ask-text-input', rows: 1, placeholder: t('ask.other_placeholder'), 'aria-label': t('ask.other_label') });
    const answerMic = h(doc, 'button', { type: 'button', class: 'icon-btn ask-mic', title: t('voice.label'), 'aria-label': t('voice.label') }, icon(doc, 'i-mic'));
    const prev = h(doc, 'button', { type: 'button', class: 'icon-btn ask-prev', 'aria-label': t('ask.prev') }, icon(doc, 'i-back'));
    const next = h(doc, 'button', { type: 'button', class: 'icon-btn ask-next', 'aria-label': t('ask.next') }, icon(doc, 'i-chevron-right'));

    function sync() {
      const f = get();
      panels.forEach((p, qi) => {
        const a = f.answers[qi];
        p.node.hidden = qi !== f.active;
        p.inputs.forEach((inp, oi) => {
          const on = a.picked.includes(oi);
          inp.checked = on;
          p.rows[oi].dataset.on = String(on);
        });
        if (tabs[qi]) {
          tabs[qi].setAttribute('aria-selected', String(qi === f.active));
          tabs[qi].tabIndex = qi === f.active ? 0 : -1;
          tabs[qi].dataset.done = String(isAnswered(f, questions, qi));
        }
      });
      askCard.setAttribute('aria-labelledby', `ask-q-${f.active}`);
      const answerText = f.answers[f.active].other ? f.answers[f.active].text : '';
      if (answer.value !== answerText) answer.value = answerText;
      if (questionPosition) questionPosition.textContent = t('ask.position', { n: f.active + 1, total: questions.length });
      prev.disabled = f.active === 0;
      next.disabled = f.active === questions.length - 1;
      send.textContent = f.active < questions.length - 1 ? t('ask.next') : t('ask.send');
      send.disabled = f.sent || (f.active < questions.length - 1 ? !isAnswered(f, questions, f.active) : !canSubmit(f, questions));
      skip.disabled = f.sent;
      badge.dataset.alert = 'false';
      badgeText.textContent = t('ask.need');
    }
    const put = (form) => { askForms.set(key, form); sync(); };

    const syncAnswer = () => {
      const f = get(), qi = f.active;
      const selected = f.answers[qi].other || !answer.value ? f : selectOption(f, questions, qi, otherIndex(questions[qi]));
      put(setOtherText(selected, qi, answer.value));
    };
    answer.addEventListener('input', syncAnswer);
    const stopVoice = bindAnswerMic(answerMic, answer, syncAnswer);
    const visit = (qi) => {
      stopVoice();
      put(setActive(get(), questions, qi));
    };
    prev.addEventListener('click', () => visit(get().active - 1));
    next.addEventListener('click', () => visit(get().active + 1));

    const optionRow = (qi, oi, name, description) => {
      const q = questions[qi];
      const input = h(doc, 'input', {
        type: q.multiSelect ? 'checkbox' : 'radio', class: 'ask-input', name: `ask-${qi}`, 'data-oi': oi,
      });
      const row = h(doc, 'label', { class: 'ask-opt' }, input,
        h(doc, 'span', { class: 'ask-key', 'aria-hidden': 'true', text: String(oi + 1) }), askOptionText(name, description));
      input.addEventListener('change', () => put(selectOption(get(), questions, qi, oi)));
      return { row, input };
    };

    panels = questions.map((q, qi) => {
      const rows = q.options.map((o, oi) => optionRow(qi, oi, o.label, o.description));
      const heading = h(doc, 'h3', { class: 'ask-q', id: `ask-q-${qi}` },
        h(doc, 'span', { class: 'ask-question-text', text: q.question || t('ask.question') }),
        q.multiSelect ? h(doc, 'span', { class: 'ask-multi', text: t('ask.multi') }) : false);
      const list = h(doc, 'div', { class: 'ask-options', role: q.multiSelect ? 'group' : 'radiogroup', 'aria-labelledby': `ask-q-${qi}` }, ...rows.map((r) => r.row));
      const node = h(doc, 'div', { class: 'ask-panel', id: `ask-panel-${qi}`, role: multi ? 'tabpanel' : false, hidden: true }, heading, list);
      return { node, inputs: rows.map((r) => r.input), rows: rows.map((r) => r.row) };
    });

    tabs = multi ? questions.map((q, qi) => {
      const tab = h(doc, 'button', {
        type: 'button', class: 'ask-tab', role: 'tab', id: `ask-tab-${qi}`, 'aria-controls': `ask-panel-${qi}`,
      }, h(doc, 'span', { text: q.header ? q.header : t('ask.tab_n', { n: qi + 1 }) }), icon(doc, 'i-check'));
      tab.addEventListener('click', () => { visit(qi); focusRow(qi, get().cursor[qi], false); });
      return tab;
    }) : [];
    const questionPosition = multi ? h(doc, 'div', { class: 'ask-position muted' }) : false;
    const tabRow = multi ? h(doc, 'div', { class: 'ask-tabs', role: 'tablist', 'aria-label': t('ask.tabs') }, prev, ...tabs, next) : false;

    badgeText = h(doc, 'span', { class: 'ask-badge-text', text: t('ask.need') });
    badge = h(doc, 'span', { class: 'ask-badge' }, h(doc, 'span', { class: 'ask-dot', 'aria-hidden': 'true' }), badgeText);
    skip = h(doc, 'button', { type: 'button', class: 'ask-skip', title: t('ask.skip_title'), text: t('ask.skip') });
    send = h(doc, 'button', { type: 'button', class: 'primary ask-send', title: t('ask.send_title') }, h(doc, 'span', { text: t('ask.send') }), h(doc, 'kbd', { text: t('ask.send_hint') }));
    const foot = h(doc, 'div', { class: 'ask-foot' }, icon(doc, 'i-pencil'), answer, answerMic, skip, send);
    askCard.replaceChildren(...[questionPosition, tabRow, ...panels.map((p) => p.node), foot].filter(Boolean));
    askWrap.replaceChildren(askCard, h(doc, 'div', { class: 'ask-status' }, badge));

    const focusRow = (qi, oi, intoText, options) => {
      const p = panels[qi];
      if (intoText || oi === otherIndex(questions[qi])) answer.focus(options);
      else p.inputs[oi].focus(options);
    };
    const deliver = (answer) => {
      put(markSent(get()));
      const payload = pq.permission ? { ...answer, permission_turn: pq.turn } : answer;
      if (!handlers.onAnswer(trace, payload)) put(markSent(get(), false));
    };
    const doSkip = () => {
      stopVoice();
      if (!get().sent) deliver(buildSkip(pq.request));
    };
    const doSend = () => {
      const f = get();
      if (stopVoice(true)) return;
      if (f.active < questions.length - 1 && isAnswered(f, questions, f.active)) {
        visit(f.active + 1);
        focusRow(get().active, get().cursor[get().active], false);
        return;
      }
      const answer = buildAnswer(pq.request, f, questions);
      if (answer) { deliver(answer); return; }
      // не всё отвечено: Enter ведёт к первому вопросу без ответа
      const next = nextUnanswered(f, questions, f.active);
      if (next >= 0 && next !== f.active) { visit(next); focusRow(next, get().cursor[next], false); }
    };
    skip.addEventListener('click', doSkip);
    send.addEventListener('click', doSend);

    const onKey = (e) => {
      if (e.isComposing) return;
      const f = get();
      const qi = f.active;
      const q = questions[qi];
      const target = e.target;
      const onText = target.tagName === 'TEXTAREA';
      const onButton = target.tagName === 'BUTTON';
      if (e.key === 'Escape') { e.preventDefault(); if (!stopVoice()) doSkip(); return; }
      if (e.key === 'Enter') {
        if (onText && e.shiftKey) return; // перенос строки в свободном ответе
        if (onButton && !e.ctrlKey && !e.metaKey) return; // Enter на кнопке нажимает её
        e.preventDefault();
        doSend();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const digit = digitOption(e.key);
      if (digit >= 0 && !onText) {
        if (digit >= otherIndex(q)) return;
        e.preventDefault();
        put(selectOption(f, questions, qi, digit));
        focusRow(qi, digit, false);
        return;
      }
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      if (onButton) return;
      if (onText && !(e.key === 'ArrowUp' && target.selectionStart === 0 && target.selectionEnd === 0)) return;
      e.preventDefault();
      const from = onText ? otherIndex(q) : Number(target.dataset.oi);
      const moved = moveCursor(setCursor(f, questions, qi, from), questions, qi, e.key === 'ArrowDown' ? 1 : -1);
      const oi = moved.cursor[qi];
      put(q.multiSelect ? moved : selectOption(moved, questions, qi, oi));
      focusRow(qi, oi, !q.multiSelect && oi === otherIndex(q));
    };

    askUi = {
      key,
      dispose() { stopVoice(); },
      onKey,
      focusFirst() { const f = get(); focusRow(f.active, f.cursor[f.active], false, { preventScroll: true }); },
      nudge() {
        badge.dataset.alert = 'true';
        badgeText.textContent = t('ask.blocked');
        askUi.focusFirst();
      },
    };
    sync();
  }

  function renderAsk(model, ui) {
    const session = ui.selected ? model.sessions[ui.selected] : undefined;
    const permission = session?.pending;
    const pq = permission ? {
      ...permission, request: `permission:${permission.request}`, permission: true, persistent: true,
      questions: [{ question: [t('perm.title'), permission.action, permission.detail].filter(Boolean).join('\n\n'),
        header: '', multiSelect: false, options: [{ label: t('perm.allow'), description: '' }, { label: t('perm.deny'), description: '' }] }],
    } : session?.pendingQuestion;
    const key = pq ? `${session.id}:${pq.request}` : null;
    const open = new Set(Object.values(model.sessions).flatMap(s => [
      s.pendingQuestion && `${s.id}:${s.pendingQuestion.request}`,
      s.pending && `${s.id}:permission:${s.pending.request}`,
    ].filter(Boolean)));
    for (const k of [...askForms.keys()]) if (!open.has(k)) askForms.delete(k);
    if (key === askShown) return; // состояние формы ведёт сама карточка; перерисовка не нужна
    askUi?.dispose();
    const hadFocus = askCard.contains(doc.activeElement);
    askShown = key;
    if (!pq) {
      askUi = null;
      askWrap.hidden = true;
      askWrap.replaceChildren(askCard);
      askCard.hidden = true;
      askCard.replaceChildren();
      askCard.removeAttribute('aria-labelledby');
      if (hadFocus && !chat.hidden) {
        const slider = menuKind === 'effort' ? menu.querySelector('.effort-slider:not(:disabled)') : null;
        (slider || (menuKind === 'effort' ? effortButton : input)).focus();
      }
      return;
    }
    // задача 294: форма строится по показанному списку (displayQuestions мог отбраковать пустые вопросы)
    if (!askForms.has(key)) askForms.set(key, createForm(displayQuestions(session, pq), { preselect: !pq.persistent }));
    buildAsk(session.id, pq, key);
    askCard.hidden = false;
    askWrap.hidden = false;
    askUi.focusFirst();
  }

  // ---------------------------------------------------------------- строка статуса

  function statusText(status) {
    switch (status.state) {
      case 'loading': return t('loading.all');
      case 'refreshing': return t('loading.refreshing');
      case 'load_error': return t('loading.error');
      case 'connected': return t('conn.connected');
      case 'mock': return t('conn.mock');
      case 'retry': return t('conn.retry', { seconds: status.seconds });
      case 'nofile': return t('conn.nofile');
      default: return t('conn.connecting');
    }
  }

  let statusSig = '';
  function renderStatus(status, flash, tone, loading) {
    if (loading && status.state === 'connected') {
      const sources = Object.values(loading);
      if (sources.some((s) => s.phase === 'error')) status = { state: 'load_error' };
      else if (sources.some((s) => s.phase !== 'ready')) status = { state: sources.some((s) => s.refreshing) ? 'refreshing' : 'loading' };
    }
    const sig = JSON.stringify([status, flash, tone]);
    if (sig === statusSig) return;
    statusSig = sig;
    refs.status.dataset.state = status.state;
    refs.status.replaceChildren(
      h(doc, 'span', { class: 'status-dot', 'aria-hidden': 'true' }),
      h(doc, 'span', { class: 'status-text', text: `${t('conn.label')}: ${statusText(status)}` }),
      ...(flash ? [h(doc, 'span', { class: 'status-flash', 'data-tone': tone, text: flash })] : []),
    );
  }

  // ---------------------------------------------------------------- тема и время

  let themeSig = '';
  function renderTheme(value) {
    const theme = normalizeTheme(value);
    if (theme === themeSig) return;
    themeSig = theme;
    const label = t(THEME_LABEL[theme]);
    themeButton.setAttribute('aria-label', label);
    themeButton.setAttribute('title', label);
    themeButton.replaceChildren(icon(doc, THEME_ICON[theme]));
  }

  /** Обновить «идёт 1 мин 36 с» и «5 мин назад», не трогая остальное: вызывается раз в секунду. */
  function tick() {
    requestUsage();
    for (const node of doc.querySelectorAll('[data-delivery-loading]')) {
      const at = now();
      if (!node.dataset.changedAt) node.dataset.changedAt = String(at);
      if (at - Number(node.dataset.changedAt) < 3000) continue;
      node.dataset.changedAt = String(at);
      node.textContent = deliveryLoadingWord(win?.navigator?.language, node.textContent);
      if (!win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        node.animate?.([{ opacity: .45 }, { opacity: 1 }], { duration: 220 });
      }
    }
    for (const node of doc.querySelectorAll('[data-since]')) {
      const text = node.classList.contains('elapsed')
        ? turnElapsedText(now() - Number(node.dataset.since))
        : durationText(now() - Number(node.dataset.since));
      if (node.textContent !== text) node.textContent = text;
    }

    for (const node of doc.querySelectorAll('.msg-time[data-at]')) {
      const text = timeText(Number(node.dataset.at));
      if (node.textContent !== text) node.textContent = text;
    }
    const silentMin = (current.ui && current.ui.silentMin) ?? SILENT_DEFAULT_MIN;
    for (const node of doc.querySelectorAll('.silent-note[data-last]')) {
      const last = Number(node.dataset.last);
      const minutes = silentMin > 0 && last > 0 ? Math.floor((now() - last) / 60000) : 0;
      const show = minutes >= silentMin && silentMin > 0;
      node.hidden = !show;
      const textNode = node.querySelector('.silent-text');
      if (show && textNode) { const text = t('attn.silent_line', { n: minutes }); if (textNode.textContent !== text) textNode.textContent = text; }
    }
    for (const node of doc.querySelectorAll('[data-ago]')) {
      const text = agoText(Number(node.dataset.ago));
      if (node.textContent !== text) node.textContent = text;
    }
  }

  doc.addEventListener('click', (e) => {
    if (subMenu === null) return;
    const path = e.composedPath();
    if (path.some((n) => n.classList && (n.classList.contains('rsub-menu') || n.classList.contains('rsub-more')))) return;
    subMenu = null;
    railSig = '';
    renderRail(current.session);
  });
  doc.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || subMenu === null) return;
    subMenu = null;
    railSig = '';
    renderRail(current.session);
  });

  let formSig = '';
  return {
    tick,
    showArchived(name, undo) {
      undoArchive = undo;
      archiveToast.show(name);
    },
    openDraftCheckout(project, daemon, choice) { return projectsUi.editCheckout(project, daemon, [], choice); },
    authData(trace, input) { auth.write(trace, input); },
    authClose(trace) { auth.dispose(trace); },
    authDisconnect() { auth.disconnect(); },
    usageReceived(trace, data, time) {
      if (!data || usageContext?.trace !== trace || usageContext.scope !== data.scope || !Array.isArray(data.rows) ||
          (data.scope === 'task' && data.root !== usageContext.task)) return;
      if (usageResponse && time < usageResponse.time) return;
      const signature = JSON.stringify(data.rows);
      if (signature !== usageResponse?.signature) {
        usageResponse = { ...data, time, signature };
        usage.update(usageContext, usageResponse);
      }
    },
    /** Десятые доли в «Агент работает N.N с» — чаще секундного тика (вызывается отдельным таймером). */
    tickElapsed() {
      for (const node of doc.querySelectorAll('.elapsed[data-since]')) {
        const text = turnElapsedText(now() - Number(node.dataset.since));
        if (node.textContent !== text) node.textContent = text;
      }
    },
    setAgents(next, failed) {
      registryPending = false;
      registryFailed = Boolean(failed);
      agents.splice(0, agents.length, ...next);
      agentNotice.textContent = t(failed ? 'sessions.agents_unavailable' : 'sessions.agents_none');
      agentNotice.hidden = agents.length > 0;
      retryAgents.hidden = !failed;
      menuSig = ''; folderSig = '';
    },
    /** Вернуть текст в поле ввода сессии (черновик не создался: сообщение не теряется). */
    taskDraftReply(trace) { taskDraftPending.delete(trace); },
    putText(trace, text) {
      drafts.set(trace, text);
      if (currentTrace === trace) { input.value = text; fitInput(); }
    },
    /** ui: { selected, projects, pane, flash, theme, pins }; status: { state, seconds? } */
    render(model, ui, status) {
      const session = ui.selected ? model.sessions[ui.selected] : undefined;
      current = { model, ui, session };
      refs.app.dataset.pane = ui.pane;
      refs.app.dataset.rail = railOpen === null ? 'auto' : (railOpen ? 'open' : 'closed');
      const wide = Boolean(win && win.matchMedia && win.matchMedia(WIDE_QUERY).matches);
      railButton.setAttribute('aria-pressed', String(railOpen === null ? wide : railOpen));
      renderTheme(ui.theme);
      renderToggles(ui);
      renderList(model, ui);
      renderWaitingThreads(model);
      renderChat(model, ui);
      renderSideChat(model, ui, session);
      renderSplit(model, ui);
      auth.update(session?.id, ui.terminalAuth?.get(session?.id), session?.authResult);
      renderRail(session);
      renderAsk(model, ui);
      renderStatus(status, ui.flash, ui.flashTone, ui.loading);
      tick();
      followLatest();
    },
  };
}
