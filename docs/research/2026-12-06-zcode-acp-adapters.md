# Разбор сторонних ZCode-адаптеров со steer

Дата: 2026-12-06. Задача: 380. Поручение интегратора по слову владельца 2026-12-06: разобрать два сторонних
ACP-адаптера для ZCode — [Liang-HZ/zcode-acp](https://github.com/Liang-HZ/zcode-acp) и
[jpalmae/zcode-acp](https://github.com/jpalmae/zcode-acp) — как они реализуют steer поверх ACP, совместимы ли с нашей
связкой GLM и подтверждают ли вывод спайка [2026-11-27-steer-acp-spike.md](2026-11-27-steer-acp-spike.md)
(«переносимый steer один — cancel+resume»).

Метод: чтение README, документации, кода и истории коммитов репозиториев (репозитории — только чтение, п. 16
AGENTS.md). Живых проб не проводилось; где вывод опирается на заявления авторов, это помечено.

## 1. Liang-HZ/zcode-acp — steer есть, настоящий mid-turn

Python-адаптер (один файл, PyPI `zcode-acp`, Apache-2.0), гонит локально установленный и залогиненный движок
ZCode (`zcode.cjs app-server`), нативный ACP у ZCode отсутствует — подтверждает сводку владельца.

**Как реализован steer** ([docs/steering.md](https://github.com/Liang-HZ/zcode-acp/blob/main/docs/steering.md)):

- Расширение ACP `_session/steering` (не стандарт): адаптер объявляет его в `_meta` ответа `initialize`
  (`{supported: true, method: "_session/steering", tier: "extension", boundary: "step", idle: "promptRequired",
  settlesOwnerTurn: false, outcomes: [...]}`).
- Под капотом — приватный V4-канал движка: `v4/command` с `type: "sendText"`,
  `payload.requestedDelivery: "guide"` (варианты `startNow|queue|guide`). Legacy `session/send` вставку в ход
  не умеет вовсе (поле delivery отсутствует в схеме, mid-turn send молча становится обычной очередью — замерено).
- Семантика — **не прерывание и не cancel+resume, а вставка в идущий ход**: инъекция подхватывается на
  ближайшей границе model-запроса (`boundary: step`; замер: в трёхшаговом ходу `turn.steerQueued` +20,9 с →
  `turn.steerDrained` +24,9 с), ход-владелец не прерывается и завершается своим `end_turn` — ровно один
  `stopReason` на ход.
- Честные квитанции вместо «принято = доставлено»: `injected` (подтверждено `turn.steerDrained`),
  `queued` (движок откатил на очередь, с `fallbackReasonCode`: `guide.turnInterrupted`,
  `guide.noToolBoundary`, `guide.attachmentsUnsupported`), `promptRequired` (нет активного хода),
  `startedNewTurn`, `failed`. Вердикт читается из потока событий и V4-фреймов, а не из ответа на команду
  (ответ всегда говорит `delivery: "queue"` — ловушка, замерено).
- Второй `session/prompt` в активном ходу адаптер **сам направляет в ту же guide-полосу**: содержимое
  вливается в текущий ход, ответ приходит с `stopReason` хода и квитанцией в `_meta.steering`.
- Найденный ими подводный камень персистентности: строка сессии в sqlite появляется только при первом
  `session/send` (~220–310 мс), `v4/command` до этого падает с FOREIGN KEY — адаптер ждёт первый
  `session/event` сессии и ретраит с backoff.

**Активность**: создан 2026-09-17, последний пуш 2026-11-23 (паритет с ZCode 3.18.2: Keychain-шифр enc:v2,
ProjectAccessToken), 0 звёзд, 0 открытых issues, релизы на PyPI (0.9.1), CI, тесты с реальным движком.
Проект живой, но молодой и одноавторский.

**Ограничения**: только macOS (движок — десктопное приложение ZCode, авторизация через него, в т.ч. чтение
Keychain); одна активная сессия на процесс адаптера; steer — только текст.

## 2. jpalmae/zcode-acp — steer нет

Rust-адаптер (Apache-2.0) для хоста Buzz (Block), зеркалит `zed-industries/codex-acp`. Тот же подход:
spawn `zcode.cjs app-server` на ACP-сессию, NDJSON-протокол, реверс-инжиниринг, проверен на ZCode 3.5.3.

**Steer отсутствует.** В таблице возможностей README из вмешательств в ход — только `session/cancel`
(→ `session/stop` движка). Проверено по коду (`src/agent.rs`: `session/cancel`, никаких `steer`/`guide`/
`v4/command`) и дереву файлов. Заявление «в двух сторонних адаптерах steer работает» для jpalmae **не
подтверждается** — вероятно, имелся в виду другой адаптер (см. п. 3) или устаревшая сводка.

**Активность**: создан 2026-07-27, последний содержательный коммит 2026-08-10 (OAuth→API-key обмен, E2E на
реальном движке), дальше только Dependabot (2026-11-13); 1 звезда, 3 открытых issue. Полупассивный.

Полезные находки независимо от steer: `app-server` читает провайдеров из `~/.zcode/cli/config.json`
(отдельный от десктопного конфиг, требуется `model.main`); Linux/Windows помечены «likely works».

## 3. Наш текущий мост (william0wang/zcode-acp) — steer уже есть

Наша связка GLM — npm-пакет `zcode-acp-server` (`scripts/zcode-acp/package.json`, пин **0.97.0**), репозиторий
[william0wang/zcode-acp](https://github.com/william0wang/zcode-acp). Это третий адаптер той же семьи, и в нём
`_session/steering` **уже реализован**:

- CHANGELOG 0.81.0 (2026-11-02): «restore mid-turn steering via the cross-adapter `_session/steering`
  extension over `v4/command` sendText» (issue #352). Наш пин 0.97.0 это включает.
- Семантика та же, что у Liang-HZ (расширение заявлено как cross-adapter): `InitializeResponse._meta.steering`
  (`supported: true`, `timings: ["now", ...]`), вызов `_session/steering` с текстовыми блоками,
  `_meta.steering.priority: "now"` — вставка в живой ход, `idleBehavior: "promptRequired"` — единственный
  допустимый (ход из steer не auto-стартует). События движка `turn.steerQueued` / `turn.steerDrained`
  документированы в [docs/PROTOCOL.md](https://github.com/william0wang/zcode-acp/blob/main/docs/PROTOCOL.md);
  влитый steer зеркалится клиентам как `user_message_chunk` (кроме steer'ов самого клиента — они рисуют
  текст локально).
- Legacy-расширения `session/steer`, `session/rewind` удалены: app-server ZCode ≥ 0.16 убрал их из движка,
  steer переехал в V4 conversation API. То есть steer поверх старых методов мёртв апстримом — жив только
  V4-путь.
- Проект активный: релизы почти ежедневно (0.106.0 от 2026-12-05), матрица совместимости по версиям движка.

Наш спайк (2026-11-27/30) гонял мост 0.84.2 — расширение `_session/steering` там уже было, но пробник его не
вызывал: проба A слала второй `session/prompt`, и мост сам сделал cancel+resume. То есть наблюдение спайка
верно, но это поведение *фолбэка*, а не потолок возможностей моста.

## 4. Совместимость с нашей связкой

Вопрос ставился как «можно ли подставить такой адаптер и снять ограничение "steer только через очередь" для
GLM-нитей». Ответ: **подставлять нечего и незачем — steer уже есть в нашем мосте**, нужно научить его вызывать
наш ACP-клиент.

- **Liang-HZ** для нас не подходит как замена: macOS-only (у владельца Windows, стенды Linux), модель
  авторизации — подписка через десктопное приложение (Keychain), а не наш account-пул; одна активная сессия на
  процесс. Ценность репозитория для нас — документация протокола steer: квитанции, guide-полоса, FK-тайминг,
  коды отката. Всё это переносимо на наш мост, говорящий тот же V4-протокол.
- **jpalmae** — не подходит и по назначению (хост Buzz), и по функции (steer отсутствует). Ценность —
  подтверждение, что `app-server` живёт и вне macOS, и схема `cli/config.json` для API-key авторизации.
- **william0wang (наш)** — единственный из трёх, кто совместим со связкой как есть: тот же процесс, тот же
  `ZCODE_BIN`, тот же пул. Ограничение «steer только через очередь» для GLM-нитей снимается вызовом
  `_session/steering` из нашего клиента (`src/acp/client.nv`), с детектом возможности по `_meta.steering`
  в `initialize` и фолбэком на cancel+resume/очередь, если расширения нет.

## 5. Сверка со спайком 2026-11-27

Вывод спайка «переносимый steer в ACP один — cancel+resume» — **подтверждается, с уточнением**:

- Переносимым (стандарт ACP) steer по-прежнему не существует: `_session/steering` — нестандартное расширение
  поверх приватного V4-протокола движка ZCode; Kimi и Codex его не реализуют, спека ACP его не описывает.
  Для переносимого уровня cancel+resume остаётся единственным вмешательством.
- Уточнение по ZCode: «мост сам делает cancel+resume при втором prompt» (проба A) — фолбэк-поведение.
  Движок ZCode ≥ 0.16 умеет настоящий mid-turn steer (вставка на границе model-запроса без прерывания хода),
  и наш мост экспонирует его расширением с 0.81.0. Для GLM-нитей потолок выше, чем зафиксировал спайк.
- Ограничение «steer только через очередь до конца хода» снимается для ZCode/GLM целиком; для Kimi/Codex
  остаются cancel+resume (Kimi) и очередь (Codex — cancel+resume тоже работает, но без переносимости steer).

## 6. Следствия для Канопуса (предложение, решение — с владельцем)

1. Не менять адаптер; обновление пина `zcode-acp-server` (0.97.0 → свежий) рассмотреть отдельно — по
   чейнджлогу там исправления в т.ч. steer-эха.
2. Задача на клиент: вызов `_session/steering` в `src/acp/client.nv` — детект по `initialize._meta.steering`,
   приоритет `"now"`, обработка квитанций (`injected`/`queued`/`promptRequired`/`failed`), фолбэк на
   cancel+resume при отсутствии расширения. Машина `dialog.alula` уже имеет нужную ветку «сообщение в активном
   ходу» — сейчас она игнорируется (`machines/product/dialog.alula.md:69-91`).
3. Перед внедрением — живая проба по методике спайка (пробник в `C:/work/steer-probe`): `_session/steering`
   в активном ходу на нашем пине 0.97.0, проверка квитанций и `turn.steerDrained`; заодно проверить FK-тайминг
   сразу после `session/new` (ловушка из п. 1).
4. Риски: протокол V4 приватный и меняется между релизами движка (у обоих адаптеров — матрицы совместимости и
   истории поломок); квитанцию `injected` нельзя считать гарантией — финальный вердикт только по
   `turn.steerDrained`; steer — только текст (вложения движок откатывает на очередь).

## Источники

- [Liang-HZ/zcode-acp](https://github.com/Liang-HZ/zcode-acp) — README,
  [docs/steering.md](https://github.com/Liang-HZ/zcode-acp/blob/main/docs/steering.md), API GitHub
  (коммиты, метаданные репозитория).
- [jpalmae/zcode-acp](https://github.com/jpalmae/zcode-acp) — README, `src/agent.rs` (grep по
  steer/guide/v4 — пусто), история коммитов, API GitHub.
- [william0wang/zcode-acp](https://github.com/william0wang/zcode-acp) — README (таблица совместимости),
  CHANGELOG (0.81.0, удаление `session/steer`), [docs/PROTOCOL.md](https://github.com/william0wang/zcode-acp/blob/main/docs/PROTOCOL.md)
  (раздел `_session/steering`), npm `zcode-acp-server`.
- Наш спайк: [2026-11-27-steer-acp-spike.md](2026-11-27-steer-acp-spike.md); наш пин:
  `scripts/zcode-acp/package.json` (0.97.0), запуск — `scripts/zai-acp.mjs`.
