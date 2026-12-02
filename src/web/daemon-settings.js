import { h } from './dom.js';
import { t } from './strings.js';

const STATUS_LABEL = {
  online: 'daemon.status_online',
  offline: 'daemon.status_offline',
  checking: 'daemon.status_checking',
  pending: 'daemon.status_pending',
  expired: 'daemon.status_expired',
  revoked: 'daemon.status_revoked',
  refused: 'daemon.status_refused',
};

const UPDATE_MODE = { hub: 'daemon.update_hub', 'hub-binary': 'daemon.update_hub_binary' };
const UPDATE_LABEL = {
  queued: 'daemon.update_queued',
  downloading: 'daemon.update_downloading',
  restarting: 'daemon.update_restarting',
  checking: 'daemon.update_checking',
  succeeded: 'daemon.update_succeeded',
  rolled_back: 'daemon.update_rolled_back',
  refused: 'daemon.update_refused',
  failed: 'daemon.update_failed',
};

export function daemonDisplayName(machine) {
  return machine.update_mode === 'hub-binary' ? t('project.local_machine') : machine.name || machine.id;
}

export function daemonStatus(status) {
  return t(STATUS_LABEL[status] || STATUS_LABEL.checking);
}

export function daemonAgentAllowed(machine, id) {
  if (machine?.transport !== 'direct') return true;
  return machine.status === 'online' && (machine.agents || []).some(agent => agent.id === id && agent.available === true);
}

export function daemonAddress(machine) {
  return machine.hub || (machine.host && machine.port ? `${machine.host}:${machine.port}` : '');
}

export function daemonContact(lastContact) {
  return t('daemon.last_contact', { last: lastContact ? new Date(lastContact).toLocaleString('ru-RU') : '—' });
}

export async function daemonRequest(fetcher, action = '', input) {
  const options = input === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  };
  const response = await fetcher('/api/daemons' + (action ? '/' + action : ''), options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || t('daemon.failed'));
  return result;
}

export function createDaemonSettings(doc, { refresh, mutate }) {
  const win = doc.defaultView;
  const dialog = h(doc, 'dialog', { class: 'dialog modal daemon-settings', 'aria-labelledby': 'daemon-settings-title' });
  const relayLine = h(doc, 'p', { class: 'muted daemon-status daemon-relay-status', hidden: true });
  const list = h(doc, 'ul', { class: 'daemon-list' });
  const notice = h(doc, 'p', { role: 'status' });
  const issue = h(doc, 'button', { type: 'submit', class: 'primary', text: t('daemon.issue') });
  const idInput = h(doc, 'input', { required: true, pattern: '[a-z0-9_\\-]{1,64}', autocomplete: 'off' });
  const address = h(doc, 'input', { type: 'url', required: true, autocomplete: 'off' });
  const platform = h(doc, 'select', {},
    h(doc, 'option', { value: 'windows', text: 'Windows' }),
    h(doc, 'option', { value: 'linux', text: 'Linux' }),
  );
  const cwdInput = h(doc, 'input', { autocomplete: 'off' });
  const commandLabel = h(doc, 'span');
  const key = h(doc, 'textarea', { readonly: true, rows: 4, autocomplete: 'off', spellcheck: 'false' });
  const expiry = h(doc, 'p', { class: 'muted' });
  const copy = h(doc, 'button', { type: 'button', text: t('daemon.copy') });
  copy.addEventListener('click', async () => {
    try {
      await win.navigator.clipboard.writeText(key.value);
      notice.textContent = t('daemon.copied');
    } catch {
      key.select();
      notice.textContent = t('daemon.copy_manually');
    }
  });
  const credential = h(doc, 'div', { hidden: true, class: 'daemon-credential' },
    h(doc, 'label', { class: 'field' }, commandLabel, key), copy, expiry,
  );
  const formTitle = h(doc, 'h4', { text: t('daemon.add') });
  const form = h(doc, 'form', { class: 'proj-form' },
    formTitle,
    h(doc, 'label', { class: 'field' }, t('daemon.id'), idInput),
    h(doc, 'label', { class: 'field' }, t('daemon.hub_address'), address),
    h(doc, 'label', { class: 'field' }, t('daemon.platform'), platform),
    h(doc, 'label', { class: 'field' }, t('daemon.cwd'), cwdInput),
    h(doc, 'div', { class: 'actions' }, issue),
  );
  const close = h(doc, 'button', { type: 'button', text: t('daemon.close') });
  close.addEventListener('click', () => dialog.close());
  const title = h(doc, 'h3', { id: 'daemon-settings-title', text: t('daemon.title') });
  dialog.append(title,
    relayLine, list, form, credential, notice, h(doc, 'div', { class: 'actions' }, close));
  doc.body.append(dialog);

  let timer;
  let expiresAt = 0;
  let issuedId = '';
  let generation = 0;
  let signature = '';
  let pending = false;
  const clearCredential = () => {
    key.value = '';
    credential.hidden = true;
    issuedId = '';
    expiresAt = 0;
  };

  async function run(action, input) {
    pending = true;
    issue.disabled = true;
    notice.textContent = '';
    try {
      return await mutate(action, input);
    } catch (error) {
      notice.textContent = error.message || t('daemon.failed');
      return null;
    } finally {
      pending = false;
      issue.disabled = false;
    }
  }

  function render(machines, relay) {
    if (issuedId && (expiresAt <= Date.now() || machines.some(machine => machine.id === issuedId && machine.status !== 'pending'))) {
      clearCredential();
    }
    if (relay?.origin && !address.value) address.value = relay.origin;
    const next = JSON.stringify([machines, relay?.address, relay?.status, relay?.reason]);
    if (next === signature) return;
    signature = next;
    if (relay && relay.address) {
      relayLine.hidden = false;
      relayLine.dataset.status = relay.status;
      const relayStatus = t({ online: 'daemon.relay_online', connecting: 'daemon.relay_connecting' }[relay.status] || 'daemon.relay_error');
      relayLine.textContent = t('daemon.relay', { address: relay.address, status: relayStatus })
        + (relay.reason ? ` — ${relay.reason}` : '');
    } else {
      relayLine.hidden = true;
      relayLine.textContent = '';
    }
    list.replaceChildren(...machines.map((machine) => {
      const { id, host, port, hub, cwd, status, build, reason, worktree_root: worktreeRoot, update_mode: updateMode, target_build: target, update: operation, last_contact: lastContact } = machine;
      const versionInfo = [build && t('daemon.version', { version: build }), updateMode && t(UPDATE_MODE[updateMode] || 'daemon.update_manual')].filter(Boolean).join(' · ');
      const row = h(doc, 'li', { class: 'daemon-machine' },
        h(doc, 'div', {},
          h(doc, 'strong', { text: daemonDisplayName(machine) }),
          h(doc, 'span', { class: 'muted', text: ` · ${daemonAddress(machine)}` }),
          h(doc, 'div', {},
            h(doc, 'span', { class: 'daemon-status', 'data-status': status, text: daemonStatus(status) }),
            versionInfo ? ` · ${versionInfo}` : null),
          target ? h(doc, 'div', { text: t('daemon.update_target', { version: target }) }) : null,
          operation && UPDATE_LABEL[operation.phase] ? h(doc, 'div', { text: [
            operation.version, t(UPDATE_LABEL[operation.phase]),
            operation.phase === 'downloading' && operation.size > 0
              ? `${Math.floor(100 * operation.offset / operation.size)}%` : '',
            operation.reason,
          ].filter(Boolean).join(' · ') }) : null,
          worktreeRoot ? h(doc, 'div', { class: 'muted', text: `Корень рабочих деревьев · ${worktreeRoot}` }) : null,
          machine.agents?.length ? h(doc, 'ul', {}, ...machine.agents.map(agent =>
            h(doc, 'li', { text: `${agent.label}${agent.available ? '' : ' · недоступен службе'}` }))) : null,
          reason ? h(doc, 'div', { text: reason }) : null,
          h(doc, 'div', { class: 'muted', text: daemonContact(lastContact) }),
          machine.revocation === 'pending' ? h(doc, 'div', { class: 'muted', text: t('daemon.revoke_pending') })
            : machine.revocation === 'unconfirmed' ? h(doc, 'div', { class: 'muted', text: t('daemon.revoke_unconfirmed') }) : null,
        ),
      );
      if (status === 'pending' || status === 'expired' || (status === 'refused' && machine.phase === 'pending')) {
        const reissue = h(doc, 'button', { type: 'button', text: t('daemon.reissue') });
        reissue.addEventListener('click', () => {
          if (pending) return;
          if (hub) {
            idInput.value = id;
            address.value = hub;
            platform.value = machine.platform || 'windows';
            cwdInput.value = cwd || '';
            form.requestSubmit();
          } else {
            issueCredential({ id, host, port, cwd });
          }
        });
        row.append(reissue);
      }
      if (status === 'online' && updateMode === 'hub' && target && target !== build &&
          !['queued', 'downloading', 'restarting', 'checking'].includes(operation?.phase)) {
        const apply = h(doc, 'button', { type: 'button', text: t('daemon.update_apply') });
        apply.addEventListener('click', async () => {
          if (pending || !win.confirm(t('daemon.update_confirm', { id, version: target }))) return;
          await run('update', { id, version: target });
          await update();
        });
        row.append(apply);
      }
      if (status !== 'revoked' && updateMode !== 'hub-binary') {
        const revoke = h(doc, 'button', { type: 'button', text: t('daemon.revoke') });
        revoke.addEventListener('click', async () => {
          if (pending || !win.confirm(t('daemon.confirm', { id }))) return;
          const result = await run('revoke', { id });
          if (result && issuedId === id) clearCredential();
        });
        row.append(revoke);
      }
      return row;
    }));
    if (!machines.length) list.append(h(doc, 'li', { class: 'muted', text: t('daemon.empty') }));
  }

  async function issueCredential(input) {
    const current = generation;
    const result = await run('issue', input);
    if (!result || current !== generation || !dialog.open) return;
    issuedId = result.id;
    expiresAt = result.expires_at;
    const time = new Date(expiresAt).toLocaleTimeString('ru-RU');
    commandLabel.textContent = t(result.install_command ? 'daemon.install_command' : 'daemon.key');
    key.value = result.install_command || result.enroll_key;
    expiry.textContent = result.install_command
      ? t(input.platform === 'windows' ? 'daemon.install_windows' : 'daemon.install_linux', { time })
      : t('daemon.expires', { port: result.enroll_port, time });
    credential.hidden = false;
    key.select();
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pending) return;
    if (!/^https:\/\/[A-Za-z0-9.:[\]-]+$/.test(address.value.trim())) {
      notice.textContent = t('daemon.bad_hub');
      return;
    }
    await issueCredential({ id: idInput.value, hub: address.value.trim(), platform: platform.value, cwd: cwdInput.value.trim() });
  });

  async function update() {
    const current = generation;
    try {
      const data = await refresh();
      if (current === generation && dialog.open) render(data.machines || [], data.relay);
    } catch {
      if (current === generation && dialog.open) notice.textContent = t('daemon.failed');
    }
  }

  dialog.addEventListener('close', () => {
    win.clearInterval(timer);
    generation += 1;
    clearCredential();
  });
  return {
    open({ add = false, onClose } = {}) {
      if (dialog.open) return;
      notice.textContent = '';
      title.textContent = t(add ? 'daemon.add' : 'daemon.title');
      list.hidden = add;
      formTitle.hidden = add;
      dialog.showModal();
      if (onClose) dialog.addEventListener('close', onClose, { once: true });
      if (add) idInput.focus();
      update();
      timer = win.setInterval(update, 3000);
    },
    render,
  };
}
