import { h, icon } from './dom.js';
import { createProjectsUi } from './projects-ui.js';
import { uiActions, uiField, uiFieldGroup, uiFieldWithAction, uiRow, uiSection, uiSwitch } from './ui-components.js';
import { t } from './strings.js';
import { moveInOrder } from './lists.js';
import { daemonDisplayName } from './daemon-settings.js';

/** Format explicit member names. A dot within a member name is part of that name. */
export function settingsJsonPath(members) {
  const shorthand = /^[A-Za-z_\u0080-\uD7FF\uE000-\u{10FFFF}][A-Za-z0-9_\u0080-\uD7FF\uE000-\u{10FFFF}]*(?![\s\S])/u;
  return '$' + members.map((name) => shorthand.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`).join('');
}

export const SETTINGS_SCOPE = ['hub', 'project', 'daemon'];

/** Адрес документа области или каталога. */
export function settingsUrl(ask = {}) {
  const query = new URLSearchParams();
  if (ask.scope && ask.scope !== 'hub') query.set('scope', ask.scope);
  if (ask.project) query.set('project', ask.project);
  if (ask.daemon) query.set('daemon', ask.daemon);
  const text = query.toString();
  return `/api/settings${text ? `?${text}` : ''}`;
}

/** Ключ области в навигации и в хранилище черновиков: у каждой области свой черновик. */
export function settingsKey(ask = {}) {
  return [ask.scope ?? 'hub', ask.project ?? '', ask.daemon ?? ''].join(':');
}

function hasDraft(draft) {
  return draft && (Object.keys(draft.values).length || Object.keys(draft.invalid ?? {}).length || draft.raw !== undefined);
}

export const DRAFT_PREFIX = 'canopus.settings.draft.';

/** Ответ сервера без исключений: { ok, status, body } либо { ok: false, status, error, code, current }. */
function unpack(response, fallback) {
  return response.json().then((body) => (response.ok
    ? { ok: true, status: response.status, body }
    : { ok: false, status: response.status, error: body?.error || fallback, code: body?.code || '', current: body?.current ?? null }),
  () => ({ ok: false, status: response.status, error: fallback, code: '', current: null }));
}

export function createSettingsApi(fetcher, fallback) {
  async function call(url, init) {
    try {
      return await unpack(await fetcher()(url, init), fallback);
    } catch { return { ok: false, status: 0, error: fallback, code: '', current: null }; }
  }
  return {
    read: (ask) => call(settingsUrl(ask), { cache: 'no-store' }),
    speechModel: (model, method = 'GET', directory) => call(`/api/stt/model?model=${encodeURIComponent(model)}`, {
      method, cache: 'no-store',
      ...(directory ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ directory }) } : {}),
    }),
    catalog: (project = '') => call(project ? `/api/settings/agents?project=${encodeURIComponent(project)}` : '/api/settings/agents', { cache: 'no-store' }),
    replace: (ask, config, base) => call(settingsUrl(ask), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config, base }),
    }),
    change: (ask, key, value, base) => call(settingsUrl(ask), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value, base }),
    }),
  };
}

/** Черновик в localStorage: { base, values: {ключ: значение} }; хранилище недоступно — черновик живёт до закрытия страницы. */
export function createDraftStore(storage) {
  const fallback = new Map();
  const read = (key) => {
    if (fallback.has(key)) return fallback.get(key);
    try {
      const text = storage?.getItem(DRAFT_PREFIX + key);
      const draft = text ? JSON.parse(text) : null;
      return draft && typeof draft === 'object' && draft.values && typeof draft.values === 'object' ? { ...draft, base: draft.base ?? '', values: draft.values } : null;
    } catch { return null; }
  };
  const write = (key, draft) => {
    try {
      if (storage && hasDraft(draft)) storage.setItem(DRAFT_PREFIX + key, JSON.stringify(draft));
      else if (storage) storage.removeItem(DRAFT_PREFIX + key);
      else fallback.set(key, hasDraft(draft) ? structuredClone(draft) : null);
      if (storage) fallback.delete(key);
    } catch {
      fallback.set(key, hasDraft(draft) ? structuredClone(draft) : null);
    }
  };
  return { read, write };
}

/** Действующее значение с учётом черновика: черновик новее документа, пока не записан или не сброшен. */
export function shownValue(entry, draft) {
  return draft && Object.prototype.hasOwnProperty.call(draft.values, entry.key) ? draft.values[entry.key] : entry.value;
}

/** Значение поля по типу ключа; что не разбирается — null, и поле подсвечивается. */
export function parseControl(kind, text) {
  if (kind === 'i') { const n = Number(text); return text.trim() !== '' && Number.isInteger(n) ? n : null; }
  if (kind === 'b') return text === 'true';
  return text;
}

export function controlText(kind, value) {
  return value === null || value === undefined ? '' : String(value);
}

/** Список из текста поля (по одному значению в строке или через пробел — как удобно владельцу). */
export function parseList(text) {
  return text.split('\n').flatMap((line) => line.split(' ')).map((item) => item.trim()).filter(Boolean);
}

export function formatList(value) {
  return (Array.isArray(value) ? value : []).join('\n');
}

/** Агенты из редактора: массив объектов с полями схемы; поле, которое не заполено, помечается ошибкой на месте. */
export const AGENT_FIELDS = [
  ['id', 'settings.agent.id', true], ['label', 'settings.agent.label', false], ['program', 'settings.agent.program', true],
  ['args', 'settings.agent.args', false], ['ask', 'settings.agent.ask', false], ['probe_args', 'settings.agent.probe_args', false],
];

export function agentsFromInputs(inputs, scope) {
  const rows = Array.isArray(inputs) ? inputs : [];
  const agents = [];
  const problems = [];
  const ids = new Set();
  rows.forEach((row, at) => {
    const agent = {};
    for (const [name] of AGENT_FIELDS) {
      const value = row[name];
      if (value === undefined || value === null || value === '') { if (name === 'id' || name === 'program' || (scope === 'daemon' && name === 'label')) problems.push([at, name]); continue; }
      if (name === 'args' || name === 'probe_args') { const list = value.split('\n').filter((arg) => arg !== ''); if (list.length) agent[name] = list; }
      else agent[name] = value;
    }
    if (scope !== 'daemon') delete agent.probe_args;
    if (scope === 'daemon') delete agent.ask;
    if (agent.id) {
      if (ids.has(agent.id)) problems.push([at, 'id']);
      ids.add(agent.id);
    }
    agents.push(agent);
  });
  return { agents, problems };
}

export function agentRows(value) {
  return (Array.isArray(value) ? value : []).map((agent) => ({
    id: agent?.id ?? '', label: agent?.label ?? '', program: agent?.program ?? '', ask: agent?.ask ?? 'native',
    args: formatList(agent?.args), probe_args: formatList(agent?.probe_args),
  }));
}

const KEY_LABEL = {
  'key.port': 'key.port', 'key.store': 'key.store', 'key.voice.language': 'key.voice.language', 'key.voice.model': 'key.voice.model',
  'key.parent_notifications': 'key.parent_notifications', 'key.agents': 'key.agents', 'key.default_daemon': 'key.default_daemon',
  'key.worktree_root': 'key.worktree_root', 'key.voice': 'key.voice',
};

const KEY_HINT = {
  'key.port': 'hint.port', 'key.store': 'hint.store', 'key.voice.language': 'hint.voice.language', 'key.voice.model': 'hint.voice.model',
  'key.parent_notifications': 'hint.parent_notifications', 'key.agents': 'hint.agents', 'key.default_daemon': 'hint.default_daemon',
  'key.worktree_root': 'hint.worktree_root', 'key.voice': 'hint.voice',
};

export function entryLabel(key) { return t(KEY_LABEL[`key.${key}`] ?? 'settings.key_unknown'); }
export function entryHint(key) { return t(key === 'default_agent' ? 'hint.default_agent' : KEY_HINT[`key.${key}`] ?? 'settings.hint_unknown'); }

const ORIGIN_LABEL = {
  default: 'settings.origin_default', user: 'settings.origin_user', project: 'settings.origin_project', daemon: 'settings.origin_daemon', policy: 'settings.origin_default',
};

const ENUM_LABEL = {
  auto: 'settings.value_auto', stuck: 'settings.value_stuck', off: 'settings.value_off', files: 'settings.value_files', pg: 'settings.value_pg',
  native: 'settings.value_native', mcp: 'settings.value_mcp',
};

const REASON_LABEL = {
  daemon_offline: 'settings.reason_daemon_offline', daemon_refused: 'settings.reason_daemon_refused', daemon_revoked: 'settings.reason_daemon_revoked',
  daemon_pending: 'settings.reason_daemon_pending', daemon_expired: 'settings.reason_daemon_expired', daemon_updating: 'settings.reason_daemon_updating',
  not_in_instance_catalog: 'settings.reason_not_in_catalog', agent_unavailable: 'settings.reason_agent_unavailable', unknown_to_hub: 'settings.reason_unknown_to_hub',
  no_project_folder: 'settings.reason_no_project_folder',
};

const PROBE_LABEL = {
  program_not_found: 'settings.probe_program_not_found', cannot_start: 'settings.probe_cannot_start', probe_failed: 'settings.probe_failed', probe_timeout: 'settings.probe_timeout',
};

export function originLabel(origin) { return t(ORIGIN_LABEL[origin] ?? ORIGIN_LABEL.default); }
export function enumLabel(value) { return Object.prototype.hasOwnProperty.call(ENUM_LABEL, value) ? t(ENUM_LABEL[value]) : String(value); }
export function reasonLabel(code) { return code ? t(REASON_LABEL[code] ?? 'settings.reason_unknown') : ''; }
export function probeLabel(code) { return code ? t(PROBE_LABEL[code] ?? 'settings.reason_unknown') : ''; }

const SPEECH_STATUS = {
  loading: 'settings.speech_loading',
  unavailable: 'settings.speech_unavailable',
  missing: 'settings.speech_missing',
  downloading: 'settings.speech_downloading',
  ready: 'settings.speech_ready',
  failed: 'settings.speech_failed',
  unsupported: 'settings.speech_unsupported',
  in_use: 'settings.speech_in_use',
  busy: 'settings.speech_busy',
  remove_failed: 'settings.speech_remove_failed',
  occupied: 'settings.speech_occupied',
  directory_failed: 'settings.speech_directory_failed',
};

const ASK_OPTIONS = ['native', 'mcp', 'off'];
const NOTIFICATION_OPTIONS = ['auto', 'stuck', 'off'];

/** Потомки без пустых: h пропускает null в своих аргументах, replaceChildren — нет. */
function kids(...nodes) { return nodes.filter(Boolean); }

/** Один агент в редакторе: поля по области (у демона нет ask, у хаба нет probe_args). */
function agentInputs(doc, scope) {
  const item = {};
  for (const [name] of AGENT_FIELDS) {
    item[name] = name === 'ask' && scope !== 'daemon'
      ? h(doc, 'select', {}, ...ASK_OPTIONS.map((value) => h(doc, 'option', { value, text: enumLabel(value) })))
      : ['args', 'probe_args'].includes(name) ? h(doc, 'textarea', { rows: 2, spellcheck: 'false' })
        : h(doc, 'input', { autocomplete: 'off', spellcheck: 'false' });
  }
  return item;
}

function agentValues(inputs, scope) {
  const fields = AGENT_FIELDS.filter(([name]) => (scope === 'daemon' ? name !== 'ask' : name !== 'probe_args')).map(([name]) => name);
  return agentsFromInputs(inputs.map((item) => Object.fromEntries(fields.map((name) => [name, item[name].value]))), scope);
}

export function createSettings(doc, deps) {
  const win = doc.defaultView;
  const { api, projects = () => [], daemons = () => [] } = deps;
  let storage;
  try { storage = win.localStorage; } catch { /* use the in-memory draft store */ }
  const drafts = deps.drafts || createDraftStore(storage);
  const dialog = h(doc, 'dialog', { class: 'dialog modal settings', 'aria-labelledby': 'settings-title' });
  const nav = h(doc, 'nav', { class: 'settings-nav', 'aria-label': t('settings.nav') });
  const head = h(doc, 'div', { class: 'settings-head' });
  const dialogs = deps.projectsApi && createProjectsUi(doc, {
    api: deps.projectsApi, overlayHost: dialog, onChanged: () => {}, onNotice: (text) => { notice.textContent = text; },
  });
  const loadingCover = h(doc, 'div', { class: 'settings-loading-cover', role: 'status', 'aria-label': t('settings.loading'), hidden: true },
    h(doc, 'span', { class: 'spinner', 'aria-hidden': 'true' }));
  const search = h(doc, 'input', { type: 'search', placeholder: t('settings.search'), 'aria-label': t('settings.search'), autocomplete: 'off' });
  const searchField = h(doc, 'label', { class: 'search settings-search' }, icon(doc, 'i-search'), search);
  search.className = 'search-input';
  const rows = h(doc, 'div', { class: 'settings-rows', id: 'settings-mode-panel' });
  const notice = h(doc, 'p', { role: 'status', 'aria-live': 'polite' });
  const reload = h(doc, 'button', { type: 'button', text: t('settings.reload') });
  const close = h(doc, 'button', { type: 'button', text: t('daemon.close') });
  const actions = uiActions(doc, reload, close);
  const modes = h(doc, 'div', { class: 'settings-modes' });
  const draftBar = h(doc, 'div', { class: 'settings-draft-bar' });
  const speechPanel = h(doc, 'div', { class: 'settings-danger-row settings-speech-model' });
  const speechSwitch = h(doc, 'div');
  const speechNotice = h(doc, 'p', { class: 'settings-speech-notice', role: 'status', hidden: true });
  let speechNoticeTimer;
  const speechStates = new Map();
  const speechRequests = new Set();
  const speechTimers = new Map();
  let speechCatalog = [];
  let speechChoice;
  let speechSelected = '';
  let speechBeforeEnable = '';

  async function refreshSpeech(id, method = 'GET', directory) {
    if (!id || speechRequests.has(id)) return;
    clearTimeout(speechTimers.get(id));
    speechTimers.delete(id);
    speechRequests.add(id);
    if (speechSelected === id) drawSpeech();
    const result = await api.speechModel(id, method, directory);
    speechRequests.delete(id);
    const previous = speechStates.get(id)?.phase;
    if (result.ok && result.body.model === id) {
      if (method === 'PUT' && ['directory_failed', 'busy'].includes(result.body.phase)) {
        notice.textContent = t(SPEECH_STATUS[result.body.phase]);
        refreshSpeech(id);
        return;
      }
      speechStates.set(id, result.body);
      if (Array.isArray(result.body.models)) speechCatalog = result.body.models;
      if ((previous === 'downloading' || method === 'POST') && result.body.phase === 'ready') {
        speechNotice.hidden = false;
        speechNotice.textContent = t('settings.speech_ready', { model: id });
        clearTimeout(speechNoticeTimer);
        speechNoticeTimer = setTimeout(() => { speechNotice.hidden = true; }, 7000);
      }
    } else if (previous !== 'downloading') {
      speechStates.set(id, { phase: 'unavailable' });
    }
    if (speechSelected === id) drawSpeech();
    if (speechStates.get(id)?.phase === 'downloading') {
      speechTimers.set(id, setTimeout(() => refreshSpeech(id), 1500));
    }
  }

  function showSpeechOptions() {
    const choices = [...new Set([...speechCatalog, speechSelected])].filter(Boolean);
    if (speechChoice.dataset.options !== JSON.stringify(choices)) {
      speechChoice.replaceChildren(...choices.map((name) => h(doc, 'option', { value: name, text: name })));
      speechChoice.dataset.options = JSON.stringify(choices);
    }
    speechChoice.value = speechSelected;
  }

  function drawSpeechSwitch(id, phase, model) {
    if (current?.scope !== 'hub' || !current.config) return;
    const focused = speechSwitch.contains(doc.activeElement);
    const off = current.config.voice === false;
    const toggle = uiSwitch(doc, {
      label: t('settings.speech_enabled'), checked: !off,
      disabled: !current.target.writable || (off && (phase !== 'ready' || !model.engine)),
      stateText: t(off ? 'settings.speech_no' : 'settings.speech_yes'),
      async onChange(input) {
        input.checked = !off;
        if (id !== speechSelected || transitioning || pending || stale || hasDraft(draft)) return;
        input.disabled = true;
        const config = { ...current.config, voice: off ? { model: id } : false };
        const base = current.revision;
        editDraft();
        if (await runWrite(() => api.replace({ scope: 'hub' }, config, base), () => {})) {
          speechBeforeEnable = off ? '' : id;
          render();
        } else drawSpeech();
        speechSwitch.querySelector('.ui-switch-control')?.focus();
      },
    });
    speechSwitch.replaceChildren(toggle);
    if (focused) toggle.querySelector('.ui-switch-control')?.focus();
  }

  function drawSpeech() {
    showSpeechOptions();
    const id = speechSelected;
    const model = speechStates.get(id);
    const phase = model?.phase ?? 'loading';
    const text = h(doc, 'div', { role: 'status', text: t(SPEECH_STATUS[phase] ?? SPEECH_STATUS.unavailable, { model: id }) });
    const children = [text];
    if (model?.total > 0) {
      const decimal = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });
      children.push(h(doc, 'small', { class: 'muted', text: t('settings.speech_size', { size: decimal.format(model.total / 1e6) }) }));
    }
    if (model?.path) {
      children.push(h(doc, 'small', { class: 'muted settings-speech-path' },
        t('settings.speech_path'), ' ', h(doc, 'code', { text: model.path })));
    }
    if (phase === 'downloading' && model.total > 0) {
      const percent = Math.min(100, Math.floor(100 * model.downloaded / model.total));
      children.push(h(doc, 'progress', { max: model.total, value: model.downloaded, 'aria-label': t('settings.speech_downloading', { model: id }) }),
        h(doc, 'span', { text: `${percent}%` }));
    }
    if (model?.engine === false) {
      children.push(h(doc, 'small', { class: 'muted', text: t('settings.speech_engine_missing') }));
    }
    if (dialogs && model?.directory && model.total > 0 && !model.in_use && ['missing', 'failed', 'occupied', 'directory_failed'].includes(phase)) {
      const chooseDirectory = h(doc, 'button', { type: 'button', disabled: speechRequests.has(id), text: t('settings.speech_directory') });
      chooseDirectory.addEventListener('click', async () => {
        const directory = await browseFolder('local', model.directory);
        if (directory && id === speechSelected) await refreshSpeech(id, 'PUT', directory);
      });
      children.push(chooseDirectory);
    }
    if (['missing', 'failed'].includes(phase)) {
      const download = h(doc, 'button', { type: 'button', disabled: speechRequests.has(id), text: t('settings.speech_download') });
      download.addEventListener('click', () => { download.disabled = true; refreshSpeech(id, 'POST'); });
      children.push(download);
    }
    if (current?.scope === 'hub' && current.target.writable && current.config) {
      if (['ready', 'remove_failed', 'busy', 'in_use'].includes(phase)) {
        const remove = h(doc, 'button', { type: 'button', class: 'danger settings-speech-remove', disabled: model.in_use || speechRequests.has(id),
          text: t('settings.speech_remove') });
        remove.addEventListener('click', async () => {
          if (await confirmSettings('settings.speech_remove', t('settings.speech_remove_confirm', { model: id, path: model.path }))) {
            await refreshSpeech(id, 'DELETE');
          }
        });
        children.push(remove);
        if (model.in_use) children.push(h(doc, 'small', { class: 'muted', text: t('settings.speech_in_use') }));
      }
    }
    speechPanel.replaceChildren(...children);
    drawSpeechSwitch(id, phase, model);
  }

  close.addEventListener('click', closeSettings);
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); closeSettings(); });
  dialog.append(h(doc, 'h3', { id: 'settings-title', text: t('settings.title') }),
    h(doc, 'div', { class: 'settings-body' }, nav, h(doc, 'div', { class: 'settings-main' }, head, searchField, rows, draftBar, notice, loadingCover)),
    actions);
  doc.body.append(dialog, speechNotice);

  let selected = 'hub';
  let current = null;
  let checkoutResult = null;
  let checkoutWrite = null;
  let catalog = null;
  let draft = null;
  let stale = null;
  let pending = null;
  let timer;
  let blocked = false;
  let transitioning = false;
  let mode = 'form';
  const rejected = new Map();
  const resetButtons = new Map();
  const resetHistory = new Map();
  let agentChoices = [];
  const keyLabels = new Map();
  let projectInfo = null;
  const projectEnvDrafts = new Map();
  let projectEnvTimer;
  let projectEnvWrite;
  const agentEnvironmentEdits = new Map();
  let agentEnvironmentTimer;
  let generation = 0;
  let filter = '';

  function askOf(id) {
    const [scope, id2] = id.split(':');
    if (scope === 'project') return { scope: 'project', project: id2 };
    if (scope === 'daemon') return { scope: 'daemon', daemon: id2 };
    return { scope: 'hub' };
  }

  function sections() {
    const list = [{ id: 'hub', label: t('settings.scope_hub') }];
    for (const project of projects()) list.push({ id: `project:${project.id}`, label: project.name || project.id });
    const currentDaemons = daemons().filter((item) => !['revoked', 'expired'].includes(item.status));
    for (const machine of new Map(currentDaemons.map((item) => [item.id, item])).values()) {
      const builtIn = machine.id === 'local' || machine.update_mode === 'hub-binary';
      list.push({ id: `daemon:${machine.id}`, label: builtIn ? t('settings.scope_hub_daemon') : daemonDisplayName(machine) });
    }
    list.push({ id: 'agents', label: t('settings.scope_agents') });
    return list;
  }

  function collectionOf(id) {
    if (id.startsWith('daemon:')) return 'daemons';
    if (id.startsWith('project:')) return 'projects';
    return id;
  }

  function isCollection(id) { return id === 'daemons' || id === 'projects'; }

  function sectionLabel(id) {
    if (id === 'daemons') return t('settings.nav_daemons');
    if (id === 'projects') return t('settings.nav_projects');
    return sections().find((section) => section.id === id)?.label ?? '';
  }

  function sectionButton(id, className, name = sectionLabel(id)) {
    const button = h(doc, 'button', {
      type: 'button', class: className, 'data-id': id,
    }, name);
    const hasSavedDraft = (section) => hasDraft(drafts.read(settingsKey(askOf(section))));
    if (isCollection(id)
      ? sections().some((section) => collectionOf(section.id) === id && hasSavedDraft(section.id))
      : id !== 'agents' && hasSavedDraft(id)) {
      button.append(h(doc, 'span', { class: 'settings-dirty', title: t('settings.has_draft') }));
    }
    button.addEventListener('click', () => select(id));
    return button;
  }

  function renderNav() {
    nav.replaceChildren(...['hub', 'daemons', 'projects', 'agents'].map((id) => {
      const button = sectionButton(id, 'settings-nav-item');
      if (id === collectionOf(selected)) button.setAttribute('aria-current', 'page');
      return button;
    }));
  }

  function renderCollection() {
    const items = sections().filter((section) => collectionOf(section.id) === selected);
    const isProjects = selected === 'projects';
    const projectList = isProjects ? projects() : [];
    if (isProjects && dialogs && deps.refreshProjects) {
      const add = h(doc, 'button', { type: 'button', class: 'settings-add-project' }, icon(doc, 'i-plus'), t('projects.new'));
      add.addEventListener('click', async () => {
        if (!await dialogs.createByFolder(projectList.map(({ name }) => name))) return;
        await deps.refreshProjects();
        if (selected === 'projects') render();
      });
      modes.append(add);
    }
    if (selected === 'daemons' && deps.addDaemon) {
      const add = h(doc, 'button', { type: 'button', class: 'settings-add-project' }, icon(doc, 'i-plus'), t('daemon.add'));
      add.addEventListener('click', async () => {
        await deps.addDaemon();
        if (selected === 'daemons') render();
      });
      modes.append(add);
    }
    const ids = projectList.map(({ id }) => id);
    let draggedId = '';
    let dropTarget;
    function clearDropMark() {
      dropTarget?.classList.remove('drop-before', 'drop-after');
      dropTarget = null;
    }
    function dropAfter(row, event) {
      const rect = row.getBoundingClientRect();
      return event.clientY > rect.top + rect.height / 2;
    }
    async function reorder(id, target, after) {
      const order = moveInOrder(ids, id, target, after);
      if (order.every((entry, index) => entry === ids[index])) return;
      rows.inert = true;
      const result = await deps.reorderProjects(order);
      rows.inert = false;
      if (selected !== 'projects') return;
      render();
      if (!result.ok) notice.textContent = result.error;
    }
    const content = items.map(({ id, label }) => {
      const button = sectionButton(id, 'settings-collection-open', t('settings.open_item_short'));
      button.setAttribute('aria-label', t('settings.open_item', { name: label }));
      const projectId = id.slice('project:'.length);
      const project = projectList.find((item) => item.id === projectId);
      const summary = project ? t('settings.project_summary', {
        folders: Object.keys(project.daemonSources ?? {}).length,
        threads: deps.projectThreadCount?.(projectId) ?? 0,
      }) : '';
      const row = uiRow(doc, { class: 'settings-collection-row' }, [
        h(doc, 'strong', { text: label }),
        project?.folders?.[0]?.path ? h(doc, 'div', { class: 'muted', text: project.folders[0].path }) : null,
        summary ? h(doc, 'div', { class: 'muted', text: summary }) : null,
      ], [button]);
      if (project && deps.reorderProjects && ids.length > 1) {
        const grip = h(doc, 'button', { type: 'button', class: 'settings-project-grip', draggable: 'true',
          'aria-label': t('settings.project_reorder', { name: label }), title: t('settings.project_reorder_hint'), text: '⠿' });
        grip.addEventListener('keydown', (event) => {
          if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
          const down = event.key === 'ArrowDown';
          const target = ids[ids.indexOf(projectId) + (down ? 1 : -1)];
          if (!target) return;
          event.preventDefault();
          reorder(projectId, target, down);
        });
        grip.addEventListener('dragstart', (event) => {
          draggedId = projectId;
          event.dataTransfer.setData('text/plain', projectId);
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setDragImage(row, 16, 20);
          row.classList.add('is-dragging');
        });
        grip.addEventListener('dragend', () => {
          draggedId = '';
          clearDropMark();
          row.classList.remove('is-dragging');
        });
        row.addEventListener('dragover', (event) => {
          if (!draggedId || draggedId === projectId) return;
          event.preventDefault();
          clearDropMark();
          dropTarget = row;
          row.classList.add(dropAfter(row, event) ? 'drop-after' : 'drop-before');
        });
        row.addEventListener('dragleave', (event) => {
          if (dropTarget === row && !row.contains(event.relatedTarget)) clearDropMark();
        });
        row.addEventListener('drop', (event) => {
          if (!draggedId || draggedId === projectId) return;
          event.preventDefault();
          clearDropMark();
          reorder(draggedId, projectId, dropAfter(row, event));
          draggedId = '';
        });
        row.prepend(grip);
        row.classList.add('settings-project-orderable');
      }
      return row;
    });
    rows.replaceChildren(content.length ? uiSection(doc, null, content)
      : h(doc, 'p', { class: 'muted', text: t(selected === 'daemons' ? 'settings.no_daemons' : 'settings.no_projects') }));
  }


  function renderHead(target, restart) {
    const copy = mode === 'json' && target?.file ? h(doc, 'button', { type: 'button', class: 'settings-copy-path',
      'aria-label': t('settings.copy_path') }, icon(doc, 'i-copy'), t('settings.copy')) : null;
    const path = copy ? h(doc, 'div', { class: 'settings-file' }, h(doc, 'code', { text: target.file, title: target.file }), copy) : null;
    copy?.addEventListener('click', async () => {
      try {
        await win.navigator.clipboard.writeText(target.file);
        notice.textContent = t('chat.copied');
      } catch {
        notice.textContent = t('chat.copy_failed');
      }
    });
    head.replaceChildren(...kids(
      h(doc, 'div', { class: 'settings-title' }, h(doc, 'h4', { text: sectionLabel(selected) }), modes),
      path ? h(doc, 'div', { class: 'settings-config-file' },
        restart && current?.scope !== 'project' ? h(doc, 'p', { class: 'muted', text: t(current?.scope === 'daemon' ? 'settings.restart_hint_daemon' : 'settings.restart_hint') }) : null,
        path) : null,
      target && !target.writable ? h(doc, 'p', { class: 'plate', text: target.reason || t('settings.readonly') }) : null,
    ));
  }

  /** Редактор списка агентов: значение пересобирается из полей при каждом изменении. */
  function agentsEditor(entry, value, writable) {
    const scope = askOf(selected).scope;
    const box = h(doc, 'div', { class: 'settings-agents' });
    const inputs = [];
    const agentFields = new WeakMap();
    const publish = () => {
      const built = agentValues(inputs, scope);
      for (const item of inputs) for (const [name] of AGENT_FIELDS) agentFields.get(item[name])?.setInvalid(false);
      for (const [at, name] of built.problems) agentFields.get(inputs[at]?.[name])?.setInvalid(true);
      const fields = inputs.map((item) => Object.fromEntries(AGENT_FIELDS.map(([name]) => [name, item[name].value])));
      const previous = Array.isArray(value) ? value : [];
      const agents = built.agents.map((agent) => {
        const original = previous.find((item) => item?.id === agent.id) ?? {};
        const extra = Object.fromEntries(Object.entries(original).filter(([key]) => {
          if (key === (scope === 'daemon' ? 'ask' : 'probe_args')) return true;
          return !AGENT_FIELDS.some(([field]) => field === key) && !['available', 'reason', 'resolved'].includes(key);
        }));
        const next = { ...extra, ...agent };
        const input = inputs.find((item) => item.id.value === agent.id);
        for (const field of ['args', 'probe_args']) {
          if (Array.isArray(original[field]) && input?.[field].value === formatList(original[field])) next[field] = original[field];
        }
        return next;
      });
      touch(entry, built.problems.length ? null : agents, fields);
    };
    const draw = () => {
      box.replaceChildren(...inputs.map((item, at) => {
        const row = h(doc, 'details', { class: 'settings-agent' });
        const name = h(doc, 'strong');
        const id = h(doc, 'code', { class: 'settings-agent-id' });
        const program = h(doc, 'div', { class: 'settings-agent-command' });
        const summary = h(doc, 'summary', {},
          h(doc, 'span', { class: 'settings-agent-identity' }, name, id), program);
        row.append(summary);
        const updateSummary = () => {
          name.textContent = item.label.value || item.id.value || t('settings.agent_add');
          id.textContent = item.id.value;
          id.hidden = !item.label.value || !item.id.value;
          program.textContent = item.program.value ? t('settings.agent_command_summary', { command: item.program.value }) : '';
          program.hidden = !item.program.value;
        };
        updateSummary();
        for (const field of [item.id, item.label, item.program]) field.oninput = updateSummary;
        if (!item.id.value || !item.program.value) row.open = true;

        const identity = uiFieldGroup(doc, { columns: true });
        const launch = uiFieldGroup(doc, { legend: t('settings.agent_launch'), className: 'settings-agent-launch' });
        const options = uiFieldGroup(doc, { className: 'settings-agent-advanced' });
        for (const [field, labelKey, required] of AGENT_FIELDS) {
          if (scope === 'daemon' && field === 'ask') continue;
          if (scope !== 'daemon' && field === 'probe_args') continue;
          item[field].disabled = !writable;
          if (field === 'probe_args') item[field].placeholder = '--version';
          const layout = uiField(doc, item[field], {
            label: t(labelKey), required: required || (scope === 'daemon' && field === 'label'),
          });
          agentFields.set(item[field], layout);
          if (field === 'id' || field === 'label') identity.append(layout.caption);
          else if (field === 'program' || field === 'args') launch.append(layout.caption);
          else options.append(layout.caption);
        }
        launch.append(h(doc, 'p', { class: 'muted', text: t('settings.agent_launch_hint') }));
        if (scope === 'daemon') {
          const hintId = `settings-probe-args-${at}-hint`;
          item.probe_args.setAttribute('aria-describedby', hintId);
          options.append(h(doc, 'p', { id: hintId, class: 'muted', text: t('settings.agent_probe_hint') }));
        }
        row.append(identity, launch, options);
        if (scope === 'daemon' && writable) row.append(agentEnvironmentEditor(item.id));
        const known = (Array.isArray(value) ? value : []).find((agent) => agent && agent.id === item.id.value);
        if (known && Object.prototype.hasOwnProperty.call(known, 'available')) {
          row.append(h(doc, 'p', { class: 'muted', text: known.available ? t('settings.agent_available') : `${t('settings.agent_unavailable')}: ${probeLabel(known.reason)}` }));
        }
        const remove = h(doc, 'button', { type: 'button', class: 'danger', text: t('settings.agent_remove') });
        remove.addEventListener('click', () => {
          if (!win.confirm(t('settings.confirm_agent', { id: item.id.value || '—' }))) return;
          inputs.splice(at, 1);
          draw();
          publish();
        });
        if (writable) row.append(remove);
        return row;
      }));
      const add = h(doc, 'button', { type: 'button', text: t('settings.agent_add') });
      add.addEventListener('click', () => {
        const item = agentInputs(doc, scope);
        for (const [name] of AGENT_FIELDS) {
          item[name].addEventListener('input', publish);
          item[name].addEventListener('change', publish);
        }
        inputs.push(item);
        draw();
        publish();
      });
      if (writable) box.append(add);
    };
    for (const row of draft?.invalid?.[entry.key] ?? agentRows(value)) {
      const item = agentInputs(doc, scope);
      for (const [name] of AGENT_FIELDS) {
        item[name].value = row[name];
        item[name].addEventListener('input', publish);
        item[name].addEventListener('change', publish);
      }
      inputs.push(item);
    }
    draw();
    return box;
  }

  function isLocal(entry) {
    return Boolean(entry?.set && (entry.file === current.target.file ||
      (current.scope === 'daemon' && entry.origin === 'daemon')));
  }

  function confirmSettings(label, text, destructive = true) {
    return dialogs ? dialogs.confirm({ title: t(label), text, ok: t(label), cancel: t('settings.checkout_cancel'), destructive })
      : Promise.resolve(win.confirm(text));
  }

  function browseFolder(machine, path) {
    return dialogs.pickFolder(path, {
      machine,
      listFolders: machine === 'local' ? deps.projectsApi.fsList : (folder) => deps.projectsApi.daemonFolders(machine, folder),
    });
  }

  function renderRow(entry, customControl) {
    const value = shownValue(entry, draft);
    const writable = Boolean(current?.target?.writable && entry.editable);
    const reset = writable && entry.optional && entry.key !== 'agents' &&
      !(customControl && current.config?.voice === false)
      ? h(doc, 'button', { type: 'button', class: 'link-btn settings-reset', text: t('settings.reset'), title: t('settings.reset_hint') }) : null;
    let control;
    let field;
    const touchWith = (next) => touch(entry, next, control.value);
    if (customControl) {
      control = customControl;
    } else if (entry.key === 'agents') {
      control = agentsEditor(entry, value, writable);
    } else if (entry.kind === 'a' || entry.kind === 'o') {
      control = h(doc, 'textarea', { rows: 3, spellcheck: 'false' });
      control.value = JSON.stringify(value ?? {}, null, 1);
      control.addEventListener('input', () => {
        let parsed = null;
        try { parsed = JSON.parse(control.value); } catch { /* Invalid JSON stays in the field. */ }
        field.setInvalid(parsed === null);
        touchWith(parsed);
      });
    } else if (entry.key === 'default_daemon') {
      const bindings = checkoutResult?.ok ? checkoutResult.body : {};
      const options = [['', t('settings.daemon_automatic')], ...Object.keys(bindings ?? {}).map((id) =>
        [id, id === 'local' ? t('settings.scope_hub_daemon') : daemonDisplayName(daemons().find((item) => item.id === id) ?? { id })])];
      if (value && !options.some(([id]) => id === value)) options.push([value, t('settings.daemon_without_folder', { id: value })]);
      control = h(doc, 'select', {}, ...options.map(([id, label]) => h(doc, 'option', { value: id, text: label })));
      control.value = String(value ?? '');
      control.addEventListener('change', () => control.value ? touchWith(control.value) : resetValue());
    } else if (entry.key === 'store' || entry.key === 'default_agent') {
      const options = entry.key === 'store'
        ? [['files', t('settings.store_files')], ['pg', 'PostgreSQL']]
        : [['', t(current?.scope === 'project' ? 'settings.agent_inherit_hub' : 'settings.agent_default_hub')], ...agentChoices.map((agent) => [agent.id, agent.label && agent.label !== agent.id ? `${agent.label} · ${agent.id}` : agent.id])];
      if (value && !options.some(([id]) => id === value)) options.push([value, value]);
      control = h(doc, 'select', {}, ...options.map(([id, label]) => h(doc, 'option', { value: id, text: label })));
      control.value = String(value ?? '');
      control.addEventListener('change', () => control.value ? touchWith(control.value) : resetValue());
    } else if (entry.kind === 'parent_notifications') {
      control = h(doc, 'select', {}, ...NOTIFICATION_OPTIONS.map((name) => h(doc, 'option', { value: name, text: enumLabel(name) })));
      control.value = String(value ?? 'auto');
      control.addEventListener('change', () => touchWith(control.value));
    } else if (entry.kind === 'b') {
      control = h(doc, 'input', { type: 'checkbox' });
      control.checked = value === true;
      control.addEventListener('change', () => touchWith(control.checked));
    } else if (entry.kind === 'i') {
      control = h(doc, 'input', { type: 'text', inputmode: 'numeric', autocomplete: 'off' });
      control.value = controlText('i', value);
      control.addEventListener('input', () => touchWith(parseControl('i', control.value)));
    } else if (entry.kind === 's') {
      control = h(doc, 'input', { type: 'text', autocomplete: 'off', spellcheck: 'false' });
      const hasEdit = Object.hasOwn(draft?.values ?? {}, entry.key);
      control.value = entry.optional && !isLocal(entry) && !hasEdit && writable ? '' : controlText('s', value);
      if (entry.optional && !isLocal(entry) && writable) control.placeholder = controlText('s', entry.value);
      control.addEventListener('input', () => {
        const empty = control.value === '';
        field.setInvalid(empty && !entry.optional);
        touch(entry, empty ? null : control.value, control.value, false, empty && entry.optional);
      });
      control.addEventListener('blur', () => {
        if (!entry.optional || control.value !== '' || draft?.invalid?.[entry.key] !== '') return;
        const saved = current.entries.find((item) => item.key === entry.key);
        if (isLocal(saved) || pending) {
          resetValue();
        } else {
          delete draft.invalid[entry.key];
          persist();
        }
      });
    } else {
      control = h(doc, 'span', { class: 'muted', text: value === false ? t('settings.value_off') : JSON.stringify(value) });
    }
    const editableControl = ['INPUT', 'SELECT', 'TEXTAREA'].includes(control.tagName);
    if (!writable && editableControl) control.disabled = true;
    field = uiField(doc, control, {
      label: entry.key === 'agents' || !editableControl ? '' : entryLabel(entry.key),
      hint: entryHint(entry.key),
      id: editableControl ? `settings-${entry.key.replaceAll('_', '-')}` : '',
    });
    if (typeof draft?.invalid?.[entry.key] === 'string') {
      control.value = draft.invalid[entry.key];
      field.setInvalid(!(entry.kind === 's' && entry.optional));
    }
    const historyKey = `${settingsKey(askOf(selected))}:${entry.key}`;
    async function resetValue() {
      const previous = shownValue(entry, draft);
      touch(entry, null, null, true);
      resetHistory.set(historyKey, previous);
      updateRowMetadata();
      await flush();
      if (control.isConnected && !Object.hasOwn(draft?.values ?? {}, entry.key)) render();
    }
    if (reset) {
      resetButtons.set(entry.key, { button: reset, historyKey });
      reset.addEventListener('click', async () => {
        if (!resetHistory.has(historyKey)) { await resetValue(); return; }
        const previous = resetHistory.get(historyKey);
        resetHistory.delete(historyKey);
        touch(entry, previous, previous);
        updateRowMetadata();
        await flush();
        if (control.isConnected) render();
      });
    }
    const chooser = entry.key === 'worktree_root' && writable && dialogs
      ? uiFieldWithAction(doc, control, folderButton(askOf(selected).daemon || 'local', control),
        { label: entryLabel(entry.key), nameOnly: true }) : control;
    const path = settingsJsonPath(entry.key.split('.'));
    const keyLabel = h(doc, 'code', { class: 'set-source', text: path, title: path });
    keyLabels.set(entry.key, keyLabel);
    const title = field.caption ?? (entry.key === 'agents' ? null : h(doc, 'strong', { text: entryLabel(entry.key) }));
    const docs = entry.key === 'voice.language' ? h(doc, 'a', {
      href: 'https://github.com/ggml-org/whisper.cpp/blob/d1be6fde11ac6e0407606b4e42fe72d34add8037/src/whisper.cpp#L286',
      target: '_blank', rel: 'noopener noreferrer', text: t('settings.whisper_languages'),
    }) : null;
    return uiRow(doc, { 'data-key': entry.key, class: entry.key === 'agents' ? 'settings-agent-catalog' : '' },
      [title, field.description, docs, keyLabel], [chooser, field.message, reset]);
  }

  function persist() {
    drafts.write(settingsKey(askOf(selected)), draft);
    renderDraftBar();
  }

  function editDraft() {
    draft ||= { base: current.revision, values: {}, invalid: {} };
    draft.invalid ||= {};
    return draft;
  }

  function touch(entry, value, raw, removing = false, clearing = false) {
    if (!current?.target?.writable || !entry.editable || transitioning) return;
    editDraft();
    rejected.delete(entry.key);
    if (!removing) resetHistory.delete(`${settingsKey(askOf(selected))}:${entry.key}`);
    if (value === null && !removing) {
      delete draft.values[entry.key];
      draft.invalid[entry.key] = raw;
    } else {
      delete draft.invalid[entry.key];
      const saved = current.entries.find((item) => item.key === entry.key);
      if (!pending && !removing && isLocal(saved) && JSON.stringify(saved.value) === JSON.stringify(value)) delete draft.values[entry.key];
      else draft.values[entry.key] = value;
    }
    if (!stale) blocked = false;
    persist();
    if (stale) return;
    notice.textContent = clearing ? '' : value === null && !removing ? t(entry.kind === 's' ? 'settings.required' : 'settings.invalid_value') : t('settings.waiting');
    clearTimeout(timer);
    timer = setTimeout(flush, 650);
  }

  function updateRowMetadata() {
    for (const [key, label] of keyLabels) {
      label.hidden = !isLocal(current.entries.find((item) => item.key === key));
    }
    for (const [key, { button, historyKey }] of resetButtons) {
      const entry = current.entries.find((item) => item.key === key);
      const undo = resetHistory.has(historyKey);
      const fallback = undo ? resetHistory.get(historyKey) : entry?.fallback ?? '';
      const value = typeof fallback === 'boolean' ? t(fallback ? 'settings.value_on' : 'settings.value_off')
        : Array.isArray(fallback) ? (fallback.join(', ') || t('settings.reset_empty'))
          : (fallback === '' && key === 'default_agent'
            ? t(current.scope === 'project' ? 'settings.agent_inherit_hub' : 'settings.agent_default_hub')
            : fallback === '' && key === 'default_daemon' ? t('settings.daemon_automatic')
              : fallback === '' ? t('settings.reset_empty') : enumLabel(fallback));
      button.hidden = !undo && !isLocal(entry);
      button.classList.toggle('settings-restore', undo);
      button.textContent = undo ? t('settings.restore_previous', { value }) : t('settings.reset_value', { value });
    }
  }

  function renderDraftBar() {
    draftBar.replaceChildren();
    const project = askOf(selected).project;
    const failedEnv = projectEnvDrafts.get(project)?.failed;
    const showSettingsDraft = hasDraft(draft) && (mode === 'json' || blocked || stale || rejected.size || Object.keys(draft.invalid ?? {}).length);
    if (!failedEnv && !showSettingsDraft) return;
    const drop = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('settings.drop_draft') });
    drop.addEventListener('click', () => {
      if (pending || projectEnvWrite || transitioning) return;
      clearTimeout(timer);
      clearTimeout(projectEnvTimer);
      if (failedEnv) projectEnvDrafts.delete(project);
      draft = null;
      stale = null;
      blocked = false;
      persist();
      select(selected, true);
    });
    draftBar.append(h(doc, 'span', { text: t('settings.draft_bar') }), drop);
  }

  function renderJson() {
    const editor = h(doc, 'textarea', { class: 'settings-json', spellcheck: 'false', 'aria-label': 'JSON' });
    editor.value = draft?.raw ?? JSON.stringify(current.config, null, 2);
    editor.addEventListener('input', () => {
      editDraft().raw = editor.value;
      persist();
      if (!stale) notice.textContent = t('settings.json_unsaved');
    });
    const save = h(doc, 'button', { type: 'button', class: 'primary', text: t('settings.save') });
    save.addEventListener('click', async () => {
      if (pending || stale || transitioning || draft?.raw === undefined) return;
      let config;
      try {
        config = JSON.parse(draft.raw);
        if (!config || Array.isArray(config) || typeof config !== 'object') throw new Error();
      } catch {
        notice.textContent = t('settings.json_invalid');
        editor.setAttribute('aria-invalid', 'true');
        return;
      }
      editor.removeAttribute('aria-invalid');
      const raw = draft.raw;
      await runWrite(() => api.replace(askOf(selected), config, draft.base), () => {
        if (draft.raw === raw) {
          delete draft.raw;
          editor.value = JSON.stringify(current.config, null, 2);
        }
      });
    });
    const projectAgent = current.entries.some((entry) => entry.key === 'default_agent' && entry.editable);
    const hiddenFields = current.scope === 'project'
      ? (projectAgent ? 'settings.json_hint_project_agent' : 'settings.json_hint_project')
      : 'settings.json_hint_hidden';
    const hint = t('settings.json_hint') + ' ' + t(hiddenFields);
    const { description } = uiField(doc, editor, { nameOnly: true, label: 'JSON', id: 'settings-json-editor', hint });
    rows.replaceChildren(uiFieldGroup(doc, { className: 'settings-json-editor' }, description, editor));
    actions.append(save);
  }

  function folderButton(machine, input) {
    const browse = h(doc, 'button', { type: 'button', text: t('settings.browse_folder') });
    browse.addEventListener('click', async () => {
      const path = await browseFolder(typeof machine === 'function' ? machine() : machine, input.value);
      if (!path || !input.isConnected) return;
      input.value = path;
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
      input.focus();
    });
    return browse;
  }

  function checkoutPanel(project) {
    const title = t('settings.checkouts');
    const section = { className: 'settings-checkouts', accessibleName: title };
    if (!checkoutResult?.ok) {
      return uiSection(doc, title, [h(doc, 'p', { class: 'plate', text: checkoutResult?.error ?? t('settings.loading') })],
        { ...section, framed: false });
    }

    const bindings = checkoutResult.body ?? {};
    const machines = new Map(daemons().filter((machine) => !['revoked', 'expired'].includes(machine.status)).map((machine) => [machine.id, machine]));
    machines.set('local', { id: 'local', update_mode: 'hub-binary' });
    const label = (id) => id === 'local' ? t('settings.scope_hub_daemon') : daemonDisplayName(machines.get(id) ?? { id });
    const feedback = h(doc, 'p', { role: 'status' });
    const table = h(doc, 'table', {});
    table.append(h(doc, 'thead', {}, h(doc, 'tr', {},
      h(doc, 'th', { scope: 'col', text: t('settings.checkout_machine') }),
      h(doc, 'th', { scope: 'col', text: t('settings.checkout_folder') }),
      h(doc, 'td'))));
    const body = h(doc, 'tbody');
    table.append(body);
    const button = (text, action, className = 'link-btn') => {
      const control = h(doc, 'button', { type: 'button', class: className, text });
      control.addEventListener('click', action);
      return control;
    };

    async function change(daemon, path) {
      if (checkoutWrite || transitioning) return;
      const at = generation;
      panel.inert = true;
      feedback.textContent = t('settings.saving');
      const write = async () => {
        const result = await deps.changeCheckout(project, daemon, path);
        if (!result.ok) {
          feedback.textContent = result.error;
          return;
        }
        const updated = await deps.checkouts(project);
        if (at === generation && panel.isConnected) {
          checkoutResult = updated;
          render();
          notice.textContent = t('settings.saved');
        }
      };
      checkoutWrite = write();
      try { await checkoutWrite; } finally { checkoutWrite = null; panel.inert = false; }
    }

    async function chooseFolder(id, previous = '') {
      const path = await browseFolder(id, previous);
      if (path && path !== previous && panel.isConnected) await change(id, path);
    }

    for (const [id, binding] of Object.entries(bindings)) {
      const actions = dialogs ? [button(t('settings.checkout_replace'), () => chooseFolder(id, binding.path))] : [];
      actions.push(button(t('settings.checkout_remove'), async () => {
        if (await confirmSettings('settings.checkout_remove', t('settings.checkout_confirm_remove', { machine: label(id), path: binding.path }))) change(id, null);
      }, 'link-btn danger'));
      body.append(h(doc, 'tr', {}, h(doc, 'th', { scope: 'row', text: label(id) }),
        h(doc, 'td', {}, h(doc, 'code', { text: binding.path })),
        h(doc, 'td', { class: 'settings-checkout-actions' }, ...actions)));
    }
    const content = [table];
    if (!Object.keys(bindings).length) content.push(h(doc, 'p', { class: 'muted', text: t('settings.checkout_empty') }));
    const free = [...machines.keys()].filter((id) => !Object.hasOwn(bindings, id));
    if (dialogs && free.length) content.push(button(t('settings.checkout_add'), async () => {
      const id = free.length === 1 ? free[0] : await dialogs.chooseFromList(t('settings.checkout_choose_daemon'),
        free.map((value) => ({ value, label: label(value) })));
      if (id && panel.isConnected) await chooseFolder(id);
    }));
    content.push(feedback);
    const panel = uiSection(doc, title, content, { ...section, contentClass: 'settings-checkout-content' });
    return panel;
  }

  function parameterGroups(entries) {
    const groups = new Map();
    for (const entry of entries) {
      const key = entry.key;
      if (key === 'project_env') continue;
      if (selected === 'hub' && ['voice', 'voice.model'].includes(key) && api.speechModel) continue;
      const title = key === 'agents' ? t('key.agents')
        : key === 'voice' || key.startsWith('voice.') ? t('settings.group_voice')
          : key === 'port' || key === 'store' ? t('settings.group_connection')
            : t('settings.group_launch');
      if (!groups.has(title)) groups.set(title, []);
      groups.get(title).push(renderRow(entry));
    }
    if (selected === 'hub' && current && api.speechModel) {
      const entry = entries.find((item) => item.key === 'voice.model');
      if (entry) {
        const disabled = current.config?.voice === false;
        speechSelected = (disabled && speechBeforeEnable) || shownValue(entry, draft) || entry.value;
        speechChoice = h(doc, 'select');
        speechChoice.addEventListener('change', () => {
          speechSelected = speechChoice.value;
          if (disabled) speechBeforeEnable = speechSelected;
          else touch(entry, speechSelected, speechSelected);
          drawSpeech();
          refreshSpeech(speechSelected);
        });
        const voice = t('settings.group_voice');
        const enabled = uiRow(doc, { 'data-key': 'voice', class: 'settings-switch-row' },
          [h(doc, 'strong', { text: t('settings.speech_enabled') })], [speechSwitch]);
        groups.set(voice, [renderRow(entry, speechChoice), speechPanel, ...(groups.get(voice) ?? []), enabled]);
        drawSpeech();
        if (!speechTimers.has(speechSelected)) refreshSpeech(speechSelected);
      }
    }
    return [...groups].map(([title, children]) => uiSection(doc, title, children, { framed: title !== t('key.agents') }));
  }

  function render(loading = false) {
    renderNav();
    renderDraftBar();
    modes.replaceChildren();
    modes.removeAttribute('role');
    modes.removeAttribute('aria-label');
    rows.removeAttribute('role');
    rows.removeAttribute('aria-labelledby');
    actions.replaceChildren(reload, close);
    reload.hidden = false;
    reload.textContent = t(selected === 'agents' ? 'settings.reload_status' : 'settings.reload');
    resetButtons.clear();
    keyLabels.clear();
    if (selected === 'agents') { renderCatalog(loading); return; }
    renderHead(current?.target ?? null, current?.restart_required ?? false);
    searchField.hidden = mode === 'json' || !current;
    if (isCollection(selected)) {
      reload.hidden = true;
      renderCollection();
      return;
    }
    const views = ['form'];
    if (selected.startsWith('daemon:') && current?.entries.some((entry) => entry.key === 'agents')) views.push('agents');
    if (current?.target?.writable && current.config && api.replace) views.push('json');
    if (views.length > 1) {
      modes.setAttribute('role', 'tablist');
      modes.setAttribute('aria-label', t('settings.view_modes'));
      rows.setAttribute('role', 'tabpanel');
      rows.setAttribute('aria-labelledby', 'settings-mode-' + mode);
      for (const [index, choice] of views.entries()) {
        const button = h(doc, 'button', { type: 'button', role: 'tab', id: 'settings-mode-' + choice,
          'aria-selected': String(mode === choice), 'aria-controls': 'settings-mode-panel', tabindex: mode === choice ? '0' : '-1',
          text: choice === 'form' ? t('settings.form') : choice === 'agents' ? t('key.agents') : 'JSON' });
        button.addEventListener('keydown', (event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? views[0] : event.key === 'End' ? views.at(-1)
            : views[(index + (event.key === 'ArrowLeft' ? -1 : 1) + views.length) % views.length];
          const target = modes.querySelector('#settings-mode-' + next);
          button.tabIndex = -1;
          target.tabIndex = 0;
          target.focus();
        });
        button.addEventListener('click', async (event) => {
          if (mode === choice || transitioning) return;
          transitioning = true;
          rows.inert = true;
          await flush();
          transitioning = false;
          rows.inert = false;
          if (Object.keys(draft?.values ?? {}).length || Object.keys(draft?.invalid ?? {}).length || draft?.raw !== undefined) {
            notice.textContent = t('settings.finish_draft');
            return;
          }
          mode = choice;
          filter = search.value = '';
          render();
          if (event.detail === 0) modes.querySelector('#settings-mode-' + choice)?.focus();
        });
        modes.append(button);
      }
    }
    const isProject = selected.startsWith('project:');
    let danger = null;
    if (isProject && deps.removeProject) {
      const button = h(doc, 'button', { type: 'button', class: 'danger', text: t('settings.remove_project') });
      button.addEventListener('click', removeProject);
      danger = uiSection(doc, t('settings.group_danger'), [h(doc, 'div', { class: 'settings-danger-row' },
        h(doc, 'p', { class: 'muted', text: t('settings.remove_project_hint') }), button)]);
    }
    if (mode === 'json' && current?.config) {
      renderJson();
      if (danger) rows.append(danger);
      return;
    }
    const allEntries = current?.entries ?? [];
    const daemon = selected.startsWith('daemon:');
    const entries = allEntries.filter((entry) => (!isProject || entry.key === 'default_daemon')
      && (!daemon || (entry.key === 'agents') === (mode === 'agents')));
    const panel = isProject && deps.checkouts ? checkoutPanel(askOf(selected).project) : null;
    const environment = isProject && dialogs ? projectEnvironment(askOf(selected).project)
      : daemon && mode === 'form' && current?.target?.writable ? uiSection(doc, t('settings.daemon_environment'), [
        environmentEditor(t('settings.daemon_environment'), (text) => savePrivateEnvironment('env', text), current.config?.env),
      ]) : null;
    rows.replaceChildren(...kids(panel, environment, ...parameterGroups(entries), danger,
      !loading && !entries.length && !panel ? h(doc, 'p', { class: 'muted', text: t('settings.empty') }) : null));
    updateRowMetadata();
    applyFilter();
  }

  function environmentEditor(label, save, initial) {
    const input = h(doc, 'textarea', { rows: 4, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
      'aria-label': label });
    input.value = typeof initial === 'string' ? initial : '';
    const field = uiField(doc, input, { hint: t('settings.daemon_env_values') });
    const button = h(doc, 'button', { type: 'button', text: t('settings.save') });
    const message = h(doc, 'p', { class: 'muted', role: 'status' });
    button.addEventListener('click', async () => {
      button.disabled = true;
      input.disabled = true;
      try {
        const result = await save(input.value);
        message.textContent = result.ok ? t('settings.saved') : result.error;
      } finally {
        input.disabled = false;
        button.disabled = false;
      }
    });
    return uiFieldGroup(doc, { className: 'settings-env-editor' }, input, field.description, message, uiActions(doc, button));
  }

  function agentEnvironmentText(id) {
    const config = current?.config;
    const agents = config?.agents;
    const agent = Array.isArray(agents) ? agents.find((item) => item?.id === id) : agents?.[id];
    const env = config?.agent_environments?.[id] ?? agent?.env ?? {};
    return Object.entries(env).map(([name, value]) => {
      const text = String(value);
      const formatted = /^[^\s"'\\#]*$/.test(text) ? text : JSON.stringify(text);
      return name + '=' + formatted;
    }).join('\n');
  }

  function agentEnvironmentEditor(agentId) {
    const input = h(doc, 'textarea', { rows: 4, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
    const field = uiField(doc, input, { label: t('settings.agent_env_values'), hint: t('settings.agent_env_autosave') });
    const clear = h(doc, 'button', { type: 'button', class: 'link-btn danger settings-clear-agent-env', text: t('settings.env_clear') });
    const target = askOf(selected);
    input.value = agentEnvironmentEdits.get(target.daemon)?.get(agentId.value)?.text ?? agentEnvironmentText(agentId.value);
    function queue(text, merge) {
      const edits = agentEnvironmentEdits.get(target.daemon) ?? new Map();
      edits.set(agentId.value, { text, merge });
      agentEnvironmentEdits.set(target.daemon, edits);
      if (!stale) blocked = false;
      notice.textContent = t('settings.waiting');
      clearTimeout(agentEnvironmentTimer);
      agentEnvironmentTimer = setTimeout(flush, 650);
    }
    input.addEventListener('input', () => {
      if (!input.value.trim()) {
        agentEnvironmentEdits.get(target.daemon)?.delete(agentId.value);
        return;
      }
      queue(input.value, false);
    });
    clear.addEventListener('click', async () => {
      if (!await confirmSettings('settings.env_clear', t('settings.env_clear_confirm'))) return;
      input.value = '';
      queue('', false);
      await flush();
    });
    return uiFieldGroup(doc, { className: 'settings-agent-env-editor' }, field.caption, field.description, clear);
  }

  async function flushAgentEnvironment() {
    clearTimeout(agentEnvironmentTimer);
    const target = askOf(selected);
    const edits = agentEnvironmentEdits.get(target.daemon);
    if (!edits || hasDraft(draft)) return;
    for (const [id, edit] of edits) {
      if (edit.failed || stale) continue;
      editDraft();
      const ok = await runWrite(() => api.change(target, 'agent_env', { id, text: edit.text, merge: edit.merge }, current.revision), () => {});
      if (edits.get(id) !== edit) continue;
      if (!ok) { edit.failed = true; break; }
      edits.delete(id);
    }
    if (!edits.size) agentEnvironmentEdits.delete(target.daemon);
  }

  async function savePrivateEnvironment(key, value) {
    const at = generation;
    const target = askOf(selected);
    await flush();
    if (at !== generation || transitioning || stale || pending || hasDraft(draft)) {
      return { ok: false, error: t('settings.finish_draft') };
    }
    const base = current.revision;
    editDraft();
    return { ok: await runWrite(() => api.change(target, key, value, base), () => {}), error: notice.textContent };
  }

  function projectEnvironment(project) {
    const result = projectInfo;
    if (!result?.ok) return result ? uiSection(doc, t('project.env'), [
      h(doc, 'p', { class: 'plate', text: result.error }),
    ], { framed: false }) : null;
    const saved = result.project.env;
    const input = h(doc, 'textarea', { rows: 4, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
      'aria-label': t('project.env') });
    input.value = projectEnvDrafts.get(project)?.text ?? saved;
    input.addEventListener('input', () => {
      const base = projectEnvDrafts.get(project)?.base ?? result.project.env;
      projectEnvDrafts.set(project, { base, text: input.value });
      renderDraftBar();
      notice.textContent = t('settings.waiting');
      clearTimeout(projectEnvTimer);
      projectEnvTimer = setTimeout(() => flushProjectEnvironment(project, result), 650);
    });
    return uiSection(doc, t('project.env'), [uiFieldGroup(doc, { className: 'settings-env-editor' }, input,
      h(doc, 'p', { class: 'muted', text: t('settings.project_env_values') }))]);
  }

  async function flushProjectEnvironment(project, info) {
    clearTimeout(projectEnvTimer);
    if (projectEnvWrite) await projectEnvWrite;
    const edit = projectEnvDrafts.get(project);
    if (!edit || edit.failed || !info?.ok) return;
    if (edit.text === edit.base) { projectEnvDrafts.delete(project); return; }
    const write = async () => {
      notice.textContent = t('settings.saving');
      const result = await deps.projectsApi.update(project, { env: edit.text, base_env: edit.base });
      const latest = projectEnvDrafts.get(project);
      if (result.ok) {
        info.project.env = edit.text;
        if (latest === edit) projectEnvDrafts.delete(project);
        else if (latest) latest.base = edit.text;
      } else if (latest) { latest.failed = true; latest.error = result.error; }
      if (selected === 'project:' + project) {
        notice.textContent = result.ok ? t('settings.saved') : result.error;
        renderDraftBar();
      }
    };
    projectEnvWrite = write();
    try { await projectEnvWrite; } finally { projectEnvWrite = null; }
    if (projectEnvDrafts.get(project) !== edit) await flushProjectEnvironment(project, info);
  }

  function applyFilter() {
    for (const row of rows.querySelectorAll('[data-key]')) {
      const key = row.getAttribute('data-key');
      row.hidden = Boolean(filter && !entryLabel(key).toLowerCase().includes(filter) && !key.toLowerCase().includes(filter));
    }
    if (rows.contains(speechPanel)) speechPanel.hidden = speechChoice.closest('.ui-row').hidden;
    for (const section of rows.querySelectorAll('.ui-section')) {
      const fields = [...section.querySelectorAll('[data-key]')];
      section.hidden = fields.length > 0 && fields.every((field) => field.hidden);
    }
  }

  function renderCatalog(loading) {
    renderHead(null, false);
    searchField.hidden = true;
    const local = sections().find(({ id }) => id === 'daemon:local');
    const hub = h(doc, 'button', { type: 'button', class: 'link-btn settings-diagnostics-link', text: local ? t('settings.diagnostics_local_config') : t('settings.scope_hub') });
    hub.addEventListener('click', () => select(local?.id ?? 'hub'));
    const top = [h(doc, 'div', {}, h(doc, 'p', { class: 'muted', text: t('settings.agents_hint') }), hub)];
    const agents = catalog?.agents ?? [];
    const keyOf = (item) => `${item.id}:${item.archived ? item.status : 'current'}`;
    const machineName = (item) => daemonDisplayName((!item.archived && daemons().find((candidate) => candidate.id === item.id)) || item);
    const columns = [...new Map(agents.flatMap((agent) => (agent.daemons ?? []).map((item) => [keyOf(item), item]))).values()];
    function agentInfo(agent) {
      return [
        h(doc, 'strong', { text: agent.label || agent.id }),
        h(doc, 'div', { class: 'muted', text: agent.id }),
        agent.in_hub ? null : h(doc, 'span', { class: 'chip', text: t('settings.not_in_hub') }),
      ];
    }
    function machineState(item, showMachine) {
      if (!item) return h(doc, 'span', { class: 'muted', text: t('settings.diagnostics_unreported') });
      const section = `daemon:${item.id}`;
      const details = item.probe ? probeLabel(item.probe) : reasonLabel(item.reason);
      const open = !item.can_start && !item.archived && sections().some(({ id }) => id === section)
        ? h(doc, 'button', { type: 'button', class: 'link-btn', text: t('settings.diagnostics_edit') }) : null;
      open?.addEventListener('click', () => select(section));
      return h(doc, 'div', { class: 'settings-agent-status' },
        showMachine ? h(doc, 'strong', { text: machineName(item) }) : null,
        h(doc, 'span', { class: item.can_start ? 'settings-can' : 'settings-cannot',
          text: item.can_start ? t('settings.can_start')
            : `${item.archived ? t('settings.archive') + ' · ' : ''}${details}` }),
        open);
    }
    if (!agents.length) {
      rows.replaceChildren(top[0], !loading ? h(doc, 'p', { class: 'muted', text: t('settings.empty') }) : h(doc, 'div'));
      return;
    }
    const matrix = h(doc, 'table', { 'aria-label': t('settings.scope_agents') },
      h(doc, 'thead', {}, h(doc, 'tr', {}, h(doc, 'th', { scope: 'col', text: t('settings.diagnostics_agent') }),
        ...columns.map((item) => h(doc, 'th', { scope: 'col' }, machineName(item),
          item.archived ? h(doc, 'small', { text: t('settings.archive') }) : null)))),
      h(doc, 'tbody', {}, ...agents.map((agent) => {
        const states = new Map((agent.daemons ?? []).map((item) => [keyOf(item), item]));
        return h(doc, 'tr', {}, h(doc, 'th', { scope: 'row' }, ...agentInfo(agent)),
          ...columns.map((item) => h(doc, 'td', {}, machineState(states.get(keyOf(item)), false))));
      })));
    const cards = agents.map((agent) => uiRow(doc, { class: 'settings-agent-row', 'data-agent': agent.id },
      agentInfo(agent), (agent.daemons ?? []).map((item) => machineState(item, true))));
    rows.replaceChildren(top[0], uiSection(doc, null, [matrix], { className: 'settings-diagnostics-matrix' }),
      uiSection(doc, null, cards, { className: 'settings-diagnostics-cards' }));
  }

  async function runWrite(request, committed, invalid) {
    notice.textContent = t('settings.saving');
    const write = async () => {
      const result = await request();
      if (result.ok) {
        current = result.body;
        committed();
        draft.base = current.revision;
        persist();
        if (mode === 'form') updateRowMetadata();
        renderHead(current.target, current.restart_required);
        const problem = [...rejected.values()][0];
        notice.textContent = problem || Object.keys(draft.invalid ?? {}).length ? `${t('settings.invalid_value')} ${problem ?? ''}` : t('settings.saved');
      } else {
        if (result.code === 'invalid_value' && invalid) invalid(result.error);
        else blocked = true;
        stale = result.code === 'settings_changed';
        renderDraftBar();
        notice.textContent = stale ? t('settings.changed_outside', { file: current.target.file })
          : `${result.code === 'invalid_value' ? t('settings.invalid_value') : t('settings.draft_kept')} ${result.error}`;
      }
      return result.ok;
    };
    pending = write();
    try { return await pending; } finally { pending = null; }
  }

  async function flush() {
    clearTimeout(timer);
    if (selected.startsWith('project:')) await flushProjectEnvironment(askOf(selected).project, projectInfo);
    if (pending) await pending;
    if (blocked || stale || !current?.target?.writable || mode === 'json') return;
    while (!pending && !blocked) {
      const change = Object.entries(draft?.values ?? {}).find(([key]) => !rejected.has(key));
      if (!change) break;
      const [key, value] = change;
      await runWrite(() => api.change(askOf(selected), key, value, draft.base), () => {
        if (draft.values[key] === value) delete draft.values[key];
        if (value === null && !Object.hasOwn(draft.values, key) && !draft.invalid?.[key] && !transitioning) {
          const saved = current.entries.find((entry) => entry.key === key);
          const row = Array.from(rows.querySelectorAll('[data-key]')).find((node) => node.getAttribute('data-key') === key);
          if (saved && row && !(key === 'voice.model' && api.speechModel)) {
            const updated = renderRow(saved);
            row.replaceChildren(...updated.children);
          }
        }
      }, (error) => {
        if (draft.values[key] === value) rejected.set(key, error);
      });
    }
    if (!pending && !stale && selected.startsWith('daemon:')) await flushAgentEnvironment();
  }

  async function select(id, refresh = false) {
    if (!refresh && selected === id && current && !transitioning) return;
    const keepMode = refresh && selected === id ? mode : 'form';
    loadingCover.hidden = false;
    for (const element of [head, searchField, draftBar]) element.inert = true;
    if (rows.contains?.(doc.activeElement)) doc.activeElement.blur();
    const at = ++generation;
    transitioning = true;
    rows.inert = true;
    await flush();
    if (checkoutWrite) await checkoutWrite;
    if (at !== generation) return;
    const ask = askOf(id);
    const [result, checkouts, choices, projectDetail] = await Promise.all([
      isCollection(id) ? { ok: true, body: null } : id === 'agents' ? api.catalog() : api.read(ask),
      ask.scope === 'project' && deps.checkouts ? deps.checkouts(ask.project) : null,
      id !== 'agents' && (ask.scope === 'hub' || ask.scope === 'project') && deps.projectsApi ? api.catalog() : null,
      ask.scope === 'project' && deps.projectsApi ? deps.projectsApi.get(ask.project) : null,
    ]);
    if (at !== generation || !dialog.open) return;
    selected = id;
    filter = '';
    search.value = '';
    checkoutResult = checkouts;
    projectInfo = projectDetail;
    agentChoices = choices?.body?.agents ?? [];
    loadingCover.hidden = true;
    for (const element of [head, searchField, draftBar]) element.inert = false;
    rejected.clear();
    current = id !== 'agents' && result.ok ? result.body : null;
    catalog = id === 'agents' && result.ok ? result.body : null;
    draft = id === 'agents' || isCollection(id) ? null : drafts.read(settingsKey(askOf(id)));
    mode = current?.config && draft?.raw !== undefined ? 'json' : keepMode;
    stale = Boolean(current && hasDraft(draft) && draft.base !== current.revision);
    blocked = !refresh;
    transitioning = false;
    rows.inert = false;
    notice.textContent = !result.ok ? `${hasDraft(draft) ? t('settings.draft_kept') : t('settings.load_failed')} ${result.error}` :
      stale ? t('settings.changed_outside', { file: current.target.file }) :
      projectEnvDrafts.get(ask.project)?.error ?? (hasDraft(draft) ? t('settings.draft_kept') : '');
    render();
    if (refresh) flush();
  }

  async function closeSettings() {
    if (close.disabled) return;
    if (rows.contains?.(doc.activeElement)) doc.activeElement.blur();
    const at = ++generation;
    transitioning = true;
    rows.inert = true;
    await flush();
    if (checkoutWrite) await checkoutWrite;
    if (at === generation) dialog.close();
  }

  async function removeProject() {
    if (transitioning || checkoutWrite) return;
    const { project } = askOf(selected);
    const name = projects().find((item) => item.id === project)?.name || project;
    if (!win.confirm(t('settings.confirm_project', { name }))) return;
    transitioning = true;
    rows.inert = true;
    nav.inert = true;
    close.disabled = reload.disabled = true;
    try {
      await flush();
      if (hasDraft(draft) || projectEnvDrafts.has(project)) {
        notice.textContent = t('settings.finish_draft');
        return;
      }
      const result = await deps.removeProject(project);
      if (result.ok) {
        drafts.write(settingsKey(askOf(selected)), null);
        draft = null;
        current = null;
        await select('hub', true);
        notice.textContent = t('settings.project_removed');
      } else notice.textContent = result.error;
    } finally {
      transitioning = false;
      rows.inert = nav.inert = false;
      close.disabled = reload.disabled = false;
    }
  }

  search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); applyFilter(); });
  reload.addEventListener('click', () => select(selected, true));

  return {
    open(id = 'hub', section = '') {
      if (dialog.open) return;
      selected = id;
      current = catalog = draft = null;
      notice.textContent = '';
      filter = '';
      search.value = '';
      render(true);
      dialog.showModal();
      select(id).then(() => {
        if (!section || !dialog.open || selected !== id) return;
        if (section === 'voice' && rows.contains(speechPanel)) {
          speechChoice.closest('.ui-row')?.scrollIntoView({ block: 'start' });
          return;
        }
        const fields = [...rows.querySelectorAll('[data-key]')];
        const exact = fields.find((field) => field.getAttribute('data-key') === section);
        const firstChild = fields.find((field) => field.getAttribute('data-key').startsWith(section + '.'));
        (exact ?? firstChild)?.scrollIntoView({ block: 'nearest' });
      });
    },
    render,
  };
}
