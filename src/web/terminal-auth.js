// The terminal lives in this page only. Data never enters the session reducer.
import { h, icon } from './dom.js';
import { t } from './strings.js';

function assets(doc) {
  const load = (tag, props) => new Promise((resolve, reject) => {
    const node = h(doc, tag, props);
    node.addEventListener('load', resolve, { once: true });
    node.addEventListener('error', () => { node.remove(); reject(); }, { once: true });
    doc.head.append(node);
  });
  return Promise.all([
    load('link', { rel: 'stylesheet', href: '/node_modules/@xterm/xterm/css/xterm.css' }),
    load('script', { src: '/node_modules/@xterm/xterm/lib/xterm.js' }),
    load('script', { src: '/node_modules/@xterm/addon-fit/lib/addon-fit.js' }),
  ]);
}

export function terminalAuthView(doc, send) {
  const title = h(doc, 'span', { class: 'auth-title' });
  const detail = h(doc, 'span', { class: 'muted', role: 'status' });
  const method = h(doc, 'select', { 'aria-label': t('auth.method'), hidden: true });
  const start = h(doc, 'button', { type: 'button', class: 'route-btn dark', text: t('auth.open') });
  const cancel = h(doc, 'button', { type: 'button', class: 'link-btn', text: t('auth.cancel') });
  const actions = h(doc, 'div', { class: 'auth-actions' }, method, start, cancel);
  const viewport = h(doc, 'div', { class: 'auth-viewport' });
  const node = h(doc, 'section', { class: 'terminal-auth', hidden: true, 'aria-label': t('auth.title') },
    h(doc, 'div', { class: 'auth-toolbar' }, icon(doc, 'i-terminal'), title, detail, actions), viewport);
  const opened = new Map();
  let current;
  let assetLoad;
  let error = '';

  const sendAction = (kind, item, more = {}) => send(`agent_auth_${kind}`, item.trace, { attempt: item.attempt, ...more });
  function dispose(trace) {
    const entry = opened.get(trace);
    if (!entry) return;
    entry.observer.disconnect();
    entry.terminal.dispose();
    entry.host.remove();
    opened.delete(trace);
  }

  function update(trace, pending, result) {
    const previous = current;
    current = pending ? { ...pending, trace } : undefined;
    if (previous?.attempt !== current?.attempt) error = '';
    const entry = opened.get(trace);
    if (entry && (entry.attempt !== pending?.attempt || pending?.status === 'verifying')) dispose(trace);
    for (const [key, value] of opened) {
      const becomesVisible = key === trace && value.host.hidden;
      value.host.hidden = key !== trace;
      if (becomesVisible) value.fit.fit();
    }
    const status = pending?.status || result?.status;
    node.hidden = !status;
    if (!status) return;
    title.textContent = pending?.agent ? t('auth.agent', { agent: pending.agent, daemon: pending.daemon_id ?? pending.machine }) : t('auth.title');
    detail.textContent = error || (!pending && result?.reason) || t({
      required: 'auth.required', running: 'auth.running', busy: 'auth.busy', verifying: 'auth.verifying',
      ready: 'auth.ready', failed: 'auth.failed', cancelled: 'auth.cancelled',
    }[status] || 'auth.failed');
    start.hidden = status !== 'required';
    cancel.hidden = !['required', 'running'].includes(status);
    const choices = pending?.methods || [];
    method.hidden = status !== 'required' || choices.length < 2;
    const choiceKey = choices.join(',');
    if (method.dataset.choices !== choiceKey) {
      method.dataset.choices = choiceKey;
      method.replaceChildren(...choices.map(value => h(doc, 'option', { value: String(value), text: t('auth.method_n', { n: value }) })));
    }
    start.disabled = choices.length === 0 || opened.has(trace);
    viewport.hidden = !opened.has(trace);
  }

  start.addEventListener('click', async () => {
    const item = current;
    const choice = Number(method.value || item?.methods?.[0]);
    if (!item || !Number.isInteger(choice) || start.disabled) return;
    start.disabled = true;
    try {
      assetLoad ||= assets(doc).catch(() => { assetLoad = undefined; throw new Error('terminal assets unavailable'); });
      await assetLoad;
      if (current?.attempt !== item.attempt || current.status !== 'required') return;
      const win = doc.defaultView;
      const terminal = new win.Terminal({ scrollback: 300, allowProposedApi: false, cursorBlink: true, fontSize: 13 });
      const fit = new win.FitAddon.FitAddon();
      terminal.loadAddon(fit);
      const host = h(doc, 'div', { class: 'auth-terminal' });
      viewport.append(host);
      viewport.hidden = false;
      terminal.open(host);
      const observer = new win.ResizeObserver(() => { if (!host.hidden) fit.fit(); });
      observer.observe(host);
      opened.set(item.trace, { attempt: item.attempt, terminal, fit, observer, host });
      if (!sendAction('start', item, { method: choice })) {
        dispose(item.trace);
        viewport.hidden = true;
        start.disabled = false;
        return;
      }
      terminal.onData(data => {
        if (current?.attempt !== item.attempt || current.status !== 'running') return;
        // Bound messages without cutting a UTF-16 surrogate pair on a paste.
        let chunk = '';
        for (const character of data) {
          chunk += character;
          if (chunk.length >= 4096) { if (!sendAction('input', item, { data: chunk })) return; chunk = ''; }
        }
        if (chunk) sendAction('input', item, { data: chunk });
      });
      terminal.onResize(({ cols, rows }) => sendAction('resize', item, { cols, rows }));
      fit.fit();
      terminal.focus();
    } catch {
      dispose(item.trace);
      error = t('auth.assets');
      detail.textContent = error;
      viewport.hidden = true;
      start.disabled = false;
    }
  });
  cancel.addEventListener('click', () => { if (current) sendAction('cancel', current); });

  return {
    node, update, dispose,
    write(trace, { attempt, data }) {
      const entry = opened.get(trace);
      if (entry?.attempt === attempt && typeof data === 'string') entry.terminal.write(data);
    },
    disconnect() { for (const trace of opened.keys()) dispose(trace); },
  };
}
