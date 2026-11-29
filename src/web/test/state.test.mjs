// Проверки чистого редьюсера state.js: событие -> модель вида, без DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KINDS, initialModel, reduce, isEvent, sessionList, nextStep, makeEvent, splitBlocks, timeline,
} from '../state.js';
import { INITIAL_JOURNAL } from '../mock.js';

let counter = 0;
function ev(kind, input = {}, { trace = 's1', step = 0, id, time = 1000 + step } = {}) {
  counter += 1;
  return { id: id ?? `e${counter}`, trace, step, kind, input, time };
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) deepFreeze(o[k]);
  }
  return o;
}

function run(events, model = initialModel()) {
  return events.reduce((m, e) => reduce(m, e), model);
}

const created = () => ev('session_created', { name: 'Тест', agent: 'opencode' }, { step: 0 });

test('task launch labels stay out of the conversation while the agent turn remains', () => {
  for (const text of ['Решение по задаче', 'Решение по задаче (подзадача 1)', 'Решение по задаче (подзадача 12)']) {
    const events = [created(), ev('user_message', { turn: 'launch', text }, { step: 1 }),
      ev('agent_chunk', { turn: 'launch', text: 'Начинаю работу' }, { step: 2 }),
      ev('agent_done', { turn: 'launch' }, { step: 3 })];
    const session = run(events).sessions.s1;
    assert.equal(timeline(session).filter(item => item.type === 'user').length, 0, text);
    assert.ok(timeline(session).some(item => item.text === 'Начинаю работу'));
    assert.equal(session.messages.find(item => item.role === 'user').text, text, 'keep the event for turn tracking and replay');
    assert.deepEqual(timeline(run(events).sessions.s1), timeline(session), 'history replay has the same conversation');
  }
});

test('owner discussion of task decisions and attachments remain visible', () => {
  for (const text of ['Решение по задаче: убрать сообщение', 'Что значит Решение по задаче?', 'Решение по задаче (подзадача 1) — объясни']) {
    const session = run([created(), ev('user_message', { turn: 'owner', text }, { step: 1 })]).sessions.s1;
    assert.equal(timeline(session).find(item => item.type === 'user').text, text);
  }
  const text = 'Решение по задаче';
  const session = run([created(), ev('message_images', { images: [{ name: 'screen.png', n: 1 }] }, { step: 1 }),
    ev('user_message', { turn: 'owner', text }, { step: 2 })]).sessions.s1;
  const item = timeline(session).find(item => item.type === 'user');
  assert.equal(item.text, text);
  assert.equal(item.images.length, 1);
});

test('виды событий: девять видов скелета остались (новые проверяет work.test.mjs)', () => {
  const skeleton = [
    'agent_chunk', 'agent_done', 'agent_refused', 'cancel', 'error',
    'permission_decision', 'permission_request', 'session_created', 'user_message',
  ];
  for (const kind of skeleton) assert.ok(KINDS.includes(kind), kind);
});

test('session index keeps task completion and chat errors independently', () => {
  const model = run([ev('session_created', {
    name: 'Task session',
    task_number: '035',
    task_state: 'done',
    list_status: 'error',
  })]);
  const session = model.sessions.s1;
  assert.equal(session.indexTaskNumber, '035');
  assert.equal(session.indexTaskState, 'done');
  assert.equal(session.indexStatus, 'error');
  assert.equal(session.routeStep, -1);
});

test('редьюсер детерминирован: два прогона дают один вид, вход не меняется', () => {
  const journal = deepFreeze(INITIAL_JOURNAL.map((e) => ({ ...e })));
  const a = run(journal);
  const b = run(journal);
  assert.deepEqual(a, b);
  assert.ok(Object.keys(a.sessions).length >= 2);
  // модель не хранит ссылок на меняющееся: замораживаем и прогоняем ещё одно событие
  deepFreeze(a);
  const next = reduce(a, ev('user_message', { turn: 't9', text: 'ещё' }, { trace: Object.keys(a.sessions)[0], step: 99 }));
  assert.notEqual(next, a);
});

test('session_created заводит сессию, список: свежие сверху', () => {
  const m = run([
    ev('session_created', { name: 'Первая', agent: 'opencode' }, { trace: 'a', time: 100 }),
    ev('session_created', { name: 'Вторая', agent: 'opencode' }, { trace: 'b', time: 200 }),
  ]);
  assert.deepEqual(sessionList(m).map((s) => s.name), ['Вторая', 'Первая']);
  assert.equal(m.sessions.a.state, 'idle');
  assert.equal(m.sessions.a.agent, 'opencode');
});

test('модель сессии: сообщённая обновляется, неизвестная и запоздалое событие не подменяют её', () => {
  const m = run([
    ev('session_created', { name: 'A', agent: 'opencode' }, { trace: 'a', step: 0 }),
    ev('session_created', { name: 'B', agent: 'opencode' }, { trace: 'b', step: 0 }),
    ev('session_model', { model: 'Model Alpha' }, { trace: 'a', step: 3, id: 'a-model' }),
    ev('session_model', { model: 'Model Beta' }, { trace: 'a', step: 4, id: 'a-model-change' }),
    ev('session_model', { model: '' }, { trace: 'b', step: 1, id: 'b-unknown' }),
    ev('session_model', { model: 'Stale Model' }, { trace: 'a', step: 3, id: 'a-stale' }),
    ev('session_model', { model: 'Foreign Model' }, { trace: 'missing', step: 9, id: 'foreign' }),
  ]);
  assert.equal(m.sessions.a.model, 'Model Beta');
  assert.equal(m.sessions.b.model, '');
  assert.equal(m.sessions.missing, undefined);
});

test('выбор модели, усилия и режима: берётся из session_model то, что агент отдал, остальное пусто', () => {
  const m = run([
    ev('session_created', { name: 'A', agent: 'claude' }, { trace: 'a', step: 0 }),
    ev('session_model', {
      model: 'Sonnet', model_id: 's', models: [{ id: 'o', name: 'Opus' }, { id: 's', name: 'Sonnet' }, { name: 'без id' }],
      effort: 'high', effort_name: 'Effort', efforts: [{ id: 'high', name: 'High' }], mode: 'plan', modes: [{ id: 'plan', name: 'Plan', description: 'Сначала план' }],
    }, { trace: 'a', step: 1, id: 'a-opts' }),
    ev('session_model', { model: 'Plain' }, { trace: 'a', step: 2, id: 'a-plain' }),
  ].slice(0, 2));
  const o = m.sessions.a.options;
  assert.deepEqual(o.models.map((c) => c.id), ['o', 's']);
  assert.equal(o.modelId, 's');
  assert.equal(o.effort, 'high');
  assert.equal(o.modes[0].description, 'Сначала план');
  const plain = run([
    ev('session_created', { name: 'A', agent: 'opencode' }, { trace: 'a', step: 0 }),
    ev('session_model', { model: 'Plain' }, { trace: 'a', step: 1, id: 'a-plain' }),
  ]).sessions.a.options;
  assert.deepEqual([plain.models, plain.efforts, plain.modes], [[], [], []]);
});

test('смена семьи: агент сессии меняется, в ленте одна строка о переносе, повтор того же события ничего не добавляет', () => {
  const sw = ev('agent_switched', { from: 'opencode', to: 'claude', shown: 3, total: 9, cut: 1 }, { trace: 'a', step: 5, id: 'a-sw' });
  const m = run([ev('session_created', { name: 'A', agent: 'opencode' }, { trace: 'a', step: 0 }), sw, sw]);
  const s = m.sessions.a;
  assert.equal(s.agent, 'claude');
  const rows = s.messages.filter((x) => x.role === 'switch');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].from, rows[0].to, rows[0].shown, rows[0].total, rows[0].cut], ['opencode', 'claude', 3, 9, true]);
  assert.equal(timeline(s).at(-1).type, 'switch');
});

test('потоковые куски склеиваются в порядке номеров шагов, а не прибытия', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'привет' }, { step: 1 }),
    ev('agent_chunk', { turn: 't1', text: 'вторая ' }, { step: 3 }),
    ev('agent_chunk', { turn: 't1', text: 'первая ' }, { step: 2 }),
    ev('agent_chunk', { turn: 't1', text: 'третья' }, { step: 4 }),
  ]);
  const agent = m.sessions.s1.messages.find((x) => x.role === 'agent');
  assert.equal(agent.text, 'первая вторая третья');
  assert.equal(agent.status, 'streaming');
  assert.equal(m.sessions.s1.state, 'answering');
});

test('дубль события (тот же id) не ломает вид и возвращает ту же модель', () => {
  const chunk = ev('agent_chunk', { turn: 't1', text: 'кусок' }, { step: 2, id: 'dup' });
  const m1 = run([created(), ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }), chunk]);
  const m2 = reduce(m1, { ...chunk });
  assert.equal(m2, m1);
  assert.equal(m2.sessions.s1.messages.find((x) => x.role === 'agent').text, 'кусок');
});

test('два разных события с одним шагом не склеиваются дважды', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('agent_chunk', { turn: 't1', text: 'A' }, { step: 2, id: 'x1' }),
    ev('agent_chunk', { turn: 't1', text: 'A' }, { step: 2, id: 'x2' }),
  ]);
  assert.equal(m.sessions.s1.messages.find((x) => x.role === 'agent').text, 'A');
});

test('agent_done закрывает ход: состояние «ожидает»', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('agent_chunk', { turn: 't1', text: 'ответ' }, { step: 2 }),
    ev('agent_done', { turn: 't1' }, { step: 3 }),
  ]);
  assert.equal(m.sessions.s1.state, 'idle');
  assert.equal(m.sessions.s1.messages.find((x) => x.role === 'agent').status, 'done');
});

test('отмена переводит состояние, а запоздавший кусок после отмены игнорируется', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('agent_chunk', { turn: 't1', text: 'начало' }, { step: 2 }),
    ev('cancel', { turn: 't1' }, { step: 3 }),
    ev('agent_chunk', { turn: 't1', text: ' опоздал' }, { step: 4 }),
    ev('agent_done', { turn: 't1' }, { step: 5 }),
  ]);
  const s = m.sessions.s1;
  assert.equal(s.state, 'cancelled');
  const agent = s.messages.find((x) => x.role === 'agent');
  assert.equal(agent.status, 'cancelled');
  assert.equal(agent.text, 'начало');
});

test('отмена вне хода ничего не меняет', () => {
  const m0 = run([created()]);
  const m1 = reduce(m0, ev('cancel', {}, { step: 1 }));
  assert.equal(m1.sessions.s1.state, 'idle');
});

test('отказ агента переводит состояние в «отказ» и хранит причину', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('agent_refused', { turn: 't1', reason: 'нельзя' }, { step: 2 }),
  ]);
  const s = m.sessions.s1;
  assert.equal(s.state, 'refused');
  const agent = s.messages.find((x) => x.role === 'agent');
  assert.equal(agent.status, 'refused');
  assert.equal(agent.reason, 'нельзя');
});

test('ошибка переводит состояние в «ошибка»', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('error', { turn: 't1', message: 'обрыв' }, { step: 2 }),
  ]);
  const s = m.sessions.s1;
  assert.equal(s.state, 'error');
  const agent = s.messages.find((x) => x.role === 'agent');
  assert.equal(agent.status, 'error');
  assert.match(agent.reason, /Точная причина недоступна/);
});

test('новое сообщение владельца после отказа снова переводит в «отвечает»', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('agent_refused', { turn: 't1', reason: 'нет' }, { step: 2 }),
    ev('user_message', { turn: 't2', text: 'ещё раз' }, { step: 3 }),
  ]);
  assert.equal(m.sessions.s1.state, 'answering');
});

test('диалог разрешения открывается запросом и закрывается решением', () => {
  const base = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('permission_request', { turn: 't1', request: 'p1', action: 'Записать файл', detail: 'a.txt' }, { step: 2 }),
  ]);
  const s = base.sessions.s1;
  assert.equal(s.state, 'permission');
  assert.deepEqual(s.pending, { request: 'p1', turn: 't1', action: 'Записать файл', detail: 'a.txt', toolCall: '', step: 2 });

  const allowed = reduce(base, ev('permission_decision', { request: 'p1', decision: 'allow' }, { step: 3 }));
  assert.equal(allowed.sessions.s1.pending, null);
  assert.equal(allowed.sessions.s1.state, 'answering');
  assert.equal(allowed.sessions.s1.messages.find((x) => x.role === 'permission').decision, 'allow');

  const denied = reduce(base, ev('permission_decision', { request: 'p1', decision: 'deny' }, { step: 3 }));
  assert.equal(denied.sessions.s1.pending, null);
  assert.equal(denied.sessions.s1.messages.find((x) => x.role === 'permission').decision, 'deny');
});

test('решение по чужому запросу или с мусорным значением диалог не закрывает', () => {
  const base = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('permission_request', { turn: 't1', request: 'p1', action: 'x', detail: '' }, { step: 2 }),
  ]);
  const other = reduce(base, ev('permission_decision', { request: 'другой', decision: 'allow' }, { step: 3 }));
  assert.equal(other.sessions.s1.state, 'permission');
  const junk = reduce(base, ev('permission_decision', { request: 'p1', decision: 'может быть' }, { step: 3 }));
  assert.equal(junk.sessions.s1.state, 'permission');
});

test('отмена во время запроса закрывает диалог', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('permission_request', { turn: 't1', request: 'p1', action: 'x', detail: '' }, { step: 2 }),
    ev('cancel', { turn: 't1' }, { step: 3 }),
  ]);
  assert.equal(m.sessions.s1.pending, null);
  assert.equal(m.sessions.s1.state, 'cancelled');
});

test('чужая трасса без session_created и неизвестный вид игнорируются', () => {
  const m0 = run([created()]);
  const m1 = reduce(m0, ev('user_message', { turn: 't1', text: 'q' }, { trace: 'нет такой' }));
  assert.deepEqual(m1.sessions, m0.sessions);
  const m2 = reduce(m0, ev('странный_вид', {}, { step: 5 }));
  assert.deepEqual(m2.sessions, m0.sessions);
});

test('isEvent: самодостаточное событие требует все поля', () => {
  assert.equal(isEvent(created()), true);
  assert.equal(isEvent(null), false);
  assert.equal(isEvent({ id: 'a', trace: 's', step: 0, kind: 'cancel', input: {} }), false); // нет time
  assert.equal(isEvent({ id: '', trace: 's', step: 0, kind: 'cancel', input: {}, time: 1 }), false);
  assert.equal(isEvent({ id: 'a', trace: 's', step: -1, kind: 'cancel', input: {}, time: 1 }), false);
  assert.equal(isEvent({ id: 'a', trace: 's', step: 0, kind: 'cancel', input: [], time: 1 }), false);
  const bad = reduce(initialModel(), { id: 'a', kind: 'session_created' });
  assert.deepEqual(bad, initialModel());
});

test('nextStep и makeEvent: исходящее событие собирается из модели', () => {
  const m = run([created(), ev('user_message', { turn: 't1', text: 'q' }, { step: 4 })]);
  assert.equal(nextStep(m, 's1'), 5);
  assert.equal(nextStep(m, 'нет'), 0);
  const e = makeEvent('cancel', 's1', 5, { turn: 't1' }, { newId: () => 'id-1', now: () => 777 });
  assert.deepEqual(e, { id: 'id-1', trace: 's1', step: 5, kind: 'cancel', input: { turn: 't1' }, time: 777 });
  assert.equal(isEvent(e), true);
});

test('splitBlocks: текст и блоки кода, незакрытый блок остаётся кодом', () => {
  assert.deepEqual(splitBlocks(''), []);
  assert.deepEqual(splitBlocks('просто\nтекст'), [{ type: 'text', text: 'просто\nтекст' }]);
  assert.deepEqual(
    splitBlocks('до\n```js\nlet a = 1;\n```\nпосле'),
    [
      { type: 'text', text: 'до' },
      { type: 'code', text: 'let a = 1;', lang: 'js' },
      { type: 'text', text: 'после' },
    ],
  );
  const open = splitBlocks('начало\n```\nкод без конца');
  assert.equal(open.length, 2);
  assert.deepEqual(open[1], { type: 'code', text: 'код без конца', lang: '' });
  // HTML остаётся обычными символами: его никто не разбирает
  assert.deepEqual(splitBlocks('<img src=x onerror=alert(1)>'), [{ type: 'text', text: '<img src=x onerror=alert(1)>' }]);
});

// ---- картинки сообщения (задача 192)

test('message_images перед user_message: картинки приходят в сообщение с адресами на сервере, записи о них одноразовы', () => {
  const m = run([
    created(),
    ev('message_images', { images: [{ n: 1, name: 'image.png', mime: 'image/png', bytes: 2048 }, { n: 2, name: 'image-2.png', mime: 'image/png', bytes: 10 }] }, { step: 1 }),
    ev('user_message', { turn: 't1', text: 'вот' }, { step: 2 }),
    ev('agent_done', { turn: 't1' }, { step: 3 }),
    ev('user_message', { turn: 't2', text: 'без картинок' }, { step: 4 }),
  ]);
  const users = m.sessions.s1.messages.filter((x) => x.role === 'user');
  assert.deepEqual(users[0].images, [
    { n: 1, name: 'image.png', mime: 'image/png', bytes: 2048, src: '/api/session-image/s1/1' },
    { n: 2, name: 'image-2.png', mime: 'image/png', bytes: 10, src: '/api/session-image/s1/2' },
  ]);
  assert.deepEqual(users[1].images, []);
  const items = timeline(m.sessions.s1).filter((x) => x.type === 'user');
  assert.equal(items[0].images.length, 2);
  assert.equal(items[1].images.length, 0);
});

test('message_images: чужое отбрасывается; повтор события безвреден; картинка без текста — сообщение есть', () => {
  const dup = ev('message_images', { images: [{ n: 1, name: 'a.png', mime: 'image/png', bytes: 1 }, { name: 'без номера' }, 'мусор', { n: 0 }, { n: 1.5 }] }, { step: 1, id: 'same' });
  const m = run([created(), dup, dup, ev('user_message', { turn: 't1', text: '' }, { step: 2 })]);
  const user = m.sessions.s1.messages.find((x) => x.role === 'user');
  assert.deepEqual(user.images.map((i) => i.n), [1]);
  assert.equal(user.text, '');
  assert.equal(reduce(m, dup), m);
  assert.deepEqual(run([created(), ev('message_images', { images: 'нет' }, { step: 1 }), ev('user_message', { turn: 'x' }, { step: 2 })]).sessions.s1.messages[0].images, []);
});

test('images_skipped: строка в ленте «агент не принимает изображения», один раз на событие', () => {
  const skipped = ev('images_skipped', { turn: 't1', agent: 'fake-agent', count: 2 }, { step: 3, id: 'sk1' });
  const m = run([created(), ev('user_message', { turn: 't1', text: 'вот' }, { step: 1 }), skipped, skipped]);
  const rows = timeline(m.sessions.s1).filter((x) => x.type === 'skipped');
  assert.equal(rows.length, 1);
  // task 307: the line names the agent that refused the images, not the session's agent
  assert.deepEqual({ agent: rows[0].agent, count: rows[0].count }, { agent: 'fake-agent', count: 2 });
});

test('setting_dropped: строка «значение больше не доступно», один раз на событие', () => {
  const dropped = ev('setting_dropped', { setting: 'mode', value: 'yolo', used: 'default' }, { step: 3, id: 'sd1' });
  const m = run([created(), dropped, dropped]);
  const rows = timeline(m.sessions.s1).filter((x) => x.type === 'dropped');
  assert.equal(rows.length, 1);
  assert.deepEqual({ setting: rows[0].setting, value: rows[0].value, used: rows[0].used }, { setting: 'mode', value: 'yolo', used: 'default' });
});

test('в заглушке есть сообщение с двумя картинками, и после перезагрузки (тот же журнал) оно то же', () => {
  const a = run(INITIAL_JOURNAL.map((e) => ({ ...e })));
  const withImages = Object.values(a.sessions).flatMap((s) => s.messages).filter((x) => x.role === 'user' && x.images.length > 0);
  assert.equal(withImages.length, 1);
  assert.equal(withImages[0].images.length, 2);
  assert.deepEqual(run(INITIAL_JOURNAL.map((e) => ({ ...e }))), a);
});

test('permission IDs reused by ACP in a later turn open a new dialog', () => {
  const m = run([
    created(),
    ev('user_message', { turn: 't1', text: 'first' }, { step: 1 }),
    ev('permission_request', { turn: 't1', request: '0' }, { step: 2 }),
    ev('permission_decision', { request: '0', decision: 'allow' }, { step: 3 }),
    ev('agent_done', { turn: 't1' }, { step: 4 }),
    ev('user_message', { turn: 't2', text: 'second' }, { step: 5 }),
    ev('permission_request', { turn: 't2', request: '0' }, { step: 6 }),
  ]);
  assert.equal(m.sessions.s1.state, 'permission');
  assert.equal(m.sessions.s1.pending.turn, 't2');
  const stale = reduce(m, ev('permission_decision', { turn: 't1', request: '0', decision: 'deny' }, { step: 7 }));
  assert.equal(stale.sessions.s1.pending.turn, 't2');
  const decided = reduce(stale, ev('permission_decision', { request: '0', decision: 'deny' }, { step: 8 }));
  assert.equal(decided.sessions.s1.pending, null);
  assert.deepEqual(decided.sessions.s1.messages.filter(x => x.role === 'permission').map(x => x.decision), ['allow', 'deny']);
});

test('параллельные запросы разрешения показываются до последнего решения', () => {
  const base = run([
    created(),
    ev('user_message', { turn: 't1', text: 'q' }, { step: 1 }),
    ev('permission_request', { turn: 't1', request: 'p1' }, { step: 2 }),
    ev('permission_request', { turn: 't1', request: 'p2' }, { step: 3 }),
    ev('permission_request', { turn: 't1', request: 'p3' }, { step: 4 }),
  ]);
  assert.equal(base.sessions.s1.pending.request, 'p1');
  const secondDecided = reduce(base, ev('permission_decision', { request: 'p2', decision: 'allow' }, { step: 5 }));
  assert.equal(secondDecided.sessions.s1.pending.request, 'p1');
  const firstDecided = reduce(secondDecided, ev('permission_decision', { request: 'p1', decision: 'deny' }, { step: 6 }));
  assert.equal(firstDecided.sessions.s1.pending.request, 'p3');
  assert.equal(firstDecided.sessions.s1.state, 'permission');
  const allDecided = reduce(firstDecided, ev('permission_decision', { request: 'p3', decision: 'deny' }, { step: 7 }));
  assert.equal(allDecided.sessions.s1.pending, null);
  assert.equal(allDecided.sessions.s1.state, 'answering');
});

test('Qoder planning follows successful plan tools without changing the permission mode', () => {
  let m = run([
    ev('session_created', { name: 'Qoder', agent: 'qoder' }),
    ev('session_model', { mode: 'auto' }, { step: 1 }),
    ev('tool_call', { id: 'enter', title: 'EnterPlanMode', status: 'pending' }, { step: 2 }),
  ]);
  assert.equal(Boolean(m.sessions.s1.qoderPlanning), false);
  m = reduce(m, ev('tool_call_update', { id: 'enter', status: 'completed' }, { step: 3 }));
  assert.equal(m.sessions.s1.qoderPlanning, true);
  assert.equal(m.sessions.s1.options.mode, 'auto');
  m = reduce(m, ev('tool_call', { id: 'exit', title: 'ExitPlanMode', status: 'pending' }, { step: 4 }));
  m = reduce(m, ev('tool_call_update', { id: 'exit', status: 'failed' }, { step: 5 }));
  assert.equal(m.sessions.s1.qoderPlanning, true);
  m = reduce(m, ev('tool_call_update', { id: 'exit', status: 'completed' }, { step: 6 }));
  assert.equal(m.sessions.s1.qoderPlanning, false);
});

test('session setup replays stages, daemon workspace, duration and failed request', () => {
  const events = [
    created(),
    ev('session_setup', { stage: 'directory', status: 'pending' }),
    ev('session_setup', { stage: 'daemon', daemon: 'worker', status: 'pending' }),
    ev('session_setup', { stage: 'worktree', daemon: 'worker', status: 'pending', path: '/work/tree', commit: 'abcd' }),
    ev('session_first_request', { text: 'First request', attachments: 0 }),
    ev('session_setup', { stage: 'agent', daemon: 'worker', status: 'failed', reason: 'Sign-in required', duration: 785 }),
  ];
  const session = run(events).sessions.s1;
  assert.deepEqual(session.setup.stages.map(stage => stage.stage), ['directory', 'daemon', 'worktree', 'agent']);
  assert.equal(session.setup.stages.at(-1).reason, 'Sign-in required');
  assert.equal(session.setup.path, '/work/tree');
  assert.equal(session.setup.commit, 'abcd');
  assert.equal(session.setup.daemon, 'worker');
  assert.equal(session.setup.duration, 785);
  assert.equal(session.firstRequest.text, 'First request');
  assert.deepEqual(session.messages, []);
  assert.deepEqual(run(events).sessions.s1, session);
  assert.equal(run([created()]).sessions.s1.setup, undefined);
});
