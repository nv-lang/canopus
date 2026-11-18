import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

// task 317: the bridge to the agent answers an open silent turn with a plain error for its prompt and goes
// away with the wedged child, so the hub sees a red turn instead of silence and starts a new agent next time.
const dir = mkdtempSync(path.join(tmpdir(), 'zai-acp-test-'));
const fake = path.join(dir, 'fake-bridge.mjs');
writeFileSync(fake, `
import { createInterface } from 'node:readline';
const out = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', agentCapabilities: {}, agentInfo: { name: 'fake-bridge' } } });
  if (msg.method === 'session/new') return out({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fake-session' } });
});
process.stdin.on('end', () => process.exit(0));
`);

const child = spawn(process.execPath, [path.join(import.meta.dirname, 'zai-acp.mjs')], {
  env: { ...process.env, ZCODE_ACP_BRIDGE: fake, CANOPUS_TURN_DEADLINE_SECONDS: '2' },
  stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
});
const seen = [];
createInterface({ input: child.stdout }).on('line', line => seen.push(JSON.parse(line)));
const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
const exited = new Promise(resolve => child.on('exit', code => resolve(code ?? -1)));
async function waitFor(pred, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const found = seen.find(pred);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return null;
}

try {
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientCapabilities: {} } });
  assert.ok(await waitFor(msg => msg.id === 1 && msg.result, 5000), 'the bridge answers initialize');
  send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir, mcpServers: [] } });
  assert.ok(await waitFor(msg => msg.id === 2 && msg.result, 5000), 'the bridge answers session/new');
  send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'silent' }] } });
  const failed = await waitFor(msg => msg.id === 3 && msg.error, 10000);
  assert.ok(failed, 'an open silent turn gets an error for its prompt');
  assert.match(failed.error.message, /^backend timeout: no events for \d+ min$/, `the error names the silence: ${failed.error.message}`);
  const code = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('running'), 10000))]);
  assert.notEqual(code, 'running', 'the bridge goes away with the wedged child');
  console.log('ZCode ACP bridge silence watchdog: PASS');
} finally {
  child.kill();
}
