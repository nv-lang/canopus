# Эксплуатация Хаба

## Запуск

Запустите `canopus hub start` из установленного комплекта. По умолчанию откроется экземпляр из `~/.canopus/config.json`. Для отдельного экземпляра укажите файл явно. [Справка CLI](cli.md).

```powershell
canopus hub start --config C:/work/instances/demo/config.json
```

The selected file's parent owns `data/threads` (or the existing `data/sessions`), `state`, `cache`, `tools`, `backups`, and `secrets.json`. The default file is `~/.canopus/config.json`. Runtime paths and web resources are derived.

## Настройки

The complete public app schema is `port`, `store`, `agents`, `voice.language`, `voice.model`. `voice: false` disables voice. Values come from built-in defaults, selected global config, repository `.canopus/config.json`; the project file overrides the global file. Personal `local.json` files require the explicit two-level transition and are never read as settings. Objects merge; arrays replace. The instance folder cannot be discovered as a repository override.

```json
{"port":8099,"store":"files","voice":{"language":"auto","model":"small"}}
```

Agent launch definitions preserve their own arguments and environment. Authentication remains in the agent/provider's native storage. For `store: pg`, put `database_url` in the neighboring `secrets.json`; never in public config or a command line. Infrastructure PostgreSQL administration keeps its separate `postgres` secrets section. Configuration transition does not start Docker or change the chosen backend/database.

`CANOPUS_HOME`, `CANOPUS_SERVER_*`, settings environment variables, positional JSON, `--home`, `--set`, and `--file` are retired and refused. There is no implicit `.env` layer. Named internal defaults in `policy_keys()` preserve the old policies and implementations for possible future public exposure. Internal session/task/watch context and OS/provider environment are separate protocols, not a settings layer.

`canopus config list|get|set` exposes only the five fields; `canopus doctor` diagnoses files and computed paths without printing secrets. See the authoritative [configuration Canon](canon/configuration.md) for exact instance and plugin semantics. The historical directory mover remains explicit (`scripts/migrate-canopus-layout.py`); new schema migration is explicit, reviewed and backed up.

## Распознавание речи (Whisper)

The Windows and Linux release kits include a CPU build of Whisper in `whisper/`. Build the kit on the target OS with `scripts/package-release.sh` (use `--linux` on Linux). The packaging script checks the pinned source archive and includes the upstream licence.

- **Model:** open the hub’s recognition settings from Settings or from the microphone menu and select “Скачать модель”. The default destination is `tools/whisper/models/` in the hub instance. The owner can pick a different existing directory on the hub machine for each model before downloading. The hub remembers it in the instance state and uses it after restart. An occupied filename is preserved. The hub checks the byte count and SHA-256 from the bundled manifest, then publishes the verified file. The page shows progress while you work and announces completion. The previous Windows installer still supports existing CUDA installations. An engine installed in the instance takes precedence over the release engine.
- **Autostart:** the front checks for an orphan, uses any already running recognizer at the configured loopback address, or starts its engine when the selected model exists. It waits up to 30 seconds for the engine to answer. Installing a model or enabling speech can require a hub restart.
- **Process ownership:** the hub manages the Whisper child process it starts. It can use an external recognizer already listening at the configured address. That process is administered separately.
- **Selection:** `voice.language` and `voice.model` in the selected app config; `voice: false` disables the managed recognizer. Tool paths and loopback endpoint are computed. No STT environment override.

- **Check:** `curl http://127.0.0.1:<port>/api/stt/status` gives `"available":true`; `curl -X POST --data-binary @voice.wav -H "Content-Type: audio/wav" "http://127.0.0.1:<port>/api/stt?lang=en"` gives `{"text":"..."}`.
- **By hand (emergency):** `scripts/start-stt.ps1` and `scripts/stop-stt.ps1` start and stop a recognizer on `127.0.0.1:8178` outside the front (the front then uses it as a foreign one).
- Tests: `powershell -File scripts/tests/test-install-stt.ps1` (the installer), `nova test src/server/front/sttproc_test.nv` (the plan, the pid file, the orphan, the status).

## Добавление Kimi Code

Add a second entry to the local server settings file; do not replace the OpenCode entry. For the Windows npm shim:

```json
{"id":"kimi","label":"Kimi Code","program":"kimi.cmd","args":["acp"]}
```

On other platforms use the installed `kimi` executable for `program`. The page reads the configured `id`/`label` from `/agents`; executable paths and arguments remain server-side. The existing ACP client starts the command directly (no `auto`/`yolo` flags). Kimi Code CLI 2.1.1's initialize handshake was confirmed separately; it reported `authMethods: login`. This is not proof of an authorized conversation: login and model prompts are not started automatically, and no token is collected or stored by Canopus.
