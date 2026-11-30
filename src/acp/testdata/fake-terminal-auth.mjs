import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const [fixture, scenario, mode, proof] = process.argv.slice(2);
const state = join(fixture, 'authorized');
const accepted = join(fixture, 'accepted');
const account = { uid: process.getuid?.() ?? process.env.USERNAME, cwd: process.cwd() };
const sentinel = 'terminal-fixture-' + 'one-time-data';
const method = {
  id: 'fixture',
  name: 'Fixture login',
  type: 'terminal',
  description: sentinel,
  args: ['--terminal-login', sentinel],
  env: { FIXTURE_AUTH: sentinel },
};

if (mode === '--terminal-login') {
  if (!process.stdin.isTTY || !process.stdout.isTTY || proof !== sentinel || process.env.FIXTURE_AUTH !== sentinel) process.exit(3);
  writeFileSync(join(fixture, 'terminal-account'), JSON.stringify(account));
  process.stdin.setRawMode(true);
  process.stdout.write(`\x1b[32mLOGIN-INPUT\x1b[0m ${sentinel}\r\n`);
  let data = '';
  process.stdin.on('data', chunk => {
    data += chunk.toString();
    if (!data.includes('\r')) return;
    if (scenario === 'error' || data.trim() !== sentinel) process.exit(7);
    if (scenario !== 'unconfirmed') writeFileSync(state, 'fixture authenticated');
    process.exit(0);
  });
} else {
  const send = row => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...row }) + '\n');
  const authError = id => send({ id, error: { code: -32000, message: `Login required: ${sentinel}`, data: { challenge: sentinel } } });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method: verb, params } = JSON.parse(line);
    if (verb === 'initialize') {
      writeFileSync(join(fixture, 'acp-account'), JSON.stringify(account));
      send({ id, result: { protocolVersion: 1, agentInfo: { name: 'Terminal fixture' },
        authMethods: params.clientCapabilities?.auth?.terminal ? [method] : [] } });
    } else if (verb === 'session/new') {
      if (!existsSync(state) && scenario !== 'prompt') authError(id);
      else send({ id, result: { sessionId: 'fixture-acp-session' } });
    } else if (verb === 'session/prompt') {
      if (!existsSync(state)) { authError(id); continue; }
      appendFileSync(accepted, JSON.stringify(params.prompt) + '\n');
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fixture answer' },
      } } });
      send({ id, result: { stopReason: 'end_turn' } });
    } else if (id !== undefined) {
      send({ id, error: { code: -32601, message: 'Unexpected fixture method' } });
    }
  }
}
