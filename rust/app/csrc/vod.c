// Поток без перезапусков: сетка сегментов на весь файл известна сразу (индекс
// ключевых кадров MKV и MP4), файл открыт один раз, перемотка — прыжок чтения.
// Какой сегмент готовить, решает src/vod.rs; каждая дорожка — свой fMP4.
// Подключается из av.c: время, звук и субтитры — те же функции.

#define VOD_SHIFT (10LL * AV_TIME_BASE)   // запас, чтобы время в tfdt не стало отрицательным
#define VOD_EPS 5000                      // метки MKV — целые миллисекунды
// Сегмент отдаётся частями. hls.js берёт часть, только увидев начало следующей,
// поэтому они короткие, а первые короче всех: кадр появляется раньше
#define VOD_PIECE(t) ((t)->cut < 3 ? AV_TIME_BASE * 3 / 10 : AV_TIME_BASE / 2)
#define VOD_FLAGS "frag_custom+default_base_moof+skip_trailer+frag_discont+"

static int vod_dts_grid(const Run *r) { return r->ic->iformat->flags & AVFMT_SEEK_TO_PTS; }  // у MP4 в индексе DTS
static int vod_at(const Run *r, int64_t v)
{
    int a = 0, b = r->ng;
    while (b - a > 1) { int m = (a + b) / 2; if (r->grid[m] <= v + VOD_EPS) a = m; else b = m; }
    return a;
}

/// Сетка: ключевые кадры не чаще 3 с. Индекса нет или в нём дыры — не наш файл
static int vod_grid(Run *r, AVStream *v)
{
    int64_t base = r->ic->start_time == AV_NOPTS_VALUE ? 0 : r->ic->start_time, last = -1;
    int n;
    if (r->ic->duration <= 0) return AVERROR_PATCHWELCOME;
    // Индекс MKV (Cues) разбирается при первом переходе. Нет его — демуксер пойдёт
    // по файлу до второго ключевого кадра, а при выключенном видео — до самого конца
    v->discard = AVDISCARD_DEFAULT;
    avformat_seek_file(r->ic, v->index, INT64_MIN, av_rescale_q(base, US, v->time_base), av_rescale_q(base, US, v->time_base), 0);
    n = avformat_index_get_entries_count(v);
    if (n < 2 || !(r->grid = av_malloc_array(n + 1, 2 * sizeof(*r->grid)))) return AVERROR_PATCHWELCOME;
    r->raw = r->grid + n + 1;
    r->base = base;
    for (int i = 0; i < n; i++) {
        const AVIndexEntry *e = avformat_index_get_entry(v, i);
        if (!(e->flags & AVINDEX_KEYFRAME)) continue;
        int64_t t = us(e->timestamp, v->time_base) - base;
        if (r->ng && t - last > 20LL * AV_TIME_BASE) return AVERROR_PATCHWELCOME;
        last = t;
        if (r->ng && t - r->grid[r->ng - 1] < 3LL * AV_TIME_BASE) continue;
        r->grid[r->ng] = r->ng ? t : FFMIN(t, 0);
        r->raw[r->ng++] = e->timestamp;
    }
    if (r->ng < 2 || r->grid[1] > 20LL * AV_TIME_BASE || r->ic->duration - last > 20LL * AV_TIME_BASE) return AVERROR_PATCHWELCOME;
    if (r->ic->duration - r->grid[r->ng - 1] < AV_TIME_BASE) r->ng--;
    return 0;
}

static void vod_close(Track *t)
{
    uint8_t *b = NULL;
    if (t->hold) av_packet_unref(t->hold);
    if (!t->fc) return;
    if (t->fc->pb) { avio_close_dyn_buf(t->fc->pb, &b); av_free(b); t->fc->pb = NULL; }
    avformat_free_context(t->fc);
    t->fc = NULL;
    t->out = NULL;
}
/// Накопленное в муксере: head — заголовок (init.mp4), иначе данные сегмента
static int vod_take(Run *r, Track *t, int head)
{
    uint8_t *b = NULL;
    int n = avio_close_dyn_buf(t->fc->pb, &b);
    t->fc->pb = NULL;
    if (n > 0) { if (head) r->h->head(r->h->user, t->id, b, n); else r->h->data(r->h->user, t->id, t->seg, b, n); }
    av_free(b);
    return avio_open_dyn_buf(&t->fc->pb);
}
static int vod_open(Run *r, Track *t, int ready)
{
    AVDictionary *o = NULL;
    AVStream *s;
    int ret;
    if ((ret = avformat_alloc_output_context2(&t->fc, NULL, "mp4", NULL)) < 0) return ret;
    if ((ret = avio_open_dyn_buf(&t->fc->pb)) < 0) return ret;
    if (!(s = t->out = avformat_new_stream(t->fc, NULL))) return AVERROR(ENOMEM);
    if ((ret = avcodec_parameters_copy(s->codecpar, t->par)) < 0) return ret;
    s->time_base = t->tb;
    s->sample_aspect_ratio = t->par->sample_aspect_ratio;
    s->avg_frame_rate = t->in->avg_frame_rate;
    s->r_frame_rate = t->in->r_frame_rate;
    t->fc->strict_std_compliance = r->strict;
    t->fc->avoid_negative_ts = AVFMT_AVOID_NEG_TS_DISABLED;
    // Заголовок AC3, DTS и подобных собирается по первому пакету
    av_dict_set(&o, "movflags", ready ? VOD_FLAGS "empty_moov" : VOD_FLAGS "delay_moov", 0);
    av_dict_set(&o, "use_editlist", "0", 0);
    ret = avformat_write_header(t->fc, &o);
    av_dict_free(&o);
    t->moov = ready;
    t->last_mux = t->delta_mux = AV_NOPTS_VALUE;
    return ret < 0 ? ret : ready ? vod_take(r, t, 1) : 0;
}
/// Кадр ждёт следующего: длительность в файле округлена, а по ней муксер
/// считает начало следующей части
static int vod_push(Track *t, int64_t next)
{
    if (!t->hold || !t->hold->data) return 0;
    if (next != AV_NOPTS_VALUE && next > t->hold->dts) t->hold->duration = next - t->hold->dts;
    int ret = av_write_frame(t->fc, t->hold);
    av_packet_unref(t->hold);
    return ret;
}
static int vod_write(Track *t, AVPacket *p)
{
    if (t->id) return av_write_frame(t->fc, p);
    if (!t->hold && !(t->hold = av_packet_alloc())) return AVERROR(ENOMEM);
    av_packet_move_ref(t->hold, p);
    return av_packet_make_refcounted(t->hold);
}
static int vod_flush(Run *r, Track *t)
{
    int ret;
    if (!t->moov) {
        if ((ret = av_write_frame(t->fc, NULL)) < 0 || (ret = vod_take(r, t, 1)) < 0) return ret;
        t->moov = 1;
    }
    if ((ret = av_write_frame(t->fc, NULL)) < 0) return ret;
    t->piece = AV_NOPTS_VALUE;
    t->cut++;
    return vod_take(r, t, 0);
}
static int vod_end(Run *r, Track *t)
{
    int ret = 0;
    if (t->seg < 0) return 0;
    if (t->live && (ret = vod_push(t, AV_NOPTS_VALUE)) < 0) return ret;
    if (t->live && t->piece != AV_NOPTS_VALUE) ret = vod_flush(r, t);
    if (ret >= 0) r->h->end(r->h->user, t->id, t->seg);
    return FFMIN(ret, 0);
}
static int vod_begin(Run *r, Track *t, int seg)
{
    t->seg = seg;
    t->cut = 0;
    t->piece = AV_NOPTS_VALUE;
    t->live = r->h->begin(r->h->user, t->id, seg);
    if (!t->live) vod_close(t);          // уже лежит: дальше — разрыв, муксер откроем заново
    return t->live && !t->fc ? vod_open(r, t, 0) : 0;
}
/// Куда идёт пакет. 0 — никуда, 1 — в текущий сегмент дорожки
static int vod_place(Run *r, Track *t, AVPacket *p)
{
    int video = !t->id, ret, n;
    int64_t dts = us(p->dts, p->time_base) - r->base, at = video && !vod_dts_grid(r) && p->pts != AV_NOPTS_VALUE ? us(p->pts, p->time_base) - r->base : dts;
    int64_t shift = av_rescale_q(VOD_SHIFT - r->base, US, p->time_base);
    if (video) {
        r->shown = dts;
        if (t->live && (ret = vod_push(t, av_rescale_q(p->dts + shift, p->time_base, t->out->time_base))) < 0) return ret;
        n = p->flags & AV_PKT_FLAG_KEY ? vod_at(r, at) : t->seg;
        if (t->seg < 0) {
            if (n < r->goal) return 0;
            if (n > r->goal) { r->missed = 1; return 0; }
        } else if (n > t->seg + 1) return AVERROR_INVALIDDATA;   // индекс врёт: кадра на границе нет
        if (n > t->seg && ((ret = vod_end(r, t)) < 0 || (ret = vod_begin(r, t, n)) < 0)) return ret;
    } else {
        n = FFMAX(vod_at(r, at), t->seg);
        if (n < r->goal) return 0;
        if (t->seg < 0 && (ret = vod_begin(r, t, r->goal)) < 0) return ret;
        while (t->seg < n) if ((ret = vod_end(r, t)) < 0 || (ret = vod_begin(r, t, t->seg + 1)) < 0) return ret;
    }
    if (!t->live) return 0;
    if (t->piece != AV_NOPTS_VALUE && dts - t->piece >= VOD_PIECE(t) && (ret = vod_flush(r, t)) < 0) return ret;
    if (t->piece == AV_NOPTS_VALUE) t->piece = dts;
    p->dts += shift;
    if (p->pts != AV_NOPTS_VALUE) p->pts += shift;
    return 1;
}

// ---------- тишина ----------
// hls.js и MediaSource стоят, пока в звуке дыра. Звук, который начался позже видео,
// кончился раньше или пропал посередине, дополняем тишиной

#define VOD_LAG (10LL * AV_TIME_BASE)     // дальше звук от видео в файле не лежит

/// Докуда звук уже отдан, в отсчётах кодера
static int64_t vod_heard(Run *r, Track *t)
{
    return t->heard ? t->head + av_audio_fifo_size(t->fifo) : av_rescale_q(r->grid[r->goal] + r->base, US, t->enc->time_base);
}
static int vod_silence(Run *r, Track *t, int64_t to)
{
    int64_t from = vod_heard(r, t);
    int ret = 0;
    while (ret >= 0 && from < to) {
        int n = FFMIN(to - from, t->enc->sample_rate);
        uint8_t *buf[2] = { 0 };
        if (av_samples_alloc(buf, NULL, 2, n, AV_SAMPLE_FMT_FLTP, 0) < 0) return AVERROR(ENOMEM);
        av_samples_set_silence(buf, 0, n, 2, AV_SAMPLE_FMT_FLTP);
        if (!av_audio_fifo_size(t->fifo)) { t->head = from; t->skew = 0; }
        ret = av_audio_fifo_write(t->fifo, (void **)buf, n);
        av_freep(&buf[0]);
        t->heard = 1;
        if (ret >= 0) ret = drain(r, t, 0);
        from += n;
    }
    return ret;
}
/// Перед кадром звука: дыра до него — тишина. 1 — его место уже занято тишиной
static int vod_gap(Run *r, Track *t, int64_t at)
{
    int64_t end = vod_heard(r, t);
    int ret = 0;
    if (t->quiet && at < end) return 1;
    if (at - end > t->enc->sample_rate / 10) ret = vod_silence(r, t, at);
    t->quiet = 0;
    t->heard = 1;
    return FFMIN(ret, 0);
}
/// Видео ушло вперёд (или файл кончился), а звука всё нет
static int vod_mute(Run *r, int64_t upto)
{
    Track *t = &r->t[1];
    int ret = 0, n;
    if (!t->in || r->t[0].seg < 0) return 0;
    if (t->enc) {
        int64_t to = av_rescale_q(upto + r->base, US, t->enc->time_base);
        if (to - vod_heard(r, t) < t->enc->sample_rate) return 0;
        t->quiet = 1;
        return vod_silence(r, t, to);
    }
    // Звук как есть тишиной не дополнить: сегмент остаётся пустым, но не ждёт
    n = vod_at(r, upto);
    if (n <= r->goal || n <= t->seg) return 0;
    if (t->seg < 0) ret = vod_begin(r, t, r->goal);
    while (ret >= 0 && t->seg < n) if ((ret = vod_end(r, t)) >= 0) ret = vod_begin(r, t, t->seg + 1);
    return ret;
}

static void vod_free(Track *t)
{
    vod_close(t);
    av_bsf_free(&t->bsf);
    avcodec_free_context(&t->dec);
    avcodec_free_context(&t->enc);
    swr_free(&t->swr);
    av_channel_layout_uninit(&t->in_layout);
    if (t->fifo) av_audio_fifo_free(t->fifo);
    avcodec_parameters_free(&t->par);
    av_packet_free(&t->hold);
    memset(t, 0, sizeof(*t));
}
static void vod_reset(Track *t)
{
    t->next_dts = t->last_mux = t->delta_mux = t->frame_pts = t->delta_dec = t->piece = AV_NOPTS_VALUE;
    t->seen = t->started = t->live = t->quiet = t->heard = 0;
    t->seg = -1;
}
/// Дорожка без муксера: декодер, фильтр и параметры выхода
static int vod_track(Run *r, Track *t, AVStream *in, int id, int copy)
{
    AVFormatContext *tmp = avformat_alloc_context();
    int ret;
    if (!tmp) return AVERROR(ENOMEM);
    t->in = in;
    ret = set_track(t, tmp, copy);
    t->id = id;
    vod_reset(t);
    if (ret >= 0 && !copy && in->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) {
        int rate = in->codecpar->sample_rate;
        ret = open_aac(r, t, rate > 0 ? rate : 48000);
    }
    if (ret >= 0) {
        t->tb = t->out->time_base;
        ret = (t->par = avcodec_parameters_alloc()) ? avcodec_parameters_copy(t->par, t->out->codecpar) : AVERROR(ENOMEM);
        if (ret >= 0) t->par->codec_tag = 0;
    }
    avformat_free_context(tmp);
    t->fc = NULL;
    t->out = NULL;
    return ret;
}

static int vod_jump(Run *r, const TsVod *j, int seg, int audio, int exact)
{
    Track *v = &r->t[0], *a = &r->t[1];
    int ret = 0;
    int64_t ts;
    r->goal = seg;
    r->missed = 0;
    vod_close(v);
    vod_reset(v);
    if (v->bsf) av_bsf_flush(v->bsf);
    if (j->nb_audio) {
        if (a->in && r->heads[a->id - 1] == 2) a->in->discard = AVDISCARD_ALL;
        vod_free(a);
        AVStream *in = nth(r->ic, AVMEDIA_TYPE_AUDIO, j->audio[audio]);
        if (!in) return AVERROR_STREAM_NOT_FOUND;
        in->discard = AVDISCARD_DEFAULT;
        if ((ret = vod_track(r, a, in, audio + 1, j->audio_copy[audio])) < 0) return ret;
    }
    for (int i = 2; i < r->nt; i++) { r->t[i].seen = 0; r->t[i].next_dts = AV_NOPTS_VALUE; avcodec_flush_buffers(r->t[i].dec); }
    r->discont = 0;
    r->last_ts = AV_NOPTS_VALUE;
    r->ic->pb->error = r->ic->pb->eof_reached = 0;
    // MP4 ищет по PTS, а в индексе DTS: просим чуть дальше, иначе попадём на кадр раньше
    ts = r->raw[seg];
    if (vod_dts_grid(r) && !exact) ts += av_rescale_q(AV_TIME_BASE / 5, US, v->in->time_base);
    return avformat_seek_file(r->ic, v->in->index, INT64_MIN, ts, ts, 0);
}
/// Заголовок дорожки звука, которая сейчас не играет: плеер попросит его первым
static int vod_head(Run *r, const TsVod *j, int k, AVPacket *p)
{
    Track t = { 0 };
    AVPacket *q = NULL;
    int ret = vod_track(r, &t, nth(r->ic, AVMEDIA_TYPE_AUDIO, j->audio[k]), k + 1, j->audio_copy[k]);
    if (ret >= 0) ret = vod_open(r, &t, !p);
    if (ret >= 0 && p) {
        if (!(q = av_packet_clone(p))) ret = AVERROR(ENOMEM);
        else {
            q->pts = q->dts = 0;
            q->stream_index = 0;
            if ((ret = av_write_frame(t.fc, q)) >= 0 && (ret = av_write_frame(t.fc, NULL)) >= 0) ret = vod_take(r, &t, 1);
        }
    }
    av_packet_free(&q);
    vod_free(&t);
    return ret;
}

int ts_vod(TsHost *h, const TsVod *j)
{
    Run r = { .copyts = 1, .last_ts = AV_NOPTS_VALUE, .h = h, .strict = j->strict };
    AVDictionary *in = NULL;
    Track *t, *subs;
    int ret, idle = 1, audio = 0, seg = 0;
    g_error[0] = 0;
    av_dict_set(&in, "analyzeduration", "30000", 0);
    av_dict_set(&in, "probesize", "150000", 0);
    av_dict_set(&in, "fflags", "+nobuffer+genpts+discardcorrupt+fastseek", 0);
    if ((ret = open_input(&r.ic, h, j->url, &in)) < 0) goto end;
    ret = AVERROR(ENOMEM);
    r.t = av_calloc(2 + j->nb_subs, sizeof(Track));
    r.heads = av_calloc(j->nb_audio + 1, 1);
    r.pkt = av_packet_alloc(); r.tmp = av_packet_alloc(); r.frame = av_frame_alloc(); r.enc_frame = av_frame_alloc();
    if (!r.t || !r.heads || !r.pkt || !r.tmp || !r.frame || !r.enc_frame) goto end;
    r.nt = 2;
    for (int i = 0; i < r.ic->nb_streams; i++) r.ic->streams[i]->discard = AVDISCARD_ALL;

    t = &r.t[0];
    AVStream *v = nth(r.ic, AVMEDIA_TYPE_VIDEO, 0);
    if (!v) { ret = AVERROR_STREAM_NOT_FOUND; goto end; }
    if ((ret = vod_grid(&r, v)) < 0) goto end;
    if ((ret = vod_track(&r, t, v, 0, 1)) < 0) goto end;
    if (j->strip_dovi) {
        if ((ret = av_bsf_list_parse_str("dovi_rpu=strip=1", &t->bsf)) < 0 || (ret = avcodec_parameters_copy(t->bsf->par_in, t->par)) < 0) goto end;
        t->bsf->time_base_in = t->tb;
        if ((ret = av_bsf_init(t->bsf)) < 0 || (ret = avcodec_parameters_copy(t->par, t->bsf->par_out)) < 0) goto end;
        t->tb = t->bsf->time_base_out;
    }
    if (j->video_tag) t->par->codec_tag = AV_RL32(j->video_tag);
    subs = &r.t[2];
    for (int i = 0; i < j->nb_subs; i++) {
        AVStream *s = nth(r.ic, AVMEDIA_TYPE_SUBTITLE, j->subs[i]);
        // Субтитры, которые не открылись, видео не мешают
        if (!s || vod_track(&r, subs, s, i, 0) < 0) { vod_free(subs); continue; }
        subs++;
        r.nt++;
    }
    for (int k = 0; k < j->nb_audio; k++) {
        AVStream *s = nth(r.ic, AVMEDIA_TYPE_AUDIO, j->audio[k]);
        if (!s) { ret = AVERROR_STREAM_NOT_FOUND; goto end; }
        if (j->audio_copy[k]) { r.heads[k] = 1; s->discard = AVDISCARD_DEFAULT; }   // 1 — ждём пакет
        else { if ((ret = vod_head(&r, j, k, NULL)) < 0) goto end; r.heads[k] = 2; }
    }
    h->grid(h->user, r.grid, r.ng, r.ic->duration);

    for (;;) {
        int go = h->next(h->user, idle, &audio);
        if (go == -2) { ret = AVERROR_EXIT; break; }
        if (go >= 0) {
            seg = go;
            r.retry = 0;
            idle = (ret = vod_jump(&r, j, seg, audio, 0)) < 0;
            if (idle) { h->ended(h->user, ret); continue; }
        }
        if (idle) continue;
        ret = av_read_frame(r.ic, r.pkt);
        if (ret == AVERROR(EAGAIN)) continue;
        if (ret < 0) {
            idle = 1;
            // Настоящий конец файла, а не прерванное чтение: дописываем хвосты
            if (h->ended(h->user, 0)) {
                for (int i = 1; i >= 0; i--) {          // звук первым: тишина равняется на видео
                    t = &r.t[i];
                    if (!t->in) continue;
                    if (t->dec) decode(&r, t, NULL); else copy_packet(&r, t, NULL);
                    if (t->fifo) { if (t->swr) resample(t, NULL); if (i) vod_mute(&r, r.ic->duration); drain(&r, t, 1); encode(&r, t, NULL); }
                    if (i && t->seg < 0) vod_begin(&r, t, r.goal);
                    while (vod_end(&r, t) >= 0 && i && t->seg >= 0 && t->seg < r.ng - 1) if (vod_begin(&r, t, t->seg + 1) < 0) break;
                    vod_close(t);
                    t->seg = -1;
                }
                h->ended(h->user, 1);
            }
            continue;
        }
        int at = r.pkt->stream_index;
        for (int k = 0; k < j->nb_audio; k++) {
            if (r.heads[k] != 1 || nth(r.ic, AVMEDIA_TYPE_AUDIO, j->audio[k])->index != at) continue;
            if (r.t[1].in && r.t[1].in->index == at) continue;   // играющая отдаст свой сама
            if (vod_head(&r, j, k, r.pkt) >= 0) { r.heads[k] = 2; r.ic->streams[at]->discard = AVDISCARD_ALL; }
        }
        ret = 0;
        for (int i = 0; i < r.nt; i++) {
            t = &r.t[i];
            if (!t->in || t->in->index != at) continue;
            fix_input(&r, t, r.pkt);
            ret = t->dec ? decode(&r, t, r.pkt) : copy_packet(&r, t, r.pkt);
            if (!i && ret >= 0 && !r.missed) ret = vod_mute(&r, r.shown - VOD_LAG);
            break;
        }
        av_packet_unref(r.pkt);
        if (r.missed) ret = r.retry++ ? AVERROR_INVALIDDATA : vod_jump(&r, j, seg, audio, 1);
        if (ret < 0) { h->ended(h->user, ret); idle = 1; }
    }
end:
    for (int i = 0; i < r.nt && r.t; i++) vod_free(&r.t[i]);
    av_packet_free(&r.pkt); av_packet_free(&r.tmp); av_frame_free(&r.frame); av_frame_free(&r.enc_frame);
    av_freep(&r.t); av_freep(&r.grid); av_freep(&r.heads);
    av_dict_free(&in);
    close_input(&r.ic);
    return ret;
}
