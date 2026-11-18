import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createSilenceWatch } from './acp-silence.mjs';

const self = fileURLToPath(import.meta.url);
const restricted = process.argv[2] === '--preparation';
const nativeBackend = process.env.CANOPUS_PREPARATION_ZCODE_BIN;

if (process.argv[2] === 'app-server' && nativeBackend) {
  const child = spawn(process.execPath, [nativeBackend, ...process.argv.slice(2)], {
    stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true,
  });
  const forbidden = new Set(['session/resume', 'session/load', 'session/setMode']);
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (forbidden.has(message.method)) {
      process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Unavailable in Preparation' } }) + '\n');
      return;
    }
    if (message.method === 'session/create') {
      Object.assign(message.params, { mode: 'plan', toolAllowlist: [], mcpServers: [],
        persistence: 'deferred', titleGenerationEnabled: false, dynamicWorkflowEnabled: false });
    }
    child.stdin.write(JSON.stringify(message) + '\n');
  });
  child.stdin.on('error', () => {});
  process.stdin.on('end', () => child.stdin.end());
  child.on('exit', code => process.exit(code ?? 1));
  child.on('error', () => process.exit(1));
} else {
  const bridgeOverride = process.env.ZCODE_ACP_BRIDGE;
  const bridge = bridgeOverride || fileURLToPath(new URL('./zcode-acp/node_modules/zcode-acp-server/dist/cli.js', import.meta.url));
  if (!bridgeOverride && !existsSync(bridge)) {
    const npm = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    const dependencyDir = fileURLToPath(new URL('./zcode-acp/', import.meta.url));
    const install = spawnSync(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: dependencyDir, stdio: ['ignore', 2, 2], windowsHide: true,
    });
    if (install.status !== 0) {
      console.error('Could not install the locked ZCode ACP bridge.');
      process.exit(1);
    }
  }
  const prefix = 'builtin:zai-coding-plan\\';
  const native = new Map([['glm-5.3', prefix + 'GLM-5.3'], ['glm-5.3-flash', prefix + 'GLM-5.3-Flash']]);
  const saved = new Map([...native].map(([key, value]) => [value, key]));
  const backend = process.env.ZCODE_BIN || 'D:/Program Files/ZCode/resources/glm/zcode.cjs';
  let preparationEnv = {};
  if (restricted) {
    if (!existsSync(backend)) throw Error('Preparation requires the native ZCode backend');
    const { builtinProviderEnv } = await import(new URL('./zcode-acp/node_modules/zcode-acp-server/dist/backend/resolve.js', import.meta.url));
    preparationEnv = { ...builtinProviderEnv(backend), ZCODE_BIN: self, CANOPUS_PREPARATION_ZCODE_BIN: backend };
  }
  function mapModelOptions(options) {
    for (const item of options ?? []) {
      if (item.category !== 'model' && item.id !== 'model') continue;
      item.currentValue = saved.get(item.currentValue) ?? item.currentValue;
      for (const option of item.options ?? []) option.value = saved.get(option.value) ?? option.value;
    }
  }
  const child = spawn(process.execPath, [bridge, 'server'], {
    env: { ...process.env, NODE_USE_SYSTEM_CA: '1', ZCODE_ACP_RUNTIME: 'node', ZCODE_ACP_MODE: 'guarded',
      ZCODE_BIN: process.env.ZCODE_BIN || (existsSync('D:/Program Files/ZCode/resources/glm/zcode.cjs') ? 'D:/Program Files/ZCode/resources/glm/zcode.cjs' : undefined),
      ...preparationEnv,
      XDG_CONFIG_HOME: fileURLToPath(new URL('./zcode-acp/xdg', import.meta.url)) },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const write = line => process.stdout.write(line + '\n');
  const forward = msg => write(JSON.stringify(msg));
  // task 317: an open turn with no `session/update` of the agent for the term means the backend dropped it.
  // The hub gets a plain error for the prompt (a red turn, not silence), the wedged child is killed, and the
  // bridge goes away with it, so the next turn starts a new agent from scratch. The hub passes its own term
  // a little reduced; without the variable the hub's default term (900 s).
  const deadlineSeconds = Number(process.env.CANOPUS_TURN_DEADLINE_SECONDS ?? 900);
  const quietLimitMs = Number.isFinite(deadlineSeconds) && deadlineSeconds > 1 ? (deadlineSeconds - 1) * 1000 : 0;
  const silence = createSilenceWatch(quietLimitMs);
  let leaving = false;
  function stopChild() {
    if (child.pid === undefined) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGKILL');
  }
  child.stdin.on('error', () => {});
  child.on('exit', code => { if (!leaving) process.exit(code ?? 1); });
  child.on('error', () => { if (!leaving) process.exit(1); });
  createInterface({ input: child.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    mapModelOptions(msg.result?.configOptions);
    mapModelOptions(msg.params?.update?.configOptions);
    if (msg.method === 'session/update') silence.event(Date.now());
    if (msg.id !== undefined && msg.id !== null) silence.answered(msg.id);
    forward(msg);
  });
  createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    const p = msg.params;
    if (restricted && msg.method) {
      const supported = ['initialize', 'session/new', 'session/prompt', 'session/cancel', 'session/set_model'];
      const setting = msg.method === 'session/set_config_option' && ['model', 'effort'].includes(p?.configId);
      if (!supported.includes(msg.method) && !setting) {
        if (msg.id !== undefined) forward({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unavailable in Preparation' } });
        return;
      }
      if (msg.method === 'session/new' && p) p.mcpServers = [];
    }
    if (msg.method === 'session/set_config_option' && p?.configId === 'model') p.value = native.get(p.value) ?? p.value;
    if (msg.method === 'session/set_model' && p) p.modelId = native.get(p.modelId) ?? p.modelId;
    if (msg.method === 'session/prompt' && msg.id !== undefined) silence.prompt(msg.id, Date.now());
    if (msg.method === 'session/cancel') silence.close();
    child.stdin.write(JSON.stringify(msg) + '\n');
  });
  if (quietLimitMs > 0) {
    setInterval(() => {
      const stuck = silence.due(Date.now());
      if (!stuck) return;
      silence.close();
      const minutes = Math.max(1, Math.round(stuck.quietMs / 60000));
      const last = JSON.stringify({ jsonrpc: '2.0', id: stuck.id, error: { code: -32000, message: `backend timeout: no events for ${minutes} min` } }) + '\n';
      console.error(`the bridge leaves: the turn ${JSON.stringify(stuck.id)} is silent for ${stuck.quietMs} ms`);
      leaving = true;
      stopChild();
      process.stdout.write(last, () => process.exit(0));
      setTimeout(() => process.exit(0), 2000);
    }, 1000).unref?.();
  }
  process.stdin.on('end', () => child.stdin.end());
}
