// Серия правок по скринам (задача 192): новый проект одной папкой, «+» открывает пустой чат, переименование названия на месте.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initialModel, reduce, addDraft, dropDrafts, patchDraft, nameFromText, threadList } from '../state.js';
import { uniqueProjectName } from '../projects.js';
import { t } from '../strings.js';

const read = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const viewSrc = read('view.js');
const appSrc = read('app.js');
const cssSrc = read('app.css');

test('название нового проекта по имени папки: свободное — как есть, занятое — «имя (2)», «имя (3)», регистр не важен', () => {
  assert.equal(uniqueProjectName('canopus', []), 'canopus');
  assert.equal(uniqueProjectName('canopus', ['Другой']), 'canopus');
  assert.equal(uniqueProjectName('canopus', ['canopus']), 'canopus (2)');
  assert.equal(uniqueProjectName('canopus', ['Canopus', 'canopus (2)']), 'canopus (3)');
  assert.equal(uniqueProjectName('', []), 'Проект');
});

test('черновик новой сессии: есть в модели, помечен draft, не пишется на сервер; сбрасывается; поля меняются', () => {
  let m = initialModel();
  m = addDraft(m, { id: 'd1', agent: 'codex', projectId: 'p1', project: 'crew', folder: 'C:/work/canopus', branch: 'main', now: 5 });
  const s = m.sessions.d1;
  assert.equal(s.draft, true);
  assert.deepEqual([s.agent, s.projectId, s.folder, s.state, s.messages.length], ['codex', 'p1', 'C:/work/canopus', 'idle', 0]);
  m = patchDraft(m, 'd1', { agent: 'kimi' });
  assert.equal(m.sessions.d1.agent, 'kimi');
  // черновик одной сессии заменяет прежний
  m = addDraft(dropDrafts(m), { id: 'd2', agent: 'codex', now: 6 });
  assert.deepEqual(Object.keys(m.sessions), ['d2']);
  m = dropDrafts(m);
  assert.deepEqual(Object.keys(m.sessions), []);
  // настоящая сессия после создания приходит событием и черновиком не является
  const real = reduce(m, { id: 'srv-1', trace: 'd2', step: 0, kind: 'session_created', input: { name: 'Привет', agent: 'codex' }, time: 7 });
  assert.equal(real.sessions.d2.draft, undefined);
  assert.deepEqual(threadList(real).map((x) => x.id), ['d2']);
});

test('поздний ответ выбора папки не применяет её после смены чата', async () => {
  const view = viewSrc;
  assert.match(view, /const trace = currentTrace;[\s\S]*const ticket = \+\+browseTicket;[\s\S]*await projectsUi\.createProject\([\s\S]*!created \|\| ticket !== browseTicket \|\| currentTrace !== trace \|\| current\.session\?\.draft !== true/);
  assert.match(appSrc, /if \(!draft \|\| !draft\.draft \|\| ui\.selected !== trace\) return;[\s\S]*loadProjects\(\)\.then\(\(\) => \{[\s\S]*ui\.selected !== trace \|\| model\.sessions\[trace\] !== draft \|\| !draft\.draft[\s\S]*daemonId: created\.daemonId, worktree: false/);
  assert.match(view, /if \(!session\) \{ browseTicket \+= 1; currentTrace = null; closeMenu\(\); return; \}/);
  assert.match(view, /draftFolder\.addEventListener\('change', \(\) => \{\s*invalidateBrowse\(\);/);
  assert.match(view, /const pick = \(id\) => \{ invalidateBrowse\(\); closeMenu\(\); input\.focus\(\{ preventScroll: true \}\); handlers\.onDraftProject\(currentTrace, id\); \};/);
});

test('361: черновик с проектом или машиной ждёт проекты и инвентарь машин, если страница их ещё не получила', () => {
  assert.match(appSrc, /ui\.daemonsLoaded = true;/);
  assert.match(appSrc, /sendOwnerMessage\(trace, text, images, urgent, asText, registryWaited = false\)/);
  assert.match(appSrc, /if \(!registryWaited && \(draft\.projectId \|\| draft\.daemonId\) && \(!ui\.projects \|\| !ui\.daemonsLoaded\)\) \{\s*return Promise\.all\(\[ui\.projects \? null : loadProjects\(\), ui\.daemonsLoaded \? null : refreshDaemons\(\)\.catch\(\(\) => null\)\]\)\s*\.then\(\(\) => handlers\.sendOwnerMessage\(trace, text, images, urgent, asText, true\)\);/);
});

test('361: отправка сразу после сохранения checkout ждёт окончания подключения и не теряется', () => {
  assert.match(appSrc, /if \(checkoutInProgress\) \{\s*return checkoutInProgress\.then\(\(\) => handlers\.sendOwnerMessage\(trace, text, images, urgent, asText, registryWaited\)\);/);
});

test('выбор/снятие проекта сохраняет черновик текста и вложения', () => {
  assert.match(viewSrc, /if \(currentTrace\) \{\s*drafts\.set\(currentTrace, input\.value\);\s*attachDrafts\.set\(currentTrace, attach\.take\(\)\);/);
  assert.match(viewSrc, /input\.value = drafts\.get\(session\.id\) \?\? '';\s*attach\.restore\(attachDrafts\.get\(session\.id\)\);/);
  assert.match(viewSrc, /const pick = \(id\) => \{ invalidateBrowse\(\); closeMenu\(\); input\.focus\(\{ preventScroll: true \}\); handlers\.onDraftProject\(currentTrace, id\); \};/);
});

test('новый чат без проекта не наследует worktree, папку или ветку; закрепления переживают перезапуск', () => {
  assert.match(appSrc, /worktree: Boolean\(project\) && \(Boolean\(parent\) \|\| readWorktreePref\(\)\)/);
  assert.match(appSrc, /projectId: project \? project\.id : '', project: project \? project\.name : '', folder: folder \? folder\.path : '', branch: folder && folder\.branch \? folder\.branch : '', worktree: Boolean\(project\)/);
  assert.match(appSrc, /const PINS_KEY = 'canopus-console-session-pins'/);
  assert.match(appSrc, /pins: readPins\(\)/);
  assert.match(appSrc, /onPin\(trace, pinned\) \{ ui\.pins = \{ \.\.\.ui\.pins, \[trace\]: pinned \}; savePins\(ui\.pins\);/);
  assert.match(viewSrc, /worktreeButton\.hidden = currentRoute === 'planning' \|\| !session\.projectId/);
  assert.match(viewSrc, /resultRepoButton\.hidden = Boolean\(session\.draft\) \|\| currentRoute === 'planning' \|\| !session\.projectId/);
});

test('список групп имеет show-more, ограничивает первоначальный список и сохраняет реальную группировку', () => {
  assert.match(viewSrc, /const SIDEBAR_PAGE_SIZE = 12/);
  assert.match(viewSrc, /rows\.slice\(0, SIDEBAR_PAGE_SIZE\)/);
  assert.match(viewSrc, /t\('sessions\.show_more'/);
  assert.match(viewSrc, /groupThreads\(filtered, \{ pinned: pins, projects: projectsList/);
  assert.equal(t('sessions.show_more', { n: 3 }), 'Показать больше (3)');
});

test('название по умолчанию из первых слов первого сообщения; пусто — пусто', () => {
  assert.equal(nameFromText('  Сделай   список задач для релиза и проверь тесты на старой версии '), 'Сделай список задач для релиза и');
  assert.equal(nameFromText(''), '');
  assert.ok(nameFromText('x'.repeat(100)).length <= 60);
  assert.equal(t('sessions.new_name_placeholder'), 'Без названия');
});

test('переименование: событие session_renamed меняет имя, пустое и чужое не трогают', () => {
  let m = reduce(initialModel(), { id: 'a', trace: 's', step: 0, kind: 'session_created', input: { name: 'Старое', agent: 'x' }, time: 1 });
  m = reduce(m, { id: 'b', trace: 's', step: 1, kind: 'session_renamed', input: { name: '  Новое  ' }, time: 2 });
  assert.equal(m.sessions.s.name, 'Новое');
  m = reduce(m, { id: 'c', trace: 's', step: 2, kind: 'session_renamed', input: { name: '   ' }, time: 3 });
  assert.equal(m.sessions.s.name, 'Новое');
});

test('кнопки «Новая сессия» и её формы нет; «+» открывает черновик, сессия создаётся с первой отправкой', () => {
  assert.ok(!/newButton|newForm|new-form|new-btn/.test(viewSrc), 'в списке нет формы новой сессии');
  assert.ok(!/onCreate\b/.test(appSrc), 'прежнего onCreate нет');
  assert.match(appSrc, /onNewToggle\(open, projectId = '', parent = null, continuation = null\)[\s\S]*addDraft\(dropDrafts\(model\)/);
  assert.match(appSrc, /if \(draft && draft\.draft\) \{[\s\S]*send\('session_created', trace, 0, input\)/);
  assert.match(viewSrc, /\.filter\(\(x\) => !x\.draft\)/, 'черновик не показывается в списке слева');
});

test('новый проект — выбор одной папки без формы; название по папке', () => {
  assert.match(viewSrc, /projectsHeadNew\.addEventListener\('click', \(\) => projectsUi\.createByFolder\(/);
  const ui = read('projects-ui.js');
  assert.match(ui, /async function createByFolder\(names\) \{\s*const path = await pickFolder\(''\);/);
  assert.match(ui, /uniqueProjectName\(folderName\(path\) \|\| path, names\)/);
});

test('заголовок: переименование на месте — поле поверх текста тех же размеров, подсказка «Переименовать», Enter/Esc/потеря фокуса', () => {
  assert.match(viewSrc, /title: t\('chat\.rename'\), tabindex: '0', role: 'button'/);
  assert.match(viewSrc, /if \(e\.key === 'Enter'\) \{ e\.preventDefault\(\); finishRename\(true\); \} else if \(e\.key === 'Escape'\)/);
  assert.match(viewSrc, /titleInput\.addEventListener\('blur', \(\) => finishRename\(true\)\)/);
  assert.match(viewSrc, /name !== '' && name !== session\.name/);
  assert.match(cssSrc, /\.title-input \{ position: absolute; inset: 0; width: 100%; height: 100%;/);
  assert.match(cssSrc, /\.title\.is-editing \.title-text \{ visibility: hidden; \}/);
  assert.ok(!/\.title-input[^}]*--accent/.test(cssSrc), 'у поля названия нет синей рамки');
  assert.equal(t('chat.rename'), 'Переименовать');
});

test('поиск по сессиям: как поле ввода сообщения, без синей рамки и без второй рамки внутри; окно настроек проекта шире', () => {
  assert.match(cssSrc, /\.search \{ border-radius: 14px; box-shadow: var\(--shadow-card\); \}/);
  const focus = cssSrc.match(/\.search:focus-within \{([^}]*)\}/)[1];
  assert.ok(!/accent/.test(focus) && /outline: none/.test(focus));
  assert.match(cssSrc, /\.search-input \{[^}]*border: 0;[^}]*box-shadow: none;/);
  assert.match(cssSrc, /\.dialog\.modal \{ width: min\(640px, 100%\);/);
});

test('проект обозначен иконкой, подсветка применяется к строкам сессий', () => {
  assert.match(viewSrc, /icon\(doc, 'i-folder', 'group-icon'\)/);
  assert.match(cssSrc, /\.group\[data-project="true"\] h3 \{[^}]*font-size: inherit; font-weight: 500/);
  assert.doesNotMatch(cssSrc, /\.group\[data-project="true"\][^{}]*\[data-active[^{}]*\.group-head[^{}]*\{[^}]*background:/);
  assert.match(cssSrc, /\.group\[data-project="true"\] \.group-head:hover[^{}]*\{[^}]*background: var\(--hover\)/);
  assert.match(cssSrc, /\.session\.is-active \{ background: var\(--hover\); \}/);
  assert.doesNotMatch(cssSrc, /inset 2px 0 var\(--accent\)/);
});

test('Worktree новой сессии: по умолчанию выключен, выбор помнится в localStorage пульта, подпись «прямо в папке проекта»', () => {
  const m = addDraft(initialModel(), { id: 'd9', agent: 'codex', now: 1 });
  assert.equal(m.sessions.d9.worktree, false);
  assert.equal(addDraft(initialModel(), { id: 'd8', agent: 'codex', worktree: true, now: 1 }).sessions.d8.worktree, true);
  const app = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  assert.match(app, /worktree: Boolean\(project\) && \(Boolean\(parent\) \|\| readWorktreePref\(\)\)/);
  assert.match(app, /onDraftWorktree\(trace, on\) \{ saveWorktreePref\(on === true\)/);
  assert.match(app, /try \{ return globalThis\.localStorage\.getItem\(WORKTREE_KEY\) === '1'; \} catch/);
  assert.equal(t('where.draft_off'), 'работа пойдёт прямо в папке проекта');
  const view = fs.readFileSync(new URL('../view.js', import.meta.url), 'utf8');
  assert.match(view, /whereNote\.textContent = whereNote\.hidden \? '' : whereText\(session\)/);
  assert.match(view, /workspaceText = noProject \? t\('where\.projectless_workspace'\)/);
  assert.equal(t('where.draft_no_project'), 'Переписка и черновик остаются в данных потока; проект не выбран');
});

test('набор сессии (задача 192.12): событие session_preset запоминает набор, пустое значение — набор из настроек; у черновика набора нет', () => {
  let m = reduce(initialModel(), { id: 'a', trace: 's', step: 0, kind: 'session_created', input: { name: 'N', agent: 'opencode' }, time: 1 });
  assert.equal(m.sessions.s.preset, undefined);
  m = reduce(m, { id: 'b', trace: 's', step: 1, kind: 'session_preset', input: { preset: 'mix' }, time: 2 });
  assert.equal(m.sessions.s.preset, 'mix');
  m = reduce(m, { id: 'c', trace: 's', step: 2, kind: 'session_preset', input: { preset: '' }, time: 3 });
  assert.equal(m.sessions.s.preset, '');
  const d = addDraft(initialModel(), { id: 'x', agent: 'opencode', now: 5 });
  assert.equal(d.sessions.x.preset, '');
  assert.equal(patchDraft(d, 'x', { preset: 'mix' }).sessions.x.preset, 'mix');
});
