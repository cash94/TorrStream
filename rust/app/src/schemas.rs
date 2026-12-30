//! Схемы запросов — те же, что в lib/validation.js.
use crate::zod::*;
use serde_json::json;

const ANY: usize = usize::MAX;
const MEDIA: &[&str] = &["movie", "tv"];

fn media_key() -> T { re(ANY, r"^(movie:\d{1,10}|tv:\d{1,10}:\d{1,4}:\d{1,5})$", r"/^(movie:\d{1,10}|tv:\d{1,10}:\d{1,4}:\d{1,5})$/") }
fn media_type() -> T { T::Default(Box::new(T::Enum(MEDIA)), json!("movie")) }
fn digits() -> T { re(ANY, r"^[0-9]+$", r"/^\d+$/") }
fn body_file_id() -> T { T::ToStr(Box::new(T::Or(vec![s(1, 100), int(0.0)]))) }
fn any_id() -> T { T::Or(vec![s(0, ANY), number(None)]) }
fn account_client() -> T { opt(re(ANY, r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$", "/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/")) }
fn sync_code() -> T { re(ANY, r"^[a-zA-Z0-9_-]{1,50}$", "!Некорректный код синхронизации") }

pub fn tmdb_search() -> Schema {
    vec![("query", s(1, 200)), ("year", opt(T::Or(vec![re(ANY, r"^[0-9]{4}$", r"/^\d{4}$/"), T::Lit(json!(""))]))), ("type", media_type())]
}
pub fn tmdb_id() -> Schema { vec![("id", digits()), ("type", media_type())] }
pub fn trailer_save() -> Schema {
    vec![
        ("id", num_id()), ("type", media_type()),
        ("videoId", nullish(re(ANY, r"^[0-9a-f]{32}$", "/^[0-9a-f]{32}$/"))), ("title", nullish(s(0, 300))),
    ]
}

fn num_id() -> T { T::ToStr(Box::new(T::Or(vec![digits(), int(0.0)]))) }
pub fn tmdb_season() -> Schema { vec![("id", digits()), ("seasonNumber", digits())] }
pub fn tmdb_person() -> Schema { vec![("id", digits()), ("role", opt(T::Enum(&["cast", "crew"])))] }
pub fn tmdb_parts() -> Schema { vec![("id", digits())] }
fn page() -> T { opt(re(ANY, r"^[0-9]{1,3}$", r"/^\d{1,3}$/")) }
pub fn tmdb_collection() -> Schema {
    vec![("preset", T::Enum(&["trending_week", "pop_streaming", "pop_ontv", "pop_rent", "pop_theatres", "top_movies", "top_tv", "popular_movies", "popular_tv"])), ("page", page())]
}
pub const DISCOVER_KEYS: &[&str] = &[
    "with_networks", "with_companies", "with_watch_providers", "watch_region", "with_watch_monetization_types", "with_genres",
    "without_genres", "with_keywords", "without_keywords", "with_original_language", "with_origin_country", "sort_by",
    "vote_count.gte", "vote_average.gte", "primary_release_date.gte", "primary_release_date.lte", "release_date.gte",
    "release_date.lte", "first_air_date.gte", "first_air_date.lte",
];
pub fn tmdb_discover() -> Schema {
    let mut v: Schema = vec![("type", T::Enum(MEDIA)), ("page", page())];
    for k in DISCOVER_KEYS { v.push((k, opt(re(ANY, r"^[0-9A-Za-z_.,|:-]{1,120}$", r"/^[\w.,|:-]{1,120}$/")))); }
    v
}
pub fn client_id() -> Schema { vec![("clientId", opt(s(1, 100)))] }
pub fn client_config() -> Schema {
    vec![
        ("url", opt(T::Or(vec![T::Str { min: 0, max: 500, re: Some((r#"(?i)^https?://[^\s<>"'`\\]+$"#, r#"/^https?:\/\/[^\s<>"'`\\]+$/i"#)), url: true }, T::Lit(json!(""))]))),
        ("authEnabled", opt(T::Bool)), ("login", opt(s(0, 100))), ("password", opt(s(0, 200))), ("clientId", opt(s(1, 100))),
    ]
}
pub fn history_add() -> Schema {
    vec![("tmdbId", any_id()), ("title", s(1, 500)), ("mediaType", T::Enum(MEDIA)), ("posterPath", nullish(s(0, ANY)))]
}
pub fn history_remove() -> Schema { vec![("tmdbId", any_id()), ("mediaType", T::Enum(MEDIA))] }
pub fn timecode_save() -> Schema {
    vec![
        ("clientId", s(1, 100)), ("hash", s(1, 100)), ("fileId", body_file_id()), ("timecode", number(Some(0.0))),
        ("duration", opt(number(Some(0.0)))), ("mediaKey", opt(media_key())),
    ]
}
pub fn timecode_get() -> Schema { vec![("hash", s(1, 100)), ("fileId", s(1, 100)), ("mediaKey", opt(media_key()))] }
pub fn timecode_batch() -> Schema {
    vec![("hash", s(1, 100)), ("fileIds", T::Ids), ("clientId", opt(s(1, 100))), ("mediaKeys", opt(T::Record(12, Box::new(media_key()))))]
}
pub fn audio_pref() -> Schema { vec![("hash", s(1, 100)), ("fileId", body_file_id()), ("audioTrack", int(0.0))] }
pub fn subtitle_pref() -> Schema { vec![("hash", s(1, 100)), ("fileId", body_file_id()), ("subtitleTrack", int(-1.0))] }
pub fn file_info() -> Schema { vec![("hash", s(1, 100)), ("fileId", s(1, 100)), ("torrserver", opt(T::Str { min: 1, max: 500, re: None, url: true }))] }
fn text_or_number() -> T { T::Or(vec![s(0, ANY), number(None)]) }
pub fn hls_stream() -> Schema { vec![("url", T::Str { min: 0, max: ANY, re: None, url: true })] }
pub fn hls_seek() -> Schema {
    vec![
        ("streamId", re(ANY, r"(?i)^[a-f0-9]{32}$", "/^[a-f0-9]{32}$/i")), ("seekTime", number(Some(0.0))), ("duration", opt(text_or_number())), ("sub", opt(text_or_number())),
        ("dv", opt(T::Or(vec![T::Bool, T::Lit(json!("true")), T::Lit(json!("false"))]))), ("audio", opt(text_or_number())), ("tracks", opt(T::Or(vec![T::Bool, s(0, ANY), number(None)]))),
    ]
}
pub fn hls_cleanup() -> Schema { vec![("keepFromSegment", T::Or(vec![re(ANY, r"^[0-9]+$", r"/^\d+$/"), int(0.0)]))] }
pub fn stream_pause() -> Schema { vec![("streamId", s(0, ANY))] }
pub fn sync_create() -> Schema { vec![("code", sync_code()), ("clientId", s(1, 100))] }
pub fn sync_verify() -> Schema { vec![("code", sync_code())] }
pub fn account_login() -> Schema { vec![("login", s(0, 64)), ("password", s(0, 256)), ("clientId", account_client())] }
pub fn recover_check() -> Schema { vec![("code", s(0, 32))] }
pub fn recover_reset() -> Schema { vec![("code", s(0, 32)), ("password", s(0, 256)), ("clientId", account_client())] }
pub fn traffic_month() -> Schema { vec![("month", opt(re(ANY, r"^[0-9]{4}-[0-9]{2}$", r"/^\d{4}-\d{2}$/")))] }

fn at() -> T { int(0.0) }
fn hash() -> T { s(1, 100) }
fn tmdb_num() -> T { T::ToStr(Box::new(T::Or(vec![re(10, r"^[0-9]{1,10}$", r"/^\d{1,10}$/"), int(1.0)]))) }
pub fn sync_history() -> Schema { vec![("tmdbId", tmdb_num()), ("mediaType", T::Enum(MEDIA)), ("title", s(1, 500)), ("posterPath", nullish(s(0, 500))), ("at", at())] }
pub fn sync_timecode() -> Schema { vec![("hash", hash()), ("fileId", body_file_id()), ("timecode", number(Some(0.0))), ("duration", nullish(number(Some(0.0)))), ("mediaKey", nullish(media_key())), ("at", at())] }
pub fn sync_media() -> Schema { vec![("mediaKey", media_key()), ("timecode", number(Some(0.0))), ("duration", nullish(number(Some(0.0)))), ("hash", hash()), ("fileId", body_file_id()), ("at", at())] }
pub fn sync_pref() -> Schema { vec![("hash", hash()), ("fileId", body_file_id()), ("audioTrack", nullish(int(0.0))), ("subtitleTrack", nullish(int(-1.0))), ("at", at())] }
pub fn sync_favorite() -> Schema {
    vec![("tmdbId", tmdb_num()), ("mediaType", T::Enum(MEDIA)), ("title", s(0, 500)), ("posterPath", nullish(s(0, 500))), ("voteAverage", nullish(number(None))), ("releaseDate", nullish(s(0, 30))), ("at", at())]
}
pub fn sync_removed() -> Schema { vec![("tmdbId", tmdb_num()), ("mediaType", T::Enum(MEDIA)), ("at", at())] }
pub fn popular_view() -> Schema {
    vec![("tmdbId", tmdb_num()), ("mediaType", T::Enum(MEDIA)), ("title", s(1, 200)), ("posterPath", nullish(re(200, r"^/[A-Za-z0-9._-]+$", r"/^\/[A-Za-z0-9._-]+$/")))]
}
