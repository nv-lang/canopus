// settings.js — единый экран настроек пульта (задача 364): области «Экземпляр хаба», «Проект», «Демон» и каталог агентов.
// Что делает: читает документ области (действующее значение, источник, область записи, нужен ли перезапуск), держит черновик
// правок в localStorage (черновик переживает перезагрузку, отказ проверки и недоступного демона), пишет один ключ с ревизией,
// которую прочли, и не даёт устаревшему черновику затереть более свежую правку (409 settings_changed показывает свежий документ,
// черновик остаётся). Чего не делает: не знает секретов (сервер их не выдаёт) и не пишет ничего без подтверждения владельца.
// Образец навигации и плотности — настройки BB; оформление — Канопуса.
import { h } from './dom.js';
import { t } from './strings.js';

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
    catalog: (project = '') => call(project ? `/api/settings/agents?project=${encodeURIComponent(project)}` : '/api/settings/agents', { cache: 'no-store' }),
    change: (ask, key, value, base) => call(settingsUrl(ask), {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value, base }),
    }),
  };
}

/** Черновик в localStorage: { base, values: {ключ: значение} }; хранилище недоступно — черновик живёт до закрытия страницы. */
export function createDraftStore(storage) {
  const read = (key) => {
    try {
      const text = storage?.getItem(DRAFT_PREFIX + key);
      const draft = text ? JSON.parse(text) : null;
      return draft && typeof draft === 'object' && draft.values && typeof draft.values === 'object' ? { base: draft.base ?? '', values: draft.values } : null;
    } catch { return null; }
  };
  const write = (key, draft) => {
    try {
      if (draft && Object.keys(draft.values).length) storage?.setItem(DRAFT_PREFIX + key, JSON.stringify(draft));
      else storage?.removeItem(DRAFT_PREFIX + key);
    } catch { /* приватный режим: черновик держится в памяти */ }
  };
  return { read, write };
}

/** Действующее значение с учётом черновика: черновик новее документа, пока не записан или не сброшен. */
export function shownValue(entry, draft) {
  return draft && Object.prototype.hasOwnProperty.call(draft.values, entry.key) ? draft.values[entry.key] : entry.value;
}

export function entryIsDirty(entry, draft) {
  return draft ? Object.prototype.hasOwnProperty.call(draft.values, entry.key) && JSON.stringify(draft.values[entry.key]) !== JSON.stringify(entry.value) : false;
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
      if (value === undefined || value === null || value === '') { if (name === 'id' || name === 'program') problems.push([at, name]); continue; }
      if (name === 'args' || name === 'probe_args') { const list = parseList(value); if (list.length) agent[name] = list; }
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
  'key.daemon_sources': 'key.daemon_sources', 'key.worktree_root': 'key.worktree_root', 'key.project_env': 'key.project_env', 'key.voice': 'key.voice',
};

const KEY_HINT = {
  'key.port': 'hint.port', 'key.store': 'hint.store', 'key.voice.language': 'hint.voice.language', 'key.voice.model': 'hint.voice.model',
  'key.parent_notifications': 'hint.parent_notifications', 'key.agents': 'hint.agents', 'key.default_daemon': 'hint.default_daemon',
  'key.daemon_sources': 'hint.daemon_sources', 'key.worktree_root': 'hint.worktree_root', 'key.project_env': 'hint.project_env', 'key.voice': 'hint.voice',
};

export function entryLabel(key) { return t(KEY_LABEL[`key.${key}`] ?? 'settings.key_unknown'); }
export function entryHint(key) { return t(KEY_HINT[`key.${key}`] ?? 'settings.hint_unknown'); }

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
  const drafts = deps.drafts || createDraftStore(win.localStorage);
  const dialog = h(doc, 'dialog', { class: 'dialog modal settings', 'aria-labelledby': 'settings-title' });
  const nav = h(doc, 'nav', { class: 'settings-nav', 'aria-label': t('settings.nav') });
  const head = h(doc, 'div', { class: 'settings-head' });
  const search = h(doc, 'input', { type: 'search', placeholder: t('settings.search'), 'aria-label': t('settings.search'), autocomplete: 'off' });
  const rows = h(doc, 'div', { class: 'settings-rows' });
  const notice = h(doc, 'p', { role: 'status', 'aria-live': 'polite' });
  const reload = h(doc, 'button', { type: 'button', text: t('settings.reload') });
  const close = h(doc, 'button', { type: 'button', text: t('daemon.close') });
  close.addEventListener('click', () => dialog.close());
  dialog.append(h(doc, 'h3', { id: 'settings-title', text: t('settings.title') }),
    h(doc, 'div', { class: 'settings-body' }, nav, h(doc, 'div', { class: 'settings-main' }, head, search, rows, notice)),
    h(doc, 'div', { class: 'actions' }, reload, close));
  doc.body.append(dialog);

  let selected = 'hub';
  let current = null;
  let catalog = null;
  let draft = null;
  let stale = null;
  let busy = false;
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
    for (const machine of daemons()) list.push({ id: `daemon:${machine.id}`, label: t('settings.scope_daemon', { id: machine.id }) });
    list.push({ id: 'agents', label: t('settings.scope_agents') });
    return list;
  }

  function renderNav() {
    nav.replaceChildren(...sections().map((section) => {
      const button = h(doc, 'button', {
        type: 'button', class: 'settings-nav-item', 'data-id': section.id,
        'aria-current': section.id === selected ? 'page' : 'false',
      }, section.label);
      const saved = section.id !== 'agents' ? drafts.read(settingsKey(askOf(section.id))) : null;
      if (saved && Object.keys(saved.values).length) button.append(h(doc, 'span', { class: 'settings-dirty', title: t('settings.has_draft') }));
      button.addEventListener('click', () => select(section.id));
      return button;
    }));
  }

  function renderHead(target, restart) {
    head.replaceChildren(...kids(
      h(doc, 'h4', { text: sections().find((section) => section.id === selected)?.label ?? '' }),
      target ? h(doc, 'p', { class: 'muted', text: t('settings.write_to', { file: target.file, origin: originLabel(target.origin) }) }) : null,
      target && !target.writable ? h(doc, 'p', { class: 'plate', text: target.reason || t('settings.readonly') }) : null,
      restart ? h(doc, 'p', { class: 'muted', text: t(current?.scope === 'daemon' ? 'settings.restart_hint_daemon' : 'settings.restart_hint') }) : null,
    ));
  }

  /** Редактор списка агентов: значение пересобирается из полей при каждом изменении. */
  function agentsEditor(entry, value, save) {
    const scope = askOf(selected).scope;
    const box = h(doc, 'div', { class: 'settings-agents' });
    const inputs = [];
    const publish = () => {
      const built = agentValues(inputs, scope);
      for (const item of inputs) for (const [name] of AGENT_FIELDS) item[name].setAttribute('aria-invalid', 'false');
      for (const [at, name] of built.problems) inputs[at]?.[name]?.setAttribute('aria-invalid', 'true');
      touch(entry, built.problems.length ? null : built.agents, save);
    };
    const draw = () => {
      box.replaceChildren(...inputs.map((item, at) => {
        const row = h(doc, 'div', { class: 'settings-agent' });
        for (const [name, labelKey, required] of AGENT_FIELDS) {
          if (scope === 'daemon' && name === 'ask') continue;
          if (scope !== 'daemon' && name === 'probe_args') continue;
          row.append(h(doc, 'label', { class: 'field' }, t(labelKey), item[name], required ? h(doc, 'span', { class: 'muted', text: ' *' }) : null));
        }
        const known = (Array.isArray(value) ? value : []).find((agent) => agent && agent.id === item.id.value);
        if (known && Object.prototype.hasOwnProperty.call(known, 'available')) {
          row.append(h(doc, 'p', { class: 'muted', text: known.available ? t('settings.agent_available') : `${t('settings.agent_unavailable')}: ${probeLabel(known.reason)}` }));
        }
        const remove = h(doc, 'button', { type: 'button', class: 'danger', text: t('settings.agent_remove') });
        remove.addEventListener('click', () => { inputs.splice(at, 1); draw(); publish(); });
        row.append(remove);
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
      box.append(add);
    };
    for (const row of agentRows(value)) {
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

  function renderRow(entry) {
    const value = shownValue(entry, draft);
    const writable = Boolean(current?.target?.writable);
    const save = h(doc, 'button', { type: 'button', class: 'primary', text: t('settings.save') });
    const reset = entry.set && entry.editable && writable ? h(doc, 'button', { type: 'button', class: 'link-btn', text: t('settings.reset') }) : null;
    let control;
    const touchWith = (next) => touch(entry, next, save);
    if (entry.key === 'agents') {
      control = agentsEditor(entry, value, save);
    } else if (entry.kind === 'a' || entry.kind === 'o') {
      control = h(doc, 'textarea', { rows: 3, spellcheck: 'false' });
      control.value = entry.key === 'project_env' || entry.key === 'daemon_sources' ? formatList(value) : JSON.stringify(value ?? {}, null, 1);
      if (entry.key === 'daemon_sources' && value && typeof value === 'object' && !Array.isArray(value)) {
        control.value = Object.entries(value).map(([id, path]) => `${id}=${path}`).join('\n');
      }
      control.addEventListener('input', () => {
        let parsed = null;
        if (entry.key === 'project_env') parsed = parseList(control.value);
        else if (entry.key === 'daemon_sources') {
          parsed = {};
          for (const line of control.value.split('\n')) {
            const at = line.indexOf('=');
            if (at > 0 && line.slice(0, at).trim()) parsed[line.slice(0, at).trim()] = line.slice(at + 1).trim();
            else if (line.trim()) parsed = null;
          }
        } else { try { parsed = JSON.parse(control.value); } catch { parsed = null; } }
        control.setAttribute('aria-invalid', parsed === null ? 'true' : 'false');
        touchWith(parsed);
      });
    } else if (entry.kind === 'parent_notifications') {
      control = h(doc, 'select', {}, ...NOTIFICATION_OPTIONS.map((name) => h(doc, 'option', { value: name, text: enumLabel(name) })));
      control.value = String(value ?? 'auto');
      control.addEventListener('change', () => touchWith(control.value));
    } else if (entry.kind === 'b') {
      control = h(doc, 'input', { type: 'checkbox' });
      control.checked = value === true;
      control.addEventListener('change', () => touchWith(control.checked));
    } else if (entry.kind === 'i') {
      control = h(doc, 'input', { type: 'number', autocomplete: 'off' });
      control.value = controlText('i', value);
      control.addEventListener('input', () => touchWith(parseControl('i', control.value)));
    } else if (entry.kind === 's') {
      control = h(doc, 'input', { type: 'text', autocomplete: 'off', spellcheck: 'false' });
      control.value = controlText('s', value);
      control.addEventListener('input', () => touchWith(control.value));
    } else {
      control = h(doc, 'span', { class: 'muted', text: value === false ? t('settings.value_off') : JSON.stringify(value) });
    }
    if (entry.editable && !writable) control.setAttribute('disabled', 'true');
    const source = entry.set ? originLabel(entry.origin) : t('settings.not_set', { source: originLabel(entry.origin) });
    const row = h(doc, 'div', { class: 'set-row', 'data-key': entry.key },
      h(doc, 'div', { class: 'set-info' },
        h(doc, 'strong', { text: entryLabel(entry.key) }),
        h(doc, 'div', { class: 'muted', text: entryHint(entry.key) }),
        h(doc, 'div', { class: 'muted set-source', text: [source, entry.file].filter(Boolean).join(' · ') }),
        entry.restart_required ? h(doc, 'span', { class: 'chip', text: t('settings.restart_badge') }) : null),
      h(doc, 'div', { class: 'set-control' }, control, h(doc, 'div', { class: 'set-actions' }, reset, save)));
    save.disabled = !entryIsDirty(entry, draft) || !entry.editable || !writable || busy;
    reset?.addEventListener('click', () => change(entry, null, reset));
    save.addEventListener('click', () => {
      const file = current?.target?.file ?? '';
      const restart = entry.restart_required ? t('settings.restart_yes') : t('settings.restart_no');
      if (win.confirm(t('settings.confirm', { key: entryLabel(entry.key), file, restart }))) change(entry, shownValue(entry, draft), save);
    });
    return row;
  }

  /** Правка в черновике: то же значение, что в файле, — черновик пустеет; неразобранное поле не сохраняется. */
  function touch(entry, value, button) {
    if (!current) return;
    if (value === null && entry.kind !== 's') { button.disabled = true; return; }
    draft ||= { base: current.revision, values: {} };
    if (JSON.stringify(value) === JSON.stringify(entry.value)) delete draft.values[entry.key];
    else draft.values[entry.key] = value;
    drafts.write(settingsKey(askOf(selected)), draft);
    renderNav();
    button.disabled = !entryIsDirty(entry, draft) || busy;
  }

  function render() {
    renderNav();
    if (selected === 'agents') { renderCatalog(); return; }
    renderHead(current?.target ?? null, current?.restart_required ?? false);
    search.hidden = false;
    const entries = (current?.entries ?? []).filter((entry) => !filter
      || entryLabel(entry.key).toLowerCase().includes(filter) || entry.key.toLowerCase().includes(filter));
    const top = [];
    if (stale) top.push(h(doc, 'div', { class: 'plate', text: t('settings.changed_outside', { file: current?.target?.file ?? '' }) }));
    if (draft && Object.keys(draft.values).length) {
      const drop = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('settings.drop_draft') });
      drop.addEventListener('click', () => { draft = null; drafts.write(settingsKey(askOf(selected)), null); render(); });
      top.push(h(doc, 'div', { class: 'settings-draft-bar' }, h(doc, 'span', { text: t('settings.draft_bar') }), drop));
    }
    rows.replaceChildren(...top, ...entries.map(renderRow));
    if (!current && !draft) rows.append(h(doc, 'p', { class: 'muted', text: t('settings.empty') }));
    else if (!entries.length) rows.append(h(doc, 'p', { class: 'muted', text: t('settings.nothing_found') }));
  }

  function renderCatalog() {
    renderHead(null, false);
    search.hidden = true;
    const top = [h(doc, 'p', { class: 'muted', text: t('settings.agents_hint') })];
    for (const agent of catalog?.agents ?? []) {
      top.push(h(doc, 'div', { class: 'set-row settings-agent-row', 'data-agent': agent.id },
        h(doc, 'div', { class: 'set-info' },
          h(doc, 'strong', { text: agent.label || agent.id }),
          h(doc, 'div', { class: 'muted', text: agent.id }),
          agent.in_hub ? null : h(doc, 'span', { class: 'chip', text: t('settings.not_in_hub') })),
        h(doc, 'div', { class: 'set-control' }, ...(agent.daemons ?? []).map((item) => h(doc, 'div', {
          class: item.can_start ? 'settings-can' : 'settings-cannot',
          text: item.can_start ? t('settings.can_start', { id: item.id }) : `${item.id} — ${reasonLabel(item.reason)}`,
        })))));
    }
    if (!catalog) top.push(h(doc, 'p', { class: 'muted', text: t('settings.empty') }));
    rows.replaceChildren(...top);
  }

  async function change(entry, value, button) {
    if (busy || !current) return;
    busy = true;
    const ask = askOf(selected);
    const at = generation;
    notice.textContent = '';
    const result = await api.change(ask, entry.key, value, draft?.base ?? current.revision);
    busy = false;
    if (at !== generation || !dialog.open) return;
    if (result.ok) {
      // записан один ключ: он уходит из черновика, остальные правки этой области остаются
      current = result.body;
      stale = null;
      if (draft) { delete draft.values[entry.key]; draft.base = current.revision; }
      drafts.write(settingsKey(ask), draft);
      // нужен ли перезапуск, говорит сохранённый ключ, а не область целиком
      notice.textContent = entry.restart_required
        ? t(current.scope === 'daemon' ? 'settings.saved_restart_daemon' : 'settings.saved_restart', { file: current.target.file })
        : t('settings.saved');
    } else if (result.code === 'settings_changed') {
      stale = result.current;
      notice.textContent = t('settings.changed_outside', { file: current.target.file });
    } else if (result.code === 'daemon_unavailable' || result.code === 'daemon_updating') {
      notice.textContent = `${t('settings.draft_kept')} ${result.error}`;
    } else {
      notice.textContent = `${t('settings.invalid_value')} ${result.error}`;
    }
    render();
  }

  async function load() {
    const at = generation;
    const result = await api.read(askOf(selected));
    if (at !== generation) return;
    current = result.ok ? result.body : null;
    stale = null;
    if (!result.ok) notice.textContent = result.code === 'daemon_unavailable' ? `${t('settings.draft_kept')} ${result.error}` : `${t('settings.load_failed')} ${result.error}`;
    render();
  }

  async function loadCatalog() {
    const at = generation;
    const result = await api.catalog();
    if (at !== generation) return;
    catalog = result.ok ? result.body : null;
    if (!result.ok) notice.textContent = `${t('settings.load_failed')} ${result.error}`;
    render();
  }

  async function select(id) {
    selected = id;
    notice.textContent = '';
    current = null;
    catalog = null;
    stale = null;
    draft = id === 'agents' ? null : drafts.read(settingsKey(askOf(id)));
    render();
    await (id === 'agents' ? loadCatalog() : load());
  }

  search.addEventListener('input', () => { filter = search.value.trim().toLowerCase(); render(); });
  reload.addEventListener('click', () => {
    if (busy) return;
    if (selected === 'agents') loadCatalog(); else load();
  });
  dialog.addEventListener('close', () => { generation += 1; });

  return {
    open(id = 'hub') {
      if (dialog.open) return;
      notice.textContent = '';
      filter = '';
      search.value = '';
      dialog.showModal();
      select(id);
    },
    render,
  };
}
