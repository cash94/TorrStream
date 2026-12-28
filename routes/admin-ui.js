const { Router } = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Страница админки /potate (папка admin/).
 *
 * Лежит в самой сборке, а не на зеркале, как раньше: у админки полные права на
 * сервер, и подменить её правкой чужого файла в сети нельзя. CSP разрешает
 * только свои скрипты и стили; встроенных нет вовсе.
 */
const CSP = [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "font-src 'self'", "connect-src 'self'",
    "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'"
].join('; ');

const FILES = {
    '/potate': ['index.html', 'text/html; charset=utf-8'],
    '/potate/app.css': ['app.css', 'text/css; charset=utf-8'],
    '/potate/app.js': ['app.js', 'application/javascript; charset=utf-8'],
    '/potate/inter-cyrillic.woff2': ['inter-cyrillic.woff2', 'font/woff2'],
    '/potate/inter-latin.woff2': ['inter-latin.woff2', 'font/woff2']
};

function createAdminUiRoutes() {
    const router = Router();
    Object.keys(FILES).forEach((url) => {
        const [name, type] = FILES[url];
        const body = fs.readFileSync(path.join(__dirname, '..', 'admin', name));
        const etag = '"' + crypto.createHash('sha1').update(body).digest('hex') + '"';
        router.get(url, (req, res) => {
            res.setHeader('Content-Security-Policy', CSP);
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('ETag', etag);
            if (req.headers['if-none-match'] === etag) return res.status(304).end();
            res.setHeader('Content-Type', type);
            res.end(body);
        });
    });
    return router;
}

module.exports = { createAdminUiRoutes };
