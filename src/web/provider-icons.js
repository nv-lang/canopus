import { h, icon } from './dom.js';

const logos = new Map([
  ['codex', 'codex'],
  ['claude', 'claude-code'],
  ['claude-code', 'claude-code'],
  ['opencode', 'opencode'],
  ['kimi', 'kimi-code'],
  ['kimi-code', 'kimi-code'],
]);

export function providerIcon(doc, family, label) {
  const logo = logos.get(family);
  const mark = logo ? h(doc, 'span', { class: 'provider-logo' }) : icon(doc, 'i-terminal');
  if (logo) mark.style.setProperty('--icon-url', `url(./provider-icons/${logo}.svg)`);
  return h(doc, 'span', { class: 'provider-icon', role: 'img', 'aria-label': label, title: label }, mark);
}
