// thread-row.js — то, что живёт у строки сессии и шапки проекта в левой колонке (задача 192): меню «⋯», переименование
// на месте и перетаскивание. Состояние (какое меню открыто, что переименовывается, что тащат) хранится здесь, а список рисует
// view.js; когда состояние меняется, зовётся deps.render(). Текст — только textContent (dom.js).
//
// Перетаскивание: сессию можно поставить выше или ниже другой сессии того же проекта (порядок ложится на сервер сигналом
// session_reorder), бросить на шапку другого проекта (сигнал session_move) или на «Без проекта»; проект можно поставить выше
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
  let menu = null; // { id, sub: '' | 'move', at: 'row' | 'head' } — привязка к нажатой кнопке: строка списка или шапка чата (задача 261)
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

  function menuRow({ label, iconId, onPick, danger = false, expanded, checked }) {
    const row = h(doc, 'button', {
      type: 'button', class: danger ? 'menu-item is-danger' : 'menu-item',
      role: checked === undefined ? 'menuitem' : 'menuitemradio',
      tabindex: -1,
      'aria-checked': checked === undefined ? undefined : String(checked),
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
    // у сессии есть дочерние (задача 192.3): владельца спрашивают про них, они не остаются сиротами молча
    const kids = typeof deps.descendants === 'function' ? deps.descendants(session.id) : [];
    const dependents = deps.lifecycleDependents?.(session.id) || [];
    const baseText = kids.length > 0
      ? t('session.delete_with_kids', { name: session.name, n: kids.length, names: kids.map((k) => `«${k.name}»`).join(', ') })
      : t('session.delete_confirm', { name: session.name });
    const text = dependents.length ? `${baseText}\nЗависимые потоки тоже будут удалены. ${dependents.map(s => `«${s.name}»`).join(', ')}.` : baseText;
    const words = kids.length > 0 ? { ok: t('session.delete_kids_ok'), cancel: t('session.delete_cancel') } : undefined;
    (words ? confirm(text, words) : confirm(text)).then((yes) => {
      if (!yes) return;
      for (const k of [...kids].reverse()) handlers.onDeleteThread(k.id);
      // ветка и дерево задачи живут, пока есть сессия; не влитую работу не теряем молча: владелец выбирает
      const task = session.routeState && session.routeState.task;
      const work = task && task.worktree ? task.unmergedCommits : 0;
      // задача 192.4: у работы без задачи свои ветка и дерево wip/<имя>: не влитая работа или изменённые файлы — тот же вопрос
      const where = session.routeState && !task ? session.routeState.where : null;
      const wip = where && where.kind === 'wip' && where.work ? where : null;
      if (!work && !wip) { handlers.onDeleteThread(session.id); return; }
      const ask = wip
        ? t('session.delete_wip', { branch: wip.branch, what: wip.unmergedCommits > 0 ? commitsText(wip.unmergedCommits) : t('session.delete_wip_dirty') })
        : t('session.delete_work', { commits: commitsText(work) });
      confirm(ask, { ok: t('session.delete_all'), cancel: t('session.delete_keep') })
        .then((all) => handlers.onDeleteThread(session.id, all ? 'drop' : 'keep'));
    });
  }

  /** Меню открытой сессии у своей кнопки (или null): at — где открыто, 'row' (строка списка) или 'head' (шапка чата). ctx: { pinned, unread }. */
  function menuFor(session, ctx, at = 'row') {
    if (!menu || menu.id !== session.id || menu.at !== at) return null;
    const attrs = { class: 'menu session-menu', role: 'menu', 'data-side': 'right' };
    if (menu.point) attrs['data-pointer-menu'] = 'true';
    const moveOpen = menu.sub === 'move';
    const move = menuRow({
      label: t('session.menu_move'), iconId: 'i-folder', expanded: moveOpen,
      onPick: () => changeMoveMenu(!moveOpen),
    });
    const destination = (name, id) => {
      const current = (session.projectId || '') === id;
      return menuRow({
        label: name, iconId: 'i-folder', checked: current,
        onPick: () => { closeMenu(); if (!current) handlers.onMoveThread(session.id, id); },
      });
    };
    const submenu = moveOpen ? h(doc, 'div', {
      class: 'menu thread-project-submenu', role: 'menu', 'aria-label': t('session.menu_move'),
    }, ...(projects() ?? []).map(p => destination(p.name, p.id)), destination(t('sessions.no_project'), '')) : false;
    return h(doc, 'div', attrs,
      menuRow({
        label: ctx.pinned ? t('session.menu_unpin') : t('session.menu_pin'), iconId: 'i-pin',
        onPick: () => { menu = null; render(); handlers.onPin(session.id, !ctx.pinned); },
      }),
      menuRow({
        label: ctx.unread ? t('session.menu_read') : t('session.menu_unread'), iconId: 'i-dot',
        onPick: () => { menu = null; render(); handlers.onUnread(session.id, !ctx.unread); },
      }),
      ...(!session.archived && handlers.onNewOwnedThread ? [menuRow({
        label: 'Новый поток с владельцем жизненного цикла', iconId: 'i-plus',
        onPick: () => { closeMenu(); handlers.onNewOwnedThread(session.id); },
      })] : []),
      ...(!session.archived && handlers.onNewChild ? [menuRow({ label: t('session.menu_new_child'), iconId: 'i-plus', onPick: () => { closeMenu(); handlers.onNewChild(session.id); } })] : []),
      ...(!session.archived && handlers.onForkThread ? [menuRow({
        label: 'Копировать разговор в новый поток', iconId: 'i-copy',
        onPick: () => { closeMenu(); handlers.onForkThread(session.id); },
      })] : []),
      ...(!session.archived && handlers.onContinueThread ? [menuRow({ label: 'Продолжить в новом потоке', iconId: 'i-plus', onPick: () => { closeMenu(); handlers.onContinueThread(session.id); } })] : []),
      menuRow({ label: t('session.menu_rename'), iconId: 'i-pencil', onPick: () => { if (ctx.rename) { menu = null; render(); ctx.rename(); } else startRename(session); } }),
      separator(),
      menuRow({
        label: t('session.menu_link'), iconId: 'i-copy',
        onPick: () => { menu = null; render(); handlers.onCopy(linkFor(session.id)); },
      }),
      move, submenu,
      separator(),
      ...(session.workspaceBase && !session.workspaceState && handlers.onWorktreeLifecycle ? [menuRow({
        label: t('session.worktree_close'), iconId: 'i-folder',
        onPick: () => { closeMenu(); handlers.onWorktreeLifecycle(session.id, 'close'); },
      })] : []),
      ...(handlers.onArchiveThread ? [menuRow({
        label: session.archived ? 'Восстановить из архива' : 'Архивировать поток', iconId: 'i-folder',
        onPick: () => { closeMenu(); handlers.onArchiveThread(session.id, !session.archived); },
      })] : []),
      ...(!session.workspaceState ? [menuRow({ label: t('session.menu_delete'), iconId: 'i-trash', danger: true, onPick: () => askDelete(session) })] : []));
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
    const anchor = parent.querySelector('[aria-haspopup="menu"]').getBoundingClientRect();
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

  function changeMoveMenu(open) {
    menu = { ...menu, sub: open ? 'move' : '' };
    render();
    doc.body.querySelector(open ? '.thread-project-submenu [role="menuitemradio"]' : '.session-menu [aria-haspopup="menu"]')?.focus({ preventScroll: true });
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
    const trigger = parent?.querySelector('[aria-haspopup="menu"]');
    if (e.key === 'Escape' || (e.key === 'ArrowLeft' && submenu?.contains(e.target))) {
      e.preventDefault();
      if (submenu) changeMoveMenu(false);
      else {
        const { id, at } = menu;
        closeMenu();
        const selector = at === 'head' ? '.head-menu-btn' : '.session-item';
        [...doc.body.querySelectorAll(selector)]
          .find(el => el.getAttribute('data-thread-menu-id') === id)?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === 'ArrowRight' && e.target === trigger) {
      e.preventDefault();
      changeMoveMenu(true);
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
    items[next]?.focus({ preventScroll: true });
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

  /**
   * Строку сессии можно тащить; на неё можно бросать сессии того же проекта.
   * @param info { id, group — ключ группы, ids — id сессий группы сверху вниз, projectId, enabled }
   */
  function rowDnd(li, info) {
    if (!info.enabled) return;
    li.setAttribute('draggable', 'true');
    li.addEventListener('dragstart', (e) => startDrag(e, li, { kind: 'session', id: info.id, group: info.group, project: info.projectId }));
    li.addEventListener('dragend', endDrag);
    li.addEventListener('dragover', (e) => {
      if (!drag || drag.kind !== 'session' || drag.group !== info.group || drag.id === info.id) return;
      accept(e);
      setMark(li, isAfter(li, e) ? 'drop-after' : 'drop-before');
    });
    li.addEventListener('dragleave', (e) => { if (marked && marked.el === li && !li.contains(e.relatedTarget)) clearMark(); });
    li.addEventListener('drop', (e) => {
      if (!drag || drag.kind !== 'session' || drag.group !== info.group || drag.id === info.id) return;
      e.preventDefault();
      const after = isAfter(li, e);
      const moved = drag.id;
      clearMark();
      const ids = moveInOrder(info.ids, moved, info.id, after);
      if (ids.join('\n') !== info.ids.join('\n')) (info.reorder || handlers.onReorderThreads)(ids);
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
    menuFor, openRowMenu, headButton, positionMenus, renameField, afterRender, rowDnd, projectDnd, sectionDnd,
    isRenaming: (id) => renaming !== null && renaming.id === id,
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
