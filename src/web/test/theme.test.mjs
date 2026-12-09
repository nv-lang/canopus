// Тема (задача 094): токены светлой и тёмной темы читаются из app.css; контраст текста не ниже 4,5:1;
// тёмная тема по системе и по ручному выбору — одни и те же значения.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from "node:vm";
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = fs.readFileSync(path.join(web, 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function block(selector) {
  const i = css.indexOf(`${selector} {`);
  assert.ok(i >= 0, `в app.css нет блока ${selector}`);
  const body = css.slice(i + selector.length + 2, css.indexOf('}', i));
  const out = {};
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const light = block(':root');
const dark = { ...light, ...block(':root:not([data-theme="light"])') };

function luminance(hex) {
  const v = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// текст -> фоны, на которых он встречается
const PAIRS = {
  '--fg': ['--bg', '--side', '--center', '--surface', '--surface-2', '--active', '--hover', '--user-bg', '--code-bg', '--danger-soft', '--warn-soft', '--accent-soft'],
  '--fg-muted': ['--bg', '--side', '--center', '--surface', '--surface-2', '--active', '--hover', '--danger-soft', '--warn-soft', '--accent-soft'],
  '--accent': ['--bg', '--side', '--center', '--surface', '--surface-2'],
  '--accent-fg': ['--accent'],
  '--danger': ['--bg', '--side', '--center', '--surface', '--surface-2', '--active', '--danger-soft'],
  '--ok': ['--bg', '--side', '--center', '--surface', '--code-bg'],
  '--warn': ['--bg', '--side', '--center', '--surface', '--surface-2', '--warn-soft'],
  '--code-fg': ['--code-bg'],
  '--md-heading': ['--center', '--user-bg'],
  '--md-link': ['--center', '--user-bg'],
  '--md-keyword': ['--code-bg'],
  '--md-comment': ['--code-bg'],
  '--user-fg': ['--user-bg'],
  '--tip-fg': ['--tip-bg'],
  // задача 397: знак «?» цвета --bg на заливке бейджа --warn (светлая 6,0:1, тёмная около 9:1)
  '--bg': ['--warn'],
};

// Тёмная тема (задача 365): основной текст — мягкий, не белый. Верхняя граница — контраст на --bg не выше 13:1
// (прежний #e8e8ee давал 15,3:1 — «белые буквы слишком яркие», владелец, 2026-12-01); Material рекомендует
// высокий уровень значимости около 87 % белого, а не #FFFFFF. Нижняя — та же, 4,5:1, из общего теста.
const DARK_FG_MAX_CONTRAST = 13;

test('тёмная тема: основной текст мягкий — не белый и не ниже 4,5:1', () => {
  const onBg = contrast(dark['--fg'], dark['--bg']);
  assert.ok(onBg <= DARK_FG_MAX_CONTRAST, `--fg на --bg слишком яркий: ${onBg.toFixed(2)} > ${DARK_FG_MAX_CONTRAST}`);
  for (const token of ['--fg', '--user-fg', '--tip-fg']) {
    assert.equal(dark[token], dark['--fg'], `${token} тёмной темы расходится с --fg`);
  }
});

// Палитра светлой темы снята со скрина владельца (2026-10-26): приглушённый текст #666666 на выбранном пункте
// #e1e1e1 даёт 4,39:1 (< 4,5) — значения владельца сохранены; для этой пары в светлой теме порог 4,0:1.
const LIGHT_EXCEPTIONS = { '--fg-muted|--active': 4.0 };

for (const [name, theme] of [['светлая', light], ['тёмная', dark]]) {
  test(`контраст текста и фона не ниже 4,5:1: ${name} тема`, () => {
    const bad = [];
    for (const [fg, bgs] of Object.entries(PAIRS)) {
      for (const bg of bgs) {
        assert.match(theme[fg] ?? '', /^#[0-9a-f]{6}$/i, `${fg} не задан шестизначным цветом`);
        assert.match(theme[bg] ?? '', /^#[0-9a-f]{6}$/i, `${bg} не задан шестизначным цветом`);
        const c = contrast(theme[fg], theme[bg]);
        const floor = (name === 'светлая' && LIGHT_EXCEPTIONS[`${fg}|${bg}`]) || 4.5;
        if (c < floor) bad.push(`${fg} на ${bg}: ${c.toFixed(2)}`);
      }
    }
    assert.deepEqual(bad, []);
  });
}

test('первичная отрисовка сохраняет светлую тему и выбирает тёмную без явного выбора', () => {
  const script = fs.readFileSync(path.join(web, 'theme.js'), 'utf8');
  for (const [saved, expected] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark'], [null, 'dark']]) {
    let applied;
    runInNewContext(script, {
      window: { localStorage: { getItem: () => saved } },
      document: { documentElement: { setAttribute: (name, value) => { if (name === 'data-theme') applied = value; } } },
    });
    assert.equal(applied, expected);
  }
  assert.doesNotMatch(css, /prefers-color-scheme/);
});

test('цели нажатия: токен --hit не меньше 40 px', () => {
  assert.match(light['--hit'], /^\d+px$/);
  assert.ok(parseInt(light['--hit'], 10) >= 40);
});

test('онлайн в композере, пикере и настройках использует общий цвет состояния', () => {
  assert.match(css, /\[data-status="online"\] \.daemon-dot,\s*\.daemon-status\[data-status="online"\]\s*\{\s*color:\s*var\(--ok\);\s*\}/);
  assert.match(css, /\.daemon-dot\s*\{[^}]*color:\s*var\(--fg-muted\);\s*background:\s*currentColor;/);
  assert.doesNotMatch(css, /--daemon-online|\.daemon-picker\[data-status="online"\]/);
});

test('в app.css нет цветов вне блоков токенов (всё через var)', () => {
  const outside = css
    .replace(/:root[^{]*\{[^}]*\}/g, '')
    .replace(/@media[^{]*\{\s*(:root[^{]*\{[^}]*\}\s*)\}/g, '');
  const hex = outside.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  const fn = outside.match(/\brgba?\(/g) ?? [];
  assert.deepEqual([...hex, ...fn], []);
});
