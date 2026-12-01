import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadModel } from './stt-model-download.mjs';

const content = Buffer.from('small model fixture');
const model = {
  url: 'https://models.example.test/model.bin',
  size: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'canopus-model-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return [join(dir, 'model.bin'), join(dir, 'model.part')];
}

test('Whisper model follows an HTTPS redirect and publishes only verified bytes', async (t) => {
  const [destination, temporary] = await fixture(t);
  const addresses = [];
  await downloadModel(model, destination, temporary, async (url) => {
    addresses.push(url.href);
    if (addresses.length === 1) return Response.redirect('https://cdn.example.test/model.bin');
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    return new Response(content);
  });
  assert.deepEqual(addresses, [model.url, 'https://cdn.example.test/model.bin']);
  assert.deepEqual(await readFile(destination), content);
  await assert.rejects(readFile(temporary), { code: 'ENOENT' });
});

test('wrong size or hash leaves no published model and allows a retry', async (t) => {
  const [destination, temporary] = await fixture(t);
  for (const bad of [Buffer.alloc(content.length), Buffer.alloc(content.length + 1), Buffer.alloc(1)]) {
    await assert.rejects(downloadModel(model, destination, temporary, async () => new Response(bad)), /integrity|manifest size/);
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    await assert.rejects(readFile(temporary), { code: 'ENOENT' });
  }
  await downloadModel(model, destination, temporary, async () => new Response(content));
  assert.deepEqual(await readFile(destination), content);
});

test('a different file at the chosen destination survives a model download', async (t) => {
  const [destination, temporary] = await fixture(t);
  const old = Buffer.from('keep this file');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(destination, old);
  await assert.rejects(downloadModel(model, destination, temporary, async () => new Response(content)), /occupied/);
  assert.deepEqual(await readFile(destination), old);
  await assert.rejects(readFile(temporary), { code: 'ENOENT' });
});
