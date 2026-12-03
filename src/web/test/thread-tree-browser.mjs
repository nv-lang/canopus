// node src/web/test/thread-tree-browser.mjs <playwright/index.mjs> <chromium>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const web = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { chromium } = await import(pathToFileURL(path.resolve(process.argv[2])).href);
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname.slice(1);
  if (!name) {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html lang="ru"><link rel="stylesheet" href="/app.css"><body><div id="app" class="app"><aside class="side-col"><div id="side" class="side"></div></aside><main id="main"></main><aside id="rail"></aside><footer id="status"></footer><div id="overlay"></div></div></body></html>');
    return;
  }
  const file = path.resolve(web, name);
  if (!file.startsWith(web + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
  res.setHeader('content-type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'application/octet-stream');
  res.end(fs.readFileSync(file));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ executablePath: process.argv[3], headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.stack));
  const mount = async (deep = false, nest = false) => {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async ({ deep, nest }) => {
      const { createView } = await import('/view.js');
      const { initialModel, reduce } = await import('/state.js');
      let model = initialModel();
      for (let i = 0; i < 75; i++) {
        const id = i === 1 || i === 2 ? `root-c${i}` : i === 0 ? 'root' : `s${i}`;
        model = reduce(model, { id: `e${i}`, trace: id, step: 0, time: i + 1, kind: 'session_created',
          input: { name: id, agent: 'codex', parent: i === 1 || i === 2 ? 'root' : '', project_id: i < 3 ? 'p' : i < 74 ? 'q' : '',
            waiting_reason: i === 1 ? 'ждёт ответа владельца' : i === 2 ? 'занята другим ходом' : '' } });
      }
      if (nest) {
        model.sessions.s74.indexTaskNumber = '341';
        model.sessions.s74.indexTaskState = 'done';
        model.sessions.s74.name = 'Длинное название завершённой задачи, которое не помещается в одну строку даже при обычной ширине панели';
      }
      if (deep) {
        for (const session of Object.values(model.sessions)) session.rank = 100 + session.createdAt;
        const add = (id, parent, projectId, rank) => {
          model = reduce(model, { id: `event-${id}`, trace: id, step: 0, time: rank + 100, kind: 'session_created',
            input: { name: id, agent: 'codex', parent, project_id: projectId } });
          model.sessions[id].rank = rank;
        };
        add('parent', '', 'p', 0);
        add('child', 'parent', 'p', 1);
        add('grandchild', 'child', 'p', 2);
        add('great-grandchild', 'grandchild', 'p', 3);
        for (let i = 0; i < 10; i++) add(`leaf-${i}`, 'great-grandchild', 'p', 4 + i);
        add('next-branch', '', 'p', 14);
        for (let i = 0; i < 10; i++) add(`next-leaf-${i}`, 'next-branch', 'p', 15 + i);
        add('another-project', '', 'q', 0);
        for (let i = 0; i < 10; i++) add(`other-leaf-${i}`, 'another-project', 'q', 1 + i);
      }
      const refs = Object.fromEntries(['app', 'side', 'main', 'rail', 'status', 'overlay'].map(k => [k, document.getElementById(k)]));
      const ui = { projects: [{ id: 'p', name: 'Первый', folders: [] }, { id: 'q', name: 'Второй', folders: [] }], pins: {}, theme: 'system' };
      window.calls = [];
      const view = createView(document, refs, { agents: [{ id: 'codex' }], now: () => 100,
        handlers: {
          queued: () => 0, queuedItems: () => [],
          onSelect: id => { window.calls.push(['select', id]); location.hash = `s=${id}`; ui.selected = id; view.render(model, ui, { state: 'connected' }); },
          onNewToggle: (open, id) => window.calls.push(['new', open, id]),
          onReorderThreads: ids => {
            window.calls.push(['reorder', ids]);
            if (nest) {
              for (const [rank, id] of ids.entries()) model.sessions[id].rank = rank;
              view.render(model, ui, { state: 'connected' });
            }
          },
          ...(nest ? { onReparentThread(id, parent) {
            window.calls.push(['parent', id, parent]);
            model = reduce(model, { id: `move-${window.calls.length}`, trace: id, step: 1, time: 100,
              kind: 'session_parent_changed', input: { parent } });
            view.render(model, ui, { state: 'connected' });
          } } : {}),
          onPin: (id, pinned) => window.calls.push(['pin', id, pinned]),
        } });
      view.render(model, ui, { state: 'connected' });
    }, { deep, nest });
  };
  await mount();
  assert.equal(await page.locator('.group[data-project="true"]').count(), 2);
  assert.equal(await page.locator('.session[data-depth="1"]').count(), 2);
  assert.equal(await page.locator('.session-child-count').textContent(), '2');
  const first = page.locator('.group[data-project="true"]').first();
  await first.locator('.session.has-kids').hover();
  await first.locator('.fold-btn').click();
  assert.equal(await first.locator('.session').count(), 1);
  assert.equal(await first.locator('.session-glyph').getAttribute('data-glyph'), 'question');
  await mount();
  assert.equal(await first.locator('.session').count(), 1);
  await first.locator('.session.has-kids').hover();
  await first.locator('.fold-btn').click();
  await first.locator('.session-item').nth(1).click();
  assert.match(page.url(), /#s=root-c2$/);
  await first.locator('.group-toggle').click();
  await mount();
  assert.equal(await first.locator('.group-list').isVisible(), false);
  await page.locator('.search input').fill('root-c1');
  assert.equal(await page.locator('.session').count(), 1);
  assert.equal(await page.locator('.session-item').isVisible(), true);
  await page.locator('.search input').fill('');
  assert.equal(await first.locator('.group-list').isVisible(), false);
  await page.evaluate(() => localStorage.clear());
  await page.setViewportSize({ width: 1280, height: 500 });
  await mount(true);
  await first.locator('.group-show-more').click();

  const row = name => page.locator('.session').filter({
    has: page.getByText(name, { exact: true }),
  });
  const scrollToRow = async (name, inset) => {
    await row(name).evaluate((element, inset) => {
      const scrollport = element.closest('.groups');
      scrollport.scrollTop += element.getBoundingClientRect().top - scrollport.getBoundingClientRect().top - inset;
    }, inset);
  };
  const chain = () => page.locator('.groups').evaluate(scrollport => {
    const { top } = scrollport.getBoundingClientRect();
    let nextTop = top;
    const rows = [...scrollport.querySelectorAll('.sidebar-sticky')].filter(el => el.getBoundingClientRect().height);
    return rows.filter(el => {
      const box = el.getBoundingClientRect();
      if (Math.abs(box.top - nextTop) > 0.6) return false;
      nextTop = box.bottom;
      return true;
    }).map(el => el.querySelector('.session-name-text, .group-toggle > span').textContent);
  });
  const ancestors = ['Первый', 'parent', 'child', 'grandchild', 'great-grandchild'];
  await scrollToRow('leaf-5', 175);
  assert.deepEqual(await chain(), ancestors);
  await row('child').evaluate(el => { el.style.minHeight = '51px'; });
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('.sidebar-sticky.session')];
    const byName = name => rows.find(el => el.querySelector('.session-name-text').textContent === name);
    return Math.abs(byName('grandchild').getBoundingClientRect().top - byName('child').getBoundingClientRect().bottom) < 0.6;
  });
  await scrollToRow('leaf-5', 195);
  assert.deepEqual(await chain(), ancestors);
  assert.equal(await row('great-grandchild').count(), 1);
  assert.equal(await row('great-grandchild').locator('.fold-btn').count(), 1);
  const item = row('grandchild').locator('.session-item');
  const menu = page.locator('.session-menu');
  const itemBox = await item.boundingBox();
  const point = { x: Math.round(itemBox.x + 45), y: Math.round(itemBox.y + 10) };
  await page.mouse.click(point.x, point.y, { button: 'right' });
  assert.equal(await menu.count(), 1);
  const menuBox = await menu.boundingBox();
  assert.equal(menuBox.x, point.x);
  assert.equal(menuBox.y, point.y);
  assert.equal(await menu.locator('.menu-item').first().evaluate(el => getComputedStyle(el).fontSize), '13px');
  const move = menu.locator('[aria-haspopup="menu"]');
  await move.focus();
  await page.keyboard.press('ArrowRight');
  const submenu = menu.locator('.thread-project-submenu');
  const subBox = await submenu.boundingBox();
  assert.equal(subBox.x, menuBox.x + menuBox.width - 4);
  assert.equal(await submenu.locator('[aria-checked="true"]').count(), 1);
  assert.equal(await submenu.locator('[aria-checked="true"] .menu-end .icon').count(), 1);
  assert.equal(await submenu.locator(':focus').getAttribute('role'), 'menuitemradio');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await submenu.count(), 0);
  assert.equal(await move.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await menu.count(), 0);

  await item.evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, clientX: 1275, clientY: 895, button: 2,
  })));
  const edgeBox = await menu.boundingBox();
  assert.ok(edgeBox.x >= 6 && edgeBox.x + edgeBox.width <= 1274);
  assert.ok(edgeBox.y >= 6 && edgeBox.y + edgeBox.height <= 894);
  await move.click();
  const flippedBox = await submenu.boundingBox();
  assert.equal(flippedBox.x + flippedBox.width, edgeBox.x + 4);
  await page.keyboard.press('Escape');
  assert.equal(await submenu.count(), 0);
  await page.keyboard.press('Escape');

  await item.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Закрепить', exact: true }).click();
  await first.locator('.sidebar-primary-action').click();
  await row('child').locator('.session-item').click();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ['pin', 'grandchild', true], ['new', true, 'p'], ['select', 'child'],
  ]);
  assert.deepEqual(await chain(), ancestors);

  await row('great-grandchild').dragTo(row('leaf-5'));
  const calls = await page.evaluate(() => window.calls.filter(([action]) => action === 'reorder'));
  assert.equal(calls.length, 1);
  assert.equal(new Set(calls[0][1]).size, calls[0][1].length);
  await scrollToRow('next-leaf-5', 85);
  assert.deepEqual(await chain(), ['Первый', 'next-branch']);
  await scrollToRow('other-leaf-3', 85);
  assert.deepEqual(await chain(), ['Второй', 'another-project']);

  await page.locator('.groups').evaluate(el => { el.style.maxHeight = '144px'; });
  await scrollToRow('leaf-5', 85);
  await page.waitForFunction(() => document.querySelectorAll('.sidebar-sticky.session').length > 0
    && [...document.querySelectorAll('.sidebar-sticky.session')].every(el => el.style.getPropertyValue('--sidebar-sticky-level') === '1'));
  assert.deepEqual(await chain(), ['Первый', 'parent']);
  await row('leaf-5').locator('.session-item').click();
  assert.match(page.url(), /#s=leaf-5$/);
  await row('parent').hover();
  await row('parent').locator('.fold-btn').click();
  assert.equal(await first.getByText('leaf-5', { exact: true }).count(), 0);
  await page.locator('.search input').fill('leaf-5');
  assert.equal(await first.getByText('leaf-5', { exact: true }).count(), 1);
  await page.locator('.search input').fill('');
  assert.equal(await first.getByText('leaf-5', { exact: true }).count(), 0);
  await page.evaluate(() => localStorage.clear());
  await page.setViewportSize({ width: 1280, height: 900 });
  await mount(false, true);
  await page.locator('.groups').evaluate(el => { el.scrollTop = 0; });
  const layout = await page.evaluate(() => {
    const complete = document.querySelector('.session-glyph[data-glyph="done"]');
    const title = complete.closest('.session-item').querySelector('.session-name');
    const rows = [...document.querySelectorAll('.session')].filter(el => el.getBoundingClientRect().height);
    const parent = document.querySelector('[data-thread-menu-id="root"]').closest('.session');
    const child = document.querySelector('[data-thread-menu-id="root-c1"]').closest('.session');
    return {
      heights: [...new Set(rows.flatMap(el => [el, el.querySelector(".session-item")]).map(el => el.getBoundingClientRect().height))],
      indent: parseFloat(getComputedStyle(child).getPropertyValue('--thread-indent')),
      fullWidth: child.getBoundingClientRect().width === parent.getBoundingClientRect().width
        && child.getBoundingClientRect().left === parent.getBoundingClientRect().left,
      done: complete.getAttribute('aria-label'),
      color: getComputedStyle(complete).color,
      themeColor: (() => {
        const sample = document.createElement('span');
        sample.style.color = 'var(--ok)';
        complete.append(sample);
        const color = getComputedStyle(sample).color;
        sample.remove();
        return color;
      })(),
      scrolls: title.scrollWidth > title.clientWidth,
    };
  });
  assert.deepEqual(layout.heights, [28]);
  assert.equal(layout.indent, 24);
  assert.equal(layout.fullWidth, true);
  assert.equal(layout.done, 'Готово');
  assert.equal(layout.color, layout.themeColor);
  assert.equal(layout.scrolls, true);
  const completedTitle = page.locator('.session-item:has(.session-glyph[data-glyph="done"]) .session-name');
  await completedTitle.hover();
  await page.waitForFunction(() => document.querySelector('.session-item:has(.session-glyph[data-glyph="done"]) .session-name.is-scrolling'));
  await page.locator('.groups').evaluate(el => { el.scrollTop = 0; });
  await row('root-c2').dragTo(row('root-c1'), { targetPosition: { x: 80, y: 26 } });
  assert.equal(await page.evaluate(() => window.calls[0]?.[0]), 'reorder');
  await page.evaluate(() => { window.calls.length = 0; });
  await row('root').dragTo(row('s73'));
  await page.waitForFunction(() => window.calls.some(([kind]) => kind === 'parent'));
  const childOf = child => row(child).evaluate(element =>
    element.closest('.thread-children')?.parentElement.querySelector('.session-name-text').textContent);
  assert.equal(await childOf('root'), 's73');
  assert.equal(await childOf('root-c1'), 'root');
  await row('s73').dragTo(row('root-c1'));
  assert.deepEqual(await page.evaluate(() => window.calls), [['parent', 'root', 's73']]);
  await row('root').locator('.session-item').focus();
  await page.keyboard.press('Shift+F10');
  await menu.getByRole('menuitem', { name: 'Изменить вложенность' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await submenu.getByRole('menuitemradio', { name: 'root-c1', exact: true }).count(), 0);
  assert.equal(await submenu.getByRole('menuitemradio', { name: 'На верхний уровень' }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await first.getByText('root', { exact: true }).count(), 1);
  assert.deepEqual(await page.evaluate(() => window.calls), [['parent', 'root', 's73'], ['parent', 'root', '']]);
  await row('root-c1').locator('.session-item').click();
  await row('root-c2').hover();
  const background = name => row(name).evaluate(element => getComputedStyle(element).backgroundColor);
  const selectedColor = await background('root-c1');
  const hoverColor = await background('root-c2');
  assert.notEqual(selectedColor, hoverColor);
  assert.notEqual(hoverColor, 'rgba(0, 0, 0, 0)');
  await row('root-c1').hover();
  assert.equal(await background('root-c1'), selectedColor);
  await page.locator('.groups').evaluate(el => { el.scrollTop = 0; });
  await row('root-c1').dragTo(row('root'), { targetPosition: { x: 80, y: 3 } });
  assert.equal(await childOf('root-c1'), undefined);
  const positionBefore = (name, other) => page.evaluate(([name, other]) => {
    const titles = [...document.querySelectorAll('.session-name-text')].map(el => el.textContent);
    return titles.indexOf(name) < titles.indexOf(other);
  }, [name, other]);
  assert.equal(await positionBefore('root-c1', 'root'), true);
  await row('root-c1').dragTo(row('root-c2'), { targetPosition: { x: 80, y: 25 } });
  assert.equal(await childOf('root-c1'), 'root');
  assert.equal(await positionBefore('root-c2', 'root-c1'), true);
  assert.deepEqual(errors, []);
  console.log('PASS: Chromium, project sections, persisted folds, search, #s navigation, four sticky ancestors, branch/project handoffs, height budget, unique actions and DnD; no page errors');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
