// Задача 378: исходящее сообщение — один узел от очереди до записи в историю.
// Проверяется на поддельном DOM (геометрию в настоящем браузере мерит queue-browser.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createView } from '../view.js';
import { initialModel, reduce } from '../state.js';
import { createFakeDocument } from './fake-dom.mjs';

function rig(handlersFor) {
  const doc = createFakeDocument();
  const refs = {};
  for (const name of ['app', 'side', 'main', 'rail', 'status', 'overlay']) {
    refs[name] = doc.createElement('div');
    doc.body.append(refs[name]);
  }
  const state = { queued: [], delivery: [], paused: false, calls: [] };
  const view = createView(doc, refs, { agents: [{ id: 'opencode' }], now: () => 60000, handlers: {
    queued: () => state.queued.length,
    queuePaused: () => state.paused,
    queuedItems: () => state.queued,
    deliveryItems: () => state.delivery,
    onCopy: text => state.calls.push(['copy', text]),
    onUnqueueAt: (trace, index) => state.queued.splice(index, 1)[0],
    onSendNow: (trace, index) => state.calls.push(['send-now', index]),
    onRetry: (...args) => state.calls.push(['retry', ...args]),
    onForgetDelivery: () => {},
    ...handlersFor?.(state),
  } });
  const ui = { selected: 's', projects: [], pins: {}, theme: 'system' };
  const status = { state: 'connected' };
  const event = (kind, input, step) => ({ id: `${kind}:${step}`, trace: 's', step, time: step * 1000 + 1, kind, input });
  let model = reduce(initialModel(), event('session_created', { name: 'Тест', agent: 'opencode' }, 0));
  model = reduce(model, event('user_message', { turn: 'old', text: 'Работай' }, 1));
  return {
    state, doc, refs,
    draw(patch) {
      if (patch) model = patch(model);
      view.render(model, ui, status);
      return [...refs.main.querySelector('.thread').children];
    },
  };
}

const bubbles = (page, text) => page.doc.querySelectorAll('.bubble').filter(node => node.textContent.includes(text));

test('378: сообщение в очереди, в пути и в истории — один и тот же узел; пузырь не пересоздаётся, меняется только ряд под ним', () => {
  const page = rig();
  page.state.queued = [{ id: 'q-1', text: 'Привет', images: [] }];
  let items = page.draw();
  const queued = items.find(node => node.className.includes('item-queued'));
  assert.ok(queued, 'сообщение очереди в ленте');
  assert.equal(queued.dataset.state, 'queued');
  const bubble = queued.querySelector('.bubble');
  assert.equal(bubble.textContent, 'Привет');
  const row = queued.querySelector('.msg-actions');
  assert.equal(row.dataset.state, 'queued');
  assert.equal(row.querySelector('.msg-state').textContent, 'в очереди');
  assert.deepEqual(row.querySelectorAll('button').map(button => button.getAttribute('title') ?? button.textContent),
    ['Скопировать', 'Вернуть на редактирование', 'Отправить сейчас']);
  assert.equal(page.doc.querySelectorAll('.queue-count').length, 0, 'счётчик очереди над полем не возвращается');
  assert.equal(page.doc.querySelectorAll('.item-delivery').length, 0);

  // агент освободился: сообщение ушло с сервера ещё без подтверждения
  page.state.queued = [];
  page.state.delivery = [{ id: 'd-1', trace: 's', state: 'sending', text: 'Привет', images: [], at: 5001, reason: '', turn: '', clientTurn: 't9', origin: 'q-1' }];
  items = page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s, state: 'idle' } } }));
  assert.equal(items.filter(node => node.textContent.includes('Привет')).length, 1, 'один блок на сообщение, без дубля');
  assert.equal(items.find(node => node.textContent.includes('Привет')), queued, 'узел тот же объект');
  assert.ok(queued.className.includes('item-delivery'));
  assert.equal(queued.dataset.state, 'sending');
  assert.equal(queued.querySelector('.bubble'), bubble, 'пузырь не пересоздан');
  assert.equal(queued.querySelector('.msg-actions'), row, 'ряд действий не пересоздан');
  assert.equal(row.dataset.state, 'sending');
  assert.equal(row.querySelector('[role="status"]').textContent, 'Отправляем…', 'статус — подпись состояния, без сменяющегося слова');
  assert.equal(row.querySelectorAll('[data-delivery-loading]').length, 0, 'без анимации статуса в ряду');
  assert.equal(row.querySelectorAll('button').length, 1, 'в пути нельзя убрать или вернуть: только копировать');
  assert.equal(page.doc.querySelectorAll('.delivery-pending').length, 0, 'строки ожидания под пузырём больше нет');

  // сервер записал сообщение в историю
  page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s,
    messages: [...model.sessions.s.messages, { role: 'user', key: 'u:t9', turn: 't9', text: 'Привет', images: [], at: 5001 }] } } }));
  items = page.draw(model => { page.state.delivery = []; return model; });
  const sent = items.find(node => node.textContent.includes('Привет'));
  assert.equal(sent, queued, 'узел тот же объект и после записи в историю');
  assert.equal(sent.className, 'item item-user');
  assert.equal(sent.dataset.state, 'sent');
  assert.equal(sent.dataset.turn, 't9');
  assert.equal(sent.querySelector('.bubble'), bubble);
  assert.equal(sent.querySelector('.msg-actions'), row);
  assert.equal(bubbles(page, 'Привет').length, 1);
  assert.ok(row.querySelector('.msg-check'));
  assert.equal(row.querySelector('.msg-time').textContent, 'только что');
  assert.equal(page.doc.querySelectorAll('.item-delivery').length, 0);
});

test('378: несколько сообщений — порядок постановки сохраняется во всех состояниях, строка хода идёт после очереди', () => {
  const page = rig();
  page.state.queued = [{ id: 'q-1', text: 'Первое', images: [] }, { id: 'q-2', text: 'Второе', images: [] }, { id: 'q-3', text: 'Третье', images: [] }];
  let items = page.draw();
  const order = () => items.filter(node => node.querySelector('.bubble') && node.className.includes('item-user')).map(node => node.querySelector('.bubble').textContent);
  assert.deepEqual(order(), ['Работай', 'Первое', 'Второе', 'Третье']);
  assert.ok(items.at(-1).className.includes('item-running'), 'очередь стоит перед строкой идущей работы');
  const first = items.find(node => node.textContent.includes('Первое'));
  page.state.queued = page.state.queued.slice(1);
  page.state.delivery = [{ id: 'd-1', trace: 's', state: 'accepted', text: 'Первое', images: [], at: 5001, reason: '', turn: '', clientTurn: 't9', origin: 'q-1' }];
  items = page.draw();
  assert.deepEqual(order(), ['Работай', 'Первое', 'Второе', 'Третье']);
  assert.equal(items.find(node => node.textContent.includes('Первое')), first, 'первое не пересоздано');
  assert.equal(first.dataset.state, 'accepted');
  // «Отправить сейчас» из середины очереди: ушедшее остаётся на своём месте перед остальными
  page.state.queued = page.state.queued.slice(1);
  page.state.delivery = [...page.state.delivery, { id: 'd-2', trace: 's', state: 'sending', text: 'Второе', images: [], at: 5002, reason: '', turn: '', clientTurn: 't10', origin: 'q-2' }];
  items = page.draw();
  assert.deepEqual(order(), ['Работай', 'Первое', 'Второе', 'Третье']);
});

test('378: действия очереди сохранены: вернуть на редактирование и отправить сейчас вызывают обработчики своего элемента; пауза названа в состоянии', () => {
  const page = rig();
  page.state.queued = [{ id: 'q-1', text: 'Первое', images: [{ name: 'картинка.png', blob: new Blob(['x'], { type: 'image/png' }) }] }, { id: 'q-2', text: 'Второе', images: [] }];
  const items = page.draw();
  const second = items.find(node => node.textContent.includes('Второе'));
  const buttons = second.querySelectorAll('.msg-actions button');
  assert.equal(buttons[2].textContent, 'Отправить сейчас');
  buttons[2].click();
  assert.deepEqual(page.state.calls, [['send-now', 1]]);
  buttons[0].click();
  assert.deepEqual(page.state.calls.at(-1), ['copy', 'Второе']);
  page.state.paused = true;
  page.draw();
  assert.equal(second.querySelector('.msg-state').textContent, 'очередь на паузе');
  assert.match(second.querySelector('.msg-state').getAttribute('title'), /паузу/);
  page.state.paused = false;
  page.draw();
  assert.equal(second.querySelector('.msg-state').textContent, 'в очереди');
  // «Вернуть на редактирование»: элемент уходит из очереди своего индекса и возвращается в поле ввода
  buttons[1].click();
  assert.equal(page.state.queued.length, 1);
  assert.equal(page.state.queued[0].id, 'q-1');
  assert.match(page.refs.main.querySelector('#composer-input').value, /^Второе/);
});

test('378: вложение в очереди и в пути показано миниатюрой в пузыре, как у отправленного сообщения', () => {
  const page = rig();
  page.state.queued = [{ id: 'q-1', text: 'Смотри', images: [{ name: 'shot.png', blob: new Blob(['x'], { type: 'image/png' }) }] }];
  const items = page.draw();
  const node = items.find(node => node.textContent.includes('Смотри'));
  assert.equal(node.querySelectorAll('.thumb').length, 1);
  assert.equal(node.querySelectorAll('.thumb-img').length, 1);
  assert.equal(node.querySelector('.thumb-img').getAttribute('alt'), 'Изображение shot.png');
  assert.equal(page.doc.querySelectorAll('.queued-images').length, 0, 'строки «Изображений: 1» больше нет');
});

test('378: сбой доставки остаётся в том же узле: ряд с подписью, повтором и подробностями; повтор и возврат доступны', () => {
  const page = rig(state => ({ onRetry: (...args) => state.calls.push(['retry', ...args]) }));
  page.state.queued = [{ id: 'q-1', text: 'Привет', images: [] }];
  const items = page.draw();
  const node = items.find(item => item.textContent.includes('Привет'));
  const bubble = node.querySelector('.bubble');
  page.state.queued = [];
  page.state.delivery = [{ id: 'd-1', trace: 's', state: 'not_sent', reason: 'offline', text: 'Привет', images: [], at: 5001, turn: '', clientTurn: 't9', origin: 'q-1', canRetry: true }];
  page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s, state: 'idle' } } }));
  assert.equal(page.doc.querySelectorAll('.delivery-error').length, 0, 'отдельной карточки под пузырём больше нет');
  assert.equal(page.doc.querySelectorAll('.delivery-pending').length, 0);
  assert.equal(node.dataset.state, 'failed');
  assert.equal(node.querySelector('.bubble'), bubble, 'пузырь сбоя — тот же узел');
  const row = node.querySelector('.msg-actions');
  assert.equal(row.dataset.state, 'failed');
  assert.equal(row.querySelector('.msg-state').textContent, 'Не отправлено');
  const retry = row.querySelector('.msg-now');
  assert.equal(retry.textContent, 'Повторить');
  assert.equal(retry.disabled, false);
  retry.click();
  assert.deepEqual(page.state.calls.at(-1), ['retry', 's', 'd-1']);
  assert.equal(retry.disabled, false, 'кнопка не залипает');
  const more = row.querySelector('.failure-more');
  assert.ok(more, 'подробности сбоя раскрываются из ряда');
  const labels = more.querySelectorAll('.failure-popover button, .failure-popover summary').map(x => x.textContent);
  for (const label of ['Вернуть запрос в поле ввода', 'Убрать локальную копию', 'Копировать подробности', 'Технические подробности (без секретов)']) assert.ok(labels.includes(label), label);
  assert.match(more.querySelector('.delivery-reason').textContent, /соедин|сеть|/i);
  // «не подтверждено» нельзя повторить: кнопка отключена, пояснение — в подсказке
  page.state.delivery = [{ ...page.state.delivery[0], state: 'unknown', canRetry: false }];
  page.draw();
  assert.equal(node.querySelector('.msg-state').textContent, 'Доставка не подтверждена');
  assert.equal(node.querySelector('.msg-now').disabled, true);
});

test('378: запись доставки стёрта сверкой с историей до отрисовки — узел всё равно переезжает в сообщение истории', () => {
  const page = rig();
  page.state.delivery = [{ id: 'd-1', trace: 's', state: 'sending', text: 'Привет', images: [], at: 5001, reason: '', turn: '', clientTurn: 't9' }];
  let items = page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s, state: 'idle' } } }));
  const node = items.find(item => item.textContent.includes('Привет'));
  assert.equal(node.dataset.state, 'sending');
  const bubble = node.querySelector('.bubble');
  // один кадр: в модели уже есть сообщение хода t9, записи доставки уже нет
  page.state.delivery = [];
  items = page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s,
    messages: [...model.sessions.s.messages, { role: 'user', key: 'u:t9', turn: 't9', text: 'Привет', images: [], at: 5001 }] } } }));
  assert.equal(items.find(item => item.textContent.includes('Привет')), node);
  assert.equal(node.dataset.state, 'sent');
  assert.equal(node.querySelector('.bubble'), bubble);
  assert.equal(bubbles(page, 'Привет').length, 1);
});

test('378: хаб переименовал ход и прислал сообщение истории раньше квитанции с новым ходом — дубля и замены узла нет', () => {
  const page = rig();
  page.state.delivery = [{ id: 'd-1', trace: 's', state: 'received', text: 'Привет', images: [], at: 5001, reason: '', turn: '', clientTurn: 'client-9', origin: 'q-1' }];
  let items = page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s, state: 'idle' } } }));
  const node = items.find(item => item.textContent.includes('Привет'));
  assert.equal(node.dataset.state, 'received');
  const bubble = node.querySelector('.bubble');
  // сообщение истории с ходом хоба: квитанции с этим ходом ещё нет
  items = page.draw(model => ({ ...model, sessions: { ...model.sessions, s: { ...model.sessions.s,
    messages: [...model.sessions.s.messages, { role: 'user', key: 'u:input-11', turn: 'input-11', text: 'Привет', images: [], at: 5002 }] } } }));
  assert.equal(bubbles(page, 'Привет').length, 1, 'один блок на сообщение');
  assert.equal(items.find(item => item.textContent.includes('Привет')), node);
  assert.equal(node.querySelector('.bubble'), bubble);
  // то же текстом другое сообщение другой записи не подтягивается: у каждой записи своё эхо
  page.state.delivery = [...page.state.delivery, { id: 'd-2', trace: 's', state: 'sending', text: 'Пока', images: [], at: 5003, reason: '', turn: '', clientTurn: 'client-10' }];
  items = page.draw();
  assert.equal(items.filter(item => item.textContent.includes('Пока')).length, 1);
});
