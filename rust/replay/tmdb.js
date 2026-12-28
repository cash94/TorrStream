// Подставной TMDB: ответ зависит только от адреса запроса
const http = require('http');
const img = (n, lang, extra) => Object.assign({ file_path: `/${n}.png`, width: 500, height: 200, aspect_ratio: 2.5, iso_639_1: lang, vote_average: 5.3 }, extra);
const short = (id, kind) => kind === 'tv'
  ? { id, name: `Сериал ${id}`, original_name: `Show ${id}`, first_air_date: '2023-04-05', poster_path: `/p${id}.jpg`, backdrop_path: `/b${id}.jpg`, overview: 'Описание «сериала»', vote_average: 7.0, vote_count: 12, popularity: 3.5, genre_ids: [18, 80, 35, 9648, 10765], media_type: 'tv' }
  : { id, title: `Фильм ${id}`, original_title: `Movie ${id}`, release_date: '2024-02-03', poster_path: id % 5 ? `/p${id}.jpg` : null, backdrop_path: null, overview: '', vote_average: 6.55, vote_count: 0, popularity: 120.123, genre_ids: [28], media_type: 'movie' };
const full = (id, kind) => Object.assign(short(id, kind), {
  genres: [{ id: 18, name: 'драма', extra: 1 }], status: 'Released', runtime: kind === 'tv' ? undefined : 121, imdb_id: kind === 'tv' ? undefined : 'tt0' + id,
  number_of_seasons: 2, number_of_episodes: 20, belongs_to_collection: id === 11 ? { id: 77, name: 'Коллекция', poster_path: '/c.jpg' } : null,
  production_companies: [{ id: 1, name: 'Студия', logo_path: null, origin_country: 'RU' }], production_countries: [{ iso_3166_1: 'RU', name: 'Russia' }], spoken_languages: [{ iso_639_1: 'ru', name: 'Pусский', english_name: 'Russian' }],
  seasons: [{ id: 1, season_number: 0, episode_count: 3, air_date: null, poster_path: null, name: 'Спецматериалы', overview: '', vote_average: 0 }, { id: 2, season_number: 1, episode_count: 10, air_date: '2023-04-05', poster_path: '/s1.jpg', name: 'Сезон 1', overview: 'о', vote_average: 8 }],
  credits: {
    cast: Array.from({ length: 23 }, (_, i) => ({ id: i + 1, name: `Актёр ${i}`, character: `Роль ${i}`, profile_path: i % 2 ? null : `/a${i}.jpg`, order: i, credit_id: 'x' })),
    crew: [{ id: 50, name: 'Реж', job: 'Director', profile_path: null }, { id: 51, name: 'Сцен', job: 'Screenplay', profile_path: '/w.jpg' }, { id: 52, name: 'Опер', job: 'Camera', profile_path: null }]
  },
  videos: { results: [{ key: 'k1', name: 'Трейлер', type: 'Trailer', official: true, site: 'YouTube' }, { key: 'k2', name: 'V', type: 'Clip', official: false, site: 'Vimeo' }] },
  images: { logos: [img('en', 'en'), img('ru1', 'ru', { vote_average: 1 }), img('ru2', 'ru', { file_path: '/ru2.svg', vote_average: 9 })], posters: Array.from({ length: 12 }, (_, i) => img('po' + i, 'ru')), backdrops: [img('bb', null)] },
  similar: { results: Array.from({ length: 14 }, (_, i) => short(300 + i, kind)) }, recommendations: { results: [] },
  release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }, { iso_3166_1: 'RU', release_dates: [{ certification: '' }, { certification: '16+' }] }] },
  content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] }
});
const page = (kind, n, q) => ({ page: Number(q.get('page')) || 1, total_pages: 700, total_results: 9, results: Array.from({ length: n }, (_, i) => short(100 + i + 20 * ((Number(q.get('page')) || 1) - 1), kind || (i % 2 ? 'tv' : 'movie'))) });
function answer(u) {
  const p = u.pathname.split('/').filter(Boolean), q = u.searchParams;
  if (p.includes('404')) return [404, { success: false, status_code: 34, status_message: 'not found' }];
  if (p.includes('500')) return [500, { success: false }];
  if (q.get('query') === 'пусто') return [200, { page: 1, results: [], total_pages: 0, total_results: 0 }];
  if (p[0] === 'search') return [200, page(p[1] === 'multi' ? '' : p[1], 6, q)];
  if (p[0] === 'discover') return [200, page(p[1], 22, q)];
  if (p[0] === 'trending') return [200, page('', 22, q)];
  if (p[0] === 'collection') return [200, { id: Number(p[1]), name: 'Коллекция', overview: 'о', poster_path: '/c.jpg', backdrop_path: null, parts: [short(12, 'movie'), short(11, 'movie'), short(10, 'movie')] }];
  if (p[0] === 'person') return [200, { id: Number(p[1]), cast: [short(21, 'movie'), short(22, 'tv'), short(21, 'movie')].map((x, i) => ({ ...x, character: 'Р', popularity: 10 - i })), crew: [{ ...short(31, 'movie'), job: 'Director' }, { ...short(32, 'movie'), job: 'Producer' }] }];
  if (p[2] === 'season') return [200, { id: 9, season_number: Number(p[3]), name: 'Сезон ' + p[3], air_date: '2023-04-05', overview: 'о', poster_path: '/s.jpg', episodes: [1, 2].map((n) => ({ id: n, episode_number: n, name: `Серия ${n}`, overview: '', still_path: n === 1 ? '/e.jpg' : null, air_date: `2023-04-0${n}`, runtime: 45, vote_average: 7.25, vote_count: 3, season_number: Number(p[3]) })) }];
  if (p[2] === 'images') return [200, full(Number(p[1]), p[0]).images];
  if (p[1] === 'on_the_air' || p[0] === 'tv' && isNaN(p[1])) return [200, page('tv', 22, q)];
  if (p[0] === 'movie' && isNaN(p[1])) return [200, page('movie', 22, q)];
  if (p[0] === 'movie' || p[0] === 'tv') return [200, full(Number(p[1]), p[0])];
  return [404, { success: false }];
}
module.exports = () => new Promise((ok) => {
  const s = http.createServer((req, res) => {
    const [status, body] = answer(new URL(req.url, 'http://x'));
    res.writeHead(status, { 'content-type': 'application/json;charset=utf-8' });
    res.end(JSON.stringify(body));
  }).listen(0, '127.0.0.1', () => ok(s.address().port));
});
