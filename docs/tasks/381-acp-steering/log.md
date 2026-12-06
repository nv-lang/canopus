# Журнал задачи 381

Слово владельца 2026-12-06 (через интегратора @thread:thr_yq64v74h4q): «ДА» на задачу 381 — поддержка
`_session/steering` в нашем ACP-клиенте. Постановка — поручение интегратора в чате исполнителя 2026-12-06;
объём по рекомендации отчёта [2026-12-06-zcode-acp-adapters.md](../../research/2026-12-06-zcode-acp-adapters.md):
живая проба на пине 0.97.0, детект по `_meta.steering`, steer через расширение с фолбэком на cancel+resume,
честные квитанции, тесты затронутой части.

Маршрут обычный. Дерево отдельное, ветка `task/381-steering` от `origin/main` (355f4c9). Живую систему не
трогаем; проба — на движке этого хоста (`/opt/ZCode/resources/glm/zcode.cjs`), мост из
`scripts/zcode-acp/node_modules` (пин 0.97.0).

2026-12-06 12:33 документ: Папка задачи оформлена по малой форме.
2026-12-06 12:49 находка: Живая проба на пине 0.97.0 (пробник /tmp/canopus-381-probe/probe.mjs, логи рядом):
мост объявляет `_meta.steering {supported:true, timings:["now","next"]}` в `initialize`; `_session/steering` без
активного хода отвечает квитанцией `{"outcome":"promptRequired","reason":"noRunningTurn"}` — как в разборе 380.
2026-12-06 12:49 находка: Mid-turn инъекция живьём не снята: обе модели пула (GLM-5.3 и GLM-5.3-Flash) падают
с кодом 1310 (недельная/месячная квота исчерпана), ход не живёт дольше секунды. Повтор пробы — после сброса квоты.
2026-12-06 12:49 документ: `src/acp/client.nv`: детект `_meta.steering.supported`, `try_steer` (steer через
`_session/steering` с `priority:"now"`, `idleBehavior:"promptRequired"`), квитанции событием `steer_receipt`,
фолбэки: нет расширения — cancel+resume, `promptRequired` — обычный prompt, `failed` — cancel+resume.
2026-12-06 12:49 документ: Фейковый агент (`src/acp/testdata/fake_agent.mjs`): флаг `--steer` (объявление
расширения), слово `steer-wait`, квитанции injected/queued/failed (`--steer-queue`, `--steer-fail`).
2026-12-06 12:49 пуск: Тесты: 7 новых в `src/acp_live/client_test.nv`; доказательство красного (сломанный ассерт
пойман); весь набор `src/acp` + `src/acp_live` — 10 юнитов зелёные (nova 0.1.11). Побочно: `nova check src`
красный в нетронутом `src/storage/files_engine_test.nv:198` (`Vec.join`, несовместимость с 0.1.11 на этом хосте).
