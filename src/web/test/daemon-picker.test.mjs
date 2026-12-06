import test from 'node:test';
import assert from 'node:assert/strict';
import { createView } from '../view.js';
import { addDraft, initialModel, patchDraft } from '../state.js';
import { makeProject } from '../projects.js';
import { createFakeDocument } from './fake-dom.mjs';

test('338: пикер рядом с моделью, проектное умолчание и смена демона со статусом', () => {
  const doc = createFakeDocument();
  const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(key => [key, doc.createElement('div')]));
  doc.body.append(...Object.values(refs));
  let daemons = [
    { id: 'local', host: '127.0.0.1', port: 39329, status: 'online', last_contact: 1700000000000 },
    { id: 'project-host', host: '192.0.2.1', port: 39329, status: 'offline', last_contact: null },
  ];
  const project = makeProject({ id: 'project', name: 'Проект', default_daemon: 'project-host',
    folders: [{ path: '/work/local' }],
    machine_sources: { local: '/work/obsolete' },
    daemon_sources: { local: '/work/local', 'project-host': '/work/project' } });
  let model = addDraft(initialModel(), { id: 'draft', agent: 'opencode', projectId: project.id, folder: '/work/local', now: 1 });
  const draw = () => view.render(model, { selected: 'draft', projects: [project], pins: {} }, { state: 'connected' });
  const view = createView(doc, refs, { agents: [{ id: 'opencode' }], now: () => 1, availableDaemons: () => daemons, handlers: {
    queued: () => 0, queuedItems: () => [],
    onDraftDaemon(id, daemonId, worktree) { model = patchDraft(model, id, { daemonId, worktree }); draw(); },
  } });

  draw();
  const picker = refs.main.querySelector('.box-bar .daemon-picker');
  assert.ok(picker);
  assert.ok(refs.main.querySelector('.box-bar .agent-picker-button'));
  assert.match(picker.textContent, /project-host/);
  assert.equal(picker.dataset.status, 'offline');
  assert.match(picker.title, /Недоступен/);
  assert.match(refs.main.querySelector('.daemon-picker-warning').textContent, /не на связи/);
  picker.click();
  const rows = refs.main.querySelectorAll('[data-kind="daemon"] .menu-item');
  assert.equal(rows.length, 4);
  assert.equal(rows[0].dataset.status, 'online');
  assert.equal(rows[0].disabled, false);
  // 361: строка меню короткая, как в BB; адрес, состояние и время контакта — в её подсказке.
  assert.match(rows[0].textContent, /^Папка проекта$/);
  assert.match(rows[0].title, /127\.0\.0\.1:39329.*На связи.*Последний контакт/);
  assert.equal(rows[2].getAttribute('aria-checked'), 'true');
  assert.equal(rows[2].dataset.status, 'offline');
  assert.equal(rows[2].disabled, false);
  assert.equal(rows[3].disabled, true);
  assert.match(rows[3].textContent, /Рабочие деревья на этом демоне пока недоступны/);
  assert.equal(rows[1].disabled, false);
  assert.ok(rows.every(row => row.querySelector('.daemon-dot')));
  assert.equal(refs.main.querySelector('[data-kind="daemon"] .daemon-status[data-status="online"]').textContent, 'На связи');
  rows[1].click();
  assert.equal(model.sessions.draft.worktree, true);
  assert.equal(model.sessions.draft.daemonId, 'local');
  assert.match(picker.textContent, /local/);
  assert.equal(picker.dataset.status, 'online');

  picker.click();
  daemons = daemons.map(daemon => ({ ...daemon, status: 'offline' }));
  draw();
  assert.equal(refs.main.querySelector('[data-kind="daemon"] .menu-item').dataset.status, 'offline');
  assert.equal(picker.dataset.status, 'offline');
});


test('338: daemon picker disables a daemon without a project source', () => {
  const doc = createFakeDocument();
  const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(key => [key, doc.createElement('div')]));
  doc.body.append(...Object.values(refs));
  const project = makeProject({ id: 'project', name: 'Project', default_daemon: 'selectel',
    machine_sources: { local: '/work/project' } });
  const model = addDraft(initialModel(), { id: 'draft', agent: 'opencode', projectId: project.id, now: 1 });
  const view = createView(doc, refs, { agents: [{ id: 'opencode' }], now: () => 1,
    availableDaemons: () => [{ id: 'selectel', status: 'online' }, { id: 'local', status: 'online' }],
    handlers: { queued: () => 0, queuedItems: () => [] },
  });
  view.render(model, { selected: 'draft', projects: [project], pins: {} }, { state: 'connected' });
  const picker = refs.main.querySelector('.daemon-picker');
  assert.match(picker.textContent, /local/);
  picker.click();
  const [remote, remoteTree, local] = refs.main.querySelectorAll('[data-kind="daemon"] .menu-item');
  assert.equal(remote.disabled, true);
  assert.equal(remoteTree.disabled, true);
  assert.equal(remote.dataset.status, 'online');
  assert.equal(remoteTree.dataset.status, 'online');
  assert.match(remote.textContent, /нет рабочей папки/);
  assert.equal(local.disabled, false);
});


test('340: remote branch choices and existing tree come from the selected daemon', async () => {
  const doc = createFakeDocument();
  const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(key => [key, doc.createElement('div')]));
  doc.body.append(...Object.values(refs));
  const project = makeProject({ id: 'project', name: 'Project', folders: [{ path: '/work/local' }],
    daemon_sources: { local: '/work/local', selectel: '/srv/project' } });
  let model = addDraft(initialModel(), { id: 'draft', agent: 'opencode', projectId: project.id, folder: '/work/local', now: 1 });
  const draw = () => view.render(model, { selected: 'draft', projects: [project], pins: {} }, { state: 'connected' });
  const calls = [];
  const view = createView(doc, refs, { agents: [{ id: 'opencode' }], now: () => 1,
    availableDaemons: () => [{ id: 'local', status: 'online' }, { id: 'selectel', status: 'online' }],
    projectsApi: { daemonGit: async (id, daemon) => {
      calls.push([id, daemon]);
      return { ok: true, path: '/srv/project', branch: 'main', sources: ['refs/heads/remote-only'], worktrees: ['/srv/tree'] };
    } },
    handlers: {
      queued: () => 0, queuedItems: () => [],
      onDraftDaemon(id, daemonId, worktree) { model = patchDraft(model, id, { daemonId, worktree }); draw(); },
      onDraftEnvironmentPath(id, daemonId, environmentPath) {
        model = patchDraft(model, id, { daemonId, environmentPath, worktree: false }); draw();
      },
    },
  });
  draw();
  const picker = refs.main.querySelector('.daemon-picker');
  picker.click();
  const remoteTree = refs.main.querySelectorAll('[data-kind="daemon"] .menu-item').filter(row => row.dataset.daemonId === 'selectel')[1];
  assert.equal(remoteTree.disabled, false);
  remoteTree.click();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), [project.id, 'selectel']);
  const branches = refs.main.querySelectorAll('select').find(el => el.getAttribute('aria-label') === 'Создать от ветки');
  assert.equal(branches.hidden, false);
  assert.match(branches.textContent, /remote-only/);
  picker.click();
  const reuse = refs.main.querySelectorAll('[data-kind="daemon"] .menu-item').find(row => row.textContent.includes('/srv/tree'));
  reuse.click();
  assert.equal(model.sessions.draft.environmentPath, '/srv/tree');
  assert.equal(branches.hidden, true);
});

test('353: the agent picker uses the selected daemon catalog', () => {
  const doc = createFakeDocument();
  const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(key => [key, doc.createElement('div')]));
  doc.body.append(...Object.values(refs));
  const model = patchDraft(addDraft(initialModel(), { id: 'draft', agent: 'one', now: 1 }), 'draft', { daemonId: 'worker' });
  const configured = [{ id: 'one' }, { id: 'two' }];
  const worker = { id: 'worker', transport: 'direct', status: 'online', agents: [
    { id: 'one', label: 'First', available: true },
    { id: 'two', label: 'Second', available: false },
    { id: 'three', label: 'Third', available: true },
  ] };
  const chosen = [];
  const view = createView(doc, refs, {
    agents: configured, now: () => 1, availableDaemons: () => [worker],
    handlers: { queued: () => 0, queuedItems: () => [], onSwitchAgent: (...args) => chosen.push(args) },
  });
  view.render(model, { selected: 'draft', pins: {} }, { state: 'connected' });
  refs.main.querySelector('.agent-picker-button').click();
  const rows = refs.main.querySelectorAll('[data-kind="agent"] .menu-item');
  assert.deepEqual(rows.map(row => row.disabled), [false, true, false]);
  assert.match(rows[1].textContent, /Second.*Недоступен службе/);
  assert.match(rows[2].textContent, /Third/);
  rows[2].click();
  assert.deepEqual(chosen, [['draft', 'three']]);
});

test('353: an enrolled local daemon offers models and keeps denied agents disabled', () => {
  const doc = createFakeDocument();
  const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(key => [key, doc.createElement('div')]));
  doc.body.append(...Object.values(refs));
  const model = patchDraft(addDraft(initialModel(), { id: 'draft', agent: 'kimi', now: 1 }), 'draft', { daemonId: 'local' });
  const agents = [{ id: 'kimi', label: 'Kimi' }, { id: 'zai', label: 'Z.ai' }];
  const inventory = [
    { id: 'kimi', label: 'Kimi', available: false },
    { id: 'zai', label: 'Z.ai', available: true },
  ];
  const chosen = [];
  const view = createView(doc, refs, {
    agents, now: () => 1,
    availableDaemons: () => [{ id: 'local', transport: 'direct', status: 'online', agents: inventory }],
    modelMetadata: () => ({ status: 'ready', expiresAt: 100, families: {
      kimi: [{ id: 'kimi-k3', name: 'K3' }],
      zai: [{ id: 'glm-5.4', name: 'GLM-5.4', efforts: [{ id: 'low', name: 'Low' }] }],
    } }),
    handlers: { queued: () => 0, queuedItems: () => [], onDraftSource: (...args) => chosen.push(args) },
  });
  view.render(model, { selected: 'draft', pins: {} }, { state: 'connected' });
  refs.main.querySelector('.agent-picker-button').click();
  const rows = refs.main.querySelectorAll('[data-kind="agent"] .menu-item');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].disabled, true);
  assert.match(rows[1].textContent, /GLM-5\.4/);
  rows[1].click();
  assert.deepEqual(chosen, [['draft', { family: 'zai', model: 'glm-5.4', effort: 'low' }]]);
});
