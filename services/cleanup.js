/**
 * Очистка старых данных: таймкоды, запомненные аудиодорожки и субтитры старше
 * 30 дней и неактивные клиенты (вместе с их историей — каскадом).
 *
 * Не трогаем:
 *   - file_info, пробы ffprobe, TMDB и каталоги — накапливаемые базы, им
 *     возраст не помеха;
 *   - данные учёток (clientId = data_id пользователя): учётка живёт, пока её
 *     не удалит администратор, хотя её таймкоды и дорожки старше срока
 *     удаляются, как у всех.
 *
 * Клиент считается неактивным, только если старше срока всё сразу: последний
 * визит, таймкоды, дорожки и история. lastSeen долго двигался лишь при
 * сохранении настроек TorrServer (теперь — на каждом запросе, services/clients.js),
 * и по нему одному удалились бы вполне живые устройства.
 *
 * Запуск — через минуту после старта сервера и затем раз в сутки; из админки
 * можно запустить сразу. Итог последнего запуска — в meta (cleanup_last).
 */

const RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60 * 1000;
const META_LAST = 'cleanup_last';

function createCleanupService(ctx) {
    const { repos, clientsRegistry, dirtyClients } = ctx;
    let timer = null;
    let firstTimer = null;

    function run() {
        const started = Date.now();
        const cutoff = started - RETENTION_DAYS * DAY_MS;
        let result;
        try {
            // Свежие lastSeen из памяти — в БД до выборки неактивных
            if (ctx.services.clients) ctx.services.clients.flushDirtyClients();
            const r = repos.maintenance.cleanup(cutoff);
            // Удалённые клиенты не должны вернуться из кэша сервиса клиентов
            for (const id of r.clientIds) {
                if (clientsRegistry) clientsRegistry.delete(id);
                if (dirtyClients) dirtyClients.delete(id);
            }
            result = {
                at: started, ok: true, retentionDays: RETENTION_DAYS,
                timecodes: r.timecodes, prefs: r.prefs, clients: r.clientIds.length,
                ms: Date.now() - started
            };
            if (result.timecodes || result.prefs || result.clients) {
                console.log(`🧹 Очистка старше ${RETENTION_DAYS} дней: таймкодов ${result.timecodes}, дорожек ${result.prefs}, клиентов ${result.clients}`);
            }
        } catch (e) {
            console.error('[cleanup] Ошибка очистки:', e.message);
            result = { at: started, ok: false, error: e.message, retentionDays: RETENTION_DAYS };
        }
        try { repos.meta.set(META_LAST, JSON.stringify(result)); } catch (e) { /* не критично */ }
        return result;
    }

    function last() {
        try { return JSON.parse(repos.meta.get(META_LAST) || 'null'); } catch (e) { return null; }
    }

    function start() {
        firstTimer = setTimeout(run, FIRST_RUN_DELAY_MS);
        timer = setInterval(run, DAY_MS);
    }

    function stop() {
        if (firstTimer) clearTimeout(firstTimer);
        if (timer) clearInterval(timer);
    }

    return { run, last, start, stop, RETENTION_DAYS };
}

module.exports = { createCleanupService, RETENTION_DAYS };
