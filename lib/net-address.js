/**
 * Адреса: кто на самом деле прислал запрос и что за адрес (свой сервер,
 * домашняя сеть, интернет). Общее для входа (services/access.js), защиты
 * исходящих запросов (services/guard.js) и лимитов попыток.
 */
const net = require('net');

// Cloudflare (https://www.cloudflare.com/ips/): сам дописывает адрес клиента в
// X-Forwarded-For последним, поэтому его узлы пропускаем как свой прокси
const CLOUDFLARE = [
    '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
    '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
    '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
    '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
    '2a06:98c0::/29', '2c0f:f248::/32'
];

function parseRule(rule) {
    const [addr, bits] = String(rule || '').trim().split('/');
    const family = net.isIP(addr);
    if (!family) return null;
    const max = family === 4 ? 32 : 128;
    const prefix = bits === undefined ? max : Number(bits);
    if (!Number.isInteger(prefix) || prefix < 1 || prefix > max) return null;
    return { addr, prefix, type: family === 4 ? 'ipv4' : 'ipv6' };
}

function blockList(rules) {
    const list = new net.BlockList();
    for (const r of rules) {
        const p = parseRule(r);
        if (p) list.addSubnet(p.addr, p.prefix, p.type);
    }
    return list;
}

let trusted = blockList(CLOUDFLARE);

/** Свои обратные прокси сверх Cloudflare: адреса или подсети. Бросает на опечатке. */
function setTrustedProxies(rules) {
    for (const r of rules) if (!parseRule(r)) throw new Error(`Не адрес и не подсеть: ${r}`);
    trusted = blockList(CLOUDFLARE.concat(rules));
}

/** ::ffff:1.2.3.4 и ::ffff:102:304 → 1.2.3.4 */
function stripV4Mapped(ip) {
    ip = String(ip || '').replace(/^\[|\]$/g, '');
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (hex) {
        const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16);
        return [a >> 8, a & 255, b >> 8, b & 255].join('.');
    }
    return ip.replace(/^::ffff:(?=\d+\.)/i, '');
}

function isLoopback(ip) {
    ip = stripV4Mapped(ip);
    return ip === '::1' || (net.isIPv4(ip) && /^127\./.test(ip));
}

/** Частные адреса: домашняя сеть, link-local, IPv6 ULA. */
function isPrivate(ip) {
    ip = stripV4Mapped(ip);
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    }
    if (net.isIPv6(ip)) {
        const l = ip.toLowerCase();
        return /^f[cd]/.test(l) || /^fe[89ab]/.test(l);
    }
    return false;
}

/** Куда серверу нельзя ходить никогда: link-local (метаданные облаков), 0.0.0.0, мультикаст. */
function isForbiddenTarget(ip) {
    ip = stripV4Mapped(ip);
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a >= 224 || (a === 169 && b === 254);
    }
    const l = ip.toLowerCase();
    return l === '::' || /^fe[89ab]/.test(l) || /^ff/.test(l) || /^64:ff9b:/.test(l);
}

/** Внутренний адрес: сам сервер, домашняя сеть, CGNAT/Tailscale. */
function isInternalTarget(ip) {
    ip = stripV4Mapped(ip);
    if (isLoopback(ip) || isPrivate(ip)) return true;
    if (!net.isIPv4(ip)) return false;
    const [a, b] = ip.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
}

function isTrustedProxy(ip) {
    const family = net.isIP(ip);
    return isLoopback(ip) || (family !== 0 && trusted.check(ip, family === 4 ? 'ipv4' : 'ipv6'));
}

/**
 * { ip, proxied } — адрес клиента и пришёл ли запрос через обратный прокси.
 *
 * Заголовкам верим, только если собеседник — сам сервер, домашняя сеть или
 * известный прокси. X-Forwarded-For читаем справа налево: каждый прокси
 * дописывает адрес в конец, а начало списка клиент может прислать какое угодно.
 * Если за своими прокси оказался домашний адрес (докер, роутер), а левее есть
 * внешний, берём внешний: запрос из интернета не должен сойти за домашний.
 */
function clientAddress(req) {
    const peer = stripV4Mapped(req.socket && req.socket.remoteAddress);
    const xff = req.headers['x-forwarded-for'];
    const real = req.headers['x-real-ip'];
    if (!(xff || real) || !(isTrustedProxy(peer) || isPrivate(peer))) return { ip: peer, proxied: false };

    const hops = String(xff || real).split(',').map((p) => {
        const s = p.trim();
        const m = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(s) || /^\[([^\]]+)\](?::\d+)?$/.exec(s);
        return stripV4Mapped(m ? m[1] : s);
    }).filter(Boolean);
    let i = hops.length - 1;
    while (i > 0 && isTrustedProxy(hops[i])) i--;
    let ip = hops[i] || '';
    if (isPrivate(ip)) {
        for (let j = i - 1; j >= 0; j--) {
            if (net.isIP(hops[j]) && !isPrivate(hops[j]) && !isTrustedProxy(hops[j])) { ip = hops[j]; break; }
        }
    }
    return { ip: net.isIP(ip) ? ip : 'unknown', proxied: true };
}

module.exports = {
    clientAddress, setTrustedProxies, parseRule, stripV4Mapped,
    isLoopback, isPrivate, isInternalTarget, isForbiddenTarget
};
