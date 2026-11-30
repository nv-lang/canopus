import test from 'node:test';
import assert from 'node:assert/strict';
import { createDaemonSettings } from '../daemon-settings.js';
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
    async refresh() { return { machines: [] }; },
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
    async refresh() { return { machines: [], relay }; },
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
  assert.equal(address.value, 'https://manual.example.test');
});
