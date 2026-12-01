import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, readFile, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export async function downloadModel(model, destination, temporary, fetchModel = fetch) {
  const hash = createHash('sha256');
  let received = 0;
  try {
    let url = new URL(model.url);
    const signal = AbortSignal.timeout(45 * 60 * 1000);
    for (let redirects = 0; redirects < 6; redirects++) {
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid model URL');
      const response = await fetchModel(url, { signal, redirect: 'manual' });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) throw new Error('Missing redirect target');
        url = new URL(location, url);
        continue;
      }
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error(`Model HTTP status ${response.status}`);
      }
      await pipeline(Readable.fromWeb(response.body), new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > model.size) return callback(new Error('Model exceeds manifest size'));
          hash.update(chunk);
          callback(null, chunk);
        },
      }), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
      if (received !== model.size || hash.digest('hex') !== model.sha256) {
        throw new Error('Model integrity check failed');
      }
      const occupied = await lstat(destination).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      if (occupied) throw new Error('Model destination is occupied');
      await rename(temporary, destination);
      return;
    }
    throw new Error('Too many model redirects');
  } finally {
    await rm(temporary, { force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [manifestPath, name, destination, temporary] = process.argv.slice(2);
  try {
    const { models } = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (!Object.hasOwn(models, name)) throw new Error('Model is outside the manifest');
    await downloadModel(models[name], destination, temporary);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
