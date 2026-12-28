// Окружение модуля внутри QuickJS: то же, что давала песочница прежнего
// сервера. Наружу ведут только функции __*, которые ставит modules.rs.
(function (g) {
  'use strict';
  var N = {};
  ['log', 'timer', 'fetch', 'abort', 'tmdb', 'httpGet', 'route', 'respond', 'respondBytes', 'db', 'url', 'utf8', 'text', 'encode', 'decode', 'info'].forEach(function (k) { N[k] = g['__' + k]; delete g['__' + k]; });

  function show(x) {
    if (typeof x === 'string') return x;
    if (x instanceof Error) return x.stack ? x + '\n' + x.stack : String(x);
    try { var s = JSON.stringify(x); return s === undefined ? String(x) : s; } catch (e) { return String(x); }
  }
  function logger(level) { return function () { N.log(level, Array.prototype.map.call(arguments, show).join(' ')); }; }
  g.console = { log: logger('log'), info: logger('log'), debug: logger('log'), warn: logger('warn'), error: logger('error') };

  // ---- таймеры ----
  var timers = new Map(), nextTimer = 1;
  function Timer(id) { this.id = id; }
  Timer.prototype = { unref: function () { return this; }, ref: function () { return this; }, hasRef: function () { return true; } };
  function start(fn, ms, args, every) {
    var id = nextTimer++;
    ms = Math.min(2147483647, Math.max(1, Number(ms) || 1));
    timers.set(id, { fn: fn, args: args, every: every ? ms : 0 });
    N.timer(id, ms);
    return new Timer(id);
  }
  g.setTimeout = function (fn, ms) { return start(fn, ms, Array.prototype.slice.call(arguments, 2), false); };
  g.setInterval = function (fn, ms) { return start(fn, ms, Array.prototype.slice.call(arguments, 2), true); };
  g.clearTimeout = g.clearInterval = function (t) { if (t != null) timers.delete(t instanceof Timer ? t.id : t); };
  g.queueMicrotask = function (fn) { Promise.resolve().then(fn); };

  // ---- события и отмена ----
  function Listeners() { this.map = {}; }
  Listeners.prototype = {
    on: function (n, f) { (this.map[n] = this.map[n] || []).push(f); },
    off: function (n, f) { this.map[n] = (this.map[n] || []).filter(function (x) { return x !== f; }); },
    emit: function (n, a) { var l = this.map[n] || []; l.slice().forEach(function (f) { try { f(a); } catch (e) { g.console.error(e); } }); }
  };
  function AbortSignal() { this.aborted = false; this.reason = undefined; this.onabort = null; this._l = new Listeners(); }
  AbortSignal.prototype = {
    addEventListener: function (n, f) { this._l.on(n, f); },
    removeEventListener: function (n, f) { this._l.off(n, f); },
    throwIfAborted: function () { if (this.aborted) throw this.reason; }
  };
  function named(name, text) { var e = new Error(text); e.name = name; return e; }
  function abortSignal(s, reason) {
    if (s.aborted) return;
    s.aborted = true;
    s.reason = reason === undefined ? named('AbortError', 'This operation was aborted') : reason;
    if (typeof s.onabort === 'function') s.onabort({ type: 'abort' });
    s._l.emit('abort', { type: 'abort' });
  }
  AbortSignal.timeout = function (ms) { var s = new AbortSignal(); g.setTimeout(function () { abortSignal(s, named('TimeoutError', 'The operation was aborted due to timeout')); }, ms); return s; };
  g.AbortSignal = AbortSignal;
  g.AbortController = function AbortController() { this.signal = new AbortSignal(); };
  g.AbortController.prototype.abort = function (r) { abortSignal(this.signal, r); };

  // ---- байты ----
  function bytesOf(x) {
    if (x instanceof Uint8Array) return x;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    return N.utf8(String(x));
  }
  class Buffer extends Uint8Array {
    toString(enc) { return N.encode(new Uint8Array(this), String(enc || 'utf8').toLowerCase()); }
    toJSON() { return { type: 'Buffer', data: Array.from(this) }; }
    equals(b) { return this.toString('latin1') === Buffer.from(b).toString('latin1'); }
    slice(a, b) { return this.subarray(a, b); }
    static from(x, enc) {
      var b = typeof x === 'string' ? N.decode(x, String(enc || 'utf8').toLowerCase()) : Array.isArray(x) ? Uint8Array.from(x) : bytesOf(x);
      var out = new Buffer(b.length);
      out.set(b);
      return out;
    }
    static alloc(n, fill) { var b = new Buffer(n); if (typeof fill === 'number') b.fill(fill); return b; }
    static allocUnsafe(n) { return new Buffer(n); }
    static isBuffer(x) { return x instanceof Buffer; }
    static byteLength(x, enc) { return typeof x === 'string' ? N.decode(x, String(enc || 'utf8').toLowerCase()).length : bytesOf(x).length; }
    static concat(list) {
      var n = 0, at = 0;
      list.forEach(function (b) { n += b.length; });
      var out = new Buffer(n);
      list.forEach(function (b) { out.set(b, at); at += b.length; });
      return out;
    }
  }
  g.Buffer = Buffer;
  g.TextEncoder = function TextEncoder() { this.encoding = 'utf-8'; };
  g.TextEncoder.prototype.encode = function (s) { return N.utf8(s === undefined ? '' : String(s)); };
  g.TextDecoder = function TextDecoder(label) { this.encoding = String(label || 'utf-8').toLowerCase(); };
  g.TextDecoder.prototype.decode = function (b) { return b === undefined ? '' : N.text(bytesOf(b), this.encoding); };

  // ---- адреса ----
  function form(s) { return encodeURIComponent(String(s)).replace(/%20/g, '+').replace(/[!'()~]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }
  function unform(s) { s = s.replace(/\+/g, ' '); try { return decodeURIComponent(s); } catch (e) { return s; } }
  class URLSearchParams {
    constructor(init) {
      this._p = [];
      this._changed = null;
      var self = this;
      if (init == null) return;
      if (typeof init === 'object' && typeof init[Symbol.iterator] === 'function') Array.from(init).forEach(function (p) { self._p.push([String(p[0]), String(p[1])]); });
      else if (typeof init === 'object') Object.keys(init).forEach(function (k) { self._p.push([k, String(init[k])]); });
      else String(init).replace(/^\?/, '').split('&').forEach(function (part) {
        if (!part) return;
        var i = part.indexOf('=');
        self._p.push(i < 0 ? [unform(part), ''] : [unform(part.slice(0, i)), unform(part.slice(i + 1))]);
      });
    }
    _touch() { if (this._changed) this._changed(this.toString()); }
    append(k, v) { this._p.push([String(k), String(v)]); this._touch(); }
    delete(k) { this._p = this._p.filter(function (p) { return p[0] !== String(k); }); this._touch(); }
    get(k) { var f = this._p.find(function (p) { return p[0] === String(k); }); return f ? f[1] : null; }
    getAll(k) { return this._p.filter(function (p) { return p[0] === String(k); }).map(function (p) { return p[1]; }); }
    has(k) { return this._p.some(function (p) { return p[0] === String(k); }); }
    set(k, v) {
      k = String(k);
      var i = this._p.findIndex(function (p) { return p[0] === k; });
      if (i < 0) this._p.push([k, String(v)]);
      else { this._p[i] = [k, String(v)]; this._p = this._p.filter(function (p, n) { return n <= i || p[0] !== k; }); }
      this._touch();
    }
    sort() { this._p.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; }); this._touch(); }
    forEach(f, self) { this._p.forEach(function (p) { f.call(self, p[1], p[0], this); }, this); }
    keys() { return this._p.map(function (p) { return p[0]; })[Symbol.iterator](); }
    values() { return this._p.map(function (p) { return p[1]; })[Symbol.iterator](); }
    entries() { return this._p.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    get size() { return this._p.length; }
    toString() { return this._p.map(function (p) { return form(p[0]) + '=' + form(p[1]); }).join('&'); }
  }
  g.URLSearchParams = URLSearchParams;
  function parts(href, base, field, value) {
    var r = JSON.parse(N.url(String(href), base === undefined ? '' : String(base), field || '', value === undefined ? '' : String(value)));
    if (!r) { var e = new TypeError('Invalid URL'); e.code = 'ERR_INVALID_URL'; e.input = String(href); throw e; }
    return r;
  }
  class URL {
    constructor(href, base) { this._u = parts(href, base); this._q = null; }
    get searchParams() {
      if (!this._q) {
        var self = this;
        this._q = new URLSearchParams(this._u.search);
        this._q._changed = function (s) { self._u = parts(self._u.href, undefined, 'search', s); };
      }
      return this._q;
    }
    toString() { return this._u.href; }
    toJSON() { return this._u.href; }
    static canParse(h, b) { try { parts(h, b); return true; } catch (e) { return false; } }
  }
  ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'].forEach(function (k) {
    Object.defineProperty(URL.prototype, k, {
      get: function () { return this._u[k]; },
      set: function (v) { if (k === 'origin') return; this._u = k === 'href' ? parts(v) : parts(this._u.href, undefined, k, v); if (k === 'search' || k === 'href') this._q = null; }
    });
  });
  g.URL = URL;

  // ---- запросы наружу ----
  class Headers {
    constructor(init) {
      this._h = [];
      var self = this;
      if (!init) return;
      if (init instanceof Headers) this._h = init._h.map(function (p) { return p.slice(); });
      else if (Array.isArray(init)) init.forEach(function (p) { self.append(p[0], p[1]); });
      else Object.keys(init).forEach(function (k) { self.append(k, init[k]); });
    }
    append(k, v) { this._h.push([String(k).toLowerCase(), String(v)]); }
    set(k, v) { this.delete(k); this.append(k, v); }
    delete(k) { k = String(k).toLowerCase(); this._h = this._h.filter(function (p) { return p[0] !== k; }); }
    get(k) { k = String(k).toLowerCase(); var l = this._h.filter(function (p) { return p[0] === k; }); return l.length ? l.map(function (p) { return p[1]; }).join(', ') : null; }
    has(k) { return this.get(k) !== null; }
    forEach(f) { this._h.forEach(function (p) { f(p[1], p[0]); }); }
    entries() { return this._h.map(function (p) { return p.slice(); })[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
  }
  g.Headers = Headers;
  function Response(url, status, statusText, headers, bytes) {
    this.url = url; this.status = status; this.statusText = statusText; this.ok = status >= 200 && status < 300;
    this.headers = new Headers(headers); this.bodyUsed = false; this._b = bytes;
  }
  Response.prototype = {
    _read: function () { if (this.bodyUsed) return Promise.reject(new TypeError('Body is unusable')); this.bodyUsed = true; return Promise.resolve(this._b); },
    text: function () { return this._read().then(function (b) { return N.text(b, 'utf-8'); }); },
    json: function () { return this.text().then(JSON.parse); },
    arrayBuffer: function () { return this._read().then(function (b) { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }); }
  };
  var waiting = new Map(), nextCall = 1;
  function call(start, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(signal.reason);
      var id = nextCall++;
      waiting.set(id, { resolve: resolve, reject: reject });
      if (signal) signal.addEventListener('abort', function () { if (waiting.delete(id)) { N.abort(id); reject(signal.reason); } });
      start(id);
    });
  }
  g.fetch = function (input, o) {
    o = o || {};
    return call(function (id) {
      var h = new Headers(o.headers), b = o.body;
      if (b instanceof URLSearchParams) { if (!h.has('content-type')) h.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8'); b = b.toString(); }
      else if (typeof b === 'string' && !h.has('content-type')) h.set('content-type', 'text/plain;charset=UTF-8');
      N.fetch(id, String(input && input.href || input), String(o.method || 'GET').toUpperCase(), JSON.stringify(h._h), o.redirect || 'follow', b == null ? new Uint8Array(0) : new Uint8Array(bytesOf(b)));
    }, o.signal);
  };
  function arrived(id, error, url, status, statusText, headers, bytes) {
    var w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    if (!error) return w.resolve(new Response(url, status, statusText, JSON.parse(headers), bytes));
    var e = new TypeError('fetch failed');
    e.cause = { code: error, message: error };
    w.reject(e);
  }

  // ---- маршруты ----
  var handlers = [], open = new Map();
  function compile(method) {
    return function (path) {
      var fns = Array.prototype.slice.call(arguments, 1).reduce(function (a, f) { return a.concat(f); }, []);
      if (typeof path !== 'string' || !fns.length) throw new Error('Маршрут модуля: нужен путь строкой и обработчик');
      handlers.push(fns);
      N.route(method, path);
      return app;
    };
  }
  var app = { use: function () { throw new Error('app.use в модулях не поддерживается: используйте app.get, app.post'); } };
  ['get', 'post', 'put', 'delete', 'patch', 'all'].forEach(function (m) { app[m] = compile(m.toUpperCase()); });

  function Res(id) { this._id = id; this._h = {}; this._parts = []; this._l = new Listeners(); this.statusCode = 200; this.headersSent = false; this.writableEnded = false; this.finished = false; this.destroyed = false; this.locals = {}; }
  Res.prototype = {
    on: function (n, f) { this._l.on(n, f); return this; },
    once: function (n, f) { return this.on(n, f); },
    removeListener: function (n, f) { this._l.off(n, f); return this; },
    status: function (n) { this.statusCode = n; return this; },
    setHeader: function (k, v) {
      if (k && typeof k === 'object') { Object.keys(k).forEach(function (x) { this.setHeader(x, k[x]); }, this); return this; }
      this._h[String(k).toLowerCase()] = Array.isArray(v) ? v.map(String) : String(v);
      return this;
    },
    getHeader: function (k) { return this._h[String(k).toLowerCase()]; },
    removeHeader: function (k) { delete this._h[String(k).toLowerCase()]; return this; },
    writeHead: function (n, h) { this.statusCode = n; if (h) this.setHeader(h); return this; },
    type: function (t) {
      var known = { json: 'application/json', html: 'text/html; charset=utf-8', text: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8', js: 'application/javascript; charset=utf-8', xml: 'application/xml' };
      return this.setHeader('content-type', t.indexOf('/') < 0 ? known[t] || 'application/octet-stream' : t);
    },
    write: function (x) { this.headersSent = true; this._parts.push(Buffer.from(x)); return true; },
    end: function (x) {
      if (this.writableEnded) return this;
      if (x != null) this._parts.push(Buffer.from(x));
      return this._finish(Buffer.concat(this._parts), false);
    },
    _finish: function (body, etag) {
      this.headersSent = this.writableEnded = this.finished = true;
      open.delete(this._id);
      var h = JSON.stringify(this._h);
      if (typeof body === 'string') N.respond(this._id, this.statusCode, h, body, etag); else N.respondBytes(this._id, this.statusCode, h, new Uint8Array(body), etag);
      this._l.emit('finish');
      this._l.emit('close');
      return this;
    },
    json: function (x) {
      if (this.headersSent) throw new Error('Cannot set headers after they are sent to the client');
      if (!this._h['content-type']) this.setHeader('content-type', 'application/json');
      var s = JSON.stringify(x);
      return this.send(s === undefined ? '' : s);
    },
    send: function (x) {
      if (this.headersSent) throw new Error('Cannot set headers after they are sent to the client');
      if (x == null) x = '';
      if (x instanceof Uint8Array || x instanceof ArrayBuffer) {
        if (!this._h['content-type']) this.setHeader('content-type', 'application/octet-stream');
        return this._finish(bytesOf(x), true);
      }
      if (typeof x !== 'string') return this.json(x);
      var t = this._h['content-type'] || 'text/html';
      this._h['content-type'] = t.replace(/;\s*charset=[^;]*/i, '') + '; charset=utf-8';
      return this._finish(x, true);
    },
    sendStatus: function (n) { return this.status(n).type('txt').send(String(n)); },
    redirect: function (a, b) { if (typeof a === 'string') { b = a; a = 302; } this.statusCode = a; this.setHeader('location', b); return this.type('txt').send('Redirecting to ' + b); }
  };
  Res.prototype.set = Res.prototype.header = Res.prototype.setHeader;
  Res.prototype.get = Res.prototype.getHeader;

  function failed(res, e) {
    g.console.error(e);
    if (res.headersSent) return res.end();
    res._h = {};
    res.status(500).json({ success: false, error: 'Внутренняя ошибка сервера' });
  }
  function request(id, index, text) {
    var q = JSON.parse(text), res = new Res(id), l = new Listeners();
    var req = {
      method: q.method, url: q.url, originalUrl: q.url, path: q.path, query: q.query, body: q.body, params: q.params, headers: q.headers, ip: q.ip, clientId: q.clientId,
      protocol: 'http', secure: false, aborted: false, _user: q.user,
      get: function (k) { return q.headers[String(k).toLowerCase()]; },
      on: function (n, f) { l.on(n, f); return req; },
      once: function (n, f) { l.on(n, f); return req; },
      removeListener: function (n, f) { l.off(n, f); return req; }
    };
    req.header = req.get;
    res.req = req;
    res.on('close', function () { l.emit('close'); });
    open.set(id, function () { req.aborted = true; res.destroyed = true; res._l.emit('close'); });
    var fns = handlers[index], at = 0;
    (function next(e) {
      if (e) return failed(res, e);
      var f = fns[at++];
      if (!f) return res.status(404).json({ success: false, error: 'Не найдено' });
      try { var r = f(req, res, next); if (r && typeof r.then === 'function') r.then(null, function (x) { failed(res, x); }); } catch (x) { failed(res, x); }
    })();
  }

  // ---- ctx модуля ----
  function db(op, args) {
    var r = JSON.parse(N.db(op, JSON.stringify(args)));
    if (r.error) throw new Error(r.error);
    return r.ok;
  }
  function key(k) { if (typeof k !== 'string' || !k || k.length > 200) throw new Error('ctx.db: ключ — строка от 1 до 200 символов'); return k; }
  function pack(v) {
    if (v === undefined) throw new Error('ctx.db: значение undefined');
    var t = JSON.stringify(v);
    if (N.utf8(t).length > 65536) throw new Error('ctx.db: значение больше 64 КБ');
    return t;
  }
  function unpack(t) { try { return JSON.parse(t); } catch (e) { return null; } }
  function prefix(p) { return typeof p === 'string' ? p : ''; }
  var info = JSON.parse(N.info), hooks = [], mod = { exports: {} };
  var log = { log: g.console.log, info: g.console.info, warn: g.console.warn, error: g.console.error };
  var ctx = {
    dirs: info.dirs,
    utils: {
      formatBytes: function (b) {
        if (!b) return '0 B';
        var i = Math.floor(Math.log(b) / Math.log(1024));
        return parseFloat((b / Math.pow(1024, i)).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i];
      },
      getClientId: function (req) { return req.clientId; },
      getLocalIpAddress: function () { return info.ip; }
    },
    state: { activeStreams: new Map(), version: info.version },
    httpGet: function (u) { return call(function (id) { N.httpGet(id, String(u)); }).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }); },
    tmdbGet: function (p) { return call(function (id) { N.tmdb(id, String(p)); }); },
    db: {
      get: function (k) { var t = db('get', [key(k)]); return t === null ? null : unpack(t); },
      set: function (k, v) { db('set', [key(k), pack(v)]); },
      add: function (k, v) { return db('add', [key(k), pack(v)]); },
      delete: function (k) { return db('delete', [key(k)]); },
      list: function (p, o) {
        var limit = Math.max(1, Math.min(1000, parseInt(o && o.limit, 10) || 100)), offset = Math.max(0, parseInt(o && o.offset, 10) || 0);
        return db('list', [prefix(p), limit, offset]).map(function (r) { return { key: r.key, value: unpack(r.value), updatedAt: r.updated_at }; });
      },
      count: function (p) { return db('count', [prefix(p)]); },
      transaction: function (f) {
        if (typeof f !== 'function') throw new Error('ctx.db.transaction: нужна функция');
        db('begin', []);
        var r;
        try { r = f(); } catch (e) { db('rollback', []); throw e; }
        db('commit', []);
        return r;
      }
    },
    auth: { user: function (req) { return (req && req._user) || null; } },
    log: log,
    onDestroy: function (f) { hooks.push(f); }
  };

  g.module = mod;
  g.exports = mod.exports;
  delete g.eval;
  return {
    init: function () {
      var m = mod.exports;
      if (!m || typeof m.init !== 'function') throw new Error('Модуль ' + info.name + ' не экспортирует init()');
      var r = m.init(app, ctx);
      if (r && typeof r.then === 'function') r.then(null, function (e) { g.console.error(e); });
    },
    timer: function (id) {
      var t = timers.get(id);
      if (!t) return;
      if (t.every) N.timer(id, t.every); else timers.delete(id);
      try { t.fn.apply(null, t.args); } catch (e) { g.console.error(e); }
    },
    arrived: arrived,
    request: request,
    closed: function (id) { var f = open.get(id); if (f) { open.delete(id); f(); } },
    destroy: function () {
      hooks.forEach(function (f) { try { f(); } catch (e) { g.console.error(e); } });
      try { if (typeof mod.exports.destroy === 'function') mod.exports.destroy(); } catch (e) { g.console.error(e); }
    }
  };
})(globalThis)
