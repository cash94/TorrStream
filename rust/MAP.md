# Карта переноса TorrStream 1.0.75: Node → Rust

Сборка: `rust/app` (crate `torrstream`), один файл без Node и без внешних библиотек.

| Node | Rust (`rust/app/src`) |
| --- | --- |
| `server.js`, `middleware/*` | `main.rs`, `http.rs`, `ctx.rs` |
| `lib/config.js`, `lib/public-dir.js` | `config.rs` |
| `lib/db.js`, `lib/repositories.js` | `db.rs`, `schema.sql` (запросы — в модулях, где нужны) |
| `lib/validation.js` (zod) | `zod.rs`, `schemas.rs` |
| `lib/net-address.js`, `lib/limiter.js` | `net_address.rs`, `limiter.rs` |
| `services/access.js`, `guard.js`, `accounts.js` | `access.rs`, `guard.rs`, `accounts.rs` |
| `services/clients.js`, `online.js`, `history.js`, `sync.js` | `clients.rs`, `online.rs`, `history.rs`, `sync.rs` |
| `services/timecodes.js`, `media-prefs.js`, `cleanup.js` | `timecodes.rs`, `prefs.rs`, `cleanup.rs` |
| — (только в Rust) | `user_data.rs`: выгрузка данных гостя на устройство и сверка учётки |
| `services/tmdb.js`, `api-proxy.js`, `catalogs.js`, `studios.js` | `tmdb.rs`, `api_proxy.rs`, `catalogs.rs`, `studios.rs`, `studios.json` |
| `services/smarthub.js`, `routes/trailers.js`, `search-sign.js` | `smarthub.rs`, `trailers.rs`, `search_sign.rs` |
| `services/file-info.js`, `routes/speedtest.js`, `status.js` | `file_info.rs`, `speedtest.rs`, `status.rs` |
| `services/updater.js`, `diagnostics.js`, `routes/admin.js`, `admin-ui.js` | `updater.rs`, `diagnostics.rs`, `admin.rs`, `admin_ui.rs` |
| `module-loader.js` | `modules.rs`, `prelude.js` (QuickJS, каждый модуль в своём потоке) |
| `services/hls.js`, `routes/hls.js` | `hls.rs` (плейлисты, маршруты), `av.rs` + `csrc/av.c` (libav: разбор файла, нарезка, AAC, субтитры) |
| `lib/hls-store.js` | `store.rs` |
| страницы и файлы приложения с зеркала | `front.rs` |

## Воспроизведение

FFmpeg 7.1.3 встроен библиотеками, `ffmpeg`, `ffprobe` и Node рядом не нужны. Собрать библиотеки:

    rust/libav/build.sh windows-x64 <папка>      # или linux-x64
    LIBAV_DIR=<папка> cargo build --release

Набор только LGPL (без GPL и nonfree). Библиотеки вкомпонованы статически, поэтому вместе со сборкой нужно давать
исходники FFmpeg, `rust/libav/build.sh` и объектные файлы сервера для повторной компоновки, либо открыть код сервера.

| Переменная | Что делает |
| --- | --- |
| `TORRSTREAM_STREAM_MB` | память на один поток, по умолчанию 100, не меньше 8 |
| `TORRSTREAM_MAX_STREAMS` | сколько потоков сразу; `0` выключает серверное воспроизведение (вместо модуля `hls-off`) |

## Не перенесено

- **Импорт папок JSON прежних версий** (`lib/import-json.js`): не нужен, данные уже в SQLite.

## Проверка

- `node rust/replay/compare.js <сборка>` — тот же список запросов к Node и к Rust, 5 секунд.
- `rust-anything app replay . --build "node rust/replay/run.js <сборка> {port}"` — против записанных ответов (`rust/app-cases`).
- `TORRSTREAM_BIN=<сборка> node --test "test/*.test.js"` — проверки безопасности на Rust.
- `cargo test` в `rust/app`; с `AV_SAMPLES=<папка>` ещё и сверка разбора файлов с `ffprobe` (`<файл>.json` рядом с файлом).

Стенд закрыт от сети, TMDB подставной, переменная `MODULES_DIR` указывает на папку `torrstream-modules` зеркала.
