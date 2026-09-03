// public-dir.js — где лежит каталог public.
//
// Ответ разный в зависимости от того, как запущен сервер, и раньше это ломалось
// молча:
//
//   node server.js         __dirname указывает в исходники, всё сходится;
//   собранный exe (pkg)    __dirname указывает ВНУТРЬ снапшота — виртуальной
//                          файловой системы, вшитой в бинарник. Внутрь сборки
//                          public намеренно не кладётся, поэтому обращение туда
//                          кончалось бы ошибкой «was not included into
//                          executable at compilation stage».
//
// Отсюда правило: в собранном exe ищем только настоящие папки на диске —
// рядом с бинарником, затем в рабочем каталоге. Снапшот кандидатом не является
// вовсе. Если ни одной папки нет, файлы берутся с зеркала (routes/proxy.js), и
// это штатный режим: index.html всё равно грузит скрипты и стили оттуда же.
//
// Рабочий каталог намеренно последний: express.static('public') раньше брал
// именно его, и стоило запустить exe из другого места (автозапуск, служба,
// ярлык) — раздача отваливалась.

const fs = require('fs');
const path = require('path');

let cached = null;

function candidates() {
    // В сборке __dirname ведёт в снапшот — там public нет и не должно быть
    const appDir = process.pkg
        ? path.dirname(process.execPath)
        : path.join(__dirname, '..');
    return [
        path.join(appDir, 'public'),
        path.join(process.cwd(), 'public')
    ];
}

/**
 * Каталог public. Проверяем по index.html: пустая папка с таким именем рядом с
 * бинарником не должна считаться найденной.
 */
function resolvePublicDir() {
    if (cached) return cached;
    const list = candidates();
    for (const dir of list) {
        try {
            if (fs.existsSync(path.join(dir, 'index.html'))) {
                cached = dir;
                return cached;
            }
        } catch (e) { /* снапшот может кидать на несуществующем пути */ }
    }
    // Ничего не нашли — отдаём последний вариант, чтобы вызывающий получил
    // осмысленную ошибку пути, а не undefined
    cached = list[list.length - 1];
    return cached;
}

module.exports = { resolvePublicDir };
