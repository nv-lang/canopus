// thread-row.js — то, что живёт у строки сессии и шапки проекта в левой колонке (задача 192): меню «⋯», переименование
// на месте и перетаскивание. Состояние (какое меню открыто, что переименовывается, что тащат) хранится здесь, а список рисует
// view.js; когда состояние меняется, зовётся deps.render(). Текст — только textContent (dom.js).
//
// Перетаскивание: сессию можно поставить выше или ниже другой сессии того же проекта (порядок ложится на сервер сигналом
// session_reorder), вложить в другую сессию (session_reparent), бросить на шапку другого проекта (сигнал session_move) или на «Без проекта»; проект можно поставить выше
// или ниже другого проекта (порядок ложится в projects.json). Место вставки — линия над или под строкой, шапка проекта,
// куда бросают сессию, подсвечивается. Пока тащат, список не перерисовывается: иначе браузер теряет источник и обрывает перенос.

import { t } from './strings.js';
import { h, icon } from './dom.js';
import { moveInOrder } from './lists.js';
import { commitsText } from './routes.js';

/**
 * @param doc  document
 * @param deps { handlers, projects() — список проектов страницы или null, confirm(text, {ok, cancel}) — Promise<boolean>, linkFor(id) — ссылка на сессию, render() }
 *   handlers: onPin(id, pinned), onUnread(id, on), onRename(id, name), onCopy(text), onMoveSession(id, projectId), onDeleteSession(id),
 *   onReorderSessions(ids), onReorderProjects(ids)
 */
export function createSideKit(doc, deps) {
  const { handlers, projects, confirm, linkFor, render } = deps;
  let menu = null; // { id, sub: '' | 'move' | 'parent', at: 'row' | 'head' } — привязка к нажатой кнопке: строка списка или шапка чата (задача 261)
  let renaming = null; // { id, draft, fresh }
  let drag = null; // { kind: 'session' | 'project', id, group, project, el }
  let marked = null; // { el, cls }
  let deferred = false;
  let rebuilding = false;

  // ---------------------------------------------------------------- меню «⋯»

  function closeMenu() {
    if (!menu) return;
    menu = null;
    render();
  }

  function menuRow({ label, iconId, onPick, danger = false, expanded, checked, submenu }) {
    const row = h(doc, 'button', {
      type: 'button', class: danger ? 'menu-item is-danger' : 'menu-item',
      role: checked === undefined ? 'menuitem' : 'menuitemradio',
      tabindex: -1,
      'aria-checked': checked === undefined ? undefined : String(checked),
      'data-submenu': submenu,
      'aria-haspopup': expanded === undefined ? undefined : 'menu',
      'aria-expanded': expanded === undefined ? undefined : String(expanded),
    },
      h(doc, 'span', { class: 'menu-check' }, iconId ? icon(doc, iconId) : false),
      h(doc, 'span', { class: 'menu-label' }, h(doc, 'span', { text: label })),
      expanded !== undefined || checked
        ? h(doc, 'span', { class: 'menu-end' }, icon(doc, checked ? 'i-check' : 'i-chevron-right'))
        : false);
    row.addEventListener('click', (e) => { e.stopPropagation(); onPick(); });
    return row;
  }

  const separator = () => h(doc, 'div', { class: 'menu-sep', role: 'separator' });

  function startRename(session) {
    menu = null;
    renaming = { id: session.id, draft: session.name, fresh: true };
    render();
  }

  function askDelete(session) {
    menu = null;
    render();
    const descendants = deps.descendants?.(session.id) || [];
    const ids = descendants.map(thread => thread.id);
    const text = ids.length > 0
      ? t('session.delete_with_kids', { name: session.name, n: ids.length })
      : t('session.delete_confirm', { name: session.name });
    const words = ids.length > 0 ? { ok: t('session.delete_kids_ok') } : undefined;
    (words ? confirm(text, words) : confirm(text)).then((yes) => {
      if (!yes) return;
      // ветка и дерево задачи живут, пока есть сессия; не влитую работу не теряем молча: владелец выбирает
      const task = session.routeState && session.routeState.task;
      const work = task && task.worktree ? task.unmergedCommits : 0;
      // задача 192.4: у работы без задачи свои ветка и дерево wip/<имя>: не влитая работа или изменённые файлы — тот же вопрос
      const where = session.routeState && !task ? session.routeState.where : null;
      const wip = where && where.kind === 'wip' && where.work ? where : null;
      if (!work && !wip) { handlers.onDeleteThread(session.id, '', ids); return; }
      const ask = wip
        ? t('session.delete_wip', { branch: wip.branch, what: wip.unmergedCommits > 0 ? commitsText(wip.unmergedCommits) : t('session.delete_wip_dirty') })
        : t('session.delete_work', { commits: commitsText(work) });
      confirm(ask, { ok: t('session.delete_all'), cancel: t('session.delete_keep') })
        .then((all) => handlers.onDeleteThread(session.id, all ? 'drop' : 'keep', ids));
    });
  }

  async function askArchive(session) {
    closeMenu();
    if (session.archived) {
      handlers.onArchiveThread(session.id, false);
      return;
    }
    const ids = (deps.descendants?.(session.id) || []).filter(thread => !thread.archived).map(thread => thread.id);
    if (ids.length && !await confirm(t('session.archive_with_kids', { name: session.name, n: ids.length }), {
      title: t('session.archive_title'), ok: t('session.archive'), destructive: false,
    })) return;
    handlers.onArchiveThread(session.id, true, ids);
  }

  /** Меню открытой сессии у своей кнопки (или null): at — где открыто, 'row' (строка списка) или 'head' (шапка чата). ctx: { pinned, unread }. */
  function menuFor(session, ctx, at = 'row') {
    if (!menu || menu.id !== session.id || menu.at !== at) return null;
    const attrs = { class: 'menu session-menu', role: 'menu', 'data-side': 'right' };
    if (menu.point) attrs['data-pointer-menu'] = 'true';
    const moveOpen = menu.sub === 'move';
    const move = menuRow({
      label: t('session.menu_move'), iconId: 'i-folder', expanded: moveOpen,
      submenu: 'move', onPick: () => changeSubmenu(moveOpen ? '' : 'move'),
    });
    const destination = (name, id) => {
      const current = (session.projectId || '') === id;
      return menuRow({
        label: name, iconId: 'i-folder', checked: current,
        onPick: () => { closeMenu(); if (!current) handlers.onMoveThread(session.id, id); },
      });
    };
    const parentOpen = menu.sub === 'parent';
    const parentLabel = t('session.menu_parent');
    const pickParent = !session.archived && !session.draft && !session.sideChat && handlers.onReparentThread
      ? menuRow({ label: parentLabel, iconId: 'i-folder', expanded: parentOpen, submenu: 'parent',
          onPick: () => changeSubmenu(parentOpen ? '' : 'parent') })
      : false;
    const parentOption = (id, name) => menuRow({
      label: name, checked: (session.parent || '') === id,
      onPick: () => {
        closeMenu();
        if ((session.parent || '') !== id) deps.reparent(session.id, id);
      },
    });
    const submenu = parentOpen ? h(doc, 'div', {
      class: 'menu thread-project-submenu', role: 'menu', 'aria-label': parentLabel,
    }, parentOption('', t('session.menu_parent_root')),
    ...deps.threads().filter(s => s.id === session.parent || deps.canNest(session.id, s.id))
      .map(s => parentOption(s.id, s.name))) : moveOpen ? h(doc, 'div', {
      class: 'menu thread-project-submenu', role: 'menu', 'aria-label': t('session.menu_move'),
    }, ...(projects() ?? []).map(p => destination(p.name, p.id)), destination(t('sessions.no_project'), '')) : false;
    return h(doc, 'div', attrs,
      menuRow({ label: t('session.menu_rename'), iconId: 'i-pencil', onPick: () => { if (ctx.rename) { menu = null; render(); ctx.rename(); } else startRename(session); } }),
      menuRow({
        label: t('session.menu_link'), iconId: 'i-copy',
        onPick: () => { menu = null; render(); handlers.onCopy(linkFor(session.id)); },
      }),
      menuRow({ label: 'Скопировать ID потока', iconId: 'i-copy',
        onPick: () => { closeMenu(); handlers.onCopy(session.id); } }),
      ...(session.threadDataPath ? [menuRow({ label: 'Скопировать путь к данным потока', iconId: 'i-copy',
        onPick: () => { closeMenu(); handlers.onCopy(session.threadDataPath); } })] : []),
      ...(session.workspaceBase && session.workspaceCwd ? [menuRow({ label: 'Скопировать путь к рабочему дереву', iconId: 'i-copy',
        onPick: () => { closeMenu(); handlers.onCopy(session.workspaceCwd); } })] : []),
      separator(),
      menuRow({
        label: ctx.pinned ? t('session.menu_unpin') : t('session.menu_pin'), iconId: 'i-pin',
        onPick: () => { menu = null; render(); handlers.onPin(session.id, !ctx.pinned); },
      }),
      menuRow({
        label: ctx.unread ? t('session.menu_read') : t('session.menu_unread'), iconId: 'i-dot',
        onPick: () => { menu = null; render(); handlers.onUnread(session.id, !ctx.unread); },
      }),
      ...(!session.archived && handlers.onNewChild ? [menuRow({ label: t('session.menu_new_child'), iconId: 'i-plus', onPick: () => { closeMenu(); handlers.onNewChild(session.id); } })] : []),
      ...(!session.archived && handlers.onContinueThread ? [menuRow({ label: 'Продолжить в новом потоке', iconId: 'i-plus', onPick: () => { closeMenu(); handlers.onContinueThread(session.id); } })] : []),
      move, pickParent, submenu,
      separator(),
      ...(session.workspaceBase && !session.workspaceState && handlers.onWorktreeLifecycle ? [menuRow({
        label: t('session.worktree_close'), iconId: 'i-folder',
        onPick: () => { closeMenu(); handlers.onWorktreeLifecycle(session.id, 'close'); },
      })] : []),
      ...(handlers.onArchiveThread ? [menuRow({
        label: t(session.archived ? 'session.restore_archive' : 'session.archive'), iconId: session.archived ? 'i-arrow-up' : 'i-archive',
        onPick: () => askArchive(session),
      })] : []),
      menuRow({ label: t('session.menu_delete'), iconId: 'i-trash', danger: true, onPick: () => askDelete(session) }));
  }

  function archiveButton(session) {
    if (!handlers.onArchiveThread || isRenamingThread(session.id)) return false;
    const label = session.archived ? t('session.restore_archive') : t('session.archive');
    const button = h(doc, 'button', { type: 'button', class: 'session-archive', title: label, 'aria-label': label },
      icon(doc, session.archived ? 'i-arrow-up' : 'i-archive'));
    button.addEventListener('click', () => askArchive(session));
    return button;
  }

  function isRenamingThread(id) {
    return renaming?.id === id;
  }

  /** Шеврон ⌄ в шапке чата (задача 192.6): открывает то же меню действий сессии. */
  function headButton(session) {
    return menuButton(session, 'head', 'icon-btn small head-menu-btn', icon(doc, 'i-chevron-down'));
  }

  /** Меню сессии по правой кнопке на строке списка. */
  function openRowMenu(session, event) {
    const rect = event?.currentTarget?.getBoundingClientRect?.();
    const point = event && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY }
      : rect && { x: rect.left, y: rect.bottom };
    menu = { id: session.id, sub: '', at: 'row', point };
    render();
    doc.body.querySelector('.session-menu .menu-item')?.focus({ preventScroll: true });
  }

  function positionPointerMenu(root) {
    if (!menu?.point) return;
    const popup = root.querySelector('[data-pointer-menu]');
    const viewport = doc.documentElement;
    if (!popup?.getBoundingClientRect || !viewport) return;
    if (typeof popup.showPopover === 'function') {
      popup.setAttribute('popover', 'manual');
      popup.showPopover();
    }
    const { width, height } = popup.getBoundingClientRect();
    const { x, y } = menu.point;
    const inset = 6;
    const right = viewport.clientWidth - inset;
    const bottom = viewport.clientHeight - inset;
    const left = x + width <= right ? x : x - width;
    const top = y + height <= bottom ? y : y - height;
    popup.style.left = `${Math.max(inset, Math.min(left, right - width))}px`;
    popup.style.top = `${Math.max(inset, Math.min(top, bottom - height))}px`;
  }

  function positionMenus(root) {
    positionPointerMenu(root);
    const parent = root.querySelector('.session-menu');
    const popup = parent?.querySelector('.thread-project-submenu');
    const viewport = doc.documentElement;
    if (!popup?.getBoundingClientRect || !viewport) return;
    if (typeof popup.showPopover === 'function') {
      popup.setAttribute('popover', 'manual');
      popup.showPopover();
    }
    const anchor = parent.querySelector('[aria-expanded="true"][data-submenu]').getBoundingClientRect();
    const bounds = parent.getBoundingClientRect();
    const { width, height } = popup.getBoundingClientRect();
    const inset = 6;
    const right = viewport.clientWidth - inset;
    const bottom = viewport.clientHeight - inset;
    const overlap = 4;
    const rightSide = bounds.right - overlap;
    const left = rightSide + width <= right ? rightSide : bounds.left + overlap - width;
    popup.style.left = `${Math.max(inset, Math.min(left, right - width))}px`;
    const top = left >= inset ? anchor.top : anchor.bottom + 4;
    popup.style.top = `${Math.max(inset, Math.min(top, bottom - height))}px`;
  }

  function changeSubmenu(sub) {
    const trigger = sub || menu.sub;
    menu = { ...menu, sub };
    render();
    doc.body.querySelector(sub ? '.thread-project-submenu [role="menuitemradio"]' : `.session-menu [data-submenu="${trigger}"]`)?.focus({ preventScroll: true });
  }

  doc.defaultView?.addEventListener?.('resize', () => {
    if (menu) closeMenu();
  });

  /** Кнопка, открывающая меню сессии в своём месте (at): повторный клик закрывает, другая кнопка переносит меню к себе. */
  function menuButton(session, at, cls, glyph) {
    const label = t('session.menu', { name: session.name });
    const open = menu !== null && menu.id === session.id && menu.at === at;
    const button = h(doc, 'button', {
      type: 'button', class: cls, 'data-thread-menu-id': session.id, 'aria-label': label, title: label, 'aria-haspopup': 'menu', 'aria-expanded': String(open),
    }, glyph);
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      menu = open ? null : { id: session.id, sub: '', at };
      render();
      if (!open) doc.body.querySelector('.session-menu .menu-item')?.focus({ preventScroll: true });
    });
    return button;
  }

  doc.addEventListener('click', (e) => {
    if (!menu) return;
    if (e.composedPath().some((n) => n && n.classList && n.classList.contains('session-menu'))) return;
    closeMenu();
  });
  doc.addEventListener('keydown', (e) => {
    if (!menu) return;
    const parent = doc.body.querySelector('.session-menu');
    const submenu = parent?.querySelector('.thread-project-submenu');
    const sub = e.target?.getAttribute?.('data-submenu');
    if (e.key === 'Escape' || (e.key === 'ArrowLeft' && submenu?.contains(e.target))) {
      e.preventDefault();
      if (submenu) changeSubmenu('');
      else {
        const { id, at } = menu;
        closeMenu();
        const selector = at === 'head' ? '.head-menu-btn' : '.session-item';
        [...doc.body.querySelectorAll(selector)]
          .find(el => el.getAttribute('data-thread-menu-id') === id)?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === 'ArrowRight' && sub) {
      e.preventDefault();
      changeSubmenu(sub);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const currentMenu = submenu?.contains(e.target) ? submenu : parent;
    if (!currentMenu?.contains(e.target)) return;
    const items = [...currentMenu.children].filter(el => el.classList.contains('menu-item'));
    const index = items.indexOf(e.target);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
      : e.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
    e.preventDefault();
    items[next]?.focus({ preventScroll: currentMenu !== submenu });
  });

  // ---------------------------------------------------------------- переименование на месте

  function finishRename(session, save) {
    if (!renaming || renaming.id !== session.id || rebuilding) return;
    const name = renaming.draft.trim();
    renaming = null;
    if (save && name !== '' && name !== session.name) handlers.onRename(session.id, name);
    render();
  }

  /** Поле вместо кнопки строки: те же размеры, Enter сохраняет, Esc отменяет, уход из поля сохраняет. */
  function renameField(session) {
    const input = h(doc, 'input', {
      class: 'session-rename', type: 'text', maxlength: '200', autocomplete: 'off', spellcheck: 'false', 'aria-label': t('session.rename_label'),
    });
    input.value = renaming.draft;
    input.addEventListener('input', () => { if (renaming) renaming.draft = input.value; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finishRename(session, true); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishRename(session, false); }
    });
    input.addEventListener('blur', () => finishRename(session, true));
    return h(doc, 'div', { class: 'session-item is-renaming' }, input);
  }

  /** После перерисовки списка: поле переименования получает фокус (при первом показе — с выделенным названием). */
  function afterRender(root) {
    positionMenus(root);
    if (!renaming) return;
    const input = root.querySelector('.session-rename');
    if (!input) return;
    input.focus();
    if (renaming.fresh) {
      renaming.fresh = false;
      if (typeof input.select === 'function') input.select();
    } else if (typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  // ---------------------------------------------------------------- перетаскивание

  function clearMark() {
    if (!marked) return;
    marked.el.classList.remove(marked.cls);
    marked = null;
  }

  function setMark(el, cls) {
    if (marked && marked.el === el && marked.cls === cls) return;
    clearMark();
    el.classList.add(cls);
    marked = { el, cls };
  }

  function endDrag() {
    clearMark();
    if (drag && drag.el) drag.el.classList.remove('is-dragging');
    drag = null;
    if (deferred) { deferred = false; render(); }
  }

  function startDrag(e, el, info) {
    if (menu) menu = null;
    drag = { ...info, el };
    el.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', info.id); } catch { /* перенос без данных тоже работает */ }
    }
  }

  function isAfter(el, e) {
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { top: 0, height: 0 };
    return e.clientY > r.top + r.height / 2;
  }

  function accept(e) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  }

  // The centre nests a thread. The upper and lower edges keep the existing ordering gesture.
  function rowDnd(row, info) {
    if (!info.enabled) return;
    row.setAttribute('draggable', 'true');
    row.addEventListener('dragstart', (e) => startDrag(e, row, { kind: 'session', id: info.id, group: info.group, project: info.projectId, parent: info.parent }));
    row.addEventListener('dragend', endDrag);
    function target(e) {
      if (drag?.kind !== 'session' || drag.id === info.id) return '';
      const rect = row.getBoundingClientRect();
      const position = (e.clientY - rect.top) / rect.height;
      if (handlers.onReparentThread && position >= 0.25 && position <= 0.75) {
        return deps.canNest(drag.id, info.id) ? 'drop-into' : '';
      }
      if (drag.group !== info.group) return '';
      if (handlers.onReparentThread && drag.parent !== info.parent) {
        if (!info.parent && drag.project !== info.projectId) return '';
        if (!deps.canNest(drag.id, info.parent)) return '';
      }
      return isAfter(row, e) ? 'drop-after' : 'drop-before';
    }
    row.addEventListener('dragover', (e) => {
      const mode = target(e);
      if (!mode) { clearMark(); return; }
      accept(e);
      setMark(row, mode);
    });
    row.addEventListener('dragleave', (e) => { if (marked?.el === row && !row.contains(e.relatedTarget)) clearMark(); });
    row.addEventListener('drop', (e) => {
      const mode = target(e);
      if (!mode) return;
      e.preventDefault();
      const moved = drag.id;
      if (mode === 'drop-into') {
        endDrag();
        deps.reparent(moved, info.id);
        return;
      }
      clearMark();
      const changingParent = handlers.onReparentThread && drag.parent !== info.parent;
      if (changingParent && deps.reparent(moved, info.parent) === false) return;
      const ids = moveInOrder(info.ids, moved, info.id, mode === 'drop-after');
      if (changingParent || ids.join('\n') !== info.ids.join('\n')) (info.reorder || handlers.onReorderThreads)(ids);
    });
  }

  /**
   * Шапка проекта: её можно тащить (порядок проектов), на неё можно бросить проект (поставить рядом) или сессию (перенести в проект).
   * @param info { section, head, projectId, free — группа «Без проекта»: сессию можно бросить, тащить нельзя }
   */
  function projectDnd({ section, head, projectId, free = false, moveThread = handlers.onMoveThread, isPlaced = () => false }) {
    const real = projectId !== '';
    const canMove = () => drag?.kind === 'session' && (real || free) && (drag.project !== projectId || isPlaced(drag.id));
    if (real) {
      const toggle = head.querySelector('.sidebar-section-toggle');
      toggle?.setAttribute('draggable', 'true');
      head.setAttribute('draggable', 'true');
      head.addEventListener('dragstart', (e) => {
        if (e.target !== head && e.target !== toggle) return;
        startDrag(e, section, { kind: 'project', id: projectId, group: '', project: projectId });
      });
      head.addEventListener('dragend', endDrag);
    }
    head.addEventListener('dragover', (e) => {
      if (!drag) return;
      if (canMove()) {
        accept(e);
        setMark(head, 'drop-into');
      } else if (drag.kind === 'project' && real && drag.id !== projectId) {
        accept(e);
        setMark(section, isAfter(head, e) ? 'drop-after' : 'drop-before');
      }
    });
    head.addEventListener('dragleave', (e) => { if (marked && (marked.el === head || marked.el === section) && !head.contains(e.relatedTarget)) clearMark(); });
    head.addEventListener('drop', (e) => {
      if (!drag) return;
      if (canMove()) {
        e.preventDefault();
        const moved = drag.id;
        clearMark();
        endDrag();
        moveThread(moved, projectId);
      } else if (drag.kind === 'project' && real && drag.id !== projectId) {
        e.preventDefault();
        const after = isAfter(head, e);
        const moved = drag.id;
        clearMark();
        const list = (projects() ?? []).map((p) => p.id);
        const ids = moveInOrder(list, moved, projectId, after);
        if (ids.join('\n') !== list.join('\n')) handlers.onReorderProjects(ids);
      }
    });
  }

  function sectionDnd(section, head, id, reorder, moveThread) {
    if (moveThread) {
      head.addEventListener('dragover', (e) => {
        if (drag?.kind !== 'session') return;
        accept(e);
        setMark(head, 'drop-into');
      });
      head.addEventListener('drop', (e) => {
        if (drag?.kind !== 'session') return;
        e.preventDefault();
        const moved = drag.id;
        endDrag();
        moveThread(moved, id);
      });
    }
    head.querySelector('.sidebar-section-toggle')?.setAttribute('draggable', 'true');
    head.setAttribute('draggable', 'true');
    head.addEventListener('dragstart', (e) => startDrag(e, section, { kind: 'section', id }));
    head.addEventListener('dragend', endDrag);
    head.addEventListener('dragover', (e) => {
      if (drag?.kind !== 'section' || drag.id === id) return;
      accept(e);
      setMark(section, isAfter(head, e) ? 'drop-after' : 'drop-before');
    });
    head.addEventListener('dragleave', (e) => { if (marked?.el === section && !head.contains(e.relatedTarget)) clearMark(); });
    head.addEventListener('drop', (e) => {
      if (drag?.kind !== 'section' || drag.id === id) return;
      e.preventDefault();
      const moved = drag.id;
      endDrag();
      reorder(moved, id, isAfter(head, e));
    });
  }

  return {
    menuFor, openRowMenu, headButton, archiveButton, positionMenus, renameField, afterRender, rowDnd, projectDnd, sectionDnd,
    isRenaming: isRenamingThread,
    isDragging: () => drag !== null,
    /** Перерисовку отложили, пока тащат: после броска она выполнится сама. */
    deferRender() { deferred = true; },
    /** Обёртка вокруг пересборки списка: уход фокуса из удаляемого поля не считается завершением переименования. */
    rebuild(fn) { rebuilding = true; try { fn(); } finally { rebuilding = false; } },
    /** Что из состояния видно на экране: часть подписи списка (перерисовывается, когда меняется). */
    sig: () => JSON.stringify([menu, renaming ? renaming.id : '']),
    closeMenu,
  };
}
