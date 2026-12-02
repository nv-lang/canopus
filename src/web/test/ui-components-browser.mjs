// node src/web/test/ui-components-browser.mjs <playwright-module> <chrome> <hub-origin> <out-dir>
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwright, chrome, origin, outDir] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
const browser = await chromium.launch({ executablePath: chrome });
mkdirSync(outDir, { recursive: true });

try {
  for (const theme of ['dark', 'light']) {
    for (const width of [1440, 430]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.addInitScript((theme) => localStorage.setItem('canopus-console-theme', theme), theme);
      await page.goto(origin);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
      await page.getByRole('button', { name: 'Настройки', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Настройки', exact: true });
      const jsonMode = dialog.getByRole('tab', { name: 'JSON', exact: true });
      await jsonMode.click();
      const json = dialog.getByRole('textbox', { name: 'JSON', exact: true });
      const hint = dialog.locator('#settings-json-editor-hint');
      const [modeBox, hintBox, jsonBox] = await Promise.all([jsonMode, hint, json].map((node) => node.boundingBox()));
      assert.equal(jsonBox.y - hintBox.y - hintBox.height, 6);
      assert.ok(hintBox.y - modeBox.y - modeBox.height > 6);
      assert.equal(await json.getAttribute('aria-describedby'), 'settings-json-editor-hint');
      await page.screenshot({ path: join(outDir, `components-json-${theme}-${width}.png`) });
      await json.fill('{');
      await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await dialog.getByRole('status').filter({ hasText: /JSON/ }).waitFor();
      await dialog.getByRole('button', { name: 'Перечитать настройки', exact: true }).click();
      await dialog.getByRole('status').filter({ hasText: /черновик/i }).waitFor();
      assert.equal(await json.inputValue(), '{');

      await dialog.getByRole('button', { name: 'Проект Альфа', exact: true }).click();
      await dialog.locator('[data-key="default_daemon"]').waitFor();
      const projectAgent = await dialog.locator('[data-key="default_agent"]').count() > 0;
      await jsonMode.click();
      await hint.getByText(projectAgent ? /демон и агент по умолчанию/ : /демон по умолчанию/).waitFor();

      await dialog.getByRole('button', { name: 'Диагностика запуска агентов', exact: true }).click();
      await dialog.getByRole('button', { name: 'Показать актуальные статусы', exact: true }).waitFor();
      await page.screenshot({ path: join(outDir, `components-diagnostic-${theme}-${width}.png`) });
      await dialog.getByRole('button', { name: 'Демон на машине Хаба', exact: true }).click();
      const env = dialog.getByRole('textbox', { name: 'Разрешённые имена переменных окружения', exact: true });
      await env.fill('NAME=VALUE');
      assert.equal(await env.getAttribute('aria-describedby'), 'settings-project-env-hint settings-project-env-error');
      await dialog.locator('#settings-project-env-error').waitFor();
      await dialog.getByRole('tab', { name: 'Агенты', exact: true }).click();
      const agent = dialog.locator('.settings-agent').first();
      await agent.locator('summary').click();
      const id = agent.getByRole('textbox', { name: /Идентификатор/ });
      const name = agent.getByRole('textbox', { name: /Название/ });
      assert.equal(await id.getAttribute('required'), '');
      await agent.locator('summary').focus();
      await page.keyboard.press('Tab');
      assert.equal(await id.evaluate((node) => node === document.activeElement), true);
      assert.equal(await id.evaluate((node) => getComputedStyle(node).outlineWidth), '2px');
      const [a, b] = await Promise.all([id.boundingBox(), name.boundingBox()]);
      if (width > 720) assert.equal(a.y, b.y);
      else assert.ok(a.y + a.height < b.y);
      await page.screenshot({ path: join(outDir, `components-agent-${theme}-${width}.png`) });

      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click();
      await page.evaluate(async () => {
        const { createProjectsUi } = await import('/projects-ui.js');
        const ui = createProjectsUi(document, {
          api: { checkoutFolders: async () => ({ ok: true, path: '/sample', parent: '/', entries: [], recent: [], last: '/sample' }) },
        });
        ui.editCheckout({ id: 'alpha', name: 'Проект Альфа' }, 'qa-worker', [],
          { 'qa-worker': { folder: '/sample' } });
      });
      const attach = page.getByRole('dialog', { name: /Подключение проекта/ });
      const folder = attach.getByRole('textbox', { name: 'Путь на демоне' });
      const browse = attach.getByRole('button', { name: 'Обзор папок' });
      const [folderBox, browseBox] = await Promise.all([folder, browse].map((node) => node.boundingBox()));
      assert.ok(browseBox.width < folderBox.width);
      if (width > 720) assert.equal(browseBox.x - folderBox.x - folderBox.width, 8);
      else {
        assert.equal(browseBox.y - folderBox.y - folderBox.height, 6);
        assert.equal(browseBox.x + browseBox.width, folderBox.x + folderBox.width);
      }
      assert.equal(await folder.evaluate((node) => getComputedStyle(node).boxShadow), 'none');
      await page.screenshot({ path: join(outDir, `components-checkout-${theme}-${width}.png`) });
      await page.close();
      console.log('PASS', theme, width);
    }
  }
} finally {
  await browser.close();
}
