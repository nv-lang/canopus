// Ряд действий под ответом агента (задача 399): кнопки 24 px, абзацный отступ от строки расхода, место ряда занято всегда.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { timeline } from '../lists.js';

const css = fs.readFileSync(new URL('../app.css', import.meta.url), 'utf8');
const view = fs.readFileSync(new URL('../view.js', import.meta.url), 'utf8');

test('399: кнопки ряда под ответом агента — 24 px (базовый минимум кнопки снят), базовая кнопка осталась прежней', () => {
  assert.match(css, /\.item-actions \.icon-btn \{ width: 24px; height: 24px; min-width: 0; min-height: 0; \}/);
  assert.match(css, /\.item-actions \.message-more > summary \{ display: grid; \}/);
  assert.match(css, /\.icon-btn \{[^}]*width: var\(--hit\);[^}]*height: var\(--hit\);/);
});

test('399: от строки расхода до ряда — шаг абзаца (10 px при шаге ленты 19 px)', () => {
  const margin = css.match(/\.item-actions \{ display: flex;[^}]*margin: (-?\d+)px 0 0 -10px;/);
  const usage = css.match(/\.item-usage \{ margin: -4px 0 (\d+)px;/);
  // действует последнее правило .thread: шаг ленты 19 px
  const gaps = [...css.matchAll(/\.thread \{[^}]*gap: (\d+)px;/g)];
  const gap = gaps.at(-1);
  const paragraph = css.match(/\.prose p \{ margin: 0 0 (\d+)px;/);
  assert.ok(margin && usage && gap && paragraph);
  assert.equal(Number(usage[1]) + Number(gap[1]) + Number(margin[1]), Number(paragraph[1]));
});

test('399: место ряда занято всегда — скрытие через visibility, показ по наведению на ответ и фокусу', () => {
  assert.match(css, /\.item-actions\[data-row="hover"\] \{ visibility: hidden; \}/);
  assert.match(css, /\.item-actions\[data-row="hover"\]\[data-hot="on"\]/);
  assert.match(css, /\.item-actions\[data-row="hover"\]:has\(:focus-visible\)/);
  assert.doesNotMatch(css, /\.item-actions\[[^\]]*\] \{ display: none/);
  assert.match(view, /node\.dataset\.row = 'hover';/);
});

test('399: ряд строится под завершённым ответом с тем же ходом, что текст и строка расхода', () => {
  const usage = { new: 100, cached: 200, output: 50, reason: 'end_turn' };
  const thread = { messages: [
    { role: 'user', turn: 't1', key: 'u1', text: 'вопрос' },
    { role: 'agent', turn: 't1', key: 'a1', text: 'ответ', chunks: [{ text: 'ответ', step: 1 }], status: 'done', doneAt: 1000, usage },
  ], diffs: [], tools: [], tasks: [] };
  const items = timeline(thread);
  const kinds = items.map(item => `${item.type}:${item.turn}`);
  assert.deepEqual(kinds.filter(k => /text|usage|actions/.test(k)), ['text:t1', 'usage:t1', 'actions:t1']);
  assert.equal(items.find(item => item.type === 'actions').text, 'ответ');
});
