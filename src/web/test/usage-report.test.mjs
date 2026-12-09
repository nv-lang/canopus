import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { usageBuckets, usageTotals } from '../usage-report.js';

const minute = 60_000;
const turn = (started, ended, ...attempts) => ({ started: started * minute, ended: ended * minute, attempts });

test('overlapping four-minute turns contribute eight agent-minutes and four active minutes', () => {
  const rows = [turn(1, 5, { total: 0 }), turn(1, 5), turn(20, 0)];
  const totals = usageTotals(rows);
  assert.equal(totals.work, 8 * minute);
  assert.equal(totals.active, 4 * minute);
  assert.equal(totals.turns, 3);
  assert.equal(totals.covered, 1);
  assert.deepEqual(totals.metrics.total, { value: 0, covered: 1 });
  assert.deepEqual(totals.metrics.new, { value: null, covered: 0 });
});

test('one chart bucket counts the same turns and tokens as its table', () => {
  const rows = [turn(1, 2, { total: 11 }, { total: 23 }), turn(1, 3), turn(2, 4, { output: 5 })];
  const buckets = usageBuckets(rows, minute, 4 * minute);
  assert.equal(buckets.length, 3);
  assert.deepEqual(buckets[0].rows, rows.slice(0, 2));
  assert.deepEqual(buckets[0].totals, usageTotals(rows.slice(0, 2)));
  assert.equal(buckets[0].totals.metrics.total.value, 34);
  assert.equal(buckets[1].totals.metrics.total.value, null);
  assert.equal(buckets[1].totals.covered, 1);
  assert.equal(buckets[2].totals.turns, 0);
});

test('both sections of the compact card are one-line rows without the word spacing of the body', () => {
  const css = fs.readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const rule = css.match(/\.usage-card \.usage-totals \.usage-metric \{([^}]*)\}/);
  assert.ok(rule, 'the row rule is not limited to the first section');
  for (const declaration of ['white-space: nowrap', 'line-height: 1.3', 'letter-spacing: normal', 'word-spacing: normal']) {
    assert.ok(rule[1].includes(declaration), declaration);
  }
});
