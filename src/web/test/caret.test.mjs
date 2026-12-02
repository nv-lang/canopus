// Каретка потокового ответа стоит там, где приходит текст (задача 293):
// когда ход заканчивается списком, каретка должна быть внутри последнего пункта,
// а не отдельной строкой после списка.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as st from '../state.js';
import { createView } from '../view.js';
import { createFakeDocument } from './fake-dom.mjs';

let counter = 0;
const ev = (kind, input = {}, { trace = 's1', step = 0 } = {}) => {
  counter += 1;
  return { id: `w${counter}`, trace, step, kind, input, time: 1000 + step };
};
const run = (events, model = st.initialModel()) => events.reduce((m, e) => st.reduce(m, e), model);
const base = () => [
  ev('session_created', { name: 'Тест', agent: 'opencode', project: 'proj', folder: 'C:/work/proj', branch: 'main', parent: 'p0', pinned: true }, { step: 0 }),
  ev('user_message', { turn: 't1', text: 'сделай' }, { step: 1 }),
];

function renderModel(model) {
  const doc = createFakeDocument();
  const refs = {};
  for (const name of ['app', 'side', 'main', 'rail', 'status', 'overlay']) {
    refs[name] = doc.createElement('div');
    doc.body.append(refs[name]);
  }
  const view = createView(doc, refs, {
    agents: [{ id: 'opencode' }], now: () => 0,
    handlers: { queued: () => 0, queuedItems: () => [] },
  });
  view.render(model, { selected: 's1', projects: [], pins: {}, theme: 'system' }, { state: 'connected' });
  return refs.main;
}

test('каретка стрима внутри последнего пункта списка, где растёт текст', () => {
  const main = renderModel(run([...base(),
    ev('agent_chunk', { turn: 't1', step: 2, text: 'Изменено:\n\n- первый пункт\n- второй пункт' }, { step: 2 }),
  ]));
  const items = main.querySelectorAll('.item-text[data-streaming="true"]');
  assert.equal(items.length, 1, 'потоковый блок текста один');
  const li = items[0].querySelectorAll('.prose ul li');
  assert.equal(li.length, 2, 'два пункта списка');
  const caret = items[0].querySelector('.stream-caret');
  assert.ok(caret, 'каретка есть');
  assert.equal(li[1].contains(caret), true, 'каретка внутри последнего пункта списка');
});

test('каретка стрима в конце обычного абзаца никуда не делась', () => {
  const main = renderModel(run([...base(),
    ev('agent_chunk', { turn: 't1', step: 2, text: 'обычный потоковый текст' }, { step: 2 }),
  ]));
  const item = main.querySelector('.item-text[data-streaming="true"]');
  const p = item.querySelector('.prose p');
  const caret = item.querySelector('.stream-caret');
  assert.ok(caret, 'каретка есть');
  assert.equal(p.contains(caret), true, 'каретка внутри абзаца');
});
