import assert from 'node:assert/strict';
import { createSilenceWatch } from './acp-silence.mjs';

// task 317: a silent open turn is due by the limit, an event or an answer renews it, a closed turn is never due
const watch = createSilenceWatch(1000);
assert.equal(watch.due(5000), null, 'nothing is due while no turn is open');
watch.prompt('p1', 1000);
assert.equal(watch.due(1500), null, 'a young turn is not due');
assert.deepEqual(watch.due(2000), { id: 'p1', quietMs: 1000 }, 'a silent turn is due at the limit');
watch.event(2500);
assert.equal(watch.due(3000), null, 'an event renews the turn');
assert.deepEqual(watch.due(3500), { id: 'p1', quietMs: 1000 }, 'the renewed turn is due a limit after the event');
watch.answered('p1');
assert.equal(watch.open(), false, 'an answer closes the turn');
assert.equal(watch.due(99999), null, 'a closed turn is never due');

// an answer to another request does not close the open turn
watch.prompt('p2', 10000);
watch.answered('other');
assert.equal(watch.open(), true, 'a foreign answer leaves the turn open');
watch.close();
assert.equal(watch.open(), false, 'a cancel closes the turn from outside');

// the watch with no limit never fires (the bridge runs without a deadline when the hub gives none)
const idle = createSilenceWatch(0);
idle.prompt('p3', 0);
assert.equal(idle.due(10 ** 9), null, 'no limit, no silence term');

console.log('ACP silence watch: PASS');
