// projects-api.js — клиент HTTP к проектам и обзору папок сервиса. Только fetch (его подставляют), без DOM.
// Все методы возвращают { ok, ... } и не бросают: ошибка сети и ответ 4xx/5xx — обычный исход, страница показывает текст.

import { errorText, makeProject, parseProjects, normalizePath } from './projects.js';

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

/** @param fetchFn () => fetch: берётся при каждом вызове, потому что мок подменяет globalThis.fetch после старта */
export function createProjectsApi(fetchFn, failText = 'Нет связи с сервисом') {
  async function call(method, url, body) {
    try {
      const init = { method, cache: 'no-store', headers: {} };
      if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
      const response = await fetchFn()(url, init);
      const json = await readJson(response);
      if (!response.ok) return { ok: false, status: response.status, error: errorText(json, `${failText} (${response.status})`) };
      return { ok: true, status: response.status, body: json };
    } catch {
      return { ok: false, status: 0, error: failText };
    }
  }

  async function folders(url) {
    const r = await call('GET', url);
    if (!r.ok) return r;
    const b = r.body || {};
    return {
      ok: true,
      path: typeof b.path === 'string' ? normalizePath(b.path) : '',
      parent: typeof b.parent === 'string' ? normalizePath(b.parent) : null,
      entries: (Array.isArray(b.entries) ? b.entries : []).filter((e) => e && typeof e.name === 'string' && e.dir !== false),
      last: typeof b.last === 'string' ? normalizePath(b.last) : '',
      recent: (Array.isArray(b.recent) ? b.recent : []).filter((p) => typeof p === 'string').map(normalizePath),
      repository: typeof b.repository === 'string' ? b.repository : '',
    };
  }

  function checkoutUrl(projectId, daemonId) {
    return '/api/projects/' + encodeURIComponent(projectId) +
      '/daemons/' + encodeURIComponent(daemonId) + '/checkout';
  }

  return {
    listResultRepos() { return call('GET', '/api/result-repositories'); },
    inspectResultRepo(path) { return call('GET', `/api/result-repositories/inspect?path=${encodeURIComponent(path)}`); },
    registerResultRepo(snapshot) { return call('POST', '/api/result-repositories', { ...snapshot, word: 'подтверждаю' }); },
    async list() {
      const r = await call('GET', '/api/projects');
      return r.ok ? { ok: true, projects: parseProjects(r.body) } : r;
    },
    async get(id) {
      const r = await call('GET', `/api/projects/${encodeURIComponent(id)}`);
      return r.ok ? { ok: true, project: makeProject(r.body) } : r;
    },
    async create(payload) {
      const r = await call('POST', '/api/projects', payload);
      return r.ok ? { ok: true, id: r.body && r.body.id } : r;
    },
    /** Порядок проектов сверху вниз (перетаскивание): ids — все id проектов. */
    order(ids) { return call('POST', '/api/project-order', { ids }); },
    update(id, payload) { return call('PUT', `/api/projects/${encodeURIComponent(id)}`, payload); },
    remove(id) { return call('DELETE', `/api/projects/${encodeURIComponent(id)}`); },
    /** Каталоги по пути; пустой путь — корни дисков и недавние. */
    fsList(path = '', { roots = false } = {}) {
      return folders(`/api/fs/list?path=${encodeURIComponent(path)}${roots ? '&roots=1' : ''}`);
    },
    checkoutFolders(projectId, daemonId, path = '', setup = false) {
      return folders(checkoutUrl(projectId, daemonId) + '?path=' + encodeURIComponent(path) + (setup ? '&setup=1' : ''));
    },
    /** Каталоги демона для нового проекта — до его регистрации (задача 361). */
    daemonFolders(daemonId, path = '') {
      return folders(`/api/daemons/${encodeURIComponent(daemonId)}/folders?path=${encodeURIComponent(path)}`);
    },
    /** Демон проверяет папку, ничего не привязывая. */
    async daemonCheck(daemonId, path) {
      const r = await call('GET', `/api/daemons/${encodeURIComponent(daemonId)}/checkout?path=${encodeURIComponent(path)}`);
      return r.ok ? { ok: true, path: normalizePath(r.body && r.body.path) || path } : r;
    },
    checkouts(projectId) { return call('GET', `/api/projects/${encodeURIComponent(projectId)}/checkouts`); },
    removeCheckout(projectId, daemonId) { return call('DELETE', checkoutUrl(projectId, daemonId)); },
    saveCheckout(projectId, daemonId, path, repository, adopt = false) {
      return call('PUT', checkoutUrl(projectId, daemonId), { path, repository, ...(adopt ? { adopt } : {}) });
    },
    async daemonGit(projectId, daemonId, existing = '') {
      const response = await call('GET', '/api/projects/' + encodeURIComponent(projectId) +
        '/daemons/' + encodeURIComponent(daemonId) + '/git' + (existing ? '?reuse=' + encodeURIComponent(existing) : ''));
      if (!response.ok) return response;
      const body = response.body || {};
      return { ok: true, path: normalizePath(body.path), branch: typeof body.branch === 'string' ? body.branch : '', dirty: body.dirty === true,
        isRepo: body.is_repo === true,
        sources: Array.isArray(body.sources) ? body.sources.filter(source => typeof source === 'string') : [],
        worktrees: Array.isArray(body.worktrees) ? body.worktrees.filter(path => typeof path === 'string') : [],
        worktreeInventory: Array.isArray(body.worktree_inventory)
          ? body.worktree_inventory.filter(tree => tree && typeof tree.path === 'string')
          : null,
      };
    },
    /** Репозиторий ли папка и какая в нём ветка. */
    async fsGit(path) {
      const r = await call('GET', `/api/fs/git?path=${encodeURIComponent(path)}`);
      if (!r.ok) return { ok: false, isRepo: false, branch: '', error: r.error };
      const b = r.body || {};
      return { ok: true, isRepo: b.is_repo === true, branch: typeof b.branch === 'string' ? b.branch : '', sources: Array.isArray(b.sources) ? b.sources.filter(s => typeof s === 'string') : [] };
    },
  };
}
