# mobile

A LeCodes app. The whole SDK is available as globals (`UIScreen`, `UIText`, `Scene2D`, …) —
no imports needed. `main.ts` is the entry point.

## Режимы запуска

Основной вход `main.ts` использует HTTP-клиент для FastAPI. Адрес действующего API задан в `api/config.ts`. При смене сервера укажите HTTPS-адрес с путём `/api/v1`. Токен анонимной сессии хранится через `secureStorage`. В браузерном предпросмотре LeCodes реализует этот SDK API через локальное хранилище своего хоста.

```sh
lecodes dev --web                        # FastAPI, как в конкурсной сборке
lecodes compile -o .lecodes/scopediff.js  # основная сборка без mock API
lecodes dev --web --entry dev-mock.ts     # отдельный вход с локальными демоданными
```

Для браузерного предпросмотра FastAPI должен разрешать CORS для origin предпросмотра, включая заголовки `Authorization` и `Content-Type`. В меню экспорта доступны текст, Markdown, PDF и интерактивная ссылка при подключении API с миграцией `0004_public_approval`. Для PDF клиент запрашивает временную ссылку конкретной версии через `POST /versions/{id}/pdf-link`, публикует черновик и открывает ссылку в браузере. Сервер выдаёт ссылку на 10 минут.

## Проверки без телефона

```sh
lecodes test --entry dev-mock.ts
lecodes test --entry tests/dictation.ts --dir tests/dictation
lecodes test --entry tests/http-client.ts --dir tests/http
lecodes test --entry tests/realtime.ts --dir tests/realtime
lecodes test --entry tests/clipboard.ts --dir tests/clipboard
lecodes test --entry tests/workspace.ts --dir tests/workspace
npx --yes --package typescript@5.9.3 tsc --noEmit --strict
```

Для проверки фактического HTTP и multipart запустите `node tests/http-wire/server.cjs` в отдельном терминале, затем выполните:

```sh
lecodes test --entry tests/http-wire.ts --dir tests/http-wire --wait-network --settle 100
lecodes test --entry tests/audio-wire/audio.ts --dir tests/audio-wire --wait-network --settle 100
```

Тестовый сервер слушает только `127.0.0.1:49335` и использует тестовые данные. Параметр `--settle 100` позволяет проверить состояние загрузки до задержанного ответа сервера. Формат сценариев описан в [CLAUDE.md](./CLAUDE.md).

### Аудио и обновление правок

Клиент пишет сжатое аудио через `AudioRecorder` с битрейтом 64 кбит/с и автоматически отправляет запись на `POST /api/v1/ai/transcribe` после остановки или по достижении 120 секунд. После распознавания голосовой экран автоматически вызывает импорт или обработку правок. Диктовка поля передаёт расшифровку в существующий `enhance-description`. Тесты используют управляемую запись и ответы API, поэтому работают без микрофона.

Интеграция с сервером:

- Транскрипция принимает файлы форматов, которые возвращает SDK (обычно M4A на телефонах и WebM в Chromium), в том числе длинные записи. SDK передаёт нативный файл и фактическое имя. Принятие MIME, включая типы, выведенные хостом по имени, проверяется на сервере.
- WebSocket `/api/v1/ws` принимает первым текстовым кадром JSON с `type: "auth"` и токеном. Подтверждения в отдельном кадре нет. Клиент перечитывает REST после подключения и при возвращении в приложение. При недоступности канала действует опрос каждые 5 секунд, пока приложение активно.
- До 10 изображений по 5 МиБ. Общий бюджет бинарных частей запроса — 9 500 000 байт. Клиент отдельно учитывает размер текста и запас под заголовки в лимите 10 000 000 байт. Файлы идут в multipart без Base64. Если загрузка превышает лимит, клиент пробует PNG-переупаковку без уменьшения разрешения. Если этого недостаточно, предложит удалить или заменить часть файлов.
- Системные push требуют согласованного авторизованного маршрута для привязки адреса устройства к анонимной сессии, ключа реле LeCodes на backend и проверки в привязанной мобильной сборке. Пока доступны уведомления внутри приложения.

## Подготовка конкурсного проекта LeCodes

Из каталога `mobile/` соберите отдельный каталог с разрешёнными файлами. В него входят HTTP-вход, рабочие экраны и ресурсы шрифтов. Файлы mock, тесты и локальные конфигурации остаются в рабочей копии.

```powershell
node tools/stage-release.cjs
Set-Location .lecodes/release
lecodes compile -o .lecodes/scopediff.js
```

Из этого же каталога в CLI 2.14.8 привязать сборку к существующему проекту можно так:

```powershell
lecodes link --project "https://le.codes/app/projects/oegpwopq" --no-types
lecodes status
```

Команда `link --project` требует аккаунт с правом редактирования. При первом запуске CLI может понадобиться `lecodes login`.

Пока команда уточняет назначение `app.server.ts`, держите точную копию файла из того же снимка командного проекта в `.lecodes/release/app.server.ts`. Её можно взять из существующей локальной копии проекта или у коллеги. CLI считает отсутствующий файл удалённым, даже если он указан в `.lecodesignore`.

После обновления исходников повторите `node tools/stage-release.cjs` из `mobile/`. Для привязанного каталога скрипт сверяет SHA-256 серверного файла с манифестом и сохраняет оба файла. Проверьте вывод `lecodes status` из `.lecodes/release`. При совпадении копии с манифестом `app.server.ts` не появится в списке изменений.

Перед релизом с внешними ссылками проверьте на Amvera, что `externalUrl` возвращается при создании и чтении заказа, сохраняется при обычном редактировании и очищается через `PATCH` с `null`.

### Тестовая ссылка и образец аудио

Публикуйте тестовые обновления из привязанного `.lecodes/release` после повторной сборки. Выполните `lecodes push --publish -m "ScopeDiff — интеграционный тест"`, затем проверьте текущую версию через `lecodes releases`. На Android откройте ссылку `le.codes/qr/…` с установленным приложением LeCodes или отсканируйте его сканером QR-код со страницы ссылки. При следующей публикации в тот же проект ссылка остаётся прежней. Размещение карточки в каталоге LeStore — отдельное действие.

Для образца откройте опубликованную сборку на телефоне и выберите «Услуги» → «Голосом». Скажите «Вертикальный ролик», подождите 5–10 секунд и скажите «Два раунда правок, файл MP4». Проверьте сохранённый текст. Снова откройте голосовой экран и нажмите «Поделиться последней записью». При ошибке файл доступен на исходном экране по кнопке «Поделиться аудиофайлом». Рядом указаны имя файла с расширением, MIME, размер и длительность. Сохраните оригинал через системное меню до закрытия приложения. Запись передаётся как получена от SDK. Затем проверьте микрофон в описании фразой «Замени два раунда правок на три».

Нативный рекордер SDK обычно возвращает AAC в MPEG‑4 (`.m4a`, `audio/mp4`). Браузер может вернуть другой контейнер, поэтому для интеграции нужны данные с телефона. В мобильном SDK `Recording.file` — ссылка на бинарный буфер хоста. Её можно передать напрямую в `FormData.append("audio", file, file.name)` или в `share(file)`. MIME из `Recording.mimeType` показан отдельно, поскольку `FormData.append` не принимает параметр для переопределения MIME.

### Приёмка опубликованной сборки

1. Откройте [ScopeDiff в LeCodes](https://le.codes/qr/oegpwopq) и используйте отдельный заказ с названием «Приёмка ScopeDiff». Проверьте голос и сохраните оригинал по инструкции выше.
2. Добавьте десять скриншотов по одному или партиями. На десятом укажите уникальное условие и проверьте его в повторно открытом заказе. Убедитесь, что после ошибки выбора файлы и комментарий остались на экране.
3. Подготовьте предложение по правкам с ценами 5 000 ₽, 0 ₽ и пустой ценой. Откройте PDF, затем попробуйте отправить его из системного меню браузера или просмотрщика. Зафиксируйте, прикрепился файл или отправилась только ссылка.
4. Откройте интерактивную ссылку в Android Chrome и, при наличии, Safari на iPhone. Измените цену и продиктуйте изменение описания. Отмените результат AI и проверьте, что цена сохранилась. Одно нажатие «Отправить изменения» должно создать одну встречную версию. Согласование проверьте на отдельном предложении.
5. Оставьте экран правок открытым при отправке встречных изменений и при согласовании. Для проверки WSS отфильтруйте Logcat на подключённом Android. Строки `WSS received proposal.countered` и `WSS received proposal.approved` означают получение входящего кадра. `REST fallback poll` означает, что данные проверялись через REST. После сворачивания приложения измените документ по ссылке и убедитесь, что при возврате открывается свежая версия.

```powershell
$appPid = (adb shell pidof com.letary.lecodes).Trim()
adb logcat --pid=$appPid -v time | Select-String -SimpleMatch '[ScopeDiff Sync]'
```

Приложение пишет только тип входящего события или признак опроса. Передавайте строки с указанным префиксом, без общего журнала устройства.

## Go native

```
lecodes app init ios         # generate a native Xcode shell in ios/
lecodes app sync             # embed the compiled bundle + plugins into it
lecodes app open             # open it in Xcode, build & run
```

## Windows, macOS и Web

На Windows и в браузере от 840 логических пикселей слева появляется навигация, а создание заказа и услуги переносится наверх. Формы и документы ограничены шириной 760 px, списки — 1120 px. При сужении окна возвращается нижняя панель. В нативных iOS и Android сохраняется мобильная компоновка.

### Windows x64

Выполните из `mobile/` с распакованным LeCodes Desktop 2.2.8. Оставьте `assets` и DLL рядом с файлом runtime.

```powershell
$env:LECODES_DESKTOP_EXE = 'D:\lecodes-desktop\lecodes-desktop.exe'
lecodes.cmd --version
lecodes.cmd app build desktop --entry main.ts -o dist/ScopeDiff-Windows-x64 --probe --frames 240 --zip
```

CLI 2.14.9 по умолчанию ищет архив Desktop 1.1.0, которого нет в манифесте загрузки CLI. Переменная указывает на проверенную локальную установку только для текущего процесса и его дочерних команд. Распакуйте весь ZIP и запустите `ScopeDiff.exe` из итоговой папки. В Windows Desktop 2.2.8 плагин `AudioRecorder` недоступен. Для голосового сценария интерфейс предлагает текстовый ввод. При проверке Windows-клиента нативный WebSocket до Amvera завершился ошибкой. В приложении предусмотрено резервное обновление по REST.

### macOS

CLI запускает сборку `.app` только на macOS. На Mac установите официальный Desktop для `arm64` (Apple Silicon) или `x86_64` (Intel). Проверьте местоположение исполняемого файла внутри `.app` и выполните из `mobile/`. [Релизы LeCodes Desktop](https://le.codes/ru/releases/)

```sh
uname -m
export LECODES_DESKTOP_EXE="/Applications/LeCodes Desktop.app/Contents/MacOS/lecodes-desktop"
lecodes app build desktop --entry main.ts -o "dist/ScopeDiff-macOS-$(uname -m)" --probe --zip --sign adhoc --no-notarize
```

`--sign adhoc` подходит для локальной проверки. Для распространения используйте `--sign 'Developer ID Application: …'` и `--notarize '<профиль notarytool>'` вместо `--sign adhoc --no-notarize`. Варианты macOS собираются и проверяются отдельно на соответствующей архитектуре.

### Web

```sh
lecodes web build --entry main.ts -o dist/ScopeDiff-Web
lecodes web preview dist/ScopeDiff-Web --port 4499 --no-open
```

Amvera разрешает тестовый origin `http://localhost:4499`. Для опубликованного браузерного приложения добавьте `https://oegpwopq.le.codes` в `CORS_ALLOWED_ORIGINS`. При отдельном хостинге добавьте точный origin этого сайта, включая схему и нестандартный порт. Запросам нужны preflight для `Authorization` и `Content-Type`, а также HTTP-методы из контракта. На нативных клиентах браузерный CORS не применяется. Настройки backend в рамках сборки не меняются.

## Layout

- `main.ts` — the HTTP entry point. `dev-mock.ts` is the explicit mock entry.
- `tests/` — headless flow tests (`lecodes test`); failing steps dump the frame to
  `tests/.artifacts/`
- `CLAUDE.md` — guidance for AI assistants (the headless feedback loop + testability conventions)
- `assets/` — images/fonts the app references (created on demand)
- `tsconfig.json` + `.lecodes/types/` — generated IDE types (rewritten by the CLI; don't edit).
  They come from the SDK bundled in the CLI; `lecodes update` refreshes them from the platform.
- `.lecodes/` is gitignored — per-checkout state (those types + `manifest.json`, this machine's
  sync cursor once linked). After a fresh git clone: `lecodes update`, then
  `lecodes link --project <uuid>` to re-attach.
- `.lecodesignore` — files a future `lecodes push` would skip

Full command list: `lecodes --help`.
