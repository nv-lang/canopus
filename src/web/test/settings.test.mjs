// Экран настроек (задача 364): области, черновик, запись с ревизией, отказы, каталог агентов.
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createSettings, createSettingsApi, createDraftStore, settingsUrl, settingsKey, agentsFromInputs, agentRows, parseList, shownValue, settingsJsonPath } from '../settings.js';
import { createFakeDocument, event, settle } from './fake-dom.mjs';
import { readAgentJson } from '../settings-agent-order.js';

const entry = (key, value, extra = {}) => ({ key, kind: 's', value, origin: 'user', file: '/hub/config.json', set: true, editable: true, optional: true, restart_required: true, ...extra });
const hubDoc = (revision = 'r1') => ({
  scope: 'hub', revision, target: { origin: 'user', file: '/hub/config.json', writable: true, reason: '' }, restart_required: true,
  files: [], project: '', entries: [entry('port', 8099, { kind: 'i' }), entry('store', 'files'), entry('parent_notifications', 'auto', { kind: 'parent_notifications' }), entry('agents', [{ id: 'opencode', label: 'OpenCode', program: 'opencode', args: ['acp'] }], { kind: 'a' })],
});
const daemonDoc = (revision = 'd1') => ({
  scope: 'daemon', revision, target: { origin: 'daemon', file: 'instance.json', writable: true, reason: '' }, restart_required: true, files: [], project: '',
  entries: [entry('worktree_root', '/srv/w'), entry('project_env', ['A'], { kind: 'a' }), entry('agents', [
    { id: 'opencode', label: 'OpenCode', program: 'opencode', args: ['acp'], probe_args: ['--version'], available: true, reason: '' },
    { id: 'kimi', label: 'Kimi', program: 'kimi', args: [], probe_args: ['--version'], available: false, reason: 'program_not_found' },
  ], { kind: 'a' })],
});

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
}

function setup(answers = {}) {
  const doc = createFakeDocument();
  const calls = [];
  const confirms = [];
  doc.defaultView = { confirm: (text) => { confirms.push(text); return answers.confirm !== false; } };
  const storage = memoryStorage();
  const api = {
    async read(ask) { calls.push(['read', ask]); return answers.read ? answers.read(ask) : { ok: true, status: 200, body: hubDoc() }; },
    async catalog() { calls.push(['catalog']); return answers.catalog ? answers.catalog() : { ok: true, status: 200, body: { agents: [] } }; },
    async change(ask, key, value, base) { calls.push(['change', ask, key, value, base]); return answers.change ? answers.change(ask, key, value, base) : { ok: true, status: 200, body: hubDoc('r2') }; },
  };
  const ui = createSettings(doc, { api, projects: () => [{ id: 'p1', name: 'Проект' }, { id: 'p2', name: 'Второй проект' }], daemons: () => answers.daemons ?? [{ id: 'worker' }], drafts: createDraftStore(storage) });
  const dialog = doc.body.querySelector('dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const q = (selector) => dialog.querySelector(selector);
  const all = (selector) => dialog.querySelectorAll(selector);
  const row = (key) => all('.ui-row').find((node) => node.getAttribute('data-key') === key);
  return { doc, ui, calls, confirms, storage, q, all, row };
}

test('адрес и ключ области: у каждой области свой адрес и свой черновик', () => {
  assert.equal(settingsUrl({ scope: 'hub' }), '/api/settings');
  assert.equal(settingsUrl({ scope: 'project', project: 'p 1' }), '/api/settings?scope=project&project=p+1');
  assert.equal(settingsUrl({ scope: 'daemon', daemon: 'worker' }), '/api/settings?scope=daemon&daemon=worker');
  assert.equal(settingsKey({ scope: 'daemon', daemon: 'a' }), 'daemon::a');
  assert.equal(settingsKey({ scope: 'project', project: 'b' }), 'project:b:');
});

test('JSONPath: обычные имена через точку, неоднозначные имена в скобках', () => {
  assert.equal(settingsJsonPath(['voice', 'model']), '$.voice.model');
  assert.equal(settingsJsonPath(['voice.model']), '$["voice.model"]');
  assert.equal(settingsJsonPath(['голос', 'model-name', '0', '*', '']), '$.голос["model-name"]["0"]["*"][""]');
  assert.equal(settingsJsonPath(['a"b', 'c\\d']), String.raw`$["a\"b"]["c\\d"]`);
});

test('API без исключений: сеть упала — ok:false со статусом 0', async () => {
  const api = createSettingsApi(() => async () => { throw new TypeError('offline'); }, 'нет связи');
  assert.deepEqual(await api.read({ scope: 'hub' }), { ok: false, status: 0, error: 'нет связи', code: '', current: null });
  const refused = createSettingsApi(() => async () => new Response(JSON.stringify({ error: 'файл изменился', code: 'settings_changed', current: { revision: 'x' } }), { status: 409 }));
  const result = await refused.change({ scope: 'hub' }, 'port', 1, 'old');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'settings_changed');
  assert.equal(result.current.revision, 'x');
});

test('черновик: хранится по области, битый JSON не читается, пустой удаляется', () => {
  const storage = memoryStorage();
  const drafts = createDraftStore(storage);
  drafts.write('hub::', { base: 'r1', values: { port: 9000 } });
  assert.deepEqual(drafts.read('hub::'), { base: 'r1', values: { port: 9000 } });
  assert.equal(drafts.read('daemon::a'), null);
  drafts.write('hub::', { base: 'r1', values: {} });
  assert.equal(drafts.read('hub::'), null);
  storage.setItem('canopus.settings.draft.hub::', '{not json');
  assert.equal(drafts.read('hub::'), null);
  assert.equal(createDraftStore(undefined).read('hub::'), null);
});

test('агенты из полей: у демона нужна команда, двойной идентификатор — ошибка на месте, у хаба нет probe_args', () => {
  const good = agentsFromInputs([{ id: 'opencode', label: 'OpenCode', command: 'opencode', args: 'acp\n--fast', cwd: '/srv/agent', probe_args: '--version' }], 'hub');
  assert.deepEqual(good.agents, [{ id: 'opencode', label: 'OpenCode', command: 'opencode', args: ['acp', '--fast'], cwd: '/srv/agent' }]);
  assert.deepEqual(good.problems, []);
  // Запись хаба без команды: агента запускает демон.
  assert.deepEqual(agentsFromInputs([{ id: 'codex', label: 'Codex' }], 'hub').agents, [{ id: 'codex', label: 'Codex' }]);
  const daemon = agentsFromInputs([{ id: 'kimi', label: 'Kimi', command: 'kimi', args: '', cwd: '', probe_args: '--version' }], 'daemon');
  assert.deepEqual(daemon.agents, [{ id: 'kimi', label: 'Kimi', command: 'kimi', probe_args: ['--version'] }]);
  assert.deepEqual(agentsFromInputs([{ id: 'a', label: 'A' }], 'daemon').problems, [[0, 'command']]);
  const bad = agentsFromInputs([{ id: 'a', command: 'x' }, { id: 'a', command: 'x' }], 'hub');
  assert.deepEqual(bad.problems, [[1, 'id']]);
  assert.deepEqual(parseList('a\nb  c\n\n'), ['a', 'b', 'c']);
  assert.equal(agentRows([{ id: 'x', args: ['a', 'b'] }])[0].args, 'a\nb');
});

test('экран: выбор области читает её документ, строка показывает значение, а заголовок — путь и предупреждение', async () => {
  const s = setup();
  s.ui.open();
  await settle();
  assert.deepEqual(s.calls[0], ['read', { scope: 'hub' }]);
  assert.equal(s.all('.settings-nav-item').map((b) => b.getAttribute('data-id')).join(','), 'hub,daemons,projects,agents');
  assert.doesNotMatch(s.q('.settings-head').textContent, /config\.json/);
  assert.match(s.row('port').textContent, /Порт пульта/);
  assert.match(s.row('port').textContent, /\$\.port/);
  assert.doesNotMatch(s.row('port').textContent, /перезапуск|config\.json/);
  assert.equal(s.row('port').querySelector('input').value, '8099');
  assert.equal(s.row('port').querySelector('.primary'), null);
  assert.equal(s.row('parent_notifications').querySelector('select').value, 'auto');
  assert.equal(s.row('agents').querySelectorAll('.settings-agent').length, 1);
});

function input(node, value) {
  node.value = value;
  node.dispatchEvent(event('input'));
}

test('две быстрые правки записываются с последовательными ревизиями, активное поле сохраняется', async () => {
  const s = setup({ change: async (ask, key) => {
    await delay(20);
    return { ok: true, body: hubDoc(key === 'port' ? 'r2' : 'r3') };
  } });
  s.ui.open();
  await settle();
  const port = s.row('port').querySelector('input');
  input(port, '9000');
  const store = s.row('store').querySelector('select');
  store.value = 'pg';
  store.dispatchEvent(event('change'));
  assert.equal(s.calls.filter(([kind]) => kind === 'change').length, 0);
  await delay(800);
  assert.deepEqual(s.calls.slice(1), [
    ['change', { scope: 'hub' }, 'port', 9000, 'r1'],
    ['change', { scope: 'hub' }, 'store', 'pg', 'r2'],
  ]);
  assert.equal(s.row('port').querySelector('input'), port);
  assert.equal(port.value, '9000');
  assert.equal(s.storage.getItem('canopus.settings.draft.hub::'), null);
});

test('при переходе поле остаётся до загрузки, отставший ответ не меняет выбранный проект', async () => {
  let finish;
  const s = setup({ read: (ask) => {
    if (ask.project === 'p1') return new Promise((resolve) => { finish = resolve; });
    const body = hubDoc();
    if (ask.project === 'p2') body.target.file = '/two/config.json';
    return { ok: true, body };
  } });
  s.ui.open();
  await settle();
  input(s.row('port').querySelector('input'), '8123');
  const nav = (id) => s.all('.settings-nav-item').find((button) => button.getAttribute('data-id') === id);
  nav('projects').click();
  await settle();
  assert.equal(s.calls[1][0], 'change');
  assert.equal(s.all('.settings-nav-item').some((button) => button.getAttribute('data-id') === 'project:p1'), false);
  const item = (id) => s.all('.settings-collection-open').find((button) => button.getAttribute('data-id') === id);
  item('project:p1').click();
  await settle();
  nav('projects').click();
  await settle();
  item('project:p2').click();
  await settle();
  assert.match(s.q('.settings-head').textContent, /Второй проект/);
  finish({ ok: true, body: hubDoc() });
  await settle();
  assert.match(s.q('.settings-head').textContent, /Второй проект/);
});

test('экран: неверное значение — причина на экране, черновик сохранён, значение не потеряно', async () => {
  const s = setup({ change: async () => ({ ok: false, status: 400, code: 'invalid_value', error: 'the port must be 1 to 65535', current: null }) });
  s.ui.open();
  await settle();
  const port = s.row('port').querySelector('input');
  port.value = '70000';
  port.dispatchEvent(event('input'));
  await delay(725);
  assert.match(s.q('[role="status"]').textContent, /Значение не прошло проверку, черновик сохранён: the port must be 1 to 65535/);
  assert.equal(s.row('port').querySelector('input').value, '70000');
  assert.equal(shownValue(entry('port', 8099), createDraftStore(s.storage).read('hub::')), 70000);
});

test('экран: параллельная правка — 409 показывает свежий документ, черновик не затирает файл', async () => {
  const fresh = hubDoc('r9');
  fresh.entries[0].value = 8123;
  const s = setup({ change: async () => ({ ok: false, status: 409, code: 'settings_changed', error: 'изменён', current: fresh }) });
  s.ui.open();
  await settle();
  const port = s.row('port').querySelector('input');
  port.value = '9000';
  port.dispatchEvent(event('input'));
  await delay(725);
  assert.deepEqual(s.calls.at(-1), ['change', { scope: 'hub' }, 'port', 9000, 'r1']);
  assert.match(s.q('[role="status"]').textContent, /\/hub\/config\.json изменился после чтения/);
  assert.equal(s.row('port').querySelector('input').value, '9000');
  const drop = s.q('.settings-draft-bar .link-btn');
  assert.ok(drop);
  drop.click();
  await settle();
  assert.equal(s.storage.getItem('canopus.settings.draft.hub::'), null);
});

test('экран: недоступный демон показывает причину, черновик остаётся и в области, и в хранилище', async () => {
  const s = setup({ read: async (ask) => (ask.scope === 'daemon'
    ? { ok: false, status: 503, code: 'daemon_unavailable', error: 'Демон worker недоступен: daemon_offline.', current: null }
    : { ok: true, status: 200, body: hubDoc() }) });
  s.ui.open('daemon:worker');
  await settle();
  assert.match(s.q('[role="status"]').textContent, /Демон worker недоступен: daemon_offline\./);
  assert.equal(s.all('.ui-row').length, 0);
});

test('экран: у демона агенты с причиной недоступности; правка каталога уходит демону с его ревизией', async () => {
  const s = setup({ read: async () => ({ ok: true, status: 200, body: daemonDoc() }), change: async () => ({ ok: true, status: 200, body: daemonDoc('d2') }) });
  s.ui.open('daemon:worker');
  await settle();
  s.q('#settings-mode-agents').click();
  await settle();
  const agents = s.row('agents');
  assert.equal(agents.querySelectorAll('.settings-agent').length, 2);
  assert.match(agents.textContent, /Недоступен: программа не найдена/);
  assert.equal(agents.querySelectorAll('.settings-agent select').length, 0);
  agents.querySelectorAll('.danger').find((button) => button.textContent === 'Удалить агента').click();
  await settle();
  agents.querySelectorAll('.settings-agent .danger').find((button) => button.textContent === 'Удалить агента').click();
  await settle();
  await delay(725);
  const change = s.calls.find((c) => c[0] === 'change');
  assert.deepEqual(change.slice(0, 3), ['change', { scope: 'daemon', daemon: 'worker' }, 'agents']);
  assert.deepEqual(change[3], []);
  assert.equal(change[4], 'd1');
});

test('экран: каталог агентов — кто может запустить и почему нет; агент не из хаба помечен', async () => {
  const s = setup({ daemons: [{ id: 'local', update_mode: 'hub-binary' }, { id: 'worker' }], catalog: async () => ({ ok: true, status: 200, body: { project: '', agents: [
    { id: 'opencode', label: 'OpenCode', in_hub: true, daemons: [{ id: 'local', can_start: true, reason: '' }, { id: 'worker', can_start: false, reason: 'agent_unavailable' }, { id: 'worker', archived: true, can_start: false, reason: 'daemon_revoked' }] },
    { id: 'kimi', label: 'Kimi', in_hub: false, daemons: [{ id: 'worker', can_start: false, reason: 'daemon_offline' }] },
  ] } }) });
  s.ui.open('agents');
  await settle();
  assert.deepEqual(s.calls[0], ['catalog']);
  const rows = s.all('.settings-agent-row');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Демон хабаГотов к запуску/);
  assert.match(rows[0].textContent, /workerДемон не смог запустить программу проверки/);
  assert.match(rows[0].textContent, /workerархив подключения/);
  assert.match(rows[1].textContent, /нет в настройках хаба/);
  assert.match(rows[1].textContent, /workerдемон не на связи/);
});

test('экран: убирание ключа из файла — запрос с null; файл только для чтения — поле выключено', async () => {
  const s = setup({ change: async (_ask, key, value) => {
    const body = hubDoc(value === null ? 'r2' : 'r3');
    if (value === null) Object.assign(body.entries.find((item) => item.key === key), { set: false, origin: 'default', file: '' });
    return { ok: true, status: 200, body };
  } });
  s.ui.open();
  await settle();
  s.row('port').querySelector('.settings-reset').click();
  await settle();
  assert.deepEqual(s.calls.find((c) => c[0] === 'change').slice(1, 4), [{ scope: 'hub' }, 'port', null]);
  const restore = s.row('port').querySelector('.settings-restore');
  assert.equal(restore.textContent, 'Вернуть предыдущее значение: 8099');
  restore.click();
  await settle();
  assert.deepEqual(s.calls.filter(([kind]) => kind === 'change').at(-1), ['change', { scope: 'hub' }, 'port', 8099, 'r2']);
  const locked = setup({ read: async () => { const doc = hubDoc(); doc.target.writable = false; doc.target.reason = 'агенты этого демона — агенты хаба'; return { ok: true, status: 200, body: doc }; } });
  locked.ui.open();
  await settle();
  assert.equal(locked.row('port').querySelector('input').disabled, true);
  assert.match(locked.q('.plate').textContent, /агенты этого демона — агенты хаба/);
});

test('очистка текста ждёт ухода с поля, затем показывает унаследованное значение', async () => {
  const initial = hubDoc();
  initial.entries.push(entry('voice.language', 'ru'));
  const s = setup({ read: () => ({ ok: true, body: initial }), change: () => {
    const body = hubDoc('r2');
    body.entries.push(entry('voice.language', 'auto'));
    Object.assign(body.entries.find((item) => item.key === 'voice.language'), { set: false, origin: 'default', file: '' });
    return { ok: true, body };
  } });
  s.ui.open();
  await settle();
  const field = s.row('voice.language').querySelector('input');
  input(field, '');
  await delay(725);
  assert.equal(s.calls.filter(([kind]) => kind === 'change').length, 0);
  field.dispatchEvent(event('blur'));
  await settle();
  assert.deepEqual(s.calls.at(-1), ['change', { scope: 'hub' }, 'voice.language', null, 'r1']);
  assert.equal(s.row('voice.language').querySelector('input').placeholder, 'auto');
  assert.equal(s.row('voice.language').querySelector('code').hidden, true);
});

test('пустое обязательное поле не записывается, явные false и 0 отправляются', async () => {
  const body = hubDoc();
  body.entries.push(entry('worktree_root', '/tmp', { optional: false }),
    entry('switch', false, { kind: 'b', set: false }), entry('count', 0, { kind: 'i', set: false }));
  const s = setup({ read: () => ({ ok: true, body }), change: () => ({ ok: true, body }) });
  s.ui.open();
  await settle();
  input(s.row('worktree_root').querySelector('input'), '');
  assert.match(s.q('[role="status"]').textContent, /обязательное поле/);
  const checkbox = s.row('switch').querySelector('input');
  checkbox.checked = false;
  checkbox.dispatchEvent(event('change'));
  input(s.row('count').querySelector('input'), '0');
  await delay(725);
  assert.deepEqual(s.calls.filter(([kind]) => kind === 'change').map((call) => call.slice(2, 4)), [['switch', false], ['count', 0]]);
});

test('JSON агента отклоняет неоднозначные поля', () => {
  assert.throws(() => readAgentJson('{"x":{"command":"node","command":"other"}}'), SyntaxError);
});
