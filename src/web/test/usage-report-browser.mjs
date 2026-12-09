// Run after the file-backed usage report scenario. Pass its isolated data directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [playwright, binary, fixture, output, chromiumPath] = process.argv.slice(2);
assert.ok(output, 'Expected Playwright, Canopus, fixture data directory and screenshot directory');
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const { chromium } = await import(pathToFileURL(resolve(playwright)).href);
const root = await mkdtemp(join(tmpdir(), 'canopus-usage-browser-'));
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
const configPath = join(root, 'config.json');
const profile = join(root, 'profile');
const data = join(root, 'data', 'threads');
await mkdir(join(root, 'data'));
await cp(resolve(fixture), data, { recursive: true, filter: source =>
  !source.endsWith('history-preview.json') && !source.endsWith('threads-index.json') });
await mkdir(profile);
await mkdir(output, { recursive: true });
await writeFile(configPath, JSON.stringify({
  port, store: 'files', voice: false,
  agents: [{ id: 'opencode', program: 'node', args: [join(repo, 'src/acp/testdata/fake_agent.mjs'), '--live'] }],
}));
await writeFile(join(root, 'local-daemon.json'), JSON.stringify({ id: 'usage-browser' }));
const env = { ...process.env, HOME: profile, USERPROFILE: profile };
delete env.CANOPUS_DAEMON_ID;
const front = spawn(resolve(binary), ['hub', 'start', '--config', configPath], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
for (const pipe of [front.stdout, front.stderr]) pipe.on('data', chunk => { log = (log + chunk).slice(-6000); });
let browser;

async function waitForHub(origin) {
  for (let count = 0; count < 200; count++) {
    if ((await fetch(origin).catch(() => null))?.ok) return;
    if (front.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`The isolated hub did not start\n${log}`);
}

async function assertText(locator, expected) {
  const text = await locator.innerText();
  assert.match(text.replace(/[\u00a0\u202f]/g, ' '), expected);
}

try {
  const origin = `http://127.0.0.1:${port}`;
  await waitForHub(origin);
  browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.text().includes('Content Security Policy')) errors.push(message.text()); });
  const reportButton = page.getByRole('button', { name: 'Подробнее о расходе' });
  const card = page.locator('.usage-card');
  const dialog = page.getByRole('dialog', { name: /Расход/ });
  const capture = name => page.screenshot({ path: join(output, `${name}.png`) });

  // The hub runs its own service turns in an open task (task decisions, letters to the parent); they carry no tokens,
  // so the token sums are fixed and the turn counts are read from the page.
  const coverage = String.raw`\d+ из \d+ ход(ов|а)`;
  const covered = () => card.getByText(/\d+ из \d+ ход(ов|а)/).first().waitFor();
  const taskSelect = dialog.getByLabel('Задача');
  // Both sections are label–value rows of one step, inside the rail (task 398).
  const assertRows = async () => {
    const { rail, card: frame, plain, sections } = await card.evaluate(node => {
      const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, height: r.height, right: r.right, width: r.width }; };
      const spacing = el => { const s = getComputedStyle(el); return `${s.letterSpacing} ${s.wordSpacing}`; };
      const probe = document.createElement('span');
      probe.style.letterSpacing = 'normal';
      probe.style.wordSpacing = 'normal';
      node.append(probe);
      const plain = spacing(probe);
      probe.remove();
      return {
        rail: box(document.querySelector('.rail')), card: box(node), plain,
        sections: [...node.querySelectorAll('.usage-totals')].map(section => ({ width: box(section.querySelector('dl')).width,
          rows: [...section.querySelectorAll('.usage-metric')].map(row => ({ ...box(row), value: box(row.querySelector('dd')), spacing: spacing(row) })) })),
      };
    });
    assert.equal(sections.length, 2);
    assert.ok(rail.width > 0, 'the rail is open');
    assert.ok(frame.right <= rail.right + 0.5, `the card stays inside the rail: right ${frame.right} of ${rail.right}`);
    for (const section of sections) {
      assert.ok(section.width <= frame.width + 0.5, `the list stays inside the card: ${section.width} of ${frame.width}`);
      assert.equal(section.rows.length, 3);
      for (const [index, row] of section.rows.entries()) {
        assert.ok(row.height <= 17 && row.value.height <= 17, `row ${index} of a section is one line: ${row.height} / ${row.value.height}`);
        assert.ok(row.right <= frame.right + 0.5, `row ${index} of a section stays inside the card: ${row.right} of ${frame.right}`);
        assert.equal(row.spacing, plain, `row ${index} of a section takes no letter or word spacing`);
        if (index > 0) assert.ok(row.top - section.rows[index - 1].top <= 21.1, `step before row ${index} of a section`);
      }
    }
    assert.equal(sections[0].rows.at(-1).top - sections[0].rows[0].top, sections[1].rows.at(-1).top - sections[1].rows[0].top, 'the sections share one step');
  };

  await page.goto(origin + '/#s=root');
  await covered();
  await assertText(card, new RegExp(`Собственный[\\s\\S]*174 121[\\s\\S]*${coverage}[\\s\\S]*С дочерними[\\s\\S]*174 121[\\s\\S]*${coverage}`));
  await assertRows();
  await capture('01-thread');
  await reportButton.click();
  await assertText(dialog.getByRole('heading', { name: /Расход потока/ }), /Root/);
  await dialog.getByLabel('Период').selectOption('7');
  await dialog.getByLabel('Период').selectOption('all');
  await dialog.getByLabel('Состав').selectOption('own');
  await dialog.getByRole('heading', { name: /Ходы · [1-9]\d*/ }).waitFor();
  // Own composition: every row of the table is the thread itself.
  for (const cell of await dialog.locator('tbody tr td:nth-child(2)').allInnerTexts()) assert.match(cell, /Root/);
  await dialog.getByLabel('Токены на графике').selectOption('output');
  await dialog.getByRole('heading', { name: 'Токены по времени · Выход' }).waitFor();
  await dialog.getByLabel('Токены на графике').selectOption('total');
  await dialog.getByLabel('Состав').selectOption('tree');
  await dialog.getByRole('heading', { name: /Ходы · [1-9]\d*/ }).waitFor();
  // The tree adds the child branch to the table and offers it as a filter.
  assert.equal(await dialog.getByLabel('Поток').locator('option[value="branch:thread-kid"]').count(), 1);
  await dialog.getByRole('button', { name: 'Закрыть' }).click();

  await page.goto(origin + '/#s=task-home');
  await page.reload();
  await page.getByRole('tab', { name: 'Задача' }).click();
  await covered();
  await assertText(card, new RegExp(`Собственный[\\s\\S]*27[\\s\\S]*${coverage}[\\s\\S]*С дочерними[\\s\\S]*61[\\s\\S]*${coverage}`));
  await capture('02-task');
  await reportButton.click();
  await dialog.getByRole('heading', { name: /Расход задачи \d+/ }).waitFor();
  await dialog.getByRole('heading', { name: 'По моделям' }).waitFor();
  await dialog.getByRole('heading', { name: 'По дочерним ветвям' }).waitFor();
  // An absent part of the report leaves no text behind.
  assert.doesNotMatch(await dialog.innerText(), /false|undefined/);
  await capture('03-report');

  await dialog.getByLabel('Модель').selectOption(JSON.stringify(['second', 'fake-model']));
  await dialog.getByRole('heading', { name: /Ходы · [1-9]\d*/ }).waitFor();
  for (const cell of await dialog.locator('tbody tr td:nth-child(3)').allInnerTexts()) assert.match(cell, /second/);
  await dialog.getByLabel('Модель').selectOption('');
  // The only child branch of the task is the task of the second agent.
  const branch = await taskSelect.locator('option[value^="branch:"]').first().getAttribute('value');
  assert.ok(branch);
  await taskSelect.selectOption(branch);
  await dialog.getByRole('heading', { name: /Ходы · [1-9]\d*/ }).waitFor();
  // One interval of the chart holds the 34 tokens of the separately metered attempts.
  const bar = dialog.locator('.usage-bar[aria-label*="· 34 токенов"]');
  assert.equal(await bar.count(), 1);
  await assertText(dialog.locator('.usage-content .usage-totals'), new RegExp(`34[\\s\\S]*${coverage}`));
  await bar.click();
  await dialog.getByRole('button', { name: 'Сбросить интервал графика' }).waitFor();
  const row = dialog.locator('tbody tr').filter({ hasText: 'Попытки (2)' });
  assert.equal(await row.count(), 1);
  await assertText(row, /Task child[\s\S]*34[\s\S]*—/);
  await row.getByText('Попытки (2)').click();
  await row.getByText('retry-1 · 11 токенов').waitFor();
  await row.getByText('retry-2 · 23 токенов').waitFor();
  await capture('04-chart-selection');
  await row.getByRole('button', { name: 'Task child' }).click();
  await page.locator('[data-usage-target]').getByText('usage-attempts').waitFor();
  await assertText(page.locator('[data-usage-target]'), /usage-attempts/);
  const targetTurn = await page.locator('[data-usage-target]').getAttribute('data-turn');
  assert.ok(targetTurn);
  await page.locator(`[data-turn="${targetTurn}"]`).filter({ hasText: 'Операция из хода' }).first().waitFor({ state: 'attached' });
  await capture('05-turn');
  // The narrow screen keeps the rail as an overlay above the conversation.
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.evaluate(() => { document.querySelector('.app').dataset.rail = 'open'; });
  await assertRows();
  await capture('06-narrow');
  await page.setViewportSize(wide);
  assert.deepEqual(errors, []);
  console.log('PASS browser: one-line rows of both usage sections, thread and task cards, period and tree filters, chart → attempts → exact history turn');
} finally {
  await browser?.close();
  if (front.exitCode === null) {
    front.kill();
    await once(front, 'exit');
  }
  await rm(root, { recursive: true, force: true });
}
