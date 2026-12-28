# TorrStream

Сервер для просмотра торрентов на телевизорах (Hisense Vidaa, Samsung Tizen, LG webOS, Android TV) и в браузере.
Работает поверх [TorrServer](https://github.com/YouROK/TorrServer): TorrServer качает торрент, а TorrStream отдаёт каталоги с описаниями, хранит историю просмотра и при необходимости готовит видео так, чтобы его сыграл телевизор.

С версии 2.0.0 сервер написан на Rust: один файл, без Node.js и ffmpeg рядом. [Последняя версия и что в ней нового](https://github.com/cash94/TorrStream/releases/latest)

```
 Телевизор / браузер / Android-приложение
            │  веб-клиент (cash94.github.io/msx)
            ▼
   TorrStream  :3000  (Rust, libav внутри)
            │
            ▼
   TorrServer  :8090
```

## Что умеет

- **HLS на лету.** То, что телевизор не играет сам (DTS, AC3, MKV), сервер перекладывает в fMP4, звук переводит в AAC; видео не перекодируется. Работают перемотка, выбор аудиодорожки и субтитры. На поток уходит не больше 100 МБ памяти.
- **Каталоги и TMDB.**
  - Подборки фильмов и сериалов обновляются по расписанию.
  - Детали TMDB (описание, актёры, сезоны) кэшируются в SQLite и обновляются в фоне. Архив кэша можно выгрузить.
  - Запросы к TMDB идут через зеркала из `apiproxy.json`: `api.themoviedb.org` доступен не везде.
- **Таймкоды и история.** Позиция просмотра общая для всех клиентов: начал на телевизоре — продолжил в браузере или на Android. Выбранная озвучка и субтитры тоже запоминаются.
- **Аккаунты.** История и настройки аккаунта видны только тому, кто в него вошёл. Устройства можно связать и без аккаунта, по коду.
- **Админка** `/potate`: кто сейчас онлайн, потоки, устройства, каталоги, модули, трафик, настройки. Работает и с телефона.
- **Модули** подгружаются из реестра без обновления сервера: трейлеры, подборки Кинопоиска, пропуск заставок (skip-intro) и т. д. (см. ниже).

## Установка

**1. Скачайте файл** для своей системы из [последнего релиза](https://github.com/cash94/TorrStream/releases/latest):

| Система | Файл |
|---|---|
| Windows x64 | `TorrStream-windows-x64.exe` |
| Linux x64 / arm64 / armv7 | `TorrStream-linux-amd64` / `-arm64` / `-armv7` |
| macOS Apple Silicon / Intel | `TorrStream-macos-arm64` / `-x64` |
| Android 7+ arm64 / armv7 | `TorrStream-android-arm64` / `-armv7` (программа для Termux или adb, не APK) |

Сборки для Android на устройствах ещё не проверены.

**2. Запустите.** В Windows — двойным щелчком, в Linux, macOS и Termux — из терминала:

```bash
chmod +x TorrStream-linux-amd64
./TorrStream-linux-amd64
```

На macOS сначала снимите карантин: `xattr -d com.apple.quarantine TorrStream-macos-arm64`.

**3. Запустите TorrServer** версии MatriX (проверено с MatriX.150). Если он лежит по пути из `TORRSERVER_PATH`, TorrStream запустит его сам.

**4. Подключите телевизор.** В консоли сервера появится адрес вида `http://192.168.1.10:3000`. Введите его в приложении TorrStream или в MSX.

**5. Создайте администратора** на странице `http://192.168.1.10:3000/potate`. Из домашней сети достаточно логина и пароля, снаружи понадобится код из консоли сервера.

### Обновление с 1.x

Остановите сервер, замените файл и запустите снова. База остаётся прежней, вернуться на 1.x можно так же. На всякий случай сохраните копию папки `~/.videoloop-server`.

## Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `PORT` | `3000` | порт сервера |
| `TORRSTREAM_HOME` | `~/.videoloop-server` | рабочая папка: база, модули, кэши |
| `TORRSTREAM_DB` | `$TORRSTREAM_HOME/videoloop.db` | файл SQLite |
| `HLS_DIR` | `$TORRSTREAM_HOME/hls` | сегменты, которым не хватило памяти |
| `TORRSTREAM_STREAM_MB` | `100` | память на один поток |
| `TORRSTREAM_MAX_STREAMS` | `24` | сколько потоков сразу; `0` — выключить воспроизведение через сервер |
| `TORRSTREAM_TRUSTED_PROXIES` | — | адреса своего nginx, если он на другом компьютере |
| `TORRSERVER_PATH` | `C:\Vidaa\TorrServer-windows-amd64.exe` / `/opt/Vidaa/TorrServer` | исполняемый файл TorrServer |
| `API_PROXY_CONFIG_URL` | `https://cash94.github.io/apiproxy.json` | зеркала TMDB и адреса внешних API |

## Модули

Сервер каждые 30 минут читает реестр `https://cash94.github.io/registry.json`. Новые модули он ставит в `$TORRSTREAM_HOME/modules`, установленные обновляет. Модуль выполняется в QuickJS с ограниченным набором глобальных объектов.

Исходники модулей лежат в `cash94.github.io/torrstream-modules/<имя>/module.js`. Чтобы выпустить новую версию:
1. поднять `version` в реестре;
2. в `sha256` записать хэш **строки версии**, а не файла.

## API

Все маршруты — под `/api`, кроме HLS и служебных страниц.

| Группа | Маршруты |
|---|---|
| Стрим | `/hls/stream`, `/hls/stream/seek`, `/hls/stop/:id`, `/hls/status/:id`, `/playback/prepare`, `/video-info`, `/file/info` |
| Каталоги | `/catalogs`, `/catalog/:name`, `/catalog/:name/items`, `/catalogs/update-all` |
| TMDB | `/tmdb/search`, `/tmdb/details`, `/tmdb/season(s)`, `/tmdb/person/credits`, `/tmdb/collection`, `/tmdb/details/sync`, `/tmdb/details/archive` |
| Просмотр | `/timecode/save`, `/timecode/get`, `/timecode/list`, `/timecode/batch`, `/history`, `/audio/pref/*`, `/subtitle/pref/*`, `/media/prefs/get` |
| Устройства | `/sync/create`, `/sync/verify`, `/clients`, `/client/config` |
| Служебное | `/api/version`, `/status`, `/api/status/quick`, `/traffic/*`, `/api/speedtest/*`, `/apiproxy/status`, `/apiproxy/reload`, `/msx/start.json` |

- Служебные запросы доступны только администратору. Админка — `/potate`.
- `fileId` принимается и строкой, и числом: Android-приложение шлёт число.

## Структура

```
rust/app/      сервер 2.x на Rust, карта модулей — rust/MAP.md
rust/libav/    сборка библиотек FFmpeg
rust/replay/   сверка ответов с сервером 1.x
admin/         админка, вшита в сервер
test/          проверки безопасности и API
server.js, lib/, middleware/, routes/, services/, workers/
               сервер 1.x на Node.js, с ним сверяется 2.x
```

Клиенты хранятся в других репозиториях:
- веб-клиент — [cash94.github.io/msx](https://github.com/cash94/cash94.github.io/tree/main/msx);
- Android TV и телефоны — [TorrStream-Android](https://github.com/cash94/TorrStream-Android);
- Samsung Tizen — [TorrStream-Tizen](https://github.com/cash94/TorrStream-Tizen);
- LG webOS — [TorrStream-webOS](https://github.com/cash94/TorrStream-webOS);
- Hisense Vidaa — [TorrStream-Vidaa](https://github.com/cash94/TorrStream-Vidaa).

Сервер в виде приложения для Android-телефона — [TorrStream-AndroidServer](https://github.com/cash94/TorrStream-AndroidServer).

## Сборка

Нужны Rust и библиотеки FFmpeg 7.1.3 под ту же систему:

```bash
bash rust/libav/build.sh linux-x64 <папка с исходниками FFmpeg>
cd rust/app && LIBAV_DIR=<та же папка> cargo build --release
```

Все системы собирает workflow `Build executables`. Тег `v*` выпускает версию: сборки уходят в релиз этого репозитория, а архивы для скриптов установки и описание версии — в релиз `#vidaa` репозитория `cash94.github.io`, откуда обновляются установленные серверы. Ручной запуск — только сборки. Версия задаётся в `rust/app/src/config.rs`.

## Лицензия

Код TorrStream — под лицензией [MIT](LICENSE). Лицензии вкомпонованных библиотек собраны в [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt), после смены зависимостей его обновляет `tools/third-party.py`.

В сервер вкомпонованы библиотеки [FFmpeg](https://ffmpeg.org) под LGPL 2.1+, без частей GPL. Их исходники лежат в каждом релизе, настройки сборки — в `rust/libav/build.sh`. Собрать сервер с изменённым FFmpeg можно командами выше.
