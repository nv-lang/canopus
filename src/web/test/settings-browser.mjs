// Скрины экрана настроек на живом изолированном хабе (задача 364).
// Usage: node test/settings-browser.mjs <playwright-module> <chrome-executable> <hub-origin> <out-dir>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwrightPath, chromePath, origin, outDir] = process.argv.slice(2);
assert.ok(playwrightPath && chromePath && origin && outDir, 'pass the Playwright module, Chrome, the hub origin and the folder of the pictures');
const { chromium } = await import(pathToFileURL(path.resolve(playwrightPath)).href);
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ['--no-proxy-server'] });
const errors = [];
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(outDir, `${name}.png`) });
  console.log(`screen ${name}.png`);
};
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(`${origin}/`, { waitUntil: 'load' });
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Настройки' });
  await dialog.locator('.set-row[data-key="port"]').waitFor();
  await shot(page, 'settings-hub');

  // правка параметра хаба: значение → подтверждение с областью записи и перезапуском → результат
  const row = dialog.locator('.set-row[data-key="parent_notifications"]');
  // значение берётся не то, что в файле: повторный прогон на том же хабе тоже правит
  const before = await row.locator('select').inputValue();
  const chosen = before === 'off' ? 'stuck' : 'off';
  await row.locator('select').selectOption(chosen);
  page.once('dialog', (confirm) => confirm.accept());
  await row.locator('.primary').click();
  await dialog.locator('[role="status"]:has-text("Сохранено")').waitFor();
  await shot(page, 'settings-hub-saved');
  assert.equal(await row.locator('select').inputValue(), chosen);

  // неверное значение: причина на экране, черновик цел
  const port = dialog.locator('.set-row[data-key="port"]');
  const errorsBeforeInvalid = errors.length;
  await port.locator('input').fill('70000');
  page.once('dialog', (confirm) => confirm.accept());
  await port.locator('.primary').click();
  await dialog.locator('[role="status"]:has-text("не прошло проверку")').waitFor();
  assert.equal(await port.locator('input').inputValue(), '70000');
  await shot(page, 'settings-hub-invalid');
  // единственная запись в консоли — ожидаемый 400 сервера на неверное значение
  assert.deepEqual(errors.slice(errorsBeforeInvalid), ['Failed to load resource: the server responded with a status of 400 (Bad Request)']);
  errors.length = errorsBeforeInvalid;
  await dialog.locator('.settings-draft-bar .link-btn').click();

  // проект: файл проекта, ключи демона по умолчанию и папок
  await dialog.locator('.settings-nav-item', { hasText: 'Канопус' }).click();
  await dialog.locator('.set-row[data-key="default_daemon"]').waitFor();
  assert.match(await dialog.locator('.settings-head').textContent(), /Запись: \/tmp\/c364\/project-a\/\.canopus\/config\.json/);
  const daemon = dialog.locator('.set-row[data-key="default_daemon"]');
  const daemonBefore = await daemon.locator('input').inputValue();
  const daemonChosen = daemonBefore === 'local' ? 'worker-364' : 'local';
  await daemon.locator('input').fill(daemonChosen);
  page.once('dialog', (confirm) => confirm.accept());
  await daemon.locator('.primary').click();
  await dialog.locator('[role="status"]:has-text("Сохранено.")').waitFor();
  await shot(page, 'settings-project-saved');

  // демон хаба: каталог агентов, только для чтения
  await dialog.locator('.settings-nav-item', { hasText: 'Демон local' }).click();
  await dialog.locator('.set-row[data-key="agents"]').waitFor();
  await shot(page, 'settings-daemon');

  // каталог агентов
  await dialog.locator('.settings-nav-item', { hasText: 'Агенты' }).click();
  await dialog.locator('.settings-agent-row').first().waitFor();
  await shot(page, 'settings-agents');

  // после нового открытия значения на месте
  await dialog.locator('.actions button', { hasText: 'Закрыть' }).click();
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();
  await dialog.locator('.set-row[data-key="parent_notifications"]').waitFor();
  assert.equal(await dialog.locator('.set-row[data-key="parent_notifications"] select').inputValue(), chosen);
  await dialog.locator('.settings-nav-item', { hasText: 'Канопус' }).click();
  await dialog.locator('.set-row[data-key="default_daemon"]').waitFor();
  assert.equal(await dialog.locator('.set-row[data-key="default_daemon"] input').inputValue(), daemonChosen);
  await shot(page, 'settings-reopened');

  assert.deepEqual(errors, []);
  console.log('PASS: the settings screen in the browser');
} finally {
  await browser.close();
}
