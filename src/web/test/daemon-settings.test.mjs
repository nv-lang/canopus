import test from 'node:test';
import assert from 'node:assert/strict';
import { createDaemonSettings, daemonAgentAllowed } from '../daemon-settings.js';
import { createFakeDocument, event, settle } from './fake-dom.mjs';

test('the panel issues and copies one install command, then hides it after registration', async () => {
  const doc = createFakeDocument();
  const calls = [];
  const clipboard = [];
  const command = 'install-command-from-hub';
  doc.defaultView = {
    setInterval: () => 1,
    clearInterval() {},
    navigator: { clipboard: { async writeText(value) { clipboard.push(value); } } },
  };
  const ui = createDaemonSettings(doc, {
    async refresh() { return { daemon_details: [] }; },
    async mutate(op, input) {
      calls.push([op, input]);
      return { id: input.id, install_command: command, expires_at: Date.now() + 60000 };
    },
  });
  const q = selector => doc.body.querySelector(selector);
  const dialog = q('dialog');
  dialog.showModal = () => { dialog.open = true; };
  const commandField = q('textarea');
  commandField.select = () => {};
  ui.open();
  await settle();

  q('input[pattern]').value = 'worker';
  q('input[type="url"]').value = 'https://hub.example.test:8443';
  q('select').value = 'linux';
  q('form').dispatchEvent(event('submit'));
  await settle();
  assert.deepEqual(calls, [['issue', { id: 'worker', hub: 'https://hub.example.test:8443', platform: 'linux', cwd: '' }]]);
  assert.equal(commandField.value, command);
  assert.equal(q('.daemon-credential').hidden, false);
  q('.daemon-credential button').click();
  await settle();
  assert.deepEqual(clipboard, [command]);

  ui.render([{ id: 'worker', hub: 'https://hub.example.test:8443', status: 'online', build: '0.1.0' }]);
  assert.equal(commandField.value, '');
  assert.equal(q('.daemon-credential').hidden, true);
  assert.match(q('.daemon-list').textContent, /На связи.*Версия 0\.1\.0/);
  assert.equal(q('.daemon-entry .daemon-status[data-status="online"]').textContent, 'На связи');
});

test('the panel shows a relay refusal and pre-fills the installation origin', async () => {
  const doc = createFakeDocument();
  doc.defaultView = { setInterval: () => 1, clearInterval() {} };
  const relay = {
    address: 'relay.example.test:443',
    origin: 'https://worker.example.test',
    status: 'error',
    reason: 'invalid relay hub credentials',
  };
  const ui = createDaemonSettings(doc, {
    async refresh() { return { daemon_details: [], relay }; },
  });
  const q = selector => doc.body.querySelector(selector);
  q('dialog').showModal = () => { q('dialog').open = true; };
  ui.open();
  await settle();
  const line = q('.daemon-relay-status');
  const address = q('input[type="url"]');
  assert.equal(line.hidden, false);
  assert.match(line.textContent, /relay\.example\.test:443.*invalid relay hub credentials/);
  assert.equal(address.value, relay.origin);
  address.value = 'https://manual.example.test';
  ui.render([], { ...relay, status: 'online', reason: '' });
  assert.match(line.textContent, /на связи/);
  assert.equal(line.dataset.status, 'online');
  assert.equal(address.value, 'https://manual.example.test');
});

test('the instance catalog keeps availability and compatibility visible', () => {
  const doc = createFakeDocument();
  const ui = createDaemonSettings(doc, {});
  const daemon = { id: 'worker', transport: 'direct', status: 'online', build: '0.2.0',
    update_mode: 'manual', worktree_root: '/srv/worktrees',
    agents: [{ id: 'first', label: 'First', available: true }, { id: 'second', label: 'Second', available: false }] };
  ui.render([daemon]);
  const list = doc.body.querySelector('.daemon-list');
  assert.match(list.textContent, /Обновление вручную.*\/srv\/worktrees.*First.*Second.*недоступен службе/);
  assert.equal(daemonAgentAllowed(daemon, 'first'), true);
  assert.equal(daemonAgentAllowed(daemon, 'second'), false);
  assert.equal(daemonAgentAllowed(daemon, 'unknown'), false);
  const refused = { ...daemon, status: 'refused', agents: [], reason: 'unsupported daemon protocol version' };
  ui.render([refused]);
  assert.match(list.textContent, /Подключение отклонено.*unsupported daemon protocol version/);
  assert.equal(daemonAgentAllowed(refused, 'first'), false);
});

test('the panel binds an update to the displayed release and shows durable progress', async () => {
  const doc = createFakeDocument();
  doc.defaultView = { confirm: () => true };
  const calls = [];
  const worker = { id: 'worker', status: 'online', build: '0.3.0', target_build: '0.4.0', update_mode: 'hub' };
  const ui = createDaemonSettings(doc, {
    async mutate(action, input) { calls.push([action, input]); },
    async refresh() { return { daemon_details: [worker] }; },
  });
  const list = doc.body.querySelector('.daemon-list');
  const button = () => list.querySelectorAll('button').find(element => element.textContent === 'Обновить');
  ui.render([worker]);
  assert.match(list.textContent, /Версия 0\.3\.0.*Обновление через хаб.*Целевая версия 0\.4\.0/);
  button().click();
  await settle();
  assert.deepEqual(calls, [['update', { id: 'worker', version: '0.4.0' }]]);
  ui.render([{ ...worker, status: 'offline', update: { phase: 'downloading', size: 100, offset: 46 } }]);
  assert.match(list.textContent, /Скачивание.*46%/);
  assert.equal(button(), undefined);
  ui.render([{ ...worker, update: { phase: 'rolled_back', reason: 'new version timed out' } }]);
  assert.match(list.textContent, /Прежняя версия восстановлена.*new version timed out/);
});

test('the managed daemon displays the hub binary and has no remote lifecycle controls', () => {
  const doc = createFakeDocument();
  const ui = createDaemonSettings(doc, {});
  ui.render([{ id: 'local', status: 'online', update_mode: 'hub-binary', build: '0.3.0' }]);
  const row = doc.body.querySelector('.daemon-entry');
  assert.match(row.textContent, /Бинарник хаба/);
  assert.equal(row.querySelector('button'), null);
});
