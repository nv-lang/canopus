// Only the parent pipe carries terminal data. No terminal recording or shell.
import { createInterface } from 'node:readline';
import { spawn } from 'node-pty';

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let terminal;
let ended = false;
const send = event => process.stdout.write(JSON.stringify(event) + '\n');
const stop = () => {
  if (ended) return;
  ended = true;
  try { terminal?.kill(); } catch {}
  input.close();
  process.stdin.destroy();
};
const timeout = setTimeout(stop, 10 * 60 * 1000);
timeout.unref();
input.on('close', stop);
process.on('SIGTERM', stop);
input.on('line', line => {
  if (ended) return;
  try {
    const value = JSON.parse(line);
    if (!terminal) {
      const env = { ...process.env, TERM: 'xterm-256color' };
      for (const {key, value: entry} of value.env) {
        if (process.platform === 'win32') {
          for (const existing of Object.keys(env)) {
            if (existing.toUpperCase() === key.toUpperCase()) delete env[existing];
          }
        }
        env[key] = entry;
      }
      terminal = spawn(value.program, value.args, {
        name: 'xterm-256color', cols: 100, rows: 24, cwd: value.cwd || process.cwd(), env,
      });
      terminal.onData(data => {
        if (!ended) send({ data });
        if (process.stdout.writableLength > 1024 * 1024) stop();
      });
      terminal.onExit(({ exitCode, signal }) => {
        if (!ended) send({ result: signal ? -1 : exitCode });
        stop();
      });
    } else if (typeof value.data === 'string') {
      terminal.write(value.data);
    } else if (value.cancel === true) {
      stop();
    } else if (Number.isInteger(value.cols) && Number.isInteger(value.rows)) {
      terminal.resize(Math.min(400, Math.max(20, value.cols)), Math.min(120, Math.max(4, value.rows)));
    }
  } catch {
    send({ result: -1 });
    stop();
  }
});
