// node src/web/test/stt-model-browser.mjs <playwright-module> <chrome> <hub-origin>
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const [playwright, chrome, origin] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
const browser = await chromium.launch({ executablePath: chrome });
try {
  const page = await browser.newPage({ viewport: { width: 430, height: 760 } });
  let phase = 'missing';
  let saved;
  let hub;
  await page.route('**/api/stt/model', (route) => {
    if (route.request().method() === 'POST') phase = 'downloading';
    return route.fulfill({ json: { model: 'small', phase, engine: true, total: 100, downloaded: phase === 'downloading' ? 50 : 100 } });
  });
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      saved = route.request().postDataJSON();
      return route.fulfill({ json: { ...hub, config: saved.config, revision: 'new-revision' } });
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
  const enable = dialog.getByRole('button', { name: 'Включить распознавание' });
  assert.equal(await enable.isDisabled(), true);
  await dialog.getByRole('button', { name: 'Скачать модель' }).click();
  await dialog.getByRole('progressbar').waitFor();
  assert.equal(await dialog.getByRole('progressbar').getAttribute('value'), '50');
  assert.equal(await enable.isDisabled(), true);
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
  phase = 'ready';
  await page.locator('.settings-speech-notice').getByText('Модель готова.').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await enable.click();
  await enable.waitFor({ state: 'detached' });
  assert.equal(saved.base, hub.revision);
  assert.deepEqual(saved.config.voice, { model: 'small' });
  await dialog.getByText('Для применения изменений перезапустите Хаб.').waitFor();
  console.log('PASS: microphone entry, background progress, notification, revision and enable');
} finally {
  await browser.close();
}
