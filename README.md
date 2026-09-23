# TorrStream

Сервер для просмотра торрентов на телевизорах (Hisense Vidaa, Samsung Tizen, LG webOS, Android TV) и в браузере.
Работает поверх [TorrServer](https://github.com/YouROK/TorrServer): TorrServer качает торрент, TorrStream при необходимости перекодирует его в HLS.
Кроме того, сервер отдаёт каталоги и данные TMDB, хранит таймкоды и историю просмотра, синхронизирует устройства.

```
 Телевизор / браузер / Android-приложение
            │  веб-клиент (cash94.github.io/msx)
            ▼
   TorrStream  :3000  ── ffmpeg / ffprobe / yt-dlp
            │
            ▼
   TorrServer  :8090
```

## Что умеет

- **HLS-перекодирование на лету.** То, что телевизор не играет сам (HEVC, DTS, AC3, MKV), проходит через ffmpeg. Работают перемотка, выбор аудиодорожки и субтитры. Сегменты по возможности пишутся на RAM-диск. На паузе ffmpeg приостанавливается: на Windows через `pssuspend`.
- **Каталоги и TMDB.**
  - Подборки фильмов и сериалов обновляются по расписанию.
  - Детали TMDB (описание, актёры, сезоны) кэшируются в SQLite и обновляются в фоне. Архив кэша можно выгрузить.
  - Запросы к TMDB идут через зеркала из `apiproxy.json`: `api.themoviedb.org` доступен не везде.
- **Таймкоды и история.** Позиция просмотра общая для всех клиентов: начал на телевизоре — продолжил в браузере или на Android. Выбранная озвучка и субтитры тоже запоминаются.
- **Синхронизация устройств** по коду.
- **Модули** подгружаются из реестра без обновления сервера: трейлеры, подборки Кинопоиска, пропуск заставок (skip-intro) и т. д. (см. ниже).
- **Служебное.** YouTube через yt-dlp, учёт трафика по клиентам, тест скорости до TorrServer.

## Установка

Готовые сборки лежат в релизе [`#vidaa`](https://github.com/cash94/cash94.github.io/releases/tag/%23vidaa) репозитория `cash94.github.io`:

| Архив | Внутри |
|---|---|
| `TorrStream-windows.zip` | `TorrStream-windows-x64.exe`, `pssuspend.exe` |
| `TorrStream-linux.zip` | `TorrStream-linux-amd64`, `TorrStream-linux-arm64` |
| `TorrStream-macos.zip` | `TorrStream-macos-x64`, `TorrStream-macos-arm64` |

Устанавливать удобнее скриптами из того же репозитория:

| Система | Скрипт |
|---|---|
| Windows | `TorrStream_install.bat`, обновление — `TorrStream_update.bat` |
| Linux | `install_vidaa.sh` |
| macOS | `install_macos_vidaa.sh` |

Сборка под Apple Silicon выходит неподписанной. `install_macos_vidaa.sh` подписывает её ad-hoc через `codesign`.

После запуска в консоли появится адрес вида `http://192.168.1.10:3000`. Его вводят в приложении TorrStream или в MSX на телевизоре.

## Запуск из исходников

Нужен **Node.js 24+**: сервер использует встроенный `node:sqlite`.

```bash
npm ci
npm start
```

Где сервер по умолчанию ищет внешние программы:

| Система | ffmpeg, ffprobe, yt-dlp | TorrServer |
|---|---|---|
| Windows | `C:\Vidaa\ffmpeg` | `C:\Vidaa\TorrServer-windows-amd64.exe` |
| Linux и macOS | `/opt/Vidaa/ffmpeg` | `/opt/Vidaa/TorrServer` |

Пути меняются переменными окружения.

## Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `PORT` | `3000` | порт сервера |
| `TORRSTREAM_HOME` | `~/.videoloop-server` | рабочая папка: база, модули, кэши |
| `TORRSTREAM_DB` | `$TORRSTREAM_HOME/videoloop.db` | файл SQLite |
| `HLS_DIR` | RAM-диск, если есть (см. ниже), иначе `$TORRSTREAM_HOME/hls` | сегменты HLS |
| `VIDAA_BIN_DIR` | `C:\Vidaa\ffmpeg` / `/opt/Vidaa/ffmpeg` | папка с ffmpeg, ffprobe, yt-dlp, pssuspend |
| `FFMPEG_PATH`, `FFPROBE_PATH`, `YT_DLP_PATH` | из `VIDAA_BIN_DIR` | пути к отдельным программам |
| `PSSUSPEND_PATH` | из `VIDAA_BIN_DIR` | только Windows: пауза ffmpeg |
| `TORRSERVER_PATH` | см. выше | исполняемый файл TorrServer |
| `TMDB_API_KEY` | берётся из `apiproxy.json` | свой ключ TMDB |
| `API_PROXY_CONFIG_URL` | `https://cash94.github.io/apiproxy.json` | зеркала TMDB и адреса внешних API |
| `TMDB_CACHE_REFRESH` | — | `1` — обновить кэш TMDB при старте |
| `TORRSTREAM_ADMIN_TOKEN` | `videoloop-admin` | токен служебных запросов (заголовок `x-admin-token`); **на публичном сервере поменять обязательно** |

Какой RAM-диск ищется для HLS:

| Система | RAM-диск |
|---|---|
| Windows | `R:\TorrStreamHLS` |
| macOS | `/Volumes/VidaaRAMDisk`; если его нет, сервер пробует создать |
| Linux | `/mnt/hls-ram` (tmpfs) |

## Модули

`module-loader.js` каждые 30 минут читает реестр `https://cash94.github.io/registry.json`. Новые модули он ставит в `$TORRSTREAM_HOME/modules`, установленные обновляет. Модуль выполняется в песочнице `vm` с ограниченным набором глобальных объектов.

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

- Запросы, которые меняют общие данные (синхронизация деталей TMDB, перезагрузка `apiproxy`), требуют заголовок `x-admin-token`.
- Входные данные проверяются схемами zod в `lib/validation.js`.
- `fileId` принимается и строкой, и числом: Android-приложение шлёт число.

## Структура

```
server.js          точка входа: Express, маршруты, выбор папки HLS, запуск
module-loader.js   загрузка и обновление модулей из реестра
windows-pause.js   пауза/возобновление процесса ffmpeg на Windows (pssuspend)
lib/               конфигурация, SQLite (db, repositories), валидация, LRU-кэш
middleware/        client-id, учёт трафика, require-admin, обработчик ошибок
routes/            HTTP-маршруты — тонкий слой над services/
services/          логика: HLS, TMDB, каталоги, таймкоды, синхронизация, прокси API
workers/           worker_threads: загрузка каталогов, импорт TMDB
```

Клиенты хранятся в других репозиториях:
- веб-клиент — в `cash94.github.io/msx`;
- Android-приложение — в [cash94/TorrStream-Android](https://github.com/cash94/TorrStream-Android).

## Сборка релиза

Сборщик — [pkg](https://github.com/yao-pkg/pkg) (`@yao-pkg/pkg@6.19.0`), цель — Node 24.

Сборка под Windows:

```bash
npx -y @yao-pkg/pkg@6.19.0 server.js --targets node24-win-x64 --output dist/TorrStream-windows-x64.exe
```

Linux и macOS собираются на Windows кросс-сборкой, байткод при этом нужно отключить — иначе сборка не идёт:

```bash
npx -y @yao-pkg/pkg@6.19.0 server.js --no-bytecode --public --public-packages '*' \
  --targets node24-linux-x64 --output dist/TorrStream-linux-amd64
```

Так же собираются `linux-arm64`, `macos-x64` и `macos-arm64`.

Workflow `Build executables` в Actions запускается вручную: собирает бинарники на родных платформах и проверяет, что они запускаются. Артефакты хранятся 2 дня — квота приватного репозитория небольшая.

Версия задаётся в `server.js` (`const version = 'TorrStream.1.0.N'`). Она должна совпадать с `currentVersion` в `msx/js/config.js` клиента, иначе клиент покажет «Требуется обновить TorrStream».
