// Распознавание задач (задача 192.2): разбор route_state, строки и кнопки списка, сигналы, карточки и полоса «Распознать задачи».
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCanopusTask, EMPTY_CREW, canopusSignal, listedItems, singleCard, activeText, rowText, rowActions, problemText, wordHint, recognizeShown, applyCounts, applyLabel, applyPlan, tableRows, problemRows } from '../canopus-task.js';
import { parseRouteState } from '../routes.js';
import { createCanopusTaskUi } from '../canopus-task-ui.js';
import { createFakeDocument, event } from './fake-dom.mjs';

const prop = (extra = {}) => ({ id: 1, kind: 'new', title: 'Кнопка выхода', summary: 'сделать кнопку', extends: 0, extends_title: '', touches: ['src/web/view.js'], state: 'open', with_n: 0, with_files: [], unknown: false, listed: true, choice: '', note: '', ...extra });
const wire = (extra = {}) => ({ proposals: [prop(), prop({ id: 2, kind: 'extend', extends: 3, title: 'Тест' }), prop({ id: 3, listed: false, title: 'Одиночная' })], active: 2, max_active: 3, confirm_word: 'задача', over_word: 'сверх', candidates: 1, ...extra });

test('parseCanopusTask: поля хаба ложатся в модель, пустой вход даёт пустое состояние, мусор отбрасывается', () => {
  const canopus = parseCanopusTask(wire());
  assert.equal(canopus.proposals.length, 3);
  assert.equal(canopus.proposals[1].extends, 3);
  assert.equal(canopus.active, 2);
  assert.equal(canopus.maxActive, 3);
  assert.equal(canopus.confirmWord, 'задача');
  assert.equal(canopus.candidates, 1);
  assert.deepEqual(parseCanopusTask({}), EMPTY_CREW);
  assert.deepEqual(parseCanopusTask(null), EMPTY_CREW);
  assert.equal(parseCanopusTask({ proposals: [5, 'x', prop({ state: 'зря' })] }).proposals[0].state, 'open');
});

test('route_state несёт canopus и в интерактивном режиме, и в режиме с шагами', () => {
  assert.equal(parseRouteState({ route: 'interactive', ...wire() }).canopus.proposals.length, 3);
  assert.equal(parseRouteState({ route: 'fast', steps: [], ...wire() }).canopus.active, 2);
  assert.deepEqual(parseRouteState({ route: 'interactive' }).canopus, EMPTY_CREW);
});

test('список: номера идут по порядку списка, одиночная карточка — последняя не из списка', () => {
  const canopus = parseCanopusTask(wire());
  const items = listedItems(canopus);
  assert.deepEqual(items.map((p) => p.number), [1, 2]);
  assert.equal(singleCard(canopus).title, 'Одиночная');
  assert.equal(singleCard(parseCanopusTask({ proposals: [prop()] })), null);
});

test('строки и кнопки: новая — «В работу», дополняет — «Дополнить K», пересечение и лимит — свои кнопки', () => {
  const canopus = parseCanopusTask(wire());
  const [a, b] = listedItems(canopus);
  assert.equal(rowText(a, 1), '1. Кнопка выхода — отдельная задача — затронет: src/web/view.js');
  assert.match(rowText(b, 2), /дополняет задачу 3/);
  assert.deepEqual(rowActions(a).map((x) => x.action), ['start', 'discuss', 'forget']);
  assert.deepEqual(rowActions(b).map((x) => x.action), ['extend', 'discuss', 'forget']);
  assert.equal(rowActions(b)[0].label, 'Дополнить 3');
  const over = { ...a, state: 'overlap', withN: 1, withFiles: ['src/web/view.js'] };
  assert.deepEqual(rowActions(over).map((x) => x.action), ['wait', 'parallel', 'forget']);
  assert.match(problemText(over, canopus), /пересекается с задачей 1 по: src\/web\/view\.js/);
  assert.match(problemText({ ...over, unknown: true, withFiles: [] }, canopus), /не называет файлов.*задачей 1 не проверить/);
  const limit = { ...a, state: 'limit' };
  assert.deepEqual(rowActions(limit).map((x) => x.action), ['over', 'queue', 'forget']);
  assert.match(problemText(limit, canopus), /лимит 3.*«сверх»/);
  assert.deepEqual(rowActions({ ...a, choice: 'discuss' }).map((x) => x.action), ['start', 'forget']);
});

test('слова и счётчик: «в работе N из лимита M», без лимита — «в работе N», подсказка кодового слова по состоянию', () => {
  const canopus = parseCanopusTask(wire());
  assert.equal(activeText(canopus), 'в работе 2 из лимита 3');
  assert.equal(activeText({ ...canopus, maxActive: 0 }), 'в работе 2');
  assert.match(wordHint({ state: 'open' }, canopus), /со словом «задача»/);
  assert.match(wordHint({ state: 'limit' }, canopus), /«сверх»/);
  assert.match(wordHint({ state: 'overlap' }, canopus), /подождать/);
});

test('сигналы: кнопка карточки, распознавание', () => {
  assert.deepEqual(canopusSignal.prop(4, 'start'), { kind: 'route_prop', input: { id: 4, action: 'start' } });
  assert.deepEqual(canopusSignal.recognize(), { kind: 'route_recognize', input: {} });
  assert.equal(recognizeShown({ id: 's1' }), true);
  assert.equal(recognizeShown({ id: 's1', draft: true }), false);
  assert.equal(recognizeShown(null), false);
});

function mount(extra = {}) {
  const doc = createFakeDocument();
  const log = [];
  const ui = createCanopusTaskUi(doc, {
    onCanopusProp: (...a) => log.push(['prop', ...a]),
    onCanopusRecognize: (...a) => log.push(['recognize', ...a]),
    onCanopusApply: (...a) => log.push(['apply', ...a]),
  });
  const session = { id: 's1', routeState: parseRouteState({ route: 'interactive', ...wire(extra) }) };
  ui.render(session);
  return { doc, ui, log, session };
}

test('распознанные предложения используют общий вопрос, правая панель сохраняет сведения о задачах', () => {
  const { ui, log, session } = mount();
  assert.doesNotMatch(ui.panel(session).textContent, /Распознать задачи/);
  assert.equal(ui.el.querySelector('.canopus-proposals'), null);
  assert.equal(ui.el.querySelector('.canopus-apply'), null);
  const dismiss = ui.el.querySelectorAll('button').find((button) => button.textContent === 'Только обсуждение');
  dismiss.click();
  assert.deepEqual(log.pop(), ['prop', 's1', 3, 'dismiss']);
  assert.match(ui.panel(session).textContent, /в работе 2 из лимита 3/);
  assert.match(ui.panel(session).textContent, /Кандидаты: 1/);
});

test('сводка и план таблицы: счёт по решениям, способ и агент только у «В работу»; строки с пересечением в таблицу не входят', () => {
  const canopus = parseCanopusTask({ proposals: [prop({ id: 1 }), prop({ id: 2 }), prop({ id: 3 }), prop({ id: 4, state: 'overlap', with_n: 1 })], targets: [{ number: 7, title: 'Т', session: 's', epic: false }] });
  const rows = tableRows(canopus);
  assert.deepEqual(rows.map((p) => p.id), [1, 2, 3]);
  const choices = new Map([[1, 'work'], [3, 'forget']]);
  const counts = applyCounts(rows, choices);
  assert.deepEqual(counts, { work: 1, discuss: 1, forget: 1 });
  assert.equal(applyLabel(counts), 'Применить: 1 в работу · 1 обсудить · 1 забыть');
  assert.deepEqual(applyPlan(rows, choices, new Map([[1, 'epic:0']]), new Map([[1, 'codex']]), canopus), [
    { id: 1, action: 'work', mode: 'epic', target: 0, agent: 'codex', run: 'interactive' }, { id: 2, action: 'discuss' }, { id: 3, action: 'forget' },
  ]);
  const over = problemRows(canopus);
  assert.equal(over.length, 1);
});

test('без списка и карточек остаётся только правая панель; у черновика ничего нет; панель говорит про кандидатов и «Задач нет»', () => {
  const doc = createFakeDocument();
  const ui = createCanopusTaskUi(doc, { onCanopusProp() {}, onCanopusRecognize() {}, onCanopusApply() {} });
  const empty = { id: 's2', routeState: parseRouteState({ route: 'interactive' }) };
  ui.render(empty);
  assert.ok(ui.panel(empty));
  assert.equal(ui.el.hidden, true);
  assert.equal(ui.el.querySelectorAll('.route-card').length, 0);
  const panel = ui.panel(empty);
  assert.match(panel.textContent, /Задач нет/);
  assert.match(panel.textContent, /в работе 0 из лимита 0|в работе 0/);
  ui.render({ ...empty, draft: true });
  assert.equal(ui.el.hidden, true);
  assert.equal(ui.panel({ ...empty, draft: true }), false);
  const withCands = { id: 's3', routeState: parseRouteState({ route: 'interactive', candidates: 2, max_active: 3, active: 1 }) };
  assert.match(ui.panel(withCands).textContent, /Кандидаты: 2/);
});

test('панель: подзадачи из списка агента видны и в интерактивном режиме; старый журнал сообщений остаётся счётчиком', async () => {
  const { showSubtasks } = await import('../routes.js');
  const subs = [{ n: 1, title: 'А', state: 'running', done: 0, total: 0, touches: ['a.txt'] }, { n: 2, title: 'Б', state: 'waits', waits_for: 1, done: 0, total: 0 }];
  const canopusTask = { id: '001-x', number: '001', title: 'А', subtasks: subs, crew: true };
  const made = parseRouteState({ route: 'interactive', task: canopusTask });
  assert.equal(showSubtasks(made), true);
  assert.equal(made.task.subtasks[1].state, 'waits');
  assert.equal(made.task.subtasks[1].waitsFor, 1);
  assert.deepEqual(made.task.subtasks[0].touches, ['a.txt']);
  assert.equal(showSubtasks(parseRouteState({ route: 'interactive', task: { ...canopusTask, crew: false } })), false);
  const { subWaitsText } = await import('../canopus-task.js');
  assert.equal(subWaitsText(made.task.subtasks[1]), 'ждёт задачу 1');
  assert.equal(subWaitsText({ state: 'waits', waitsFor: 0 }), 'ждёт места под лимитом');
  assert.equal(subWaitsText(made.task.subtasks[0]), '');
});

// ---- карточка предложения (задача 192.13): подписи, режим выполнения, эпик с дочерними, кнопки
function mountSingle(extra = {}, deps = {}) {
  const doc = createFakeDocument();
  const log = [];
  const ui = createCanopusTaskUi(doc, { onCanopusProp: (...a) => log.push(['prop', ...a]), onCanopusRecognize() {}, onCanopusApply() {} }, deps);
  const canopus = { proposals: [prop({ id: 7, listed: false, title: 'Отладчик', kind: 'epic', mode: 'full', reason: 'две независимые части', children: [{ title: 'Фронт', summary: 'страница', touches: ['src/web'], mode: 'fast' }, { title: 'Бек', summary: 'сервер', touches: [], mode: '' }], ...extra })], active: 0, max_active: 3, confirm_word: 'задача', over_word: 'сверх', targets: [{ number: 5, title: 'Своя', session: 's9', epic: false }] };
  const session = { id: 's1', agent: 'codex', routeState: parseRouteState({ route: 'interactive', ...canopus }) };
  ui.render(session);
  return { ui, log, session, el: ui.el };
}

test('Подготовка: подтверждение названо сохранением постановки; смена режима обновляет карточку', () => {
  const { ui, session, el } = mountSingle();
  ui.render({ ...session, route: 'planning' });
  assert.match(el.textContent, /Сохранить постановку/);
  ui.render({ ...session, route: 'interactive' });
  assert.doesNotMatch(el.textContent, /Сохранить постановку/);
  assert.match(el.textContent, /В работу/);
});

test('карточка: подписи «Как оформить / Кто делает / Режим выполнения», фраза «Агент предлагает», нет фразы про кодовое слово', () => {
  const { el } = mountSingle({}, { agents: () => ['codex', 'opencode'] });
  const text = el.textContent;
  assert.match(text, /Агент предлагает: эпик/);
  assert.match(text, /режим: Полный путь \(8 шагов\) — две независимые части/);
  assert.match(text, /Как оформить:/);
  assert.match(text, /Кто делает:/);
  assert.match(text, /Режим выполнения:/);
  assert.doesNotMatch(text, /или напишите слово/);
  const way = el.querySelectorAll('.canopus-way')[0];
  assert.deepEqual(way.querySelectorAll('option').map((o) => o.textContent), ['Сделать одной задачей', 'Дочерняя задача к 5 · Своя', 'Оформить как эпик и разбить на дочерние задачи', 'Дополнить 5 · Своя']);
  assert.equal(way.value, 'epic:0', 'выбран вариант агента');
  assert.deepEqual(el.querySelectorAll('.canopus-run')[0].querySelectorAll('option').map((o) => o.textContent), ['Малый путь', 'Быстрая задача (6 шагов)', 'Полный путь (8 шагов)']);
  assert.equal(el.querySelectorAll('.canopus-run')[0].value, 'interactive', 'рекомендация агента не выбирает полный маршрут');
  assert.equal(el.querySelectorAll('.canopus-agent')[0].querySelectorAll('option')[0].textContent, 'этот же агент (codex)');
  assert.match(text, /делится на дочерние/, 'у способа есть пояснение мелким серым');
});

test('карточка: у способа «Дочерняя задача к K» пояснение — «K станет эпиком»; кнопки «В работу» и «Только обсуждение» с подсказками', () => {
  const { el, log } = mountSingle({ kind: 'child', epic: 5, children: [], mode: '', reason: '' });
  assert.match(el.textContent, /задача 5 станет эпиком/);
  const start = el.querySelectorAll('button').filter((b) => b.textContent === 'В работу')[0];
  assert.match(start.getAttribute('title'), /Enter в поле ввода со словом «задача» тоже подтверждает/);
  const talk = el.querySelectorAll('button').filter((b) => b.textContent === 'Только обсуждение')[0];
  assert.equal(talk.getAttribute('title'), 'Задачу не создавать: карточка исчезнет, агент не предложит то же снова');
  talk.click();
  assert.deepEqual(log.pop(), ['prop', 's1', 7, 'dismiss']);
  assert.equal(el.querySelectorAll('button').filter((b) => b.textContent === 'Это не задача').length, 0);
});

test('карточка эпика: дочерние строками с флажками «создать»; «В работу» уходит с режимом и отмеченными частями', () => {
  const { el, log } = mountSingle();
  const kids = el.querySelectorAll('.canopus-child');
  assert.equal(kids.length, 2);
  assert.match(kids[0].textContent, /Фронт/);
  assert.match(kids[0].textContent, /режим: Быстрая задача \(6 шагов\)/);
  assert.deepEqual(kids.map((k) => k.querySelectorAll('input')[0].checked), [true, true]);
  // все отмечены: части не перечисляются (создать все), режим агента уходит
  el.querySelectorAll('button').filter((b) => b.textContent === 'В работу')[0].click();
  assert.deepEqual(log.pop(), ['prop', 's1', 7, 'start', { mode: 'epic', target: 0, agent: '', run: 'interactive', children: '' }]);
  // снять вторую часть: уходит «0»
  const second = mountSingle();
  const box = second.el.querySelectorAll('.canopus-child')[1].querySelectorAll('input')[0];
  box.click();
  second.el.querySelectorAll('button').filter((b) => b.textContent === 'В работу')[0].click();
  assert.equal(second.log.pop()[4].children, '0');
});

test('карточка: владелец меняет режим выполнения — он уходит с кнопкой; сигнал несёт run и children', () => {
  const { el, log } = mountSingle({ kind: 'new', mode: '', reason: '', children: [] });
  assert.equal(el.querySelectorAll('.canopus-run')[0].value, 'interactive', 'без предложения агента — «Супер быстро»');
  const run = el.querySelectorAll('.canopus-run')[0];
  run.value = 'fast';
  run.dispatchEvent({ type: 'change' });
  el.querySelectorAll('button').filter((b) => b.textContent === 'В работу')[0].click();
  assert.deepEqual(log.pop(), ['prop', 's1', 7, 'start', { mode: 'new', target: 0, agent: '', run: 'fast' }]);
  assert.deepEqual(canopusSignal.prop(7, 'start', { mode: 'epic', target: 0, run: 'full', children: '0,1' }), { kind: 'route_prop', input: { id: 7, action: 'start', mode: 'epic', target: 0, run: 'full', children: '0,1' } });
});

test('parseCanopusTask: режим, причина и дочерние эпика; неизвестный режим и дочерняя без названия отбрасываются', () => {
  const canopus = parseCanopusTask({ proposals: [prop({ mode: 'turbo', reason: 'r', children: [{ title: '' }, { title: 'А', mode: 'fast' }, 5] })] });
  assert.equal(canopus.proposals[0].mode, '');
  assert.equal(canopus.proposals[0].reason, 'r');
  assert.deepEqual(canopus.proposals[0].children, [{ title: 'А', summary: '', touches: [], mode: 'fast' }]);
});

test('варианты способа берутся только из targets страницы: чужих задач в списке нет', () => {
  const { el } = mountSingle({ kind: 'new', mode: '', children: [] });
  const labels = el.querySelectorAll('.canopus-way')[0].querySelectorAll('option').map((o) => o.textContent);
  assert.equal(labels.filter((l) => /· /.test(l)).length, 2, 'только задача 5 (дочерняя к и дополнить)');
});

test('338: на карточке дочерней задачи можно переопределить демона родителя', () => {
  const { el, log } = mountSingle({ kind: 'child', epic: 5, children: [] }, {
    availableDaemons: () => [{ id: 'another', host: '192.0.2.1', port: 39329, status: 'offline' }],
  });
  const picker = el.querySelector('.canopus-daemon');
  assert.equal(picker.value, '');
  assert.match(picker.textContent, /родительского потока/);
  picker.value = 'another';
  picker.dispatchEvent(event('change'));
  assert.match(picker.parentNode.parentNode.textContent, /Недоступен/);
  assert.equal(picker.parentNode.parentNode.querySelector('[role="status"]').hidden, false);
  el.querySelectorAll('button').find(button => button.textContent === 'В работу').click();
  const [, , id, action, opts] = log.at(-1);
  assert.equal(canopusSignal.prop(id, action, opts).input.daemon_id, 'another');
});

// ---- 396: пересечение и лимит — карточка остаётся карточкой
const labels = (el) => el.querySelectorAll('button').map((button) => button.textContent);

test('396: карточка пересечения без файлов остаётся карточкой: заголовок, суть, причина, «Подождать / Параллельно / Это не задача»', () => {
  const { el, log } = mountSingle({ kind: 'new', state: 'overlap', with_n: 372, touches: [], unknown: true, title: 'Фоновые задачи' });
  const card = el.querySelectorAll('section')[0];
  assert.equal(card.getAttribute('data-state'), 'overlap');
  assert.equal(card.getAttribute('class'), 'route-card canopus-single');
  const text = card.textContent;
  assert.match(text, /Задача пока не запущена: «Фоновые задачи»/);
  assert.match(text, /сделать кнопку/);
  assert.match(text, /работа не называет файлов, поэтому пересечение с задачей 372 не проверить/);
  assert.doesNotMatch(text, /Выбрать действие/);
  assert.equal(el.querySelector('.service-note'), null);
  assert.deepEqual(labels(card), ['Подождать', 'Всё равно параллельно в своём дереве', 'Только обсуждение']);
  card.querySelectorAll('button')[0].click();
  const [, , id, action, opts] = log.at(-1);
  assert.deepEqual([id, action], [7, 'wait']);
  assert.deepEqual([opts.mode, opts.target], ['new', 0], 'выбор способа уходит вместе с «Подождать»');
  assert.equal(opts.run, 'interactive');
  // карточка ждёт ответа хаба: второе нажатие той же карточки не уходит
  card.querySelectorAll('button')[2].click();
  assert.equal(log.at(-1)[3], 'wait');
  assert.equal(log.length, 1, 'второй сигнал не ушёл');
  const again = mountSingle({ kind: 'new', state: 'overlap', with_n: 372, touches: [], unknown: true });
  again.el.querySelectorAll('section')[0].querySelectorAll('button')[1].click();
  assert.equal(again.log.at(-1)[3], 'parallel');
  const gone = mountSingle({ kind: 'new', state: 'overlap', with_n: 372, touches: [], unknown: true });
  gone.el.querySelectorAll('section')[0].querySelectorAll('button')[2].click();
  assert.deepEqual(gone.log.at(-1).slice(1), ['s1', 7, 'dismiss']);
});

test('396: карточка лимита остаётся карточкой: кнопки «Запустить сверх лимита / Поставить в очередь / Это не задача»', () => {
  const { el, log } = mountSingle({ kind: 'new', state: 'limit' });
  const card = el.querySelectorAll('section')[0];
  assert.equal(card.getAttribute('data-state'), 'limit');
  assert.match(card.textContent, /Задача пока не запущена/);
  assert.match(card.textContent, /лимит 3.*«Поставить в очередь» запустит задачу, когда освободится место/);
  assert.deepEqual(labels(card), ['Запустить сверх лимита', 'Поставить в очередь', 'Только обсуждение']);
  card.querySelectorAll('button')[1].click();
  const [, , id, action, opts] = log.at(-1);
  assert.deepEqual([id, action, opts.mode, opts.run], [7, 'queue', 'new', 'interactive']);
});

test('396: строка списка в состоянии пересечения или лимита держит свои кнопки, а не «Выбрать действие»', () => {
  const { ui, log, session } = mount({ proposals: [prop({ state: 'overlap', with_n: 2, with_files: ['src/a.js'] }), prop({ id: 2, title: 'Вторая', state: 'limit' })] });
  const rows = ui.el.querySelectorAll('.canopus-row');
  assert.deepEqual(labels(rows[0]), ['Подождать', 'Всё равно параллельно в своём дереве', 'Только обсуждение']);
  assert.match(rows[0].textContent, /пересекается с задачей 2 по: src\/a\.js/);
  assert.deepEqual(labels(rows[1]), ['Запустить сверх лимита', 'Поставить в очередь', 'Только обсуждение']);
  rows[1].querySelectorAll('button')[2].click();
  assert.deepEqual(log.at(-1), ['prop', 's1', 2, 'dismiss']);
  assert.equal(labels(ui.el).includes('Выбрать действие'), false);
  assert.equal(labels(ui.panel(session)).length, 0);
});
