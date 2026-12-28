const z = require('zod');

// ============ Схемы валидации для всех маршрутов ============

// Идентификатор клиента.
//
// Переехало из lib/storage.js, где ограничение защищало от path traversal:
// ключ становился именем файла. Данные теперь в SQLite и подставляются
// параметрами, так что смысл изменился — это просто проверка, что
// идентификатор выглядит корректно и не разрастается до произвольной длины.
const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/;

function isValidKey(key) {
  return typeof key === 'string' && SAFE_KEY.test(key);
}

// Каталог
const catalogNameSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]+$/).max(50)
});

// TMDB
const tmdbSearchSchema = z.object({
  query: z.string().min(1).max(200),
  year: z.string().regex(/^\d{4}$/).or(z.literal('')).optional(),
  type: z.enum(['movie', 'tv']).default('movie')
});

const tmdbIdSchema = z.object({
  id: z.string().regex(/^\d+$/),
  type: z.enum(['movie', 'tv']).default('movie')
});

// Трейлер RuTube в кэш (routes/trailers.js). id ролика RuTube — 32 hex-символа;
// нет videoId — «искали и не нашли»
const trailerSaveSchema = z.object({
  id: z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d+$/)),
  type: z.enum(['movie', 'tv']).default('movie'),
  videoId: z.string().regex(/^[0-9a-f]{32}$/).nullable().optional(),
  title: z.string().max(300).nullable().optional()
});

const tmdbSeasonSchema = z.object({
  id: z.string().regex(/^\d+$/),
  seasonNumber: z.string().regex(/^\d+$/)
});

// Фильмография актёра. id — тот же person.id, что уже приходит клиенту
// в составе /api/tmdb/details (массив cast), так что подставить сюда что-то
// произвольное неоткуда, но путь к TMDB всё равно собирает сервер.
// role=crew — режиссёрская фильмография (карточка фильма, плитка «Режиссёр»),
// без role — актёрская, как раньше
const tmdbPersonSchema = z.object({
  id: z.string().regex(/^\d+$/),
  role: z.enum(['cast', 'crew']).optional()
});

// Состав коллекции TMDB (belongs_to_collection.id из /tmdb/details)
const tmdbCollectionPartsSchema = z.object({
  id: z.string().regex(/^\d+$/)
});

// Подборки главной страницы. Клиент присылает только ключ пресета —
// сам путь к TMDB подставляет сервер (карта TMDB_COLLECTION_PRESETS
// в routes/tmdb.js), поэтому произвольный путь в URL не попадает.
const tmdbCollectionSchema = z.object({
  preset: z.enum([
    'trending_week',
    'pop_streaming',
    'pop_ontv',
    'pop_rent',
    'pop_theatres',
    'top_movies',
    'top_tv',
    'popular_movies',
    'popular_tv'
  ]),
  page: z.string().regex(/^\d{1,3}$/).optional()
});

// Подборки TMDB discover для расширений (TS.tmdb, ряд «Студии»). Путь —
// только discover/movie или discover/tv, ключи фильтров — из этого списка,
// значения — короткие строки из букв, цифр и «.,|:-» (id через «|» или «,»,
// даты, sort_by). Остальные ключи zod отбрасывает, в URL они не попадут.
const TMDB_DISCOVER_VALUE = z.string().regex(/^[\w.,|:-]{1,120}$/).optional();
const tmdbDiscoverSchema = z.object({
  type: z.enum(['movie', 'tv']),
  page: z.string().regex(/^\d{1,3}$/).optional(),
  with_networks: TMDB_DISCOVER_VALUE,
  with_companies: TMDB_DISCOVER_VALUE,
  with_watch_providers: TMDB_DISCOVER_VALUE,
  watch_region: TMDB_DISCOVER_VALUE,
  with_watch_monetization_types: TMDB_DISCOVER_VALUE,
  with_genres: TMDB_DISCOVER_VALUE,
  without_genres: TMDB_DISCOVER_VALUE,
  with_keywords: TMDB_DISCOVER_VALUE,
  without_keywords: TMDB_DISCOVER_VALUE,
  with_original_language: TMDB_DISCOVER_VALUE,
  with_origin_country: TMDB_DISCOVER_VALUE,
  sort_by: TMDB_DISCOVER_VALUE,
  'vote_count.gte': TMDB_DISCOVER_VALUE,
  'vote_average.gte': TMDB_DISCOVER_VALUE,
  'primary_release_date.gte': TMDB_DISCOVER_VALUE,
  'primary_release_date.lte': TMDB_DISCOVER_VALUE,
  'release_date.gte': TMDB_DISCOVER_VALUE,
  'release_date.lte': TMDB_DISCOVER_VALUE,
  'first_air_date.gte': TMDB_DISCOVER_VALUE,
  'first_air_date.lte': TMDB_DISCOVER_VALUE
});

// Клиент
const clientIdSchema = z.object({
  clientId: z.string().min(1).max(100).optional()
});

const clientConfigSchema = z.object({
  url: z.string().max(500).url().regex(/^https?:\/\/[^\s<>"'`\\]+$/i).or(z.literal('')).optional(),
  authEnabled: z.boolean().optional(),
  login: z.string().max(100).optional(),
  password: z.string().max(200).optional(),
  clientId: z.string().min(1).max(100).optional()
});

// История
const historyAddSchema = z.object({
  tmdbId: z.union([z.string(), z.number()]),
  title: z.string().min(1).max(500),
  mediaType: z.enum(['movie', 'tv']),
  posterPath: z.string().nullable().optional()
});

const historyRemoveSchema = z.object({
  tmdbId: z.union([z.string(), z.number()]),
  mediaType: z.enum(['movie', 'tv'])
});

// Номер файла в раздаче в теле запроса: строкой («3», как шлёт веб) или числом
// (3, как слал встроенный плеер Android до 1.0.7 — на число здесь был 400, и
// его периодическое сохранение таймкодов не доходило вовсе). На выходе всегда
// строка: хранилище ключует записи по ней, и «3» с 3 должны попасть в одну.
const bodyFileId = z.union([
  z.string().min(1).max(100),
  z.number().int().min(0)
]).transform(String);

// Таймкод
// Фильм/серия TMDB файла: movie:<id> | tv:<id>:<сезон>:<серия> (services/timecodes.js).
// Необязателен — старые клиенты его не шлют
const mediaKey = z.string().regex(/^(movie:\d{1,10}|tv:\d{1,10}:\d{1,4}:\d{1,5})$/);

const timecodeSaveSchema = z.object({
  clientId: z.string().min(1).max(100),
  hash: z.string().min(1).max(100),
  fileId: bodyFileId,
  timecode: z.number().min(0),
  duration: z.number().min(0).optional(),
  mediaKey: mediaKey.optional()
});

const timecodeGetSchema = z.object({
  hash: z.string().min(1).max(100),
  fileId: z.string().min(1).max(100),
  mediaKey: mediaKey.optional()
});

// Батч таймкодов. mediaKeys — фильм/серия по fileId (ключ — fileId строкой)
const timecodeBatchSchema = z.object({
  hash: z.string().min(1).max(100),
  // Больше пяти тысяч файлов в раздаче отметки не нужны, а запрос на сто
  // тысяч держал бы сервер секундами
  fileIds: z.array(z.number().int().min(1)).transform((a) => a.slice(0, 5000)),
  clientId: z.string().min(1).max(100).optional(),
  mediaKeys: z.record(z.string().max(12), mediaKey).optional()
});

// Аудио предпочтения
const audioPrefSchema = z.object({
  hash: z.string().min(1).max(100),
  fileId: bodyFileId,
  audioTrack: z.number().int().min(0)
});

// Субтитры предпочтения
const subtitlePrefSchema = z.object({
  hash: z.string().min(1).max(100),
  fileId: bodyFileId,
  subtitleTrack: z.number().int().min(-1)
});

// Синхронизация
const syncCode = z.string().regex(/^[a-zA-Z0-9_-]{1,50}$/, 'Некорректный код синхронизации');
const syncCreateSchema = z.object({
  code: syncCode,
  clientId: z.string().min(1).max(100)
});

const syncVerifySchema = z.object({
  code: syncCode
});

// Учётные записи. Содержательные правила (латиница в логине, длина пароля)
// проверяет services/accounts.js — чтобы ответить человеку понятной фразой;
// здесь только типы и разумные пределы размера.
const accountClientId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/).optional();

const accountRegisterSchema = z.object({
  login: z.string().max(64),
  password: z.string().max(256),
  clientId: accountClientId
});

const accountLoginSchema = accountRegisterSchema;

const accountRecoverCheckSchema = z.object({
  code: z.string().max(32)
});

const accountRecoverResetSchema = z.object({
  code: z.string().max(32),
  password: z.string().max(256),
  clientId: accountClientId
});

// HLS stream
const hlsStreamSchema = z.object({
  url: z.string().url()
});

const hlsSeekSchema = z.object({
  streamId: z.string().regex(/^[a-f0-9]{32}$/i),
  seekTime: z.number().min(0),
  duration: z.union([z.string(), z.number()]).optional(),
  sub: z.union([z.string(), z.number()]).optional(),
  dv: z.union([z.boolean(), z.literal('true'), z.literal('false')]).optional(),
  // Режим «дорожки в потоке»: выбранная сейчас аудиодорожка и сам режим
  audio: z.union([z.string(), z.number()]).optional(),
  tracks: z.union([z.boolean(), z.string(), z.number()]).optional()
});

const hlsCleanupSchema = z.object({
  keepFromSegment: z.union([
    z.string().regex(/^\d+$/),
    z.number().int().min(0)
  ])
});

const streamPauseResumeSchema = z.object({
  streamId: z.string()
});

// Файл инфо
const fileInfoSchema = z.object({
  hash: z.string().min(1).max(100),
  fileId: z.string().min(1).max(100)
});

// Трафик
const trafficMonthSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/).optional()
});

// ============ Middleware-хелпер для валидации ============

function validate(schema, source = 'query') {
  return (req, res, next) => {
    try {
      const data = source === 'body' ? req.body :
        source === 'params' ? req.params :
          req.query;
      req.validated = schema.parse(data);
      next();
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          details: err.issues.map(e => ({
            field: e.path.join('.'),
            message: e.message
          }))
        });
      }
      next(err);
    }
  };
}

module.exports = {
  isValidKey,
  catalogNameSchema,
  tmdbSearchSchema,
  tmdbIdSchema,
  trailerSaveSchema,
  tmdbSeasonSchema,
  tmdbPersonSchema,
  tmdbCollectionPartsSchema,
  tmdbCollectionSchema,
  tmdbDiscoverSchema,
  clientIdSchema,
  clientConfigSchema,
  historyAddSchema,
  historyRemoveSchema,
  timecodeSaveSchema,
  timecodeGetSchema,
  timecodeBatchSchema,
  audioPrefSchema,
  subtitlePrefSchema,
  syncCreateSchema,
  syncVerifySchema,
  accountRegisterSchema,
  accountLoginSchema,
  accountRecoverCheckSchema,
  accountRecoverResetSchema,
  hlsStreamSchema,
  hlsSeekSchema,
  hlsCleanupSchema,
  streamPauseResumeSchema,
  fileInfoSchema,
  trafficMonthSchema,
  validate
};
