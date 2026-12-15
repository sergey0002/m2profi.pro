# 07. Агентское CLI API панели деплоя

Статус: **реализовано в репозитории, не развёрнуто на хост панели** (шаги T1–T6 выполнены 15.12.2026, `tests/run.sh` зелёный включая агентский раздел; T7 — установка на хост панели владельцем). Дата: 15 декабря 2026.
Назначение: агент в рабочей копии проекта выполняет операции панели снаружи, по SSH, лёгким клиентом из репозитория — с правами, ограниченными аналогично пользователям панели. Паролей прод-хостов агент не получает никогда.

## 1. Исходная боль

- У агента нет SSH-ключа на прод-хостах (проверено 15.12.2026: `90.156.204.68` отклоняет ключ агентского окружения), а парольная панель — только веб-интерфейс.
- Файлы вне Git (`sites/*/oferta/*.docx`, `sahmatka/agent_files/*`) не доставляются ни push, ни обычным деплоем: деплой по `deploy_remote.sh` делает `fetch --depth 1` одной ветки и `checkout -f`/`reset --hard`, а защищённый деплой вообще считает только управляемые пути из снимка.
- Итог сегодня: код пушится агентом, а выкладка и доставка файлов упираются в ручные действия человека в вебе/по FTP.

## 2. Аудит существующей панели: что определило дизайн

| # | Находка (код) | Решение в дизайне |
|---|---|---|
| A1 | `fcRun()` в `control/api.php` читает `$_POST` (`branch`, `token`, `base_oid`, `accept_missing`, `maintenance`, `confirmation`) и ключ подтверждения из `$_SESSION['fc_confirmation_key']`. В CLI ни сессии, ни `$_POST` нет — вызвать `fcRun()` как есть нельзя. | Рефакторинг `fcRun()`: необязательные параметры `$input` и `$confirmKey`; без них — прежнее поведение для веба байт-в-байт. |
| A2 | Защищённые `sync`/`deploy` — **двухфазные**: первый вызов без подтверждения возвращает confirmation-токен worker'а, подписанный HMAC-ключом сессии, с областью `project/target/user/action/branch`; нужен второй вызов с `confirmation`. Устаревший preview отклоняется (покрыто `tests/suite.php`). | Агентский протокол повторяет две фазы: `preview` → `deploy`/`sync` с `confirmation`. Ключ подписи выводится на сервере из хэша токена агента, поэтому работает без сессии и привязан к агенту (preview одного агента не подтверждает другой). |
| A3 | `opsWrite()` берёт `user` из `$_SESSION`, а `project/target/branch` из `$_POST` (`control/operations.php`). В CLI журнал запишет `guest`. | Точечный патч `opsWrite()`: приоритет глобалок `$GLOBALS['ops_user']` / `$GLOBALS['ops_context']` / `$GLOBALS['ops_agent']` перед сессией и `$_POST`. |
| A4 | `standardDeploy()` живёт в `ajax.php`, а не в `control/` — агентскому входу недоступна. | Перенести `standardDeploy()` в `control/api.php` (веб-путь не меняется: `ajax.php` уже требует этот файл). |
| A5 | `deploy_remote.sh` сам сверяет `USER_LOGIN` со списками `ALLOWED_USERS`/`PROD_ALLOWED_USERS`, которые панель передаёт аргументами. | Принципал агента — его имя (например, `ops1`); выдача прав = добавить имя в списки env проекта на панели. Никакого «сервисного» пользователя: в журнале хоста и панели виден именно агент. |
| A6 | `projectAllowed()`: пустой `ALLOWED_USERS` = доступ всем. Для агентов эта семантика опасна. | Реестр агента (`AGENT_PROJECTS`) обязателен всегда и проверяется независимо; пустой список проекта не расширяет права агента. |
| A7 | Журнал `operations.log.php` пишется с `umask(0077)` от имени PHP-пользователя; отдельный unix-юзер агента журнал не допишет, а `projects/*.env` не прочитает. | Агентский SSH-ключ ставится на **тот же unix-аккаунт, от которого работает PHP панели**, но с forced command только на `agent_api.php`. Отдельный юзер `depagent` отвергнут (понадобился бы sudo). |
| A8 | Транспорт `projectSsh()`: скрипт идёт на stdin фиксированной команде `bash -s`, данные — только `bashLiteral()` в скрипте; ответ в protocol-режиме ограничен 1 МиБ. | Для `upload` — отдельный `projectSshUpload()` с тем же транспортом: скрипт с heredoc-base64 пишется потоком в tempfile скрипта, файл не держится в памяти целиком. |
| A9 | Чувствительные имена уже запрещены в `worker.sh` (строки 281–283): `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `*.log`, `*.sql*`, `*.dump`. | Тот же список — deny-list для `upload`, плюс запрет серверных расширений в v1 (`*.php`, `*.phtml`, `*.sh`, `*.bash`, `*.py`, `*.pl`, `*.cgi`, `*.exe`, `*.dll`, `*.so`): загрузка не должна становиться обходом Git-ревью кода. |
| A10 | Панельные пароли в `.env` (`USERS`) сравниваются в открытом виде (`index.php`). Это существующий долг панели; повторять паттерн нельзя. | Токены агентов: на сервере только SHA-256, сравнение `hash_equals`. Токен — 32 случайных байта (hex), быстрый хэш допустим при такой энтропии. |
| A11 | `get_log` в `ajax.php` читает глобальный `lastlog.log` (последний обычный деплой любой цели). | Агентская команда `logs` — хвост журнала `operations.log.php` с фильтром по проекту/цели (записи уже отредактированы при записи). |
| A12 | Стенд `tests/run.sh` + `suite.php`: временная панель, SSH-заглушка (только `bash -s`), фикстуры `pilot` (guard), `legacy`, `live` (prod). `run.sh` копирует `control/` целиком. | Агентские тесты — в тот же `suite.php`; `agent_api.php` подхватится копированием сам, фикстуру агента создаёт suite в temp-панели. |

## 3. Зафиксированные решения

- **D1 Транспорт — только SSH.** Агент → `control/agent_api.php` на хосте панели (JSON на stdin/stdout). HTTPS-вариант в v1 не делается.
- **D2 Ключ с forced command** на unix-аккаунте PHP-панели:
  `command="php /ABS/PANEL/control/agent_api.php",restrict,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty ssh-ed25519 AAAA... dep-agent-<name>`
  Клиент удалённую команду не передаёт (forced command её игнорирует), просто открывает SSH и пишет JSON.
- **D3 Принципал = имя агента** (`^[a-z0-9_-]+$`, как имена проектов). **Токен один на агента, а не на проект**: панель одна на много проектов, агент аутентифицируется один раз (ключ + токен), а к проектам его допускают списки в двух местах — `AGENT_PROJECTS` в реестре агента и имя в `ALLOWED_USERS` (а для prod — в `PROD_ALLOWED_USERS`) env каждого проекта на панели. Действуют оба фильтра сразу: проект виден, только если он перечислен в реестре агента **и** имя агента есть в env проекта. Агент с одним из ста проектов: токен один, `AGENT_PROJECTS=<этот проект>`, имя — только в его env; остальные проекты агент не видит и не может к ним обратиться. Отзыв одного проекта — убрать его из `AGENT_PROJECTS` и из env проекта (токен и остальные проекты не трогаются); полный отзыв агента — удалить файл реестра, ключ и имя из всех env.
- **D4 Подтверждение производное от токена агента:** ключ HMAC = `hash_hmac('sha256', 'fc-confirm-v1', <stored token hash>)`. Ротация токена инвалидирует старые preview — это желаемо.
- **D5 `bind` в v1 нет** (операторский сценарий preview/bind с `base_oid`/`accept_missing` остаётся вебом). Агент работает только с уже привязанными целями.
- **D6 Лимиты upload:** файл ≤ 32 МиБ, чанк 512 КиБ (base64 в JSON), путь назначения — только внутри каталога цели.
- **D7 Пилот:** сначала `abhaz_test` (уже `FTP_CONTROL_TARGETS`), затем `m2profi` read-only, prod-деплой — только после явного флага владельца.
- **D8 Клиент в репозитории:** `sites/dep/agent-cli/dep-agent.php` (один файл, PHP ≥ 7.4, без зависимостей). Реальный токен — только вне Git.

## 4. Протокол API

Запрос — один JSON в stdin; ответ — один JSON в stdout (ничего лишнего на stdout: `display_errors=0`, предупреждения уходят в stderr/журнал).

```json
{"v":1,"token":"<hex>","cmd":"deploy","project":"m2profi","target":"m2profi-prod","branch":"master","confirmation":"<raw>.<sig>"}
```

Ответ:

```json
{"v":1,"status":"ok|error|confirmation_required","code":"...","message":"...","data":{}}
```

Коды завершения: `0` ok · `2` аутентификация (неизвестный агент/токен) · `3` авторизация (проект/цель/флаг) · `4` валидация запроса · `5` нужно подтверждение (guard-цели; в `data` лежат preview-поля) · `6` ошибка удалённой операции (сообщение отредактировано `opsRedact()`).

### Команды

| Команда | Поля | Реализация на панели |
|---|---|---|
| `hello` | — | имя агента, проекты, флаги прав |
| `targets` | `project` | `visibleTargets(env, agent)`; пустой список — не ошибка |
| `branches` | `project`, `target?` | `projectBranches(env, firstVisibleDir)` (GraphQL → SSH-fallback как есть) |
| `status` | `project`, `target` | `directoryStatuses(env, [dir])` |
| `check` | `project`, `target` (guard), `branch` | `fcRun('check', …)` |
| `preview` | `project`, `target`, `branch` | guard: `fcRun(action=preview)`; обычный: только проверка ветки и статуса, изменений нет |
| `deploy` | + `confirmation` для guard | обычный: `standardDeploy()`; guard: `fcRun('deploy', …, input+confirmKey)` |
| `sync` | guard only, как `deploy` | `fcRun('sync', …)` |
| `logs` | `project`, `target?`, `limit?` (≤500) | хвост `operations.log.php` с фильтром |
| `upload_begin/chunk/commit/abort` | `project`, `target`, `remote`, `size`, `sha256`, `upload_id`, `offset`, `data_b64` | см. §6 |

## 5. Серверные изменения (по файлам)

1. **`control/api.php`**
   - `fcRun($action,$target,$dir,$env,$user,$project,$input=[],$confirmKey=null)`: поля `branch/token/base_oid/accept_missing/maintenance/confirmation` берутся из `$input`, с откатом на `$_POST` (веб не меняется). Ключ подтверждения: `$confirmKey` или прежняя логика сессии.
   - Перенести сюда `standardDeploy()` из `ajax.php` (тело без изменений).
2. **`control/operations.php`** — `opsWrite()`: `user` = `$GLOBALS['ops_user'] ?? $_SESSION['user'] ?? 'guest'`; `project/target/branch` — сначала `$GLOBALS['ops_context']`; если задан `$GLOBALS['ops_agent']` — добавить поле `agent`.
3. **`control/ssh.php`**
   - Выделить общее ядро из `projectSsh()` в `projectSshExec($env, callable $writeScript, $mode, $targets)`; `projectSsh()` становится тонкой обёрткой (поведение и тесты — прежние).
   - Новый `projectSshUpload($env, $localTmpPath, $destAbsPath, $expectedSha256)`: скрипт = заголовок (`dest`, `mktemp` в каталоге назначения, `trap`) + `base64 -d > "$tmp" <<'DEP_UPLOAD_EOF'` + потоковая запись base64 чанками из локального temp-файла прямо в tempfile скрипта + проверка `sha256sum` + `chmod 0644` + `mv` + протокол-ответ `ok\0<sha>\0<bytes>\0`.
4. **`ajax.php`** — удалить свою копию `standardDeploy()` (используется перенесённая).
5. **Новый `control/agent_api.php`** (~300 строк, структура):
   - `PHP_SAPI` проверка; `display_errors=0`; лимит входа 2 МиБ; чтение JSON со stdin.
   - Аутентификация: имя агента — из поля `agent` запроса **и** из реестра (forced command ключ не передаёт имя; если позже понадобится привязка ключ↔агент — поле `expected_agent` в строке `authorized_keys` через `command=` с аргументом, этап усиления). Сверка хэша токена `hash_equals`.
   - Загрузка реестра: `loadEnv(agents/<name>.env)`; проверка флагов `AGENT_PROJECTS/DEPLOY/PROD/UPLOAD`.
   - Диспетчер команд §4; перед каждой — `projectAllowed`/`visibleTargets` с принципалом-агентом; для prod дополнительно `AGENT_PROD=1`.
   - Журнал: `opsInit($cmd, false)`, установка `$GLOBALS['ops_user'|'ops_agent'|'ops_context']`, `opsWrite` на старт/финиш; в конце `$GLOBALS['ops_done']=true`.
6. **Новый каталог `agents/` на панели** (в репозитории — только `agents/example.env.example`): формат §3/D3, файлы `0600`, вне Git. В корневой `.gitignore` добавить по образцу `projects/*.env`:
   `sites/dep/agents/*.env`, `!sites/dep/agents/*.example`, `sites/dep/agent-cli/dep-agent.env`.
7. **`agent-cli/`** в репозитории: `dep-agent.php`, `dep-agent.example.env`.

## 6. Протокол upload (детально)

- Клиент: `sha256_file`, размер → `upload_begin{remote, size, sha256}` → сервер создаёт `upload_id` (16 байт hex) и temp `sys_get_temp_dir()/dep-agent-uploads/<agent>/<id>.part`.
- `upload_chunk{upload_id, offset, data_b64}`: `offset` обязан равняться текущему размеру temp (иначе `409`→ код `4` с ожидаемым offset в `data`), чанк ≤ 512 КиБ после декодирования.
- `upload_commit{upload_id}`: сервер проверяет размер и SHA-256, `remote` — относительный путь внутри каталога цели (без `..`, без абсолютных, без управляющих символов), расширение не в deny-списках (worker 281–283 + серверные `php/phtml/sh/bash/py/pl/cgi/exe/dll/so`), затем `projectSshUpload()` в `<dir.path>/<remote>`, temp удаляется, в журнал — `bytes` и `sha256`.
- `upload_abort{upload_id}`: temp удаляется.
- Загруженный файл **не регистрируется управляемым путём** защищённого деплоя: обычный деплой его не стирает (untracked), защищённый — не трогает чужие файлы, пока ветка не займёт тот же путь. Это осознанное следствие: `upload` — доставка именно внегитовых файлов (oferta, `agent_files`).

## 7. Клиент

`sites/dep/agent-cli/dep-agent.php`:

- Конфиг (приоритет): env vars → `./dep-agent.env` → `~/.config/dep-agent/config.ini`. Ключи: `DEP_PANEL_SSH` (целиком, например `agent@panel.example`), `DEP_AGENT_NAME`, `DEP_AGENT_TOKEN`, `DEP_AGENT_PROJECT` (значение по умолчанию; `--project` перекрывает).
- Транспорт: `proc_open(['ssh','-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8', …])`, JSON — stdin, ответ — stdout; код пробрасывается. Для тестов — скрытая переменная `DEP_AGENT_LOCAL_API=/path/agent_api.php`: вместо SSH выполняется локальный `php agent_api.php` (токен всё равно обязателен).
- Команды: `hello|targets|branches|status|check|preview|deploy|sync|logs|upload`. Проект/цель/ветка — только явно (значение по умолчанию проекта — из конфига). `deploy` для guard без `confirmation` автоматически делает `preview` и печатает подтверждение для следующего вызова (не выполняет молча в два приёма).
- Вывод по умолчанию — сырой JSON ответа; `--human` — короткая печать в stderr/stdout для человека.

## 8. Безопасность (чек-лист реализации)

- [ ] Веб-доступ к `control/agent_api.php`, `agents/`, `agent-cli/` запрещён на уровне сервера (как к `projects/`), проверка снаружи — в пилотный runbook.
- [ ] Токены: генерация `bin2hex(random_bytes(32))`, на сервере только SHA-256, отзыв = удаление файла агента и ключа.
- [ ] `AGENT_PROD` и `AGENT_UPLOAD` по умолчанию `0`; выдача — отдельными правками реестра и env-листов проекта.
- [ ] Все ответы проходят `opsSafeResult()`/редактирование; env проекта и секреты в JSON не попадают (ответы собираются белыми списками полей).
- [ ] `upload`: нормализация пути, deny-list §6, лимит 32 МиБ, запись только temp+`mv` внутри каталога цели.
- [ ] Аудит: каждая команда — записи `start/finish` в `operations.log.php` с `user=agent`, `agent=<name>`, проектом/целью; ошибки аутентификации тоже пишутся (без токена).

## 9. Реестр рисков

| Риск | Митигация |
|---|---|
| Панель реально работает под Windows (есть ветка Plink в `ssh.php`) → forced command и пути CLI-окружения проверяются на месте | Установка начинается с проверки `php -v`, пути PHP и SSHD именно на хосте панели; если панель виндоусная — forced command задаётся в `sshd_config` (`ForceCommand`) вместо `authorized_keys` |
| Ротация токена ломает висящий preview | Ожидаемо: preview короткоживущий по смыслу worker'а; клиент повторяет `preview` |
| Гонка агентского и веб-деплоя одной цели | Существующие блокировки worker'а/`busy`-статус inspect; агент получает ту же ошибку, что и веб |
| Обычный деплой не имеет preview | Для обычных целей `preview` агента = проверка ветки+статуса; сам деплой — как веб (`fetch/checkout/reset`), риск паритета с вебом |
| Загрузка `.php` обходит Git-ревью | Deny расширений кода в v1 (§6), флаг `AGENT_UPLOAD` отделен от deploy |
| Утечка токена из рабочей копии агента | Токен только в локальном env/`~/.config` с предупреждением клиента при правах шире `0600`; отзыв одной строкой |

## 10. План реализации (порядок и верификация)

1. **T1 Рефакторинг без изменения поведения:** `opsWrite()` глобалы; перенос `standardDeploy()` в `api.php`; `fcRun()` параметры `$input/$confirmKey`. Верификация: `bash tests/run.sh` зелёный целиком.
2. **T2 `projectSshExec` + `projectSshUpload`.** Верификация: suite зелёный; ручной upload одного файла на тестовую цель стенда.
3. **T3 `agent_api.php` read-only** (`hello/targets/branches/status/check/logs`) + реестр + `.gitignore`. Верификация: агентские кейсы suite (нет проекта/токена/prod — отказы; свой проект — ок).
4. **T4 Агентский deploy/sync** с preview→confirm. Верификация: suite (preview без push, stale-confirm отклонён, чужой confirm отклонён), затем ручная выкладка на `abhaz_test`.
5. **T5 Upload-протокол** (begin/chunk/commit/abort) + клиентские чанки. Верификация: suite (path traversal, deny-имена, неверный offset, битый SHA), контрольный кейс — `oferta/*.docx` на тестовую цель.
6. **T6 Клиент** `dep-agent.php` (все команды, `--human`, `DEP_AGENT_LOCAL_API` для тестов). Верификация: suite-гонка клиент↔агентское API локально; ручной smoke по SSH на панель.
7. **T7 Развёртывание на панель-хост** по §11 + раздел в runbook (04) и CONTROL. Верификация: сквозной пилот по чек-листу runbook.
8. **T8 (после пилота)** `m2profi` read-only → deploy при флаге владельца; стриминг лога и привязка ключ↔агент в forced command — по необходимости.

## 11. Развёртывание на хосте панели и включение агента

1. Бэкап панели и env-файлов; не заменять `.env` и `projects/*.env` при обновлении кода (runbook, п.1–2).
2. Скопировать согласованный набор: изменённые `control/{api,operations,ssh}.php`, новый `control/agent_api.php`, (`ajax.php` — только удаление копии `standardDeploy`). Владельцы и права — как у остальных файлов панели.
3. Создать `agents/<name>.env` (`0600`, вне веб-доступа): токен сгенерировать на месте, в журнал и чаты секрет не выводить.
4. Добавить имя агента в `ALLOWED_USERS` (и при `AGENT_PROD=1` — в `PROD_ALLOWED_USERS`) в `projects/<project>.env` панели. Для проектов с пустым `ALLOWED_USERS` список не трогать (доступ агента и так ограничен реестром), prod-список при prod-флаге дополнить обязательно.
5. Установить ключ агента в `authorized_keys` unix-пользователя панели с forced command из D2; проверить `ssh -T` только агентское API (произвольная команда не выполняется).
6. Smoke-последовательность агентом: `hello` → `targets` → `status` → `branches` → `preview` (test-цель) → `deploy` → `upload` тестового файла. Каждая операция — запись в `operations.log.php`.

Откат включения: удалить ключ и файл агента (доступ исчезает сразу), при необходимости — вернуть прежние версии изменённых файлов панели по бэкапу. Данные хостов проектов не затрагиваются.

## 12. Открытые вопросы (блокируют только установку, не разработку)

1. Хост панели: публичный SSH-адрес и unix-пользователь PHP на нём; путь к PHP CLI. (В реестре `.sysadmin` панель не описана — нужен фактический хост.)
2. Подтвердить пилот `abhaz_test` первым и лимит upload 32 МиБ.
3. Нужен ли позже HTTPS-вариант API (в этой задаче — нет, только SSH).

## 13. Критерии приёмки

- Агент из рабочей копии одной командой получает `targets/branches/status` **указанного** проекта; чужой проект и чужая цель отклоняются с кодом `3` и записью в журнале.
- `deploy` на обычную цель выкладывает ветку; на guard-цель — только после `preview`+`confirmation` тем же агентом; чужой/устаревший confirmation отклоняется.
- Агент без prod-флага не видит и не деплоит prod-цели ни одной командой.
- `upload` доставляет файл вне Git в каталог цели (контрольный `oferta/*.docx`), с проверкой SHA-256 и записью в журнал; traversal и запрещённые расширения отклоняются.
- Веб-панель и `tests/run.sh` после всех рефакторингов работают без изменений поведения для пользователей.
- Отзыв агента (файл + ключ) останавливает доступ; повторная выдача — по §11 без передачи секретов проектов агенту.
