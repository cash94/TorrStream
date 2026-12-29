// Прослойка между сервером и libav: сведения о файле (как ffprobe) и нарезка
// HLS без отдельной программы ffmpeg. Сеть, память и пауза — на стороне Rust
// (src/av.rs). Поправки времени повторяют fftools FFmpeg 7.1: вывод тот же.
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavcodec/bsf.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/avstring.h>
#include <libavutil/bprint.h>
#include <libavutil/dovi_meta.h>
#include <libavutil/intreadwrite.h>
#include <libavutil/mathematics.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
#include <libswresample/swresample.h>

typedef struct TsHost {
    void *user;
    int (*read)(void *user, uint8_t *buf, int size);   // 0 — конец, меньше нуля — сбой
    int64_t (*seek)(void *user, int64_t pos);
    int64_t (*size)(void *user);                       // меньше нуля — неизвестен
    int (*stopped)(void *user);
    int (*wait)(void *user);                           // ждёт, пока пауза; не ноль — пора остановиться
    int (*open)(void *user, const char *name);
    int (*write)(void *user, int id, const uint8_t *buf, int size);
    void (*close)(void *user, int id);
    // Поток без перезапусков (vod.c): дорожка 0 — видео, 1 + k — звук k
    void (*grid)(void *user, const int64_t *us, int n, int64_t duration);
    int (*next)(void *user, int idle, int *audio);     // сегмент, на который прыгать; -1 — дальше, -2 — остановиться
    int (*begin)(void *user, int track, int seg);      // ноль — такой сегмент уже есть
    void (*data)(void *user, int track, int seg, const uint8_t *buf, int size);
    void (*end)(void *user, int track, int seg);
    void (*head)(void *user, int track, const uint8_t *buf, int size);
    void (*cue)(void *user, int sub, int64_t start, int64_t end, const uint8_t *text, int size);
    int (*ended)(void *user, int code);                // 0 — конец ли это файла, 1 — конец обработан, меньше нуля — сбой
} TsHost;

typedef struct TsJob {
    const char *url, *out, *segments, *var_map, *video_tag;
    double start;
    int copyts, strict, strip_dovi, hls_sub;
    int nb_audio, nb_subs;
    const int *audio, *audio_copy, *subs;
    const char *const *sub_names;
} TsJob;

typedef struct TsVod {
    const char *url, *video_tag;
    int strict, strip_dovi, nb_audio, nb_subs;
    const int *audio, *audio_copy, *subs;
} TsVod;

static _Thread_local char g_error[512];
const char *ts_error(void) { return g_error; }

static void on_log(void *p, int level, const char *fmt, va_list va)
{
    if (level > AV_LOG_ERROR) return;
    size_t n = strlen(g_error);
    if (n > sizeof(g_error) - 160) { memmove(g_error, g_error + n / 2, n - n / 2 + 1); n = strlen(g_error); }
    vsnprintf(g_error + n, sizeof(g_error) - n, fmt, va);
}
void ts_init(void) { av_log_set_level(AV_LOG_ERROR); av_log_set_callback(on_log); }

// ---------- вход ----------

static int in_read(void *o, uint8_t *buf, int n) { TsHost *h = o; int r = h->read(h->user, buf, n); return r ? (r < 0 ? AVERROR(EIO) : r) : AVERROR_EOF; }
static int64_t in_seek(void *o, int64_t pos, int whence)
{
    TsHost *h = o;
    int64_t size = -1;
    whence &= ~AVSEEK_FORCE;
    if (whence == AVSEEK_SIZE || whence == SEEK_END) {
        size = h->size(h->user);
        if (size < 0) return AVERROR(ENOSYS);
        if (whence == AVSEEK_SIZE) return size;
        pos += size;
    } else if (whence != SEEK_SET) return AVERROR(EINVAL);
    return pos < 0 ? AVERROR(EINVAL) : h->seek(h->user, pos);
}
static int in_stopped(void *o) { TsHost *h = o; return h->stopped(h->user); }
// Файл не должен открывать другие файлы
static int in_nested(AVFormatContext *s, AVIOContext **pb, const char *url, int flags, AVDictionary **o) { return AVERROR(EPERM); }

static void close_input(AVFormatContext **ic)
{
    AVIOContext *pb = *ic ? (*ic)->pb : NULL;
    avformat_close_input(ic);
    if (pb) { av_freep(&pb->buffer); avio_context_free(&pb); }
}
static int open_input(AVFormatContext **out, TsHost *h, const char *url, AVDictionary **opts)
{
    AVFormatContext *ic = avformat_alloc_context();
    uint8_t *buf = av_malloc(65536);
    AVIOContext *pb = ic && buf ? avio_alloc_context(buf, 65536, 0, h, in_read, NULL, in_seek) : NULL;
    int ret;
    if (!pb) { av_free(buf); avformat_free_context(ic); return AVERROR(ENOMEM); }
    if (h->size(h->user) < 0) pb->seekable = 0;
    ic->pb = pb;
    ic->interrupt_callback = (AVIOInterruptCB){ in_stopped, h };
    ic->io_open = in_nested;
    if ((ret = avformat_open_input(&ic, url, NULL, opts)) < 0) { av_freep(&pb->buffer); avio_context_free(&pb); return ret; }
    *out = ic;
    if ((ret = avformat_find_stream_info(ic, NULL)) < 0) close_input(out);
    return ret;
}

// ---------- сведения о файле: JSON той же формы, что у ffprobe ----------

static void j_text(AVBPrint *b, const char *s)
{
    av_bprint_chars(b, '"', 1);
    for (; *s; s++) {
        unsigned char c = *s;
        if (c == '"' || c == '\\') av_bprintf(b, "\\%c", c);
        else if (c < 32) av_bprintf(b, "\\u%04x", c);
        else av_bprint_chars(b, c, 1);
    }
    av_bprint_chars(b, '"', 1);
}
static void j_key(AVBPrint *b, const char *k)
{
    char last = b->len ? b->str[FFMIN(b->len, b->size - 1) - 1] : '{';
    if (last != '{' && last != '[') av_bprint_chars(b, ',', 1);
    if (k) { j_text(b, k); av_bprint_chars(b, ':', 1); }
}
static void j_str(AVBPrint *b, const char *k, const char *v) { if (v) { j_key(b, k); j_text(b, v); } }
static void j_int(AVBPrint *b, const char *k, int64_t v) { j_key(b, k); av_bprintf(b, "%"PRId64, v); }
static void j_num(AVBPrint *b, const char *k, int64_t v) { if (v > 0) { j_key(b, k); av_bprintf(b, "\"%"PRId64"\"", v); } }
static void j_q(AVBPrint *b, const char *k, AVRational q, char sep) { j_key(b, k); av_bprintf(b, "\"%d%c%d\"", q.num, sep, q.den); }
static void j_time(AVBPrint *b, const char *k, int64_t ts, AVRational tb) { if (ts != AV_NOPTS_VALUE) { j_key(b, k); av_bprintf(b, "\"%.6f\"", ts * av_q2d(tb)); } }
static void j_tags(AVBPrint *b, const AVDictionary *m)
{
    const AVDictionaryEntry *e = NULL;
    if (!av_dict_count(m)) return;
    j_key(b, "tags"); av_bprint_chars(b, '{', 1);
    while ((e = av_dict_iterate(m, e))) j_str(b, e->key, e->value);
    av_bprint_chars(b, '}', 1);
}
static void j_stream(AVBPrint *b, AVFormatContext *ic, AVStream *st)
{
    static const struct { int flag; const char *name; } disp[] = {
        { AV_DISPOSITION_DEFAULT, "default" }, { AV_DISPOSITION_DUB, "dub" }, { AV_DISPOSITION_ORIGINAL, "original" }, { AV_DISPOSITION_COMMENT, "comment" },
        { AV_DISPOSITION_FORCED, "forced" }, { AV_DISPOSITION_HEARING_IMPAIRED, "hearing_impaired" }, { AV_DISPOSITION_VISUAL_IMPAIRED, "visual_impaired" },
        { AV_DISPOSITION_ATTACHED_PIC, "attached_pic" },
    };
    AVCodecParameters *p = st->codecpar;
    const AVCodecDescriptor *cd = avcodec_descriptor_get(p->codec_id);
    const char *profile = avcodec_profile_name(p->codec_id, p->profile);
    char t[128];
    j_key(b, NULL); av_bprint_chars(b, '{', 1);
    j_int(b, "index", st->index);
    if (cd) { j_str(b, "codec_name", cd->name); j_str(b, "codec_long_name", cd->long_name ? cd->long_name : "unknown"); }
    if (!profile && p->profile != AV_PROFILE_UNKNOWN) { snprintf(t, sizeof(t), "%d", p->profile); profile = t; }
    j_str(b, "profile", profile);
    j_str(b, "codec_type", av_get_media_type_string(p->codec_type));
    j_str(b, "codec_tag_string", av_fourcc2str(p->codec_tag));
    snprintf(t, sizeof(t), "0x%04x", p->codec_tag); j_str(b, "codec_tag", t);
    if (p->codec_type == AVMEDIA_TYPE_VIDEO) {
        AVRational sar = av_guess_sample_aspect_ratio(ic, st, NULL), dar;
        j_int(b, "width", p->width); j_int(b, "height", p->height); j_int(b, "has_b_frames", p->video_delay);
        if (sar.num) {
            j_q(b, "sample_aspect_ratio", sar, ':');
            av_reduce(&dar.num, &dar.den, (int64_t)p->width * sar.num, (int64_t)p->height * sar.den, 1024 * 1024);
            j_q(b, "display_aspect_ratio", dar, ':');
        }
        j_str(b, "pix_fmt", av_get_pix_fmt_name(p->format)); j_int(b, "level", p->level);
        if (p->color_range != AVCOL_RANGE_UNSPECIFIED) j_str(b, "color_range", av_color_range_name(p->color_range));
        if (p->color_space != AVCOL_SPC_UNSPECIFIED) j_str(b, "color_space", av_color_space_name(p->color_space));
        if (p->color_trc != AVCOL_TRC_UNSPECIFIED) j_str(b, "color_transfer", av_color_transfer_name(p->color_trc));
        if (p->color_primaries != AVCOL_PRI_UNSPECIFIED) j_str(b, "color_primaries", av_color_primaries_name(p->color_primaries));
        if (p->chroma_location != AVCHROMA_LOC_UNSPECIFIED) j_str(b, "chroma_location", av_chroma_location_name(p->chroma_location));
        if (p->field_order != AV_FIELD_UNKNOWN) j_str(b, "field_order", p->field_order == AV_FIELD_PROGRESSIVE ? "progressive" : p->field_order == AV_FIELD_TT ? "tt" : p->field_order == AV_FIELD_BB ? "bb" : p->field_order == AV_FIELD_TB ? "tb" : "bt");
    } else if (p->codec_type == AVMEDIA_TYPE_AUDIO) {
        j_str(b, "sample_fmt", av_get_sample_fmt_name(p->format));
        j_key(b, "sample_rate"); av_bprintf(b, "\"%d\"", p->sample_rate);
        j_int(b, "channels", p->ch_layout.nb_channels);
        if (p->ch_layout.order != AV_CHANNEL_ORDER_UNSPEC && av_channel_layout_describe(&p->ch_layout, t, sizeof(t)) > 0) j_str(b, "channel_layout", t);
        j_int(b, "bits_per_sample", av_get_bits_per_sample(p->codec_id));
        j_int(b, "initial_padding", p->initial_padding);
    }
    if (ic->iformat->flags & AVFMT_SHOW_IDS) { snprintf(t, sizeof(t), "0x%x", st->id); j_str(b, "id", t); }
    j_q(b, "r_frame_rate", st->r_frame_rate, '/'); j_q(b, "avg_frame_rate", st->avg_frame_rate, '/'); j_q(b, "time_base", st->time_base, '/');
    if (st->start_time != AV_NOPTS_VALUE) j_int(b, "start_pts", st->start_time);
    j_time(b, "start_time", st->start_time, st->time_base);
    if (st->duration != AV_NOPTS_VALUE) j_int(b, "duration_ts", st->duration);
    j_time(b, "duration", st->duration, st->time_base);
    j_num(b, "bit_rate", p->bit_rate); j_num(b, "bits_per_raw_sample", p->bits_per_raw_sample); j_num(b, "nb_frames", st->nb_frames);
    j_key(b, "disposition"); av_bprint_chars(b, '{', 1);
    for (int i = 0; i < FF_ARRAY_ELEMS(disp); i++) j_int(b, disp[i].name, !!(st->disposition & disp[i].flag));
    av_bprint_chars(b, '}', 1);
    j_tags(b, st->metadata);
    if (p->nb_coded_side_data) {
        j_key(b, "side_data_list"); av_bprint_chars(b, '[', 1);
        for (int i = 0; i < p->nb_coded_side_data; i++) {
            const AVPacketSideData *sd = &p->coded_side_data[i];
            const char *name = av_packet_side_data_name(sd->type);
            j_key(b, NULL); av_bprint_chars(b, '{', 1);
            j_str(b, "side_data_type", name ? name : "unknown");
            if (sd->type == AV_PKT_DATA_DOVI_CONF) {
                const AVDOVIDecoderConfigurationRecord *d = (const void *)sd->data;
                j_int(b, "dv_version_major", d->dv_version_major); j_int(b, "dv_version_minor", d->dv_version_minor);
                j_int(b, "dv_profile", d->dv_profile); j_int(b, "dv_level", d->dv_level);
                j_int(b, "rpu_present_flag", d->rpu_present_flag); j_int(b, "el_present_flag", d->el_present_flag); j_int(b, "bl_present_flag", d->bl_present_flag);
                j_int(b, "dv_bl_signal_compatibility_id", d->dv_bl_signal_compatibility_id);
                j_str(b, "dv_md_compression", d->dv_md_compression == AV_DOVI_COMPRESSION_NONE ? "none" : d->dv_md_compression == AV_DOVI_COMPRESSION_LIMITED ? "limited" : d->dv_md_compression == AV_DOVI_COMPRESSION_EXTENDED ? "extended" : "reserved");
            } else if (sd->type == AV_PKT_DATA_AUDIO_SERVICE_TYPE) {
                j_int(b, "service_type", *(const enum AVAudioServiceType *)sd->data);
            }
            av_bprint_chars(b, '}', 1);
        }
        av_bprint_chars(b, ']', 1);
    }
    av_bprint_chars(b, '}', 1);
}

void ts_free(char *s) { av_free(s); }
int ts_probe(TsHost *h, const char *url, char **json)
{
    AVFormatContext *ic = NULL;
    AVBPrint b;
    int ret;
    g_error[0] = 0;
    if ((ret = open_input(&ic, h, url, NULL)) < 0) return ret;
    int64_t size = h->size(h->user);
    av_bprint_init(&b, 0, AV_BPRINT_SIZE_UNLIMITED);
    av_bprintf(&b, "{\"streams\":[");
    for (int i = 0; i < ic->nb_streams; i++) j_stream(&b, ic, ic->streams[i]);
    av_bprintf(&b, "],\"format\":{");
    j_int(&b, "nb_streams", ic->nb_streams); j_int(&b, "nb_programs", ic->nb_programs);
    j_str(&b, "format_name", ic->iformat->name); j_str(&b, "format_long_name", ic->iformat->long_name);
    j_time(&b, "start_time", ic->start_time, AV_TIME_BASE_Q); j_time(&b, "duration", ic->duration, AV_TIME_BASE_Q);
    j_num(&b, "size", size); j_num(&b, "bit_rate", ic->bit_rate); j_int(&b, "probe_score", ic->probe_score);
    j_tags(&b, ic->metadata);
    av_bprintf(&b, "}}");
    close_input(&ic);
    return av_bprint_finalize(&b, json);
}

// ---------- выход: каждый файл отдаётся серверу ----------

typedef struct OutFile { TsHost *h; int id; } OutFile;
static int out_write(void *o, const uint8_t *buf, int n) { OutFile *f = o; return f->h->write(f->h->user, f->id, buf, n) < 0 ? AVERROR(EIO) : n; }
static int out_open(AVFormatContext *s, AVIOContext **pb, const char *url, int flags, AVDictionary **o)
{
    TsHost *h = s->opaque;
    if (flags & AVIO_FLAG_READ) return AVERROR(ENOENT);
    OutFile *f = av_malloc(sizeof(*f));
    uint8_t *buf = av_malloc(65536);
    *pb = f && buf ? avio_alloc_context(buf, 65536, 1, f, NULL, out_write, NULL) : NULL;
    if (!*pb) { av_free(f); av_free(buf); return AVERROR(ENOMEM); }
    f->h = h;
    if ((f->id = h->open(h->user, url)) < 0) { av_free(f); av_freep(&(*pb)->buffer); avio_context_free(pb); return AVERROR(EIO); }
    return 0;
}
static int out_close(AVFormatContext *s, AVIOContext *pb)
{
    if (!pb) return 0;
    OutFile *f = pb->opaque;
    avio_flush(pb);
    int ret = pb->error;
    f->h->close(f->h->user, f->id);
    av_free(f);
    av_freep(&pb->buffer);
    avio_context_free(&pb);
    return ret;
}

// ---------- нарезка ----------

typedef struct Track {
    AVStream *in, *out;
    AVFormatContext *fc;
    AVBSFContext *bsf;
    AVCodecContext *dec, *enc;
    // время на входе (fftools/ffmpeg_demux.c)
    int wrap_done, seen;
    int64_t dts, next_dts;
    // время на выходе (fftools/ffmpeg_mux.c)
    int started;
    int64_t last_mux, delta_mux;
    // звук: время кадра декодера и очередь перед кодером
    SwrContext *swr;
    AVChannelLayout in_layout;
    int in_rate, in_fmt;
    int64_t frame_pts, frame_dur, delta_dec;
    AVAudioFifo *fifo;
    int64_t head, skew;
    // vod.c: параметры выхода, текущий сегмент (-1 — ещё не начат) и начало части
    AVCodecParameters *par;
    AVRational tb;
    int id, seg, live, moov, cut, quiet, heard;
    int64_t piece;
    AVPacket *hold;
} Track;
typedef struct Held { AVPacket *pkt; Track *t; } Held;
typedef struct Run {
    AVFormatContext *ic, *hls;
    Track *t; int nt;
    int copyts, ready;
    int64_t ts_offset, discont, last_ts;
    Held *held; int nb_held;
    AVPacket *pkt, *tmp; AVFrame *frame, *enc_frame;
    // vod.c: начала сегментов в микросекундах и в единицах индекса, цель прыжка
    TsHost *h;
    int64_t *grid, *raw, base;
    int ng, goal, missed, retry, strict;
    int64_t shown;
    uint8_t *heads;
} Run;
static int vod_place(Run *r, Track *t, AVPacket *p);
static int vod_write(Track *t, AVPacket *p);
static int vod_gap(Run *r, Track *t, int64_t at);
#define US AV_TIME_BASE_Q
static int64_t us(int64_t v, AVRational tb) { return av_rescale_q_rnd(v, tb, US, AV_ROUND_NEAR_INF | AV_ROUND_PASS_MINMAX); }

static void ts_discontinuity(Run *r, Track *t, AVPacket *p)
{
    int discont = r->ic->iformat->flags & AVFMT_TS_DISCONT, off = r->copyts;
    int64_t dts = us(p->dts, p->time_base), delta = 0;
    if (r->copyts && t->next_dts != AV_NOPTS_VALUE && discont && t->in->pts_wrap_bits < 60) {
        int64_t wrap = us(p->dts + (1LL << t->in->pts_wrap_bits), p->time_base);
        if (FFABS(wrap - t->next_dts) < FFABS(dts - t->next_dts) / 10) off = 0;
    }
    if (t->next_dts != AV_NOPTS_VALUE && !off) {
        delta = dts - t->next_dts;
        if (discont) { if (!(FFABS(delta) > 10LL * AV_TIME_BASE || dts + AV_TIME_BASE / 10 < t->dts)) delta = 0; }
        else {
            if (FFABS(delta) > 30LL * 3600 * AV_TIME_BASE) p->dts = AV_NOPTS_VALUE;
            if (p->pts != AV_NOPTS_VALUE && FFABS(us(p->pts, p->time_base) - t->next_dts) > 30LL * 3600 * AV_TIME_BASE) p->pts = AV_NOPTS_VALUE;
            delta = 0;
        }
    } else if (t->next_dts == AV_NOPTS_VALUE && !r->copyts && discont && r->last_ts != AV_NOPTS_VALUE) {
        delta = dts - r->last_ts;
        if (FFABS(delta) <= 10LL * AV_TIME_BASE) delta = 0;
    }
    if (delta) {
        int64_t d = av_rescale_q(delta, US, p->time_base);
        r->discont -= delta;
        p->dts -= d;
        if (p->pts != AV_NOPTS_VALUE) p->pts -= d;
    }
    r->last_ts = us(p->dts, p->time_base);
}

static void fix_input(Run *r, Track *t, AVPacket *p)
{
    AVStream *st = t->in;
    AVCodecParameters *par = st->codecpar;
    int bits = st->pts_wrap_bits;
    p->time_base = st->time_base;
    if (!t->wrap_done && r->ic->start_time != AV_NOPTS_VALUE && bits < 64) {
        int64_t s = av_rescale_q(r->ic->start_time, US, p->time_base), half = s + (1LL << (bits - 1));
        t->wrap_done = 1;
        if (s + (int64_t)(1ULL << bits) > s) {
            if (p->dts != AV_NOPTS_VALUE && p->dts > half) { p->dts -= 1ULL << bits; t->wrap_done = 0; }
            if (p->pts != AV_NOPTS_VALUE && p->pts > half) { p->pts -= 1ULL << bits; t->wrap_done = 0; }
        }
    }
    int64_t off = av_rescale_q(r->ts_offset, US, p->time_base) + av_rescale_q(r->discont, US, p->time_base);
    if (p->dts != AV_NOPTS_VALUE) p->dts += off;
    if (p->pts != AV_NOPTS_VALUE) p->pts += off;
    if (p->dts != AV_NOPTS_VALUE && (par->codec_type == AVMEDIA_TYPE_VIDEO || par->codec_type == AVMEDIA_TYPE_AUDIO)) ts_discontinuity(r, t, p);

    if (!t->seen) {
        t->dts = st->avg_frame_rate.num ? -par->video_delay * AV_TIME_BASE / av_q2d(st->avg_frame_rate) : 0;
        if (p->pts != AV_NOPTS_VALUE) t->dts += us(p->pts, p->time_base);
        t->seen = 1;
    }
    if (t->next_dts == AV_NOPTS_VALUE) t->next_dts = t->dts;
    if (p->dts != AV_NOPTS_VALUE) t->next_dts = us(p->dts, p->time_base);
    t->dts = t->next_dts;
    if (par->codec_type == AVMEDIA_TYPE_AUDIO && par->sample_rate) t->next_dts += (int64_t)AV_TIME_BASE * par->frame_size / par->sample_rate;
    else if (p->duration) t->next_dts += av_rescale_q(p->duration, p->time_base, US);
    else if (par->framerate.num) t->next_dts += av_rescale_q(1, av_inv_q(par->framerate), US);
}

static int mux(Run *r, Track *t, AVPacket *p)
{
    if (r->h) { int go = vod_place(r, t, p); if (go <= 0) { av_packet_unref(p); return go; } }
    AVRational tb = t->out->time_base;
    if (t->fc == r->hls && !r->ready) {
        // Заголовок ждёт параметров звука от первого раскодированного кадра
        if (av_dynarray2_add((void **)&r->held, &r->nb_held, sizeof(Held), NULL) == NULL) return AVERROR(ENOMEM);
        Held *h = &r->held[r->nb_held - 1];
        h->t = t;
        return (h->pkt = av_packet_alloc()) ? (av_packet_move_ref(h->pkt, p), 0) : AVERROR(ENOMEM);
    }
    if (t->out->codecpar->codec_type == AVMEDIA_TYPE_AUDIO && !t->enc) {
        int dur = av_get_audio_frame_duration2(t->out->codecpar, p->size);
        if (!dur) dur = t->out->codecpar->frame_size;
        p->pts = p->dts = av_rescale_delta(p->time_base, p->dts, (AVRational){ 1, t->out->codecpar->sample_rate }, dur, &t->delta_mux, tb);
        p->duration = av_rescale_q(p->duration, p->time_base, tb);
    } else av_packet_rescale_ts(p, p->time_base, tb);
    p->time_base = tb;
    if (p->dts != AV_NOPTS_VALUE && p->pts != AV_NOPTS_VALUE && p->dts > p->pts) {
        int64_t n = t->last_mux + 1;
        p->pts = p->dts = p->pts + p->dts + n - FFMIN3(p->pts, p->dts, n) - FFMAX3(p->pts, p->dts, n);
    }
    if (p->dts != AV_NOPTS_VALUE && t->last_mux != AV_NOPTS_VALUE) {
        int64_t max = t->last_mux + !(t->fc->oformat->flags & AVFMT_TS_NONSTRICT);
        if (p->dts < max) { if (p->pts >= p->dts) p->pts = FFMAX(p->pts, max); p->dts = max; }
    }
    t->last_mux = p->dts;
    p->stream_index = t->out->index;
    if (r->h) return vod_write(t, p);
    int ret = av_interleaved_write_frame(t->fc, p);
    if (t->fc != r->hls) avio_flush(t->fc->pb);
    return ret;
}

static int start_hls(Run *r, AVDictionary **opts)
{
    for (int i = 0; i < r->nt; i++) if (r->t[i].dec && r->t[i].fc == r->hls && !r->t[i].enc) return 0;
    int ret = avformat_write_header(r->hls, opts);
    if (ret < 0) return ret;
    r->ready = 1;
    for (int i = 0; i < r->nb_held; i++) {
        if (ret >= 0) ret = mux(r, r->held[i].t, r->held[i].pkt);
        av_packet_free(&r->held[i].pkt);
    }
    av_freep(&r->held);
    r->nb_held = 0;
    return FFMIN(ret, 0);
}

static int copy_packet(Run *r, Track *t, AVPacket *p)
{
    int ret;
    if (p) {
        if (!t->started && !(p->flags & AV_PKT_FLAG_KEY)) return 0;
        t->started = 1;
        if (p->dts == AV_NOPTS_VALUE) p->dts = av_rescale_q(t->dts, US, p->time_base);
        else if (t->in->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) p->pts = p->dts;
    }
    if (!t->bsf) return p ? mux(r, t, p) : 0;
    if (p) av_packet_rescale_ts(p, p->time_base, t->bsf->time_base_in);
    if ((ret = av_bsf_send_packet(t->bsf, p)) < 0) return ret;
    while ((ret = av_bsf_receive_packet(t->bsf, r->tmp)) >= 0) {
        r->tmp->time_base = t->bsf->time_base_out;
        if ((ret = mux(r, t, r->tmp)) < 0) return ret;
    }
    return ret == AVERROR(EAGAIN) || ret == AVERROR_EOF ? 0 : 0; // битый кадр не повод обрывать показ
}

static int open_aac(Run *r, Track *t, int rate)
{
    static const int rates[] = { 96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350 };
    int best = rates[0], ret;
    for (int i = 1; i < FF_ARRAY_ELEMS(rates); i++) if (FFABS(rates[i] - rate) < FFABS(best - rate)) best = rates[i];
    AVCodecContext *e = t->enc = avcodec_alloc_context3(avcodec_find_encoder(AV_CODEC_ID_AAC));
    if (!e) return AVERROR(ENOMEM);
    e->sample_rate = best;
    e->sample_fmt = AV_SAMPLE_FMT_FLTP;
    e->ch_layout = (AVChannelLayout)AV_CHANNEL_LAYOUT_STEREO;
    e->bit_rate = 256000;
    e->time_base = (AVRational){ 1, best };
    e->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    if ((ret = avcodec_open2(e, NULL, NULL)) < 0) return ret;
    t->out->time_base = e->time_base;
    t->fifo = av_audio_fifo_alloc(e->sample_fmt, 2, 8192);
    return t->fifo ? avcodec_parameters_from_context(t->out->codecpar, e) : AVERROR(ENOMEM);
}

static int encode(Run *r, Track *t, AVFrame *f)
{
    int ret = avcodec_send_frame(t->enc, f);
    if (ret < 0) return ret == AVERROR_EOF ? 0 : ret;
    while ((ret = avcodec_receive_packet(t->enc, r->tmp)) >= 0) {
        r->tmp->time_base = t->enc->time_base;
        if ((ret = mux(r, t, r->tmp)) < 0) return ret;
    }
    return ret == AVERROR(EAGAIN) || ret == AVERROR_EOF ? 0 : ret;
}
// Кодеру — ровно по frame_size отсчётов; остаток меньше кадра только в конце
static int drain(Run *r, Track *t, int end)
{
    int fs = t->enc->frame_size, ret, n;
    while ((n = av_audio_fifo_size(t->fifo)) >= fs || (end && n > 0)) {
        AVFrame *f = r->enc_frame;
        f->nb_samples = FFMIN(n, fs);
        f->format = t->enc->sample_fmt;
        f->sample_rate = t->enc->sample_rate;
        if ((ret = av_channel_layout_copy(&f->ch_layout, &t->enc->ch_layout)) < 0 || (ret = av_frame_get_buffer(f, 0)) < 0) return ret;
        av_audio_fifo_read(t->fifo, (void **)f->data, f->nb_samples);
        f->pts = t->head;
        t->head += f->nb_samples + t->skew;
        t->skew = 0;
        ret = encode(r, t, f);
        av_frame_unref(f);
        if (ret < 0) return ret;
    }
    return 0;
}
static int resample(Track *t, const AVFrame *f)
{
    int max = swr_get_out_samples(t->swr, f ? f->nb_samples : 0), n = 0;
    uint8_t *buf[2] = { 0 };
    if (max <= 0) return 0;
    if (av_samples_alloc(buf, NULL, 2, max, AV_SAMPLE_FMT_FLTP, 0) < 0) return AVERROR(ENOMEM);
    n = swr_convert(t->swr, buf, max, f ? (const uint8_t **)f->extended_data : NULL, f ? f->nb_samples : 0);
    if (n > 0) n = av_audio_fifo_write(t->fifo, (void **)buf, n);
    av_freep(&buf[0]);
    return FFMIN(n, 0);
}
static int audio_frame(Run *r, Track *t, AVFrame *f, AVRational tb)
{
    AVRational own = { 1, f->sample_rate };
    int ret;
    if (f->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) av_channel_layout_default(&f->ch_layout, f->ch_layout.nb_channels);
    if (!t->enc && (ret = open_aac(r, t, f->sample_rate)) < 0) return ret;
    if (!t->swr || t->in_rate != f->sample_rate || t->in_fmt != f->format || av_channel_layout_compare(&t->in_layout, &f->ch_layout)) {
        if (t->swr && (ret = resample(t, NULL)) < 0) return ret;
        if (t->in_rate != f->sample_rate) t->frame_pts = t->delta_dec = AV_NOPTS_VALUE;
        if ((ret = swr_alloc_set_opts2(&t->swr, &t->enc->ch_layout, t->enc->sample_fmt, t->enc->sample_rate, &f->ch_layout, f->format, f->sample_rate, 0, NULL)) < 0
            || (ret = swr_init(t->swr)) < 0 || (ret = av_channel_layout_copy(&t->in_layout, &f->ch_layout)) < 0) return ret;
        t->in_rate = f->sample_rate;
        t->in_fmt = f->format;
    }
    // audio_ts_process из fftools: метки контейнера грубее отсчётов
    int64_t pred = t->frame_pts == AV_NOPTS_VALUE ? 0 : t->frame_pts + t->frame_dur, pts = f->pts;
    if (pts == AV_NOPTS_VALUE) { pts = pred; tb = own; }
    else if (t->frame_pts != AV_NOPTS_VALUE && pts > av_rescale_q_rnd(pred, own, tb, AV_ROUND_UP)) t->delta_dec = AV_NOPTS_VALUE;
    pts = av_rescale_delta(tb, pts, own, f->nb_samples, &t->delta_dec, own);
    t->frame_pts = pts;
    t->frame_dur = f->nb_samples;

    int64_t at = av_rescale_q(pts, own, t->enc->time_base) - swr_get_delay(t->swr, t->enc->sample_rate);
    if (r->h && (ret = vod_gap(r, t, at))) return FFMIN(ret, 0);
    int n = av_audio_fifo_size(t->fifo);
    if (!n) { t->head = at; t->skew = 0; } else t->skew = at - t->head - n;
    if ((ret = resample(t, f)) < 0) return ret;
    return drain(r, t, 0);
}

static int subtitle(Run *r, Track *t, AVPacket *p)
{
    AVSubtitle s = { 0 };
    int got = 0, ret = 0, n;
    if (avcodec_decode_subtitle2(t->dec, &s, &got, p) < 0 || !got) return 0;
    if (s.pts != AV_NOPTS_VALUE && !(ret = av_new_packet(r->tmp, 1024 * 1024))) {
        AVPacket *o = r->tmp;
        int64_t pts = s.pts;
        s.pts += av_rescale_q(s.start_display_time, (AVRational){ 1, 1000 }, US);
        s.end_display_time -= s.start_display_time;
        s.start_display_time = 0;
        n = avcodec_encode_subtitle(t->enc, o->data, o->size, &s);
        if (n >= 0 && r->h) {
            int64_t at = pts - r->base;
            r->h->cue(r->h->user, t->id, at, at + av_rescale_q(s.end_display_time, (AVRational){ 1, 1000 }, US), o->data, n);
        } else if (n >= 0) {
            av_shrink_packet(o, n);
            o->time_base = US;
            o->pts = o->dts = pts;
            o->duration = av_rescale_q(s.end_display_time, (AVRational){ 1, 1000 }, US);
            ret = mux(r, t, o);
        }
        av_packet_unref(o);
    }
    avsubtitle_free(&s);
    return ret;
}

static int decode(Run *r, Track *t, AVPacket *p)
{
    if (t->dec->codec_type == AVMEDIA_TYPE_SUBTITLE) return p ? subtitle(r, t, p) : 0;
    AVRational tb = p ? p->time_base : t->in->time_base;
    int ret = avcodec_send_packet(t->dec, p);
    if (ret < 0 && ret != AVERROR_EOF) return 0;       // битый кадр звука пропускаем
    while (avcodec_receive_frame(t->dec, r->frame) >= 0) {
        ret = audio_frame(r, t, r->frame, tb);
        av_frame_unref(r->frame);
        if (ret < 0) return ret;
    }
    return 0;
}

static AVStream *nth(AVFormatContext *ic, enum AVMediaType type, int n)
{
    for (int i = 0; i < ic->nb_streams; i++) if (ic->streams[i]->codecpar->codec_type == type && n-- == 0) return ic->streams[i];
    return NULL;
}
static int set_track(Track *t, AVFormatContext *fc, int copy);
static int add_track(Run *r, AVFormatContext *fc, enum AVMediaType type, int n, int copy, Track **out)
{
    Track *t = &r->t[r->nt];
    if (!(t->in = nth(r->ic, type, n))) return AVERROR_STREAM_NOT_FOUND;
    r->nt++;
    *out = t;
    return set_track(t, fc, copy);
}
/// Вход t->in известен: декодер или копия параметров, выход — в fc
static int set_track(Track *t, AVFormatContext *fc, int copy)
{
    enum AVMediaType type = t->in->codecpar->codec_type;
    int ret;
    t->fc = fc;
    if (!(t->out = avformat_new_stream(fc, NULL))) return AVERROR(ENOMEM);
    t->next_dts = t->last_mux = t->delta_mux = t->frame_pts = t->delta_dec = AV_NOPTS_VALUE;
    t->in->discard = AVDISCARD_DEFAULT;
    if (!copy) {
        const AVCodec *c = avcodec_find_decoder(t->in->codecpar->codec_id);
        if (!c) return AVERROR_DECODER_NOT_FOUND;
        if (!(t->dec = avcodec_alloc_context3(c))) return AVERROR(ENOMEM);
        if ((ret = avcodec_parameters_to_context(t->dec, t->in->codecpar)) < 0) return ret;
        t->dec->pkt_timebase = t->in->time_base;
        t->dec->thread_count = 1;
        if ((ret = avcodec_open2(t->dec, c, NULL)) < 0 || type != AVMEDIA_TYPE_SUBTITLE) return ret;
        if (!(t->enc = avcodec_alloc_context3(avcodec_find_encoder(AV_CODEC_ID_WEBVTT)))) return AVERROR(ENOMEM);
        t->enc->time_base = US;
        t->out->time_base = (AVRational){ 1, 1000 };
        if (t->dec->subtitle_header) {
            t->enc->subtitle_header = av_mallocz(t->dec->subtitle_header_size + 1);
            if (!t->enc->subtitle_header) return AVERROR(ENOMEM);
            memcpy(t->enc->subtitle_header, t->dec->subtitle_header, t->dec->subtitle_header_size);
            t->enc->subtitle_header_size = t->dec->subtitle_header_size;
        }
        if ((ret = avcodec_open2(t->enc, NULL, NULL)) < 0) return ret;
        return avcodec_parameters_from_context(t->out->codecpar, t->enc);
    }
    AVCodecParameters *p = t->out->codecpar;
    if ((ret = avcodec_parameters_copy(p, t->in->codecpar)) < 0) return ret;
    if (type == AVMEDIA_TYPE_AUDIO && (p->codec_id == AV_CODEC_ID_AC3 || p->codec_id == AV_CODEC_ID_MP3)) p->block_align = 0;
    if (type == AVMEDIA_TYPE_VIDEO && t->in->sample_aspect_ratio.num) p->sample_aspect_ratio = t->in->sample_aspect_ratio;
    t->out->sample_aspect_ratio = p->sample_aspect_ratio;
    t->out->avg_frame_rate = t->in->avg_frame_rate;
    t->out->r_frame_rate = t->in->r_frame_rate;
    t->out->time_base = t->in->time_base;
    return 0;
}
static int add_bsf(Track *t, const char *spec)
{
    int ret = av_bsf_list_parse_str(spec, &t->bsf);
    if (ret < 0) return ret;
    if ((ret = avcodec_parameters_copy(t->bsf->par_in, t->out->codecpar)) < 0) return ret;
    t->bsf->time_base_in = t->out->time_base;
    if ((ret = av_bsf_init(t->bsf)) < 0) return ret;
    t->out->time_base = t->bsf->time_base_out;
    return avcodec_parameters_copy(t->out->codecpar, t->bsf->par_out);
}
static AVFormatContext *new_output(TsHost *h, const char *format, const char *url)
{
    AVFormatContext *fc = NULL;
    if (avformat_alloc_output_context2(&fc, NULL, format, url) < 0) return NULL;
    fc->opaque = h;
    fc->io_open = out_open;
    fc->io_close2 = out_close;
    fc->interrupt_callback = (AVIOInterruptCB){ in_stopped, h };
    fc->max_delay = 0;
    return fc;
}

int ts_hls(TsHost *h, const TsJob *j)
{
    Run r = { .copyts = j->copyts, .last_ts = AV_NOPTS_VALUE };
    AVDictionary *in = NULL, *o = NULL;
    Track *t, **map = NULL;
    int ret, nmap = 0, wrote = 0;
    g_error[0] = 0;
    av_dict_set(&in, "analyzeduration", "30000", 0);
    av_dict_set(&in, "probesize", "150000", 0);
    av_dict_set(&in, "fflags", "+nobuffer+genpts+discardcorrupt+fastseek", 0);
    if ((ret = open_input(&r.ic, h, j->url, &in)) < 0) goto end;

    int64_t at = llrint(j->start * AV_TIME_BASE), back = 0;
    if (r.ic->start_time != AV_NOPTS_VALUE) at += r.ic->start_time;
    if (!(r.ic->iformat->flags & AVFMT_SEEK_TO_PTS))
        for (int i = 0; i < r.ic->nb_streams; i++) if (r.ic->streams[i]->codecpar->video_delay) back = 3 * AV_TIME_BASE / 23;
    avformat_seek_file(r.ic, -1, INT64_MIN, at - back, at - back, 0);
    r.ts_offset = j->copyts ? 0 : -at;

    ret = AVERROR(ENOMEM);
    r.t = av_calloc(2 + j->nb_audio + j->nb_subs, sizeof(Track));
    r.pkt = av_packet_alloc(); r.tmp = av_packet_alloc(); r.frame = av_frame_alloc(); r.enc_frame = av_frame_alloc();
    r.hls = new_output(h, "hls", j->out);
    if (!r.t || !r.pkt || !r.tmp || !r.frame || !r.enc_frame || !r.hls) goto end;
    r.hls->strict_std_compliance = j->strict;
    for (int i = 0; i < r.ic->nb_streams; i++) r.ic->streams[i]->discard = AVDISCARD_ALL;

    if ((ret = add_track(&r, r.hls, AVMEDIA_TYPE_VIDEO, 0, 1, &t)) < 0) goto end;
    if (j->strip_dovi && (ret = add_bsf(t, "dovi_rpu=strip=1")) < 0) goto end;
    if (j->video_tag) t->out->codecpar->codec_tag = AV_RL32(j->video_tag);
    for (int i = 0; i < j->nb_audio; i++) if ((ret = add_track(&r, r.hls, AVMEDIA_TYPE_AUDIO, j->audio[i], j->audio_copy[i], &t)) < 0) goto end;
    if (j->hls_sub >= 0 && (ret = add_track(&r, r.hls, AVMEDIA_TYPE_SUBTITLE, j->hls_sub, 0, &t)) < 0) goto end;
    for (int i = 0; i < j->nb_subs; i++) {
        AVFormatContext *fc = new_output(h, "webvtt", j->sub_names[i]);
        if (!fc) { ret = AVERROR(ENOMEM); goto end; }
        if ((ret = add_track(&r, fc, AVMEDIA_TYPE_SUBTITLE, j->subs[i], 0, &t)) < 0) { avformat_free_context(fc); goto end; }
        if ((ret = out_open(fc, &fc->pb, fc->url, AVIO_FLAG_WRITE, NULL)) < 0 || (ret = avformat_write_header(fc, NULL)) < 0) goto end;
        avio_flush(fc->pb);
    }
    nmap = r.ic->nb_streams;
    if (!(map = av_calloc(nmap, sizeof(*map)))) { ret = AVERROR(ENOMEM); goto end; }
    for (int i = 0; i < r.nt; i++) map[r.t[i].in->index] = &r.t[i];

    av_dict_set(&o, "hls_segment_type", "fmp4", 0);
    av_dict_set(&o, "hls_fmp4_init_filename", "init.mp4", 0);
    av_dict_set(&o, "start_number", "0", 0);
    av_dict_set(&o, "hls_segment_filename", j->segments, 0);
    av_dict_set(&o, "hls_playlist_type", "event", 0);
    av_dict_set(&o, "hls_list_size", "0", 0);
    av_dict_set(&o, "hls_flags", "discont_start+append_list+omit_endlist", 0);
    av_dict_set(&o, "hls_segment_options", "movflags=+empty_moov+default_base_moof+skip_trailer+omit_tfhd_offset+frag_discont", 0);
    av_dict_set(&o, "var_stream_map", j->var_map, 0);

    while (!(ret = h->wait(h->user) ? AVERROR_EXIT : 0)) {
        if (!r.ready) {
            // Звука всё нет — берём частоту из описания дорожки, чтобы не держать видео вечно
            if (r.nb_held > 1024) for (int i = 0; i < r.nt; i++) if (r.t[i].fc == r.hls && r.t[i].dec && !r.t[i].enc
                && (ret = open_aac(&r, &r.t[i], r.t[i].in->codecpar->sample_rate > 0 ? r.t[i].in->codecpar->sample_rate : 48000)) < 0) goto end;
            if ((ret = start_hls(&r, &o)) < 0) goto end;
        }
        ret = av_read_frame(r.ic, r.pkt);
        if (ret == AVERROR(EAGAIN)) continue;
        if (ret < 0) break;
        t = r.pkt->stream_index < nmap ? map[r.pkt->stream_index] : NULL;
        if (t) {
            fix_input(&r, t, r.pkt);
            ret = t->dec ? decode(&r, t, r.pkt) : copy_packet(&r, t, r.pkt);
        } else ret = 0;
        av_packet_unref(r.pkt);
        if (ret < 0) goto end;
    }
    if (h->stopped(h->user)) { ret = AVERROR_EXIT; goto end; }
    wrote = ret;
    // Конец файла: дочищаем кодеры и последние сегменты
    for (int i = 0; i < r.nt; i++) {
        t = &r.t[i];
        ret = t->dec ? decode(&r, t, NULL) : copy_packet(&r, t, NULL);
        if (ret >= 0 && t->fifo) { if (t->swr) ret = resample(t, NULL); if (ret >= 0) ret = drain(&r, t, 1); if (ret >= 0) ret = encode(&r, t, NULL); }
        if (ret < 0) goto end;
    }
    if (!r.ready && (ret = start_hls(&r, &o)) < 0) goto end;
    ret = r.ready ? av_write_trailer(r.hls) : AVERROR_INVALIDDATA;
    if (ret >= 0 && wrote != AVERROR_EOF) ret = wrote;
end:
    if (r.hls && r.ready && ret == AVERROR_EXIT) av_write_trailer(r.hls);   // закрыть файлы: их уже никто не ждёт
    for (int i = 0; i < r.nt; i++) {
        t = &r.t[i];
        if (t->fc != r.hls) { out_close(t->fc, t->fc->pb); t->fc->pb = NULL; avformat_free_context(t->fc); }
        av_bsf_free(&t->bsf);
        avcodec_free_context(&t->dec);
        avcodec_free_context(&t->enc);
        swr_free(&t->swr);
        av_channel_layout_uninit(&t->in_layout);
        if (t->fifo) av_audio_fifo_free(t->fifo);
    }
    for (int i = 0; i < r.nb_held; i++) av_packet_free(&r.held[i].pkt);
    av_freep(&r.held);
    avformat_free_context(r.hls);
    av_packet_free(&r.pkt); av_packet_free(&r.tmp); av_frame_free(&r.frame); av_frame_free(&r.enc_frame);
    av_freep(&r.t); av_freep(&map);
    av_dict_free(&in); av_dict_free(&o);
    close_input(&r.ic);
    return ret;
}

#include "vod.c"
