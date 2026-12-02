// node src/web/test/stt-model-browser.mjs <playwright-module> <chrome> <hub-origin>
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const [playwright, chrome, origin] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
const browser = await chromium.launch({ executablePath: chrome });
try {
  const page = await browser.newPage({ viewport: { width: 430, height: 760 } });
  let mediumPhase = 'missing';
  let requested;
  let saved;
  let hub;
  let releaseAutosave;
  const autosaveGate = new Promise((resolve) => { releaseAutosave = resolve; });
  await page.route('**/api/stt/model?*', (route) => {
    const model = new URL(route.request().url()).searchParams.get('model');
    if (route.request().method() === 'POST') {
      requested = model;
      if (model === 'medium') mediumPhase = 'downloading';
    }
    const phase = model === 'medium' ? mediumPhase : 'missing';
    return route.fulfill({ json: {
      model, phase, engine: true, models: ['small', 'medium'], total: 100,
      downloaded: phase === 'downloading' ? 50 : 0,
      path: `/fixture/whisper/models/ggml-${model}.bin`,
    } });
  });
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      const payload = route.request().postDataJSON();
      if (payload.key === 'voice.model') {
        await autosaveGate;
        return route.fulfill({ json: { ...hub, config: { ...saved.config, voice: { model: payload.value } } } });
      }
      saved = payload;
      const entries = hub.entries.map((entry) => entry.key === 'voice.model'
        ? { ...entry, value: saved.config.voice.model } : entry);
      return route.fulfill({ json: { ...hub, entries, config: saved.config, revision: 'new-revision' } });
    }
    const response = await route.fetch();
    hub = await response.json();
    return route.fulfill({ response, json: hub });
  });
  await page.goto(origin);
  await page.locator('.sidebar-new').click();
  await page.getByRole('button', { name: 'Настройки голосового ввода', exact: true }).click();
  await page.getByText('Настройки распознавания на Хабе', { exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Настройки', exact: true });
  const enable = dialog.getByRole('switch', { name: 'Распознавание голосом включено' });
  const choice = dialog.getByRole('combobox', { name: 'Модель распознавания' });
  await dialog.getByText('/fixture/whisper/models/ggml-small.bin', { exact: true }).waitFor();
  await choice.selectOption('medium');
  await dialog.getByText('/fixture/whisper/models/ggml-medium.bin', { exact: true }).waitFor();
  const enableRow = dialog.locator('[data-key="voice"]');
  const languageRow = dialog.locator('[data-key="voice.language"]');
  assert.equal(await enable.isDisabled(), true);
  await enableRow.getByText('Нет', { exact: true }).waitFor();
  assert.ok((await enableRow.boundingBox()).y >= (await languageRow.boundingBox()).y + (await languageRow.boundingBox()).height);
  await dialog.getByRole('button', { name: 'Скачать модель' }).click();
  assert.equal(await dialog.getByRole('progressbar').getAttribute('value'), '50');
  assert.equal(requested, 'medium');
  assert.equal(await enable.isDisabled(), true);
  await choice.selectOption('small');
  await dialog.getByText('/fixture/whisper/models/ggml-small.bin', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('progressbar').count(), 0);
  await choice.selectOption('medium');
  await dialog.getByRole('progressbar').waitFor();
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
  mediumPhase = 'ready';
  await page.locator('.settings-speech-notice').getByText('Модель medium готова.').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await enable.waitFor();
  assert.equal((await enable.boundingBox()).x, (await languageRow.getByRole('textbox').boundingBox()).x);
  await enable.click();
  await page.waitForFunction(() => document.querySelector('.ui-switch-control')?.checked === true);
  await enableRow.getByText('Да', { exact: true }).waitFor();
  assert.equal(saved.base, hub.revision);
  assert.deepEqual(saved.config.voice, { model: 'medium' });
  await dialog.getByText('Правки этих настроек действуют после перезапуска хаба:').waitFor();
  const autosave = page.waitForRequest((request) => request.method() === 'PUT' && request.postDataJSON()?.key === 'voice.model');
  await choice.selectOption('small');
  await autosave;
  await dialog.getByRole('button', { name: 'Скачать модель' }).click();
  assert.equal(requested, 'small');
  releaseAutosave();
  console.log('PASS: microphone entry, background progress, notification, revision and enable');
} finally {
  await browser.close();
}
