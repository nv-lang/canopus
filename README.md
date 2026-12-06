# Canopus

[![CI](https://github.com/nv-lang/canopus/actions/workflows/guards.yml/badge.svg)](https://github.com/nv-lang/canopus/actions/workflows/guards.yml)

**Hand it to Canopus. Canopus sees it through.**

Canopus keeps the task moving when agents change and brings you in only when it needs your decision to finish.

Canopus coordinates coding agents, project tasks, owner decisions, reviews and delivery.
It provides a local application with a browser interface and an OpenCode plugin.
Agents can work in separate Git worktrees, exchange messages and queue heavy commands;
creating and cancelling tasks requires the owner's confirmation.

Canopus belongs to the [Nova ecosystem](https://github.com/nv-lang), is built with
[Nova](https://github.com/nv-lang/nova) and [Alula](https://github.com/nv-lang/nova-alula),
and can coordinate development projects written in other languages.

## Components

| Location | Purpose |
| --- | --- |
| [`src/`](src/) | Application, ACP integration, session server, configuration, file storage and PostgreSQL support |
| [`src/web/`](src/web/) | Browser interface: projects, sessions, messages, task cards and owner questions |
| [`opencode-plugin/`](opencode-plugin/README.md) | OpenCode integration: agent roles, task lifecycle, messages, reviews, diagnostics and machine queue |
| [`machines/`](machines/README.md) | Product state machines executed by Alula |
| [`scripts/`](scripts/) | Packaging, setup, Git hooks, guards and their self-tests |
| [`.github/workflows/`](.github/workflows/) | Repository CI: guards, guard self-tests and browser-interface tests |
| [`docs/`](docs/README.md) | Documentation, development rules, decisions and task records |

## Get the source

```sh
git clone https://github.com/nv-lang/canopus.git
cd canopus
```

See the [plugin guide](opencode-plugin/README.md) for OpenCode setup and operation.
The application uses Nova; its dependencies are declared in [`nova.toml`](nova.toml).
The [release packaging script](scripts/package-release.sh) assembles and checks an application kit.

### Windows x64 release with Oracle 0.1.13

The product builds with [Nova Oracle 0.1.13](https://github.com/nv-lang/nova/releases/tag/oracle-v0.1.13)
(`nova-oracle-0.1.13-windows-x86_64.zip`; check the archive against the release `SHA256SUMS`). The kits of
this release ship a pinned Boehm collector built with `LARGE_CONFIG` (the heap table holds 81,920 sections),
so no local collector rebuild is needed. Keep the toolchain version and the executable hash with the release
verification.

After unpacking the kit, load its environment and build with per-module compilation
(`NOVA_MULTI_TU=1`, plan 297 of Nova, task 382 here):

```powershell
. 'C:/work/nova-oracle-0.1.13-windows-x86_64/setup-env.ps1'
New-Item -ItemType Directory -Force target | Out-Null
$env:NOVA_MULTI_TU = '1'
nova build --mode release src/canopus.nv -o target/canopus.exe --timeout 900
```

The release packaging script sets `NOVA_MULTI_TU=1` itself when it builds with `--build`.

### Incremental builds on Linux

Load the Oracle 0.1.13 Linux kit's `setup-env.sh` before building. For local checks, use the same
dev build as the test contour. It skips the field-cache optimization pass.

```sh
NOVA_MULTI_TU=1 nova build --mode dev --no-field-cache src/canopus.nv -o target/canopus
```

Set `NOVA_DAEMON=1` on repeated builds to start the workspace's Nova build daemon
and reuse dependency resolution while the manifest and lockfile stay the same.

For iterative builds with release optimizations, use Clang and LLD on `PATH` and enable LLD's
ThinLTO cache for this worktree.

```sh
NOVA_MULTI_TU=1 nova build --mode release --toolchain clang \
  --clang "$PWD/scripts/clang-thinlto-cache.sh" src/canopus.nv -o target/canopus --timeout 900
```

The first release build fills the cache under `target/.nova-cache/thinlto`. Rebuilding unchanged
inputs then reuses native objects at link time. [Measurements on Oracle 0.1.13](docs/tasks/383-incremental-build-speed/log.md)

## Configuration and data

With the application executable on `PATH`, run `canopus hub start`.
Use `canopus hub start --config <path>/config.json` to select another instance.
See the [CLI reference](docs/cli.md) for thread commands, scripts, and tool access.
The selected configuration file's parent directory defines that instance's data root.

| Component | Global configuration | Project configuration |
| --- | --- | --- |
| Application | `~/.canopus/config.json` | `<project>/.canopus/config.json` |
| Plugin | `~/.canopus/plugin/config.json` | `<project>/.canopus/plugin/config.json` |

Precedence is **built-in defaults → global configuration → project configuration**.
Project values override global values; there is no `local.json` layer.
Secrets are stored separately from ordinary configuration.

The application and plugin share project task storage at `<project>/<tasks_dir>/`
(default: `docs/tasks/`), or `~/.canopus/tasks/` without a project.
Private runtime state stays outside the versioned task documents.
OpenCode's own configuration, data and authentication remain separate.

The [configuration contract](docs/canon/configuration.md) defines the accepted fields,
instance layout, project overrides and migration rules.

## Working with tasks

Create tasks through owner-confirmed proposals. Use pause and resume for temporary stops;
resume retains the task number and history. Cancellation records its initiator, reason and
replacement and closes outstanding questions. See the [task lifecycle rules](docs/canon/task-lifecycle.md).

Delivery uses a checked candidate and a fast-forward merge. Follow the
[plugin's review and merge instructions](opencode-plugin/README.md#review-and-merge).
Heavy builds and test runs use the machine queue.

## Development and checks

Read [AGENTS.md](AGENTS.md) and the [Canon](docs/canon/README.md) before changing this repository.
The development process follows [unitcraft/ai-dev-methodology](https://github.com/unitcraft/ai-dev-methodology).
The plugin's test commands are documented in its [README](opencode-plugin/README.md).

Repository guards:

```sh
sh scripts/guards/run-all.sh
python scripts/guards/guard-secrets.py --tree
python scripts/guards/check-wiring.py
```

A private-name list is required locally and through the `CANOPUS_PRIVATE_NAMES` Actions
secret in CI. See [AGENTS.md](AGENTS.md) for setup, required checks and execution policy.

## License

MIT or Apache-2.0, at your choice. See [LICENSE](LICENSE).
