// queue.js — очередь сообщений (задача 192b, переделана): Enter при работающем агенте ставит сообщение в очередь страницы.
//
// Очередь живёт только в странице (в потоке событий её нет): по сессии, FIFO. Модуль чистый — ни
// DOM, ни транспорта: app.js вызывает take() на каждое изменение модели, view.js — keyAction().
// У элемента очереди есть постоянный id: страница рисует его тем же узлом, что и отправленное сообщение.

/** Агент занят ходом: отвечает или ждёт разрешения (так же определён спиннер в view.js). */
export function isBusy(state) {
  return state === 'answering' || state === 'permission';
}

/**
 * Что делает нажатие клавиши в поле ввода: 'send' | null (не наше). Enter — отправить: агент свободен — сообщение уходит сразу,
 * занят — встаёт в очередь страницы и уходит, когда ход закончится (решает view.js по состоянию сессии, не клавиша).
 * Shift+Enter — перенос строки (его вставляет сам браузер). Ctrl+Enter и Cmd+Enter — особого действия нет.
 */
export function keyAction(e) {
  if (e.key !== 'Enter' || e.isComposing) return null;
  if (e.ctrlKey || e.metaKey || e.shiftKey) return null;
  return 'send';
}

let sequence = 0;
const nextId = () => `q-${Date.now().toString(36)}-${(sequence++).toString(36)}`;

export function createQueue() {
  const lists = new Map();
  const sentAt = new Map(); // Последний известный ход при отправке элемента.
  const paused = new Set();

  const turn = session => session.messages.findLast(message => message.role === 'user')?.turn ?? '';

  return {
    push(trace, text) {
      const list = lists.get(trace) ?? [];
      // строка — текст сообщения; объект — { text, images, asText } от страницы, id выдаётся здесь
      list.push(typeof text === 'string' ? text : { ...text, id: nextId() });
      lists.set(trace, list);
      return list.length;
    },
    count(trace) { return (lists.get(trace) ?? []).length; },
    /** Сообщения очереди сессии, первое поставленное первым (для ленты). */
    items(trace) { return [...(lists.get(trace) ?? [])]; },
    /** Убрать сообщение по номеру («вернуть на редактирование»): возвращает его или undefined. */
    removeAt(trace, index) {
      const list = lists.get(trace);
      if (!list || index < 0 || index >= list.length) return undefined;
      const [item] = list.splice(index, 1);
      if (list.length === 0) lists.delete(trace);
      return item;
    },
    pause(trace) { paused.add(trace); },
    resume(trace) { paused.delete(trace); },
    paused(trace) { return paused.has(trace); },
    traces() { return [...lists.keys()]; },
    /**
     * Выдать один элемент после штатного завершения. До появления нового хода
     * служебные события и дописанные части предыдущего хода не дают второй выдачи.
     */
    take(trace, session) {
      const list = lists.get(trace);
      if (!list?.length || !session || paused.has(trace)) return undefined;
      if (session.state !== 'idle' && !(session.state === 'cancelled' && session.cancelSource === 'agent')) return undefined;
      const previous = turn(session);
      if (sentAt.get(trace) === previous) return undefined;
      const text = list.shift();
      if (list.length === 0) lists.delete(trace);
      sentAt.set(trace, previous);
      return text;
    },
    /** Отправка не удалась: вернуть сообщение в начало очереди. */
    restore(trace, text, index = 0) {
      const list = lists.get(trace) ?? [];
      list.splice(index, 0, text);
      lists.set(trace, list);
      sentAt.delete(trace);
    },
    /** Сессии нет в модели (удалена): её очередь сбрасывается. */
    prune(sessions) {
      for (const trace of [...lists.keys()]) if (!sessions[trace]) lists.delete(trace);
      for (const trace of sentAt.keys()) if (!sessions[trace]) sentAt.delete(trace);
      for (const trace of paused) if (!sessions[trace]) paused.delete(trace);
    },
  };
}
