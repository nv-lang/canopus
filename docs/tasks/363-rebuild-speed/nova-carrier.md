# Носитель для интегратора Nova: пересборка Канопуса стоит в `type_consume_level_v`, ключ кэша C не видит флаги field-cache

Задача 363 (Canopus). Дата замеров: 2026-12-01, машина selectel. Здесь — что измерено, причина и
воспроизводимый патч; правок в репозитории Nova нет (AGENTS.md Canopus, п. 16: чужие репозитории только читают).

## Симптом

`nova build` Канопуса после изменения одной строки исходника занимает 6–7 минут (dev и release), при этом
86 % времени — этапы `type-check` и `post-normalize-annotate`, а компиляция C — 2 % (dev). Внутри этих
этапов 82 % проб стека рабочего потока компилятора — одна функция:

| Лист стека | Пробы из 1315 активных |
|---|---|
| `nova_codegen::types::LinearityRegistry::type_consume_level_v` | 1078 |
| `memcmp` (сравнение имён в том же обходе) | 49 |
| `malloc` / `free` | 68 |

Вызывающие кадры: `NoCopyWalk::affine_path_type` (755 проб), `consume_walk_stmt` (316).
Съём стека — `eu-stack -p <pid>` каждые 0,3 с по сборке с выключенным кэшем C; исполняемый файл —
`cargo build --release` дерева `oracle-v0.1.9-70` (`01a8bdc17`, с символами); релиз `oracle-v0.1.9` без символов
даёт ту же картину по фазам (`type-check` и `post-normalize-annotate`).

## Причина

`compiler-codegen/src/types/mod.rs`, `LinearityRegistry::type_consume_level_v`: для **каждого**
вхождения именованного типа (`str`, `bool`, `JsonValue`, `CliCommand`…) функция линейно обходит
`module.items` — все элементы слитого модуля (вход + все импортированные модули, у Канопуса это тысячи
элементов) — и сравнивает имена строками. Для встроенных имён (`str`, `int`), у которых в модуле нет
объявления, обход идёт до конца. Функция вызывается на каждое выражение, которое проходит consume-проверка,
поэтому стоимость — `O(число выражений × число элементов модуля)`: квадрат от размера программы.
Отсюда 75 % пересборки Канопуса — его собственный код (замер: только зависимости и std — 98 с, вся
программа — около 390 с), и самая дорогая часть — таблицы схем инструментов MCP (`src/server/ask_mcp.nv`,
`src/server/canopus_tools*.nv`): +210 с к базе из 12 модулей.

## Патч

[nova/type-consume-index.patch](nova/type-consume-index.patch) — относительно тега `oracle-v0.1.9` (`75ece6731`): индекс `имя → индекс первого Item::Type`
строится один раз на модуль (thread-local, ключ — адрес модуля) и обход заменяется на `HashMap::get`.
Семантика сохранена: берётся первый `Item::Type` с таким именем, как и в цикле.

Для прод-версии интегратору нужно решить две вещи, которые в пробе сделаны грубо:
индекс держится по адресу модуля и не инвалидируется, если `module.items` меняется между вызовами;
thread-local не разделяется между потоками (для `nova build` это один поток, для `nova test --jobs N` — по
индексу на поток).

## Замер

Условия: одна и та же команда, что в `measure.sh` (`nova build --mode <режим> src/canopus.nv -o
target/canopus.exe --timeout 900`), одна серия подряд, нагрузка машины — в журналах
[measurements/](measurements/). Патченный компилятор — `cargo build --release` того же тега с этим патчем
(2 мин 37 с), std и runtime — от релиза `oracle-v0.1.9`.

| Режим | До (Oracle 0.1.9), медиана 3 пересборок | С патчем | Ускорение | `type-check` + `post-normalize-annotate`, до → с патчем |
|---|---|---|---|---|
| dev | 360,8 с | 68,8 с | 5,2× | 146 + 160 с → 7 + 6 с |
| release | 497,9 с | 136,3 с | 3,7× | 154–224 + 160–177 с → 6 + 6 с |

Серия «с патчем» шла при большей посторонней нагрузке (loadavg 16–30 против 3–8 в серии «до»), так что
отношение не завышено. Остаток пересборки dev после патча: codegen 34 с, компиляция C 8 с, field-cache 7 с,
dep-lock 3 с.

## Второй дефект: ключ кэша C не включает флаги field-cache

`nova build --no-field-cache` (и пороги `--field-cache-*-threshold`, `NOVA_FIELD_CACHE`) после обычной сборки
того же исходника даёт `build cache hit` и собирает прежний бинарник, хотя сгенерированный C иной.
Причина — `nova-cli/src/build_cache.rs`, `compute_c_key`: хэширует исходники, features, target OS, mono-depth,
contracts mode и `--strict-effects`, а настройки field-cache не хэширует, хотя они меняют проход `field-cache`
до кодогенерации. Ожидание: ключ меняется, сборка с иным значением флага — промах.

**Носитель:** [nova/cache-key-repro/](nova/cache-key-repro/) — программа из 16 строк (`src/main.nv`: запись
`Box` и три чтения `b.value` в цикле), `reproduce.sh <пустая папка>` с nova в PATH. Дословный вывод на
`nova 0.1.9` — [output.txt](nova/cache-key-repro/output.txt):

```
== 1. nova build --mode dev src/main.nv -o a
built: a (4.17s)
== 2. nova build --mode dev --no-field-cache src/main.nv -o b   (ожидался промах)
note: build cache hit — reusing generated C
built: b (0.30s)
== 3. NOVA_CACHE=0 nova build --mode dev --no-field-cache --keep-artifacts src/main.nv -o c
built: c (0.61s)
== C шага 2 (из кэша): 544687 байт; C шага 3: 543213 байт
== различающихся строк C: 4412
== бинарники b и c разные: шаг 2 собран из чужого C
```

На Канопусе то же: C 23 307 723 против 23 329 063 байта, попадание за 22 с
([cache-checks.sh](cache-checks.sh), шаг 04). Обход до исправления: `NOVA_CACHE=0` при любом флаге field-cache.

## База патча

Патч построен на `nv-lang/nova`, тег `oracle-v0.1.9`, коммит `75ece6731f9f438c9c2ec6de8648084d707fdce1`
(строки `Base:` в шапке файла); `git apply --check` на этом коммите проходит. Для кандидата 0.1.11 патч
накладывается на актуальный `main` с тем же смыслом: функция и её цикл не менялись между `oracle-v0.1.9` и
`01a8bdc17` (проверено наложением с offsets +164 строки).

## Воспроизведение замеров

Нужны: Nova (`nova` в PATH, для «после» — `NOVA=<путь к патченному nova>`), `/usr/bin/time`, `python3`, `git`.
Из корня дерева на коммите `f13c7a98` с чистыми `src/canopus.nv` и `nova.lock.toml`:

```
sh docs/tasks/363-rebuild-speed/measure.sh before dev,release 3
NOVA=<патченый nova> sh docs/tasks/363-rebuild-speed/measure.sh after dev,release 3
sh docs/tasks/363-rebuild-speed/cache-checks.sh <папка журналов>
```

Журналы серий лежат в `target/363-measure/<метка>-<режим>.jsonl` (строка JSON на сборку: время, CPU, код
возврата, метка, loadavg до и после, фазы компилятора); копии прогонов задачи — в [measurements/](measurements/).
Патченый компилятор: `git archive oracle-v0.1.9 | tar -x`, наложить патч, в `nova-cli/` выполнить
`cargo build --release`, std и runtime — от релиза `oracle-v0.1.9` (`setup-env.sh`).
