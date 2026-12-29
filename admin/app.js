/*
 * Админка TorrStream (/potate).
 *
 * Разметка — только через h(): значения становятся текстом, а не HTML, поэтому
 * имя файла или браузер клиента не могут принести сюда свой код. Строгая CSP
 * (routes/admin-ui.js) запрещает и встроенные скрипты, и чужие адреса. Вход
 * держит HttpOnly-cookie сервера — токена у страницы нет.
 */
(function () {
  'use strict';

  // ==================== РАЗМЕТКА ====================

  function add(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { add(el, c); }); return; }
    el.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
  }

  /** h('button', { class: 'primary', onclick: f }, 'Сохранить') */
  function h(tag, props) {
    var el = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      var v = props[k];
      if (v === null || v === undefined || v === false) return;
      if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
      else el.setAttribute(k === 'cls' ? 'class' : k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }

  function fill(el) {
    el.textContent = '';
    for (var i = 1; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }

  var SVG = 'http://www.w3.org/2000/svg';
  function svg(tag, props) {
    var el = document.createElementNS(SVG, tag);
    Object.keys(props).forEach(function (k) { el.setAttribute(k, props[k]); });
    for (var i = 2; i < arguments.length; i++) el.appendChild(arguments[i]);
    return el;
  }
  var ICONS = {
    overview: 'M3.5 5h17v11.5h-17zM9 20h6', streams: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM10.2 8.6v6.8l5.2-3.4z',
    online: 'M12 11.2a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6zM8.2 15.8a5.4 5.4 0 0 1 0-7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.3 18.7a9.5 9.5 0 0 1 0-13.4M18.7 5.3a9.5 9.5 0 0 1 0 13.4',
    devices: 'M10.5 15.5H3V5h15.5v3M6.5 19.5h4M14 11h7v9h-7z', access: 'M5.5 11h13v9h-13zM8.5 11V8a3.5 3.5 0 0 1 7 0v3M12 14.5v2',
    traffic: 'M5 20v-6M12 20V4M19 20v-10', catalogs: 'M12 3.5 21 8l-9 4.5L3 8zM3 12.2l9 4.5 9-4.5M3 16.4l9 4.5 9-4.5',
    modules: 'M4 4h6.5v6.5H4zM13.5 13.5H20V20h-6.5zM4 13.5h6.5V20H4zM16.75 4v6.5M13.5 7.25H20', settings: 'M4 8h7M17 8h3M4 16h3M13 16h7M14 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM10 13.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
    diagnostics: 'M3 12h4l3-7.5 4 15 3-7.5h4', update: 'M12 3.5v11.5M7.5 10.5 12 15l4.5-4.5M4.5 20h15', more: 'M4 7h16M4 12h16M4 17h16'
  };
  function icon(name) { return svg('svg', { 'class': 'ico', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, svg('path', { d: ICONS[name] })); }

  // ==================== СЛОВА И ЧИСЛА ====================

  function plural(n, one, few, many) {
    var a = Math.abs(n) % 100, b = a % 10;
    var w = a > 10 && a < 20 ? many : b === 1 ? one : b > 1 && b < 5 ? few : many;
    return num(n) + ' ' + w;
  }
  /** 38836 → «38 836» */
  function num(n) { return String(n).replace(/\B(?=(\d{3})+$)/g, '\u00a0'); }
  function bytes(n) {
    if (!n) return '0 Б';
    var u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'], i = Math.min(4, Math.floor(Math.log(n) / Math.log(1024)));
    var v = n / Math.pow(1024, i);
    return (v < 10 && i ? v.toFixed(1).replace('.', ',') : Math.round(v)) + ' ' + u[i];
  }
  /** «107.64 MB», «2.87» от сервера → «108 МБ», «3» */
  function neat(s) {
    var u = { B: 'Б', KB: 'КБ', MB: 'МБ', GB: 'ГБ', TB: 'ТБ' }, p = String(s).split(' '), v = parseFloat(p[0]);
    if (isNaN(v)) return String(s);
    return (v && v < 10 && p[1] && p[1] !== 'B' ? v.toFixed(1).replace('.', ',') : Math.round(v)) + (p[1] ? ' ' + (u[p[1]] || p[1]) : '');
  }
  function date(ts) {
    return ts ? new Date(ts).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : 'нет данных';
  }
  function ago(ts) {
    if (!ts) return 'никогда';
    var m = Math.floor((Date.now() - ts) / 60000);
    if (m < 2) return 'только что';
    if (m < 60) return plural(m, 'минуту', 'минуты', 'минут') + ' назад';
    if (m < 1440) return plural(Math.floor(m / 60), 'час', 'часа', 'часов') + ' назад';
    if (m < 43200) return plural(Math.floor(m / 1440), 'день', 'дня', 'дней') + ' назад';
    return new Date(ts).toLocaleDateString('ru-RU');
  }
  function when(ts) { return h('time', { title: date(ts), datetime: ts ? new Date(ts).toISOString() : null }, ago(ts)); }
  function clock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var p = function (n) { return ('0' + n).slice(-2); };
    return Math.floor(sec / 3600) + ':' + p(Math.floor(sec / 60) % 60) + ':' + p(sec % 60);
  }
  function month(key) {
    var m = String(key || '').split('-');
    return ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'][m[1] - 1] + ' ' + m[0];
  }
  // ==================== СЕРВЕР ====================

  // Вход держится на cookie и на токене в заголовке: сайт, открытый и по http, и
  // по https, свою защищённую cookie по http не отдаёт и заменить не позволяет
  var TOKEN_KEY = 'torrstream_admin_token', token = '';
  try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { }
  function keepToken(t) {
    token = t || '';
    try { if (token) localStorage.setItem(TOKEN_KEY, token); else localStorage.removeItem(TOKEN_KEY); } catch (e) { }
  }

  function api(path, method, body) {
    var o = { method: method || 'GET', credentials: 'same-origin', cache: 'no-store', headers: { 'X-TorrStream-Admin': '1' } };
    if (token) o.headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.ok && d.success !== false) return d;
        if (r.status === 401 && path.indexOf('/api/account/login') !== 0 && path.indexOf('/api/admin/setup') !== 0) start();
        throw new Error(d.error || 'Сервер ответил ошибкой ' + r.status);
      });
    }, function () { throw new Error('Сервер не отвечает. Проверьте, что он запущен.'); });
  }

  // ==================== СООБЩЕНИЯ И ОКНА ====================

  function toast(text, bad) {
    var t = h('div', { cls: 'toast' + (bad ? ' bad' : '') }, text);
    document.getElementById('toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, bad ? 8000 : 4000);
  }

  /** Окно. build(close) возвращает содержимое; onclose — когда закрыли. */
  function dialog(title, build, onclose) {
    var d = h('dialog', { 'aria-label': title });
    var close = function () { d.close(); };
    add(d, h('h2', null, title));
    add(d, build(close));
    d.addEventListener('close', function () { d.remove(); if (onclose) onclose(); });
    d.addEventListener('click', function (e) { if (e.target === d) d.close(); });
    document.body.appendChild(d);
    d.showModal();
    return d;
  }

  /** Вопрос перед действием. → Promise: true — подтвердили */
  function ask(title, text, action, danger) {
    return new Promise(function (resolve) {
      var ok = false;
      dialog(title, function (close) {
        return [h('p', null, text), h('div', { cls: 'actions' },
          h('button', { type: 'button', onclick: close }, 'Отмена'),
          h('button', { type: 'button', cls: danger ? 'danger' : 'primary', onclick: function () { ok = true; close(); } }, action))];
      }, function () { resolve(ok); }).classList.add('small');
    });
  }

  /** Кнопка, занятая на время действия; ошибка — сообщением */
  function button(text, fn, cls) {
    var b = h('button', { type: 'button', cls: cls, onclick: function () {
      if (b.disabled) return;
      b.disabled = true;
      Promise.resolve().then(fn).catch(function (e) { toast(e.message, true); }).then(function () { b.disabled = false; });
    } }, text);
    return b;
  }

  /** Форма: submit → fn(), кнопка занята, ошибка — строкой над кнопкой */
  function form(cls, fields, action, fn) {
    var err = h('p', { cls: 'error', role: 'alert' });
    var btn = h('button', { cls: 'primary', type: 'submit' }, action);
    return h('form', { cls: cls, onsubmit: function (e) {
      e.preventDefault();
      btn.disabled = true;
      err.textContent = '';
      Promise.resolve().then(fn).catch(function (x) { err.textContent = x.message; }).then(function () { btn.disabled = false; });
    } }, fields, err, h('div', { cls: 'fit' }, btn));
  }

  var ids = 0;
  function field(text, input, hint) {
    input.id = 'f' + (++ids);
    return h('div', null, h('label', { for: input.id }, text, hint ? h('small', null, hint) : null), input);
  }

  function copy(text) {
    return button('Скопировать', function () {
      if (!navigator.clipboard) throw new Error('Браузер не даёт копировать по http — выделите текст вручную');
      return navigator.clipboard.writeText(text).then(function () { toast('Скопировано'); });
    });
  }

  function label(tr, heads) { [].forEach.call(tr.children, function (td, i) { if (heads[i]) td.setAttribute('data-label', heads[i]); }); }
  function table(heads, rows) {
    // На телефоне строка раскладывается в запись, и подпись столбца встаёт рядом со значением
    rows.forEach(function (tr) { if (tr.className !== 'group') label(tr, heads); });
    return h('div', { cls: 'table' }, h('table', null,
      h('thead', null, h('tr', null, heads.map(function (t) { return h('th', { scope: 'col' }, t); }))),
      h('tbody', null, rows)));
  }
  var PAGE = 20;
  /** Переключатель страниц: 1 … 4 5 6 … 12. pick(номер) — показать другую */
  function pager(total, now, pick) {
    var last = Math.ceil(total / PAGE) - 1;
    if (last < 1) return null;
    var go = function (n, text, name) {
      return h('button', { type: 'button', 'data-page': n, disabled: n < 0 || n > last, 'aria-label': name, 'aria-current': n === now && !name ? 'page' : null, onclick: function () { if (n !== now) pick(n); } }, text);
    };
    var list = [], skipped = false;
    for (var i = 0; i <= last; i++) {
      if (i === 0 || i === last || Math.abs(i - now) <= 1) { list.push(go(i, i + 1)); skipped = false; }
      else if (!skipped) { list.push(h('span', { 'aria-hidden': 'true' }, '…')); skipped = true; }
    }
    return h('nav', { cls: 'pager', 'aria-label': 'Страницы' }, h('span', { cls: 'num' }, (now * PAGE + 1) + '–' + Math.min(total, (now + 1) * PAGE) + ' из ' + total),
      h('div', null, go(now - 1, '‹', 'Предыдущая страница'), list, go(now + 1, '›', 'Следующая страница')));
  }
  /** Таблица, которая листается сама; make(элемент) → строка */
  function pagedTable(heads, items, make, place) {
    var box = h('div');
    // place.at переживает перерисовку: список обновился, а страница та же
    place = place || { at: 0 };
    (function draw(n) {
      place.at = n;
      fill(box, table(heads, items.slice(n * PAGE, (n + 1) * PAGE).map(make)), pager(items.length, n, function (to) { draw(to); if (box.getBoundingClientRect().top < 0) box.scrollIntoView({ block: 'start' }); }));
    })(Math.max(0, Math.min(place.at, Math.ceil(items.length / PAGE) - 1)));
    return box;
  }
  function row() {
    return h('tr', null, [].map.call(arguments, function (c) { return c && c.tagName === 'TD' ? c : h('td', null, c === '' ? null : c); }));
  }
  function actions() { var td = h('td', { cls: 'act' }); [].forEach.call(arguments, function (b) { add(td, b); }); return td; }
  function empty(title, text) { return h('div', { cls: 'empty' }, h('strong', null, title), text); }
  function pairs(list) {
    var dl = h('dl', { cls: 'pairs' });
    list.forEach(function (p) {
      if (p && p[1] !== undefined && p[1] !== null && p[1] !== '') add(dl, [h('dt', null, p[0]), h('dd', null, p[1])]);
    });
    return dl;
  }
  function block(title, text) {
    var b = h('section', { cls: 'block' }, h('h2', null, title), text ? h('p', null, text) : null);
    for (var i = 2; i < arguments.length; i++) add(b, arguments[i]);
    return b;
  }

  // ==================== РАЗДЕЛЫ ====================

  var me = null, state = null;
  var timers = [];
  function every(ms, fn) { timers.push(setInterval(fn, ms)); }

  function header(title, text) {
    var tools = h('div', { cls: 'tools' });
    for (var i = 2; i < arguments.length; i++) add(tools, arguments[i]);
    return h('header', { cls: 'head' }, h('div', null, h('h1', null, title), text ? h('p', null, text) : null), tools);
  }

  // ---------- Обзор ----------

  /** Деления оси: от 0 до круглого числа не меньше max */
  function ticks(max) {
    var raw = Math.max(1, max) / 4, p = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10)), out = [0];
    var step = Math.max(1, [1, 2, 2.5, 5, 10].filter(function (m) { return m * p >= raw; })[0] * p);
    while (out[out.length - 1] < max || out.length < 2) out.push(out.length * step);
    return out;
  }
  function vars(el, list) { Object.keys(list).forEach(function (k) { el.style.setProperty(k, list[k]); }); return el; }
  /** Подсказка у столбца, по наведению и с клавиатуры. rows: [[название, число, цвет]] */
  function hint(el, title, rows) {
    var tip = null;
    function off() { if (tip) tip.remove(); tip = null; }
    function on() {
      off();
      tip = h('div', { cls: 'tip', 'aria-hidden': 'true' }, h('b', null, title), rows.map(function (r) { return h('div', null, r[2] ? vars(h('i'), { '--c': r[2] }) : null, h('strong', null, num(r[1])), r[0]); }));
      mainEl.appendChild(tip);
      var a = el.getBoundingClientRect(), b = tip.getBoundingClientRect();
      tip.style.left = Math.max(8, Math.min(document.documentElement.clientWidth - b.width - 8, a.left + (a.width - b.width) / 2)) + 'px';
      tip.style.top = (a.top - b.height > 16 ? a.top - b.height - 8 : a.bottom + 8) + 'px';
    }
    el.setAttribute('tabindex', '0');
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', title + ': ' + rows.map(function (r) { return r[0] + ' ' + r[1]; }).join(', '));
    el.addEventListener('mouseenter', on);
    el.addEventListener('mouseleave', off);
    el.addEventListener('focus', on);
    el.addEventListener('blur', off);
    return el;
  }
  function platformBars(list) {
    var t = ticks(list[0].day), top = t[t.length - 1];
    return h('figure', { cls: 'bars', 'aria-label': 'Устройства за сутки по платформам' }, list.map(function (p) {
      return hint(h('div', { cls: 'line' }, h('span', null, p.name), h('div', null, vars(h('i'), { '--w': p.day / top }), h('b', null, num(p.day)))), p.name, [['за сутки', p.day], ['всего', p.total]]);
    }), h('div', { cls: 'axis', 'aria-hidden': 'true' }, t.map(function (v) { return vars(h('span', null, num(v)), { '--x': v / top }); })));
  }
  // Цвет закреплён за семейством; соседние различимы и при цветовой слепоте
  var FAMILIES = [['Android', '#d28e05', ['android']], ['Телевизоры', '#00a888', ['samsung', 'lg', 'vidaa', 'appletv']], ['Компьютеры', '#9887ef', ['windows', 'mac', 'linux']],
    ['iPhone и iPad', '#e24d8b', ['iphone', 'ipad']], ['Остальные', '#84a09f', ['other', 'unknown']]];
  function hourColumns(hours, since) {
    var time = function (ts) { return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); };
    var cols = hours.map(function (x) {
      var parts = FAMILIES.map(function (f) { return f[2].reduce(function (n, p) { return n + (x.platforms[p] || 0); }, 0); });
      return { at: x.at, parts: parts, all: parts.reduce(function (a, b) { return a + b; }, 0) };
    });
    var t = ticks(Math.max.apply(null, cols.map(function (c) { return c.all; }))), top = t[t.length - 1];
    return [h('div', { cls: 'legend' }, FAMILIES.map(function (f) { return h('span', null, vars(h('i'), { '--c': f[1] }), f[0]); })),
      h('figure', { cls: 'hours', 'aria-label': 'Устройства по часам за сутки' },
        h('div', { cls: 'axis', 'aria-hidden': 'true' }, t.map(function (v) { return vars(h('span', null, num(v)), { '--y': v / top }); })),
        h('div', { cls: 'cols' }, cols.map(function (c, n) {
          return hint(h('div', { cls: 'col' + (n % 3 ? '' : n % 6 ? ' tick far' : ' tick') }, h('div', null, c.parts.map(function (v, i) { return v ? vars(h('i'), { '--h': v / top, '--c': FAMILIES[i][1] }) : null; })), h('span', { 'aria-hidden': 'true' }, time(c.at))),
            time(c.at) + '–' + time(c.at + 3600000), [['всего', c.all]].concat(FAMILIES.map(function (f, i) { return [f[0], c.parts[i], f[1]]; })));
        }))),
      since > hours[0].at || !since ? h('p', { cls: 'hint' }, since ? 'Счёт по часам идёт с ' + date(since) + ', график заполняется первые сутки.' : 'Счёт по часам начнётся в течение минуты.') : null];
  }
  var byHours = false;
  /** Диаграмма «Обзора» с переключателем: по платформам или по часам */
  function visits(seen) {
    var box = h('div', { cls: 'chart' }), today = seen.platforms.filter(function (p) { return p.day; });
    var tabs = [['По платформам', false], ['По часам', true]].map(function (x) { return h('button', { type: 'button', onclick: function () { byHours = x[1]; draw(); } }, x[0]); });
    function draw() {
      tabs.forEach(function (b, i) { b.setAttribute('aria-pressed', String(byHours === !!i)); });
      fill(box, byHours ? hourColumns(seen.hours, seen.hoursSince) : today.length ? platformBars(today) : h('p', { cls: 'hint' }, 'За сутки никто не заходил.'));
    }
    draw();
    return [h('div', { cls: 'seg', role: 'group', 'aria-label': 'Вид диаграммы' }, tabs), box];
  }

  // Замеры для графиков живут, пока открыта страница
  var loadLog = [];
  function chart(key, top) {
    var W = 240, H = 48, n = Math.max(24, loadLog.length), max = top || Math.max.apply(null, loadLog.map(function (x) { return x[key]; })) * 1.6 || 1;
    var pts = loadLog.map(function (x, i) { return (W * (n - loadLog.length + i) / (n - 1)).toFixed(1) + ' ' + (H - 2 - (H - 6) * Math.min(1, x[key] / max)).toFixed(1); });
    // Пока замеров мало, линия тянется слева на уровне первого
    pts.unshift('0 ' + pts[0].split(' ')[1]);
    return svg('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
      svg('path', { 'class': 'area', d: 'M' + pts.join('L') + 'V' + H + 'H0Z' }), svg('path', { 'class': 'edge', d: 'M' + pts.join('L') }));
  }

  function overview(main) {
    return Promise.all([
      api('/api/status/quick'), api('/api/admin/devices/summary'), api('/api/admin/update').catch(function () { return {}; }),
      api('/api/modules').catch(function () { return { modules: [] }; }), api('/api/catalogs/status'),
      api('/api/admin/diagnostics/summary?days=7').catch(function () { return { signatures: [] }; })
    ]).then(function (r) {
      var q = r[0], seen = r[1], upd = r[2];
      var gauges = h('div', { cls: 'gauges' });
      function gauge(name, value, tail) { return h('div', { cls: 'gauge' }, h('span', null, name), h('b', null, value), tail); }
      function draw(d) {
        loadLog.push({ cpu: parseFloat(d.cpu.percent) || 0, own: parseFloat(d.memory.process.used) || 0, ram: parseFloat(d.memory.system.percent) || 0 });
        loadLog = loadLog.slice(-60);
        fill(gauges, gauge('Процессор', neat(d.cpu.percent) + ' %', chart('cpu', 100)), gauge('Память компьютера', neat(d.memory.system.percent) + ' %', chart('ram', 100)),
          gauge('Память сервера', neat(d.memory.process.used), chart('own')), gauge('Работает без остановки', d.uptime, h('small', null, String(upd.current || '').replace('TorrStream.', 'Версия '))));
      }
      draw(q);
      every(3000, function () { if (!document.hidden) api('/api/status/quick').then(draw, function () { }); });

      var todo = [];
      function need(text, link, href) { todo.push(h('li', null, h('p', null, text), h('a', { cls: 'button', href: href }, link))); }
      if (upd.available) need('Вышла версия ' + upd.latest + ', установлена ' + upd.current + '.', 'Обновить', '#update');
      if (!state.authEnabled) need('Сервер открыт без пароля. Если он доступен из интернета, приложением и видео может пользоваться любой.', 'Включить вход', '#access');
      var broken = r[3].modules.filter(function (m) { return m.enabled && !m.loaded; });
      if (broken.length) need('Не загрузились модули: ' + broken.map(function (m) { return moduleName(m.name); }).join(', ') + '.', 'Открыть модули', '#modules');
      if (r[4].totalMissing) need('Не загружено каталогов: ' + r[4].totalMissing + '. Их разделы в приложении пусты.', 'Загрузить', '#catalogs');
      var fails = r[5].signatures.reduce(function (n, s) { return n + s.reports; }, 0);
      if (fails) need('За неделю устройства прислали ' + plural(fails, 'отчёт', 'отчёта', 'отчётов') + ' о сбоях воспроизведения.', 'Разобрать', '#diagnostics');

      fill(main,
        h('section', { cls: 'hall' },
          h('h1', null, seen.day ? 'За сутки заходили ' + plural(seen.day, 'устройство', 'устройства', 'устройств') : 'За сутки никто не заходил'),
          h('p', null, h('a', { href: '#online' }, seen.online ? 'Сейчас онлайн ' + num(seen.online) : 'Сейчас никого нет'), q.streams ? ', сервер перекодирует ' + plural(q.streams, 'видео', 'видео', 'видео') + '.' : ', видео сервер не перекодирует.'),
          seen.total ? [visits(seen), h('p', { cls: 'foot' }, h('a', { href: '#devices' }, 'Все устройства: ' + num(seen.total)))] : h('p', null, 'Откройте на телевизоре адрес сервера, и он появится здесь.')), gauges,
        block('Требует внимания', null, todo.length ? h('ul', { cls: 'todo' }, todo) : empty('Всё в порядке', 'Сервер обновлён, каталоги и модули загружены, сбоев за неделю не было.')));
    });
  }

  // ---------- Онлайн ----------

  // Чем занято устройство — по последнему адресу, к которому оно обратилось
  var DOING = [
    [/timecode\/save|stream\/|audio\/pref|subtitle\/pref/, 'Смотрит видео'], [/file\/info|\/play|\/skip|media\/prefs/, 'Открывает видео'], [/search/, 'Ищет'],
    [/tmdb|catalog|collection|kinopoisk|studios|holiday|halloween|newyear|christmas|\/rus|trailer|timecode|ratings/, 'Листает каталог'], [/history/, 'Листает историю'],
    [/account|auth|admin/, 'Входит'], [/speedtest/, 'Проверяет скорость'], [/smarthub/, 'Обновляет ряд на экране ТВ'], [/version|client|sync|info/, 'Открыло приложение']
  ];
  function doing(path) {
    var p = String(path || '').toLowerCase();
    for (var i = 0; i < DOING.length; i++) if (DOING[i][0].test(p)) return DOING[i][1];
    return 'Обращается к серверу';
  }
  function secondsAgo(ts, now) {
    var s = Math.max(0, Math.round((now - ts) / 1000));
    return s < 5 ? 'сейчас' : s < 60 ? s + ' с назад' : Math.floor(s / 60) + ' мин назад';
  }

  function online(main) {
    var hall = h('section', { cls: 'hall' }), body = h('div', { cls: 'block' });
    // Сами обновляются только число и график: список под рукой не должен меняться
    function load(full) {
      return api('/api/admin/online' + (full ? '' : '?list=0')).then(function (d) {
        var top = d.timeline.reduce(function (n, t) { return Math.max(n, t.clients); }, 1);
        var time = function (ts) { return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); };
        fill(hall,
          h('h1', null, d.online ? 'Сейчас онлайн ' + plural(d.online, 'устройство', 'устройства', 'устройств') : 'Сейчас никого нет'),
          h('p', null, 'За последние ' + d.windowMinutes + ' минут ' + (d.requests ? plural(d.requests, 'запрос', 'запроса', 'запросов') + ' к серверу' : 'запросов не было') + '.' +
            (d.refused ? ' Ещё ' + plural(d.refused, 'устройству', 'устройствам', 'устройствам') + ' сервер отказал: нет входа или слишком много попыток.' : '')),
          h('div', { cls: 'minutes', role: 'img', 'aria-label': 'Устройств в минуту за последний час, больше всего ' + top }, d.timeline.map(function (t) {
            var bar = h('i', { title: time(t.at) + ': ' + plural(t.clients, 'устройство', 'устройства', 'устройств') + ', ' + plural(t.requests, 'запрос', 'запроса', 'запросов') });
            bar.style.setProperty('--h', t.clients / top);
            return bar;
          })),
          h('div', { cls: 'scale' }, h('span', null, 'час назад'), h('span', null, 'больше всего за минуту: ' + top), h('span', null, 'сейчас')));
        if (!full) return;
        var at = Date.now();
        fill(body, h('div', { cls: 'fresh-list' }, h('span', { cls: 'muted' }, 'Список на ' + new Date(at).toLocaleTimeString('ru-RU')), button('Обновить список', function () { return load(true); })), d.clients.length ? pagedTable(['Устройство', 'Адрес', 'Чем занято', 'Запросов', 'Последний'], d.clients, function (c) {
          var name = c.device, refused = c.requests <= c.denied;
          return row([c.clientId ? h('button', { type: 'button', cls: 'link', onclick: function () { showClient(c.clientId, name); } }, name) : name, h('div', { cls: 'sub' }, c.login || 'без аккаунта')],
            c.ip || '', h('div', null, refused ? h('span', { cls: 'bad' }, 'Отказано') : doing(c.path), h('div', { cls: 'sub cut path', title: c.path }, c.path)),
            h('div', { cls: 'num' }, c.requests, c.denied && !refused ? h('div', { cls: 'sub' }, 'отказов: ' + c.denied) : null), h('time', { cls: 'num', title: date(c.lastSeen) }, secondsAgo(c.lastSeen, at)));
        }) : empty('Тишина', 'Как только кто-нибудь откроет приложение, он появится здесь.'));
      });
    }
    fill(main, hall, body);
    // Пролистанный график не трогаем: от его высоты зависит место списка на экране
    every(5000, function () { if (!document.hidden && hall.getBoundingClientRect().bottom > 0) load().catch(function () { }); });
    return load(true);
  }

  // ---------- Потоки ----------

  function streams(main) {
    var body = h('div');
    function load() {
      return api('/status').then(function (d) {
        fill(body, d.streams.length ? table(['Файл', 'Устройство', 'Идёт', 'Длительность', ''], d.streams.map(function (s) {
          var name = String(s.url || '');
          try { name = decodeURIComponent(new URL(s.url).pathname.split('/').pop() || s.url); } catch (e) { }
          return row(h('div', { cls: 'cut', title: s.url }, name), h('span', { cls: 'wrap-any' }, s.clientId || 'неизвестно'),
            h('span', { cls: 'num' }, clock(s.uptime / 1000)), h('span', { cls: 'num' }, s.duration ? clock(s.duration) : ''),
            actions(button('Остановить', function () {
              return ask('Остановить поток?', 'Видео на этом устройстве прервётся.', 'Остановить', true).then(function (ok) {
                return ok && api('/hls/stop/' + encodeURIComponent(s.id), 'POST').then(load);
              });
            }, 'danger')));
        })) : empty('Активных потоков нет', 'Здесь видны только просмотры, для которых сервер перекодирует видео. Устройства, играющие файл напрямую с TorrServer, сюда не попадают.'));
        if (d.ffmpeg !== 'available') add(body, h('p', { cls: 'hint' }, 'FFmpeg на сервере не найден: перекодирование недоступно, прямое воспроизведение работает.'));
      });
    }
    fill(main, header('Потоки', 'Видео, которое сервер перекодирует прямо сейчас.'), body);
    every(5000, function () { if (!document.hidden) load().catch(function () { }); });
    return load();
  }

  // ---------- Устройства ----------

  function showClient(id, title) {
    dialog(title || 'Устройство', function (close) {
      var box = h('div', null, h('p', { cls: 'muted' }, 'Загрузка…'));
      Promise.all([
        api('/api/client/config?clientId=' + encodeURIComponent(id)),
        api('/api/admin/history/' + encodeURIComponent(id)),
        api('/api/traffic/client/' + encodeURIComponent(id)).catch(function () { return { history: [] }; })
      ]).then(function (r) {
        var c = r[0].config || {}, hist = r[1].history || [];
        fill(box,
          pairs([['Идентификатор', id], ['Адрес', r[2].ip], ['Браузер', r[2].userAgent],
            ['TorrServer', c.url || 'не задан'], ['Вход в TorrServer', c.url ? (c.authEnabled ? 'логин ' + (c.login || 'не указан') + (c.hasPassword ? ', пароль сохранён' : '') : 'без пароля') : null],
            ['Трафик через сервер', r[2].totalBytes ? bytes(r[2].totalBytes) : 'нет']]),
          h('h3', null, 'История просмотра'),
          hist.length ? table(['Название', 'Когда'], hist.slice(0, 50).map(function (x) {
            return row([x.title, h('div', { cls: 'sub' }, x.mediaType === 'tv' ? 'Сериал' : 'Фильм')], when(new Date(x.watchedAt).getTime()));
          })) : h('p', { cls: 'muted' }, 'Пусто.'));
      }).catch(function (e) { fill(box, h('p', { cls: 'error' }, e.message)); });
      return [box, h('div', { cls: 'actions' }, h('button', { type: 'button', onclick: close }, 'Закрыть'))];
    });
  }

  /** Список собирает сервер: сюда приходят группы, а сами устройства — страницей, когда группу раскрыли */
  function devices(main) {
    var COLS = ['Устройство', 'Адрес', 'Заходило', 'Впервые', 'TorrServer'];
    var free = h('div'), people = h('div'), wait = 0, asked = 0, find = '', place = 0, groups = [], total = 0;
    var search = h('input', { type: 'text', cls: 'search', placeholder: 'Адрес, браузер или идентификатор', 'aria-label': 'Найти устройство', oninput: function () {
      clearTimeout(wait);
      wait = setTimeout(function () { find = search.value.trim(); place = 0; load().catch(function (e) { toast(e.message, true); }); }, 350);
    } });
    function query(path, page) { return api(path + (path.indexOf('?') < 0 ? '?' : '&') + 'q=' + encodeURIComponent(find) + '&page=' + (page || 0)); }
    function ready(c) { return c ? 'настроен' : h('span', { cls: 'muted' }, 'не задан'); }
    function agent(c) { return h('div', { cls: 'sub cut', title: c.userAgent }, c.userAgent || ''); }
    function client(c, cls) {
      var tr = row([h('button', { type: 'button', cls: 'link', onclick: function () { showClient(c.id, c.name); } }, c.name), agent(c)], c.ip || '', when(c.lastSeen), when(c.firstSeen), ready(c.hasConfig));
      if (cls) tr.className = cls;
      return tr;
    }
    /** Страница группы с сервера; g.page — что сейчас раскрыто, без него группа свёрнута */
    function turn(g, page) {
      var my = asked;
      return query('/api/clients?kind=' + encodeURIComponent(g.kind), page).then(function (d) {
        if (my !== asked) return;
        g.page = page;
        g.clients = d.clients;
        drawGroups(g);
      });
    }
    function group(g) {
      if (g.client) return [client(g.client)];
      var opened = g.page !== undefined;
      var rows = [row(h('button', { type: 'button', cls: 'fold', 'data-kind': g.kind, 'aria-expanded': opened ? 'true' : 'false', onclick: function () {
        if (opened) { delete g.page; drawGroups(g); } else turn(g, 0).catch(function (e) { toast(e.message, true); });
      } }, h('span', { cls: 'count' }, num(g.count)), h('span', null, g.name)),
        g.ips > 1 ? plural(g.ips, 'адрес', 'адреса', 'адресов') : g.ip || '', when(g.lastSeen), when(g.firstSeen), g.configured && g.configured < g.count ? 'настроен у ' + num(g.configured) : ready(g.configured))];
      if (!opened) return rows;
      g.clients.forEach(function (c) { rows.push(client(c, 'inner')); });
      var pages = pager(g.count, g.page, function (to) { turn(g, to).catch(function (e) { toast(e.message, true); }); });
      if (pages) rows.push(h('tr', { cls: 'inner' }, h('td', { colspan: 5 }, pages)));
      return rows;
    }
    function drawGroups(focus) {
      var rows = [h('tr', { cls: 'group' }, h('th', { colspan: 5, scope: 'rowgroup' }, 'Без аккаунта: ' + num(total)))];
      groups.forEach(function (g) { rows = rows.concat(group(g)); });
      fill(free, groups.length ? table(COLS, rows) : null);
      var el = focus && [].filter.call(free.querySelectorAll('.fold'), function (b) { return b.getAttribute('data-kind') === focus.kind; })[0];
      if (el) el.focus({ preventScroll: true });
    }
    function drawPeople(d) {
      var rows = [];
      d.accounts.forEach(function (a) {
        rows.push(h('tr', { cls: 'group' }, h('th', { colspan: 5, scope: 'rowgroup' }, a.login + (a.total ? ', устройств: ' + a.total : ', сейчас нигде не выполнен вход') + (a.total > a.devices.length ? ', показаны последние ' + a.devices.length : ''),
          a.clientId ? [' ', h('button', { type: 'button', cls: 'link', onclick: function () { showClient(a.clientId, a.login); } }, 'история и настройки')] : null)));
        a.devices.forEach(function (x) { rows.push(row([x.name, agent(x)], '', when(x.lastSeen), when(x.createdAt), '')); });
      });
      fill(people, d.accounts.length ? block('С аккаунтом: ' + d.total, null, table(COLS, rows), pager(d.total, place, function (to) {
        place = to;
        query('/api/admin/devices/accounts', to).then(function (x) { drawPeople(x); people.scrollIntoView({ block: 'start' }); }, function (e) { toast(e.message, true); });
      })) : null);
    }
    function load() {
      var my = ++asked;
      return Promise.all([query('/api/admin/devices/groups'), query('/api/admin/devices/accounts')]).then(function (r) {
        // Ответ на прежний запрос, пока печатали дальше
        if (my !== asked) return;
        groups = r[0].groups;
        total = r[0].total;
        drawGroups();
        drawPeople(r[1]);
        if (!groups.length && !r[1].accounts.length) fill(free, empty(find ? 'Ничего не нашлось' : 'Устройств пока нет', find ? 'Измените запрос.' : 'Откройте на телевизоре адрес сервера.'));
        else if (find && groups.length === 1 && !groups[0].client) return turn(groups[0], 0).then(function () { search.focus(); });
      });
    }
    return load().then(function () {
      fill(main, header('Устройства', 'Кто пользуется сервером. Устройства с одним аккаунтом делят историю и настройки.', search), free, people);
    });
  }

  // ---------- Доступ ----------

  function access(main) {
    return Promise.all([api('/api/admin/state'), api('/api/admin/users'), api('/api/admin/cleanup')]).then(function (r) {
      state = r[0];
      var users = r[1].users, last = r[2].last;
      function save(patch, text) {
        return api('/api/admin/settings', 'POST', patch).then(function () { toast(text); }).catch(function (e) { toast(e.message, true); }).then(function () { return show(); });
      }
      var auth = h('input', { type: 'checkbox', checked: state.authEnabled, onchange: function () {
        if (!auth.checked) {
          return ask('Открыть сервер без пароля?', 'Любой, кто знает адрес сервера, сможет смотреть видео и пользоваться приложением.', 'Открыть без пароля', true)
            .then(function (ok) { return ok ? save({ authEnabled: false }, 'Вход выключен') : show(); });
        }
        return ask('Включить вход по паролю?', 'Приложение и видео откроются только вошедшим' + (state.allowLan ? ' и устройствам домашней сети' : '') + '. Сначала создайте учётные записи всем, кто смотрит.', 'Включить вход')
          .then(function (ok) { return ok ? save({ authEnabled: true }, 'Вход включён') : show(); });
      } });
      var lan = h('input', { type: 'checkbox', checked: state.allowLan, onchange: function () { save({ allowLan: lan.checked }, lan.checked ? 'Домашняя сеть — без пароля' : 'Домашняя сеть — с паролем'); } });
      var proxies = h('input', { type: 'text', value: (state.trustedProxies || []).join(', '), placeholder: 'например, 203.0.113.10' });

      var login = h('input', { type: 'text', autocomplete: 'off', required: true }), pass = h('input', { type: 'password', autocomplete: 'new-password', required: true });
      var role = h('select', null, h('option', { value: 'user' }, 'Смотрит'), h('option', { value: 'admin' }, 'Управляет сервером'));

      function recovery(d) {
        dialog('Создана учётная запись ' + d.login, function (close) {
          return [h('p', null, 'Код восстановления пароля. Передайте его вместе с паролем: больше он не покажется.'), h('p', { cls: 'code' }, d.recoveryCode),
            h('div', { cls: 'actions' }, copy(d.recoveryCode), h('button', { type: 'button', cls: 'primary', onclick: close }, 'Готово'))];
        }, show);
      }
      function newPassword(u) {
        var p = h('input', { type: 'password', autocomplete: 'new-password', required: true });
        dialog('Новый пароль для ' + u.login, function (close) {
          return form('form', [field('Пароль', p, 'От 6 символов. Все входы этого пользователя закроются.')], 'Сменить пароль', function () {
            return api('/api/admin/users/' + u.userId, 'POST', { password: p.value }).then(function () { close(); toast('Пароль ' + u.login + ' изменён'); });
          });
        });
      }

      fill(main, header('Доступ', state.local ? 'Это устройство сервер считает домашним.' : 'Это устройство подключено снаружи.'),
        h('div', { cls: 'panel switches' }, h('label', { cls: 'check' }, auth, h('span', null, 'Вход по логину и паролю', h('small', null, 'Без входа сервер не отдаёт ни приложение, ни видео.'))),
        h('label', { cls: 'check' }, lan, h('span', null, 'Домашняя сеть без пароля', h('small', null, 'Телевизоры и телефоны в вашей сети открывают приложение сразу.')))),
        block('Учётные записи', null, table(['Логин', 'Роль', 'Последний вход', ''], users.map(function (u) {
          var mine = u.login === me.login;
          var sel = h('select', { 'aria-label': 'Роль ' + u.login, onchange: function () {
            api('/api/admin/users/' + u.userId, 'POST', { role: sel.value }).then(function () { toast('Роль ' + u.login + ' изменена'); }, function (e) { toast(e.message, true); }).then(show);
          } }, h('option', { value: 'user', selected: u.role !== 'admin' }, 'Смотрит'), h('option', { value: 'admin', selected: u.role === 'admin' }, 'Управляет сервером'));
          return row([h('strong', null, u.login), mine ? h('div', { cls: 'sub' }, 'это вы') : null], sel, when(u.lastLogin), actions(
            h('button', { type: 'button', onclick: function () { newPassword(u); } }, 'Сменить пароль'),
            mine ? null : button('Удалить', function () {
              return ask('Удалить ' + u.login + '?', 'Входы на всех устройствах закроются. История останется в базе, пока её не уберёт очистка.', 'Удалить', true)
                .then(function (ok) { return ok && api('/api/admin/users/' + u.userId, 'DELETE').then(function () { toast('Учётная запись ' + u.login + ' удалена'); return show(); }); });
            }, 'danger')));
        }))),
        block('Новая учётная запись', null, form('row-form', [field('Логин', login), field('Пароль', pass), h('div', { cls: 'fit' }, field('Роль', role))], 'Создать', function () {
          return api('/api/admin/users', 'POST', { login: login.value.trim(), password: pass.value, role: role.value }).then(recovery);
        })),
        block('Свой обратный прокси', 'Если перед сервером стоит nginx на другом компьютере, укажите его адрес. Иначе все, кто пришёл через него, для сервера — один человек, и общий лимит попыток входа закроется для всех сразу. Cloudflare сервер знает сам.',
          form('row-form', [field('Адреса через запятую', proxies)], 'Сохранить', function () {
            return api('/api/admin/settings', 'POST', { trustedProxies: proxies.value.split(/[\s,;]+/).filter(Boolean) }).then(function () { toast('Адреса прокси сохранены'); });
          })),
        block('Очистка', 'Раз в сутки сервер удаляет позиции просмотра, выбор дорожек и неактивные устройства старше ' + r[2].retentionDays + ' дней. Устройства, которые заходили один раз больше суток назад и ничего не сохранили, тоже убирает: почти все они роботы. Данные учётных записей не трогает.',
          h('p', null, last ? (last.ok ? 'Последняя: ' + date(last.at) + '. Удалено позиций: ' + last.timecodes + ', дорожек: ' + last.prefs + ', устройств: ' + last.clients + '.' : 'Последняя не удалась: ' + last.error) : 'Ещё не запускалась.'),
          button('Очистить сейчас', function () {
            return ask('Очистить сейчас?', 'Удалятся позиции просмотра, дорожки и неактивные устройства старше ' + r[2].retentionDays + ' дней, а также устройства, зашедшие один раз и ничего не сохранившие. Вернуть их нельзя.', 'Очистить', true)
              .then(function (ok) { return ok && api('/api/admin/cleanup', 'POST').then(function () { toast('Очистка выполнена'); return show(); }); });
          })));
    });
  }

  // ---------- Трафик ----------

  function traffic(main) {
    return api('/api/traffic/months').then(function (d) {
      if (!d.months.length) { fill(main, header('Трафик'), empty('Данных пока нет', 'Учитывается видео, которое идёт через сервер. Прямое воспроизведение с TorrServer сюда не входит.')); return; }
      var body = h('div'), sel = h('select', { 'aria-label': 'Месяц', onchange: load }, d.months.map(function (m) { return h('option', { value: m }, month(m)); }));
      function load() {
        return api('/api/traffic/clients?month=' + encodeURIComponent(sel.value)).then(function (t) {
          var max = t.clients.length ? t.clients[0].bytes : 1;
          fill(body, h('p', { cls: 'total' }, bytes(t.totalBytes)), h('p', null, 'за месяц на ' + plural(t.clients.length, 'устройство', 'устройства', 'устройств')),
            h('div', null, pagedTable(['Устройство', 'Адрес', 'Объём', '', 'Заходило'], t.clients, function (c) {
              var fillBar = h('i'), name = c.device;
              fillBar.style.width = Math.max(1, 100 * c.bytes / max) + '%';
              return row(h('button', { type: 'button', cls: 'link', onclick: function () { showClient(c.clientId, name); } }, name), c.ip, h('span', { cls: 'num' }, bytes(c.bytes)), h('div', { cls: 'bar' }, fillBar), when(c.lastSeen));
            })));
        }).catch(function (e) { fill(body, h('p', { cls: 'error' }, e.message)); });
      }
      fill(main, header('Трафик', 'Видео, прошедшее через сервер.', sel), body);
      return load();
    });
  }

  // ---------- Каталоги ----------

  function catalogs(main) {
    return api('/api/catalogs/status').then(function (d) {
      var update = function (c, text) {
        return button(text, function () { return api('/api/catalog/' + encodeURIComponent(c.name) + '/update?force=1', 'POST').then(function () { toast('Каталог обновлён: ' + clean(c.displayName)); return show(); }); });
      };
      var clean = function (s) { return String(s).replace(/^[^\wа-яё]+/i, ''); };
      fill(main, header('Каталоги', 'Списки фильмов и сериалов для главной. Обновляются сами каждые 6 часов.', button('Обновить все', function () {
        return api('/api/catalogs/update-all', 'POST').then(function () { toast('Каталоги обновлены'); return show(); });
      }, 'primary')), table(['Каталог', 'Элементов', 'Размер', 'Обновлён', ''], d.missing.map(function (c) {
        return row(clean(c.displayName), h('span', { cls: 'bad' }, 'не загружен'), '', '', actions(update(c, 'Загрузить')));
      }).concat(d.loaded.map(function (c) {
        return row(clean(c.displayName), h('span', { cls: 'num' }, c.itemCount || ''), h('span', { cls: 'num' }, bytes(c.size)), when(c.lastModified), actions(update(c, 'Обновить')));
      }))));
    });
  }

  // ---------- Модули ----------

  var MODULES = {
    'rutube-proxy': ['Трейлеры RuTube', 'Трейлеры на главной и в карточке фильма'],
    'rus-catalog': ['Русские фильмы и сериалы', 'Каталог «Русские»'],
    'kinopoisk-collections': ['Подборки Кинопоиска', 'Ряды подборок на главной'],
    'skip-intro': ['Пропуск заставок и титров', 'Кнопка «Пропустить» в плеере'],
    'halloween-collection': ['Сезонные подборки', 'Хэллоуин, Новый год и Рождество на главной'],
    'smart-search': ['Поиск по смыслу', '«Фильмы про гонки», «корейские сериалы про зомби»'],
    'user-ratings': ['Оценки зрителей', 'Оценки в карточке фильма']
  };
  function moduleName(n) { return (MODULES[n] || [n])[0]; }
  function newer(a, b) {
    var x = String(a || '0').split('.'), y = String(b || '0').split('.');
    for (var i = 0; i < 3; i++) if ((+x[i] || 0) !== (+y[i] || 0)) return (+x[i] || 0) > (+y[i] || 0);
    return false;
  }

  function modules(main) {
    return Promise.all([api('/api/modules'), api('/api/modules/available').then(function (d) { return d.modules; }, function () { return null; })]).then(function (r) {
      var remote = r[1] || {};
      var act = function (path, method, text, body) { return api('/api/modules/' + path, method, body).then(function () { toast(text); return show(); }); };
      var title = function (n) { return [h('strong', null, moduleName(n)), h('div', { cls: 'sub' }, (MODULES[n] || [])[1] || (remote[n] || {}).description || n)]; };
      var rows = r[0].modules.map(function (m) {
        var name = moduleName(m.name), cat = remote[m.name];
        return row(title(m.name), h('span', { cls: 'num' }, m.version),
          !m.enabled ? h('span', { cls: 'muted' }, 'выключен') : m.loaded ? h('span', { cls: 'good' }, 'работает') : h('span', { cls: 'bad' }, 'не загрузился'),
          actions(
            cat && newer(cat.version, m.version) ? button('Обновить до ' + cat.version, function () { return act('install', 'POST', 'Модуль обновлён: ' + name, { name: m.name, url: cat.url, sha256: cat.sha256 }); }, 'primary') : null,
            m.enabled ? button('Выключить', function () {
              return ask('Выключить «' + name + '»?', 'Его функции перестанут работать на всех устройствах.', 'Выключить').then(function (ok) { return ok && act(encodeURIComponent(m.name) + '/disable', 'POST', 'Модуль выключен: ' + name); });
            }) : button('Включить', function () { return act(encodeURIComponent(m.name) + '/enable', 'POST', 'Модуль включён: ' + name); }),
            r[1] && !cat ? button('Удалить', function () {
              return ask('Удалить «' + name + '»?', 'Код модуля удалится с сервера.', 'Удалить', true).then(function (ok) { return ok && act(encodeURIComponent(m.name), 'DELETE', 'Модуль удалён: ' + name); });
            }, 'danger') : null));
      });
      Object.keys(remote).forEach(function (n) {
        if (r[0].modules.some(function (m) { return m.name === n; })) return;
        rows.push(row(title(n), remote[n].version, h('span', { cls: 'muted' }, 'не установлен'), actions(button('Установить', function () {
          return act('install', 'POST', 'Модуль установлен: ' + moduleName(n), { name: n, url: remote[n].url, sha256: remote[n].sha256 });
        }))));
      });
      var name = h('input', { type: 'text', required: true, pattern: '[a-z0-9][a-z0-9\\-]{1,47}', title: 'Латиница, цифры и дефис' });
      var url = h('input', { type: 'url', required: true, pattern: 'https://.*', placeholder: 'https://…/module.js', title: 'Ссылка https:// на файл .js' });
      fill(main, header('Модули', 'Дополнения сервера. Обновляются сами каждые полчаса.', button('Проверить обновления', function () { return act('check-updates', 'POST', 'Модули проверены'); })),
        r[1] ? null : h('p', { cls: 'hint' }, 'Каталог модулей не ответил, показаны только установленные.'),
        rows.length ? table(['Модуль', 'Версия', 'Состояние', ''], rows) : empty('Модулей нет', 'Каталог модулей недоступен. Проверьте интернет на сервере.'),
        block('Свой модуль', 'Код модуля выполняется на сервере с полными правами. Ставьте только то, чему доверяете.',
          form('row-form', [field('Имя', name), field('Ссылка на файл', url)], 'Установить', function () {
            return ask('Установить «' + name.value + '»?', 'Код с адреса ' + url.value + ' получит полный доступ к серверу.', 'Установить')
              .then(function (ok) { return ok && act('install', 'POST', 'Модуль установлен: ' + name.value, { name: name.value.trim(), url: url.value.trim() }); });
          })));
    });
  }

  // ---------- Настройки ----------

  function settings(main) {
    return Promise.all([api('/api/admin/hls-tracks'), api('/api/admin/hls-cache')]).then(function (r) {
      var t = r[0], c = r[1];
      var pick = function (value) {
        var s = h('select');
        for (var n = 1; n <= t.limit; n++) add(s, h('option', { value: n, selected: n === value }, n === 1 ? 'только выбранная' : 'до ' + n));
        return s;
      };
      var audio = pick(t.audio), subs = pick(t.subs);
      var mb = h('input', { type: 'number', min: 0, max: 262144, step: 1, value: c.setting === 'auto' ? '' : c.limitMb, placeholder: 'авто, ' + c.autoMb, disabled: c.envOverride });
      fill(main, header('Настройки', 'Действуют, когда сервер сам перекодирует видео. Прямого воспроизведения не касаются.'),
        block('Дорожки в потоке', 'Чем больше дорожек сразу в потоке, тем быстрее они переключаются и тем больше работы серверу. Применяется к новым запускам и после перемотки.',
          form('row-form', [h('div', { cls: 'fit' }, field('Аудиодорожки', audio)), h('div', { cls: 'fit' }, field('Субтитры', subs))], 'Сохранить', function () {
            return api('/api/admin/hls-tracks', 'POST', { audio: +audio.value, subs: +subs.value }).then(function () { toast('Дорожки сохранены'); });
          })),
        block('Видео в памяти', 'Готовые куски видео сервер держит в памяти, а не на диске. Что не помещается, пишется в ' + c.diskDir + '.',
          pairs([['Занято', bytes(c.usedBytes) + ' из ' + c.limitMb + ' МБ'], ['Память компьютера', c.totalMemMb + ' МБ'], ['Приёмник', c.ingest ? 'работает' : h('span', { cls: 'bad' }, 'не запустился, всё пишется на диск')]]),
          h('div', { cls: 'block' }, c.envOverride ? h('p', null, 'Размер задан переменной HLS_RAM_MB, здесь его не изменить.')
            : form('row-form', [field('Сколько памяти отдать, МБ', mb, 'Пусто — авто, 0 — выключить')], 'Сохранить', function () {
              return api('/api/admin/hls-cache', 'POST', { mb: mb.value === '' ? 'auto' : +mb.value }).then(function (d) { toast(d.limitMb ? 'Память под видео: ' + d.limitMb + ' МБ' : 'Видео пишется на диск'); return show(); });
            }))));
    });
  }

  // ---------- Диагностика ----------

  var KINDS = {
    vlc_fallback: 'Переход на VLC', vlc_unsupported_track: 'VLC не смог декодировать дорожку', software_video_fallback: 'Программный декодер видео',
    pcm_audio_fallback: 'Звук переведён в PCM', safe_audio_fallback: 'Звук в безопасном режиме', playback_failed: 'Не воспроизвелось',
    stream_restart: 'Повреждённые данные, продолжил с того же места', format_unsupported: 'Устройство не поддерживает формат',
    container_retry: 'Файл открыт заново: контейнер не распознан', user_report: 'Сообщение зрителя', buffer_stall: 'Завис буфер'
  };
  // Что зритель выбрал в «Диагностике» плеера (приходит на месте кода ошибки)
  var PROBLEMS = { no_audio: 'нет звука', no_video: 'нет изображения', stutter: 'тормозит или зависает', other: 'другая проблема' };
  function kind(k) { return KINDS[k] || k || 'неизвестно'; }
  function signature(s) {
    var p = String(s || '').split('|'), code = (p[1] || '').replace(/^ERROR_CODE_/, '');
    if (p[0] === 'user_report') code = PROBLEMS[code] || code;
    return { kind: p[0], text: [code].concat(p.slice(2)).filter(Boolean).join(', ') };
  }

  function showReport(id) {
    dialog('Отчёт ' + id, function (close) {
      var box = h('div', null, h('p', { cls: 'muted' }, 'Загрузка…')), text = '';
      api('/api/admin/diagnostics/' + id).then(function (d) {
        var r = d.report || {}, dev = r.device || {}, e = r.error || {}, m = r.media || {}, pb = r.playback || {}, pl = r.player || {}, app = r.app || {}, au = r.audio || {}, head = m.head || {};
        var out = pb.audioOutput, causes = e.causes || [];
        var first = function (key) { return causes.map(function (c) { return c[key]; }).filter(Boolean)[0]; };
        var join = function (a, sep) { return a.filter(Boolean).join(sep || ' '); };
        text = JSON.stringify(r, null, 2);
        fill(box,
          pairs([['Что произошло', kind(d.kind)], ['Причина', r.reason], ['Получен', date(d.receivedAt)], ['Ошибка', join([e.codeName, e.code && '(' + e.code + ')'])], ['Сообщение', e.message],
            ['Формат', e.mime], ['Декодер', first('decoder')], ['MediaCodec', first('diagnostic')],
            ['Что пробовал плеер', (pl.steps || []).map(function (s) { return kind(s.kind) + ' на ' + Math.round((s.atMs || 0) / 1000) + ' с'; }).join(', затем ')]]),
          h('h3', null, 'Воспроизведение'),
          pairs([['Видео', pb.videoFormat], ['Декодер видео', pb.videoDecoder], ['Потеряно кадров', pb.droppedFrames], ['Звук', pb.audioFormat], ['Декодер звука', pb.audioDecoder],
            ['Выход звука', out ? out.encoding + ', ' + out.channels + ' кан., ' + out.sampleRate + ' Гц' : pb.audioFormat ? 'не открыт' : ''], ['Звук пошёл', out ? (pb.audioPlaying ? 'да' : 'нет') : ''],
            ['Громкость', pb.systemVolume !== undefined ? pb.systemVolume + ' из ' + pb.systemVolumeMax : ''], ['Обрывы звука', pb.audioUnderruns],
            ['Ответ TorrServer', head.probeError || (head.http ? 'HTTP ' + join([head.http, head.contentType, head.contentRange], ', ') : '')], ['Начало файла', head.hex],
            ['Плеер', join([pl.current === 'vlc' ? 'libVLC' : 'ExoPlayer', pl.decoderMode && 'декодер ' + pl.decoderMode, pl.effectiveAudioMode && 'звук ' + pl.effectiveAudioMode], ', ')]]),
          h('h3', null, 'Устройство'),
          pairs([['Модель', join([dev.manufacturer, dev.model])], ['Процессор', join([dev.socManufacturer, dev.socModel]) || dev.hardware], ['Android', dev.android ? dev.android + ' (SDK ' + dev.sdk + ')' : ''], ['Прошивка', dev.buildId],
            ['Экран', dev.display ? join([dev.display.mode, (dev.display.hdr || []).join(', ')], ', ') : ''], ['Память', dev.ramMb ? dev.ramMb + ' МБ' : ''], ['Звук без перекодирования', (au.passthrough || []).join(', ')], ['Приложение', app.version]]),
          h('h3', null, 'Файл'),
          pairs([['Название', m.title], ['Раздача', m.torrentTitle], ['Файл', m.fileName ? m.fileName + (m.fileSize ? ', ' + bytes(m.fileSize) : '') : ''], ['Хеш', m.hash], ['Позиция', m.positionMs !== undefined ? clock(m.positionMs / 1000) + (m.durationMs ? ' из ' + clock(m.durationMs / 1000) : '') : '']]),
          (m.tracks || []).length ? h('div', { cls: 'block' }, table(['Дорожка', 'Формат', 'Параметры', 'Язык', 'Поддержка'], m.tracks.map(function (t) {
            return row(t.type + (t.selected ? ', выбрана' : ''), join([t.mime, t.codecs], ', '), t.width ? t.width + '×' + t.height : t.channels ? t.channels + ' кан.' : '', t.lang || '', h('span', { cls: t.support === 'YES' ? 'good' : 'bad' }, t.support));
          }))) : null,
          (pb.events || []).length ? h('details', null, h('summary', null, 'События плеера'), h('pre', null, pb.events.join('\n'))) : null,
          h('details', null, h('summary', null, 'Отчёт целиком'), h('pre', null, text)));
      }).catch(function (x) { fill(box, h('p', { cls: 'error' }, x.message)); });
      return [box, h('div', { cls: 'actions' }, button('Скопировать отчёт', function () {
        if (!navigator.clipboard) throw new Error('Браузер не даёт копировать по http — откройте «Отчёт целиком»');
        return navigator.clipboard.writeText(text).then(function () { toast('Отчёт скопирован'); });
      }), h('button', { type: 'button', onclick: close }, 'Закрыть'))];
    });
  }

  function diagnostics(main) {
    var body = h('div'), list = h('div'), days = h('select', { 'aria-label': 'Период', onchange: load }, [[7, 'За неделю'], [30, 'За месяц'], [90, 'За 3 месяца'], [365, 'За год']].map(function (d) {
      return h('option', { value: d[0], selected: d[0] === 30 }, d[1]);
    }));
    function reports(sig) {
      return api('/api/admin/diagnostics?limit=100' + (sig ? '&signature=' + encodeURIComponent(sig) : '')).then(function (d) {
        fill(list, block(sig ? 'Отчёты: ' + kind(signature(sig).kind) + ' ' + signature(sig).text : 'Последние отчёты', null,
          sig ? h('p', null, h('button', { type: 'button', cls: 'link', onclick: function () { reports(); } }, 'Показать все')) : null,
          d.items.length ? table(['Устройство', 'Что произошло', 'Файл', 'Когда'], d.items.map(function (r) {
            var f = r.media && r.media.fileName || '';
            return row([h('button', { type: 'button', cls: 'link', onclick: function () { showReport(r.id); } }, r.device || 'Устройство'), h('div', { cls: 'sub' }, r.appVersion || '')],
              [kind(r.kind), h('div', { cls: 'sub cut', title: r.reason }, r.reason || '')], h('div', { cls: 'cut', title: f }, f.split('/').pop()), when(r.receivedAt));
          })) : empty('Отчётов нет', 'Устройства присылают их сами, когда видео не играет.')));
      });
    }
    function drop(title, text, query) {
      return ask(title, text, 'Удалить', true).then(function (ok) { return ok && api('/api/admin/diagnostics' + query, 'DELETE').then(function (d) { toast('Удалено отчётов: ' + d.deleted); return load(); }); });
    }
    function load() {
      return api('/api/admin/diagnostics/summary?days=' + days.value).then(function (d) {
        fill(body, d.signatures.length ? table(['Сбой', 'Отчётов', 'Устройств', 'Последний', ''], d.signatures.map(function (s) {
          var p = signature(s.signature);
          return row([h('button', { type: 'button', cls: 'link', onclick: function () { reports(s.signature).then(function () { list.scrollIntoView({ block: 'start' }); }); } }, kind(p.kind)), h('div', { cls: 'sub wrap-any' }, p.text)],
            h('span', { cls: 'num' }, s.reports), h('span', { cls: 'num' }, s.devices), when(s.last), actions(button('Исправлено', function () {
              return drop('Отметить исправленным?', 'Удалится отчётов: ' + s.reports + '. Если сбой повторится, появятся новые.', '?signature=' + encodeURIComponent(s.signature));
            })));
        })) : empty('Сбоев за период нет', 'Устройства присылают отчёт сами, когда видео не играет.'),
          (d.devices || []).length ? block('На каких устройствах', null, table(['Устройство', 'Отчётов', 'Приложение', 'Последний'], d.devices.map(function (x) {
            return row(x.device || 'неизвестно', h('span', { cls: 'num' }, x.reports), x.appVersion || '', when(x.last));
          }))) : null);
        return reports();
      }).catch(function (e) { fill(body, h('p', { cls: 'error' }, e.message)); });
    }
    fill(main, header('Диагностика', 'Отчёты устройств о том, что не воспроизвелось.', days, button('Скачать', function () {
      return api('/api/admin/diagnostics/export?days=' + days.value).then(function (d) {
        var a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' })), download: 'torrstream-diagnostics.json' });
        document.body.appendChild(a); a.click(); a.remove();
      });
    }), button('Удалить все', function () { return drop('Удалить все отчёты?', 'Вернуть их нельзя.', ''); }, 'danger')), body, list);
    return load();
  }

  // ---------- Обновление и система ----------

  function waitRestart(box, from) {
    var until = Date.now() + 120000;
    fill(box, h('p', null, 'Сервер перезапускается, это займёт около 10 секунд.'));
    (function poll() {
      setTimeout(function () {
        fetch('/api/version', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
          if (d.version && d.version !== from) { toast('Работает версия ' + d.version); show(); } else again();
        }).catch(again);
      }, 2000);
      function again() {
        if (Date.now() < until) poll();
        else fill(box, h('p', { cls: 'error' }, 'Сервер не ответил за 2 минуты. Проверьте, что он запущен.'));
      }
    })();
  }

  function update(main) {
    return Promise.all([api('/api/admin/update'), api('/api/status/load')]).then(function (r) {
      var sys = r[1].system, st = r[1].storage, box = h('section', { cls: 'hall' }), night = h('div', { cls: 'panel switches block' });
      function draw(d) {
        var auto = h('input', { type: 'checkbox', checked: d.auto, onchange: function () {
          api('/api/admin/update/settings', 'POST', { auto: auto.checked }).then(function () { toast(auto.checked ? 'Обновления ставятся ночью сами' : 'Автоустановка выключена'); }, function (e) { toast(e.message, true); });
        } });
        var note = d.mode === 'android' ? 'Сервер на Android обновляет приложение TorrStream Server.' : d.mode === 'source' ? 'Сервер запущен из исходников и обновляется вручную.' : !d.canSelfUpdate ? 'Нет прав на запись в папку сервера. Обновите его скриптом установки.' : '';
        fill(box, h('h1', null, String(d.current).replace('TorrStream.', 'TorrStream ')),
          h('p', null, d.busy ? (d.step || 'Обновление') + (d.progress >= 0 ? ', ' + d.progress + ' %' : '') + '…' : d.available ? h('strong', null, 'Можно обновить до ' + d.latest) : 'Установлена последняя версия. Проверено ' + ago(d.checkedAt) + '.'),
          d.error ? h('p', { cls: 'error' }, d.error) : null,
          d.available && (d.notes || []).length ? h('ul', null, d.notes.map(function (n) { return h('li', null, n); })) : null,
          note ? h('p', { cls: 'hint' }, note) : null,
          h('div', { cls: 'tools' },
            d.available && d.canSelfUpdate && !d.busy ? button('Обновить', function () {
              return ask('Обновить до ' + d.latest + '?', 'Сервер перезапустится, это около 10 секунд.' + (d.activeStreams ? ' Просмотров прервётся: ' + d.activeStreams + '.' : ''), 'Обновить').then(function (ok) {
                if (!ok) return;
                var t = setInterval(function () { api('/api/admin/update').then(draw, function () { }); }, 1000);
                return api('/api/admin/update/install', 'POST').then(function () { clearInterval(t); waitRestart(box, d.current); }, function (e) { clearInterval(t); toast(e.message, true); return show(); });
              });
            }, 'primary') : null,
            button('Проверить', function () { return api('/api/admin/update/check', 'POST').then(function (x) { draw(x); toast(x.error || (x.available ? 'Доступна ' + x.latest : 'Новой версии нет'), !!x.error); }); }),
            d.rollback && !d.busy ? button('Вернуть ' + (d.rollback.version || 'прежнюю версию'), function () {
              return ask('Вернуть прежнюю версию?', 'Сервер перезапустится.', 'Вернуть').then(function (ok) { return ok && api('/api/admin/update/rollback', 'POST').then(function (x) { waitRestart(box, x.current); }); });
            }) : null));
        fill(night, d.canSelfUpdate ? h('label', { cls: 'check' }, auto, h('span', null, 'Обновлять ночью автоматически', h('small', null, 'С ' + d.autoHours[0] + ' до ' + (d.autoHours[d.autoHours.length - 1] + 1) + ' часов, если никто не смотрит.'))) : null);
        night.hidden = !d.canSelfUpdate;
      }
      draw(r[0]);
      fill(main, box, night,
        block('Компьютер', null, pairs([['Имя', sys.hostname], ['Система', sys.platform + ', ' + sys.arch], ['Процессор', sys.cpus.model + ', ядер: ' + sys.cpus.count], ['Память', bytes(sys.memory.used) + ' из ' + bytes(sys.memory.total)], ['Среда', sys.nodeVersion], ['Работает', r[1].process.uptime.formatted]])),
        block('Что занимает место', null, table(['Данные', 'Где', 'Размер'], [['База данных', st.database], ['Видео на диске', st.hls], ['Видео в памяти', st.hlsRam], ['Кэш модулей', st.cache]].filter(function (x) { return x[1]; }).map(function (x) {
          return row(x[0], h('span', { cls: 'wrap-any muted' }, x[1].path || ''), h('span', { cls: 'num' }, x[1].sizeFormatted ? neat(x[1].sizeFormatted) : ''));
        }))));
    });
  }

  // ==================== КАРКАС ====================

  var PAGES = {
    overview: ['Обзор', overview], online: ['Онлайн', online], streams: ['Потоки', streams], devices: ['Устройства', devices], access: ['Доступ', access], traffic: ['Трафик', traffic],
    catalogs: ['Каталоги', catalogs], modules: ['Модули', modules], settings: ['Настройки', settings], diagnostics: ['Диагностика', diagnostics], update: ['Версия и система', update]
  };
  var GROUPS = [['overview', 'online', 'streams'], ['devices', 'access', 'traffic'], ['catalogs', 'modules'], ['settings', 'diagnostics', 'update']];
  var TABS = ['overview', 'online', 'devices', 'access'];   // на телефоне внизу, остальное — под «Ещё»
  var mainEl = null, navEl = null, tabsEl = null, updateReady = false;

  function page() { var p = location.hash.slice(1); return Object.prototype.hasOwnProperty.call(PAGES, p) ? p : 'overview'; }

  function drawNav() {
    var cur = page();
    fill(navEl, links(cur));
    var other = TABS.indexOf(cur) === -1;
    fill(tabsEl, TABS.map(function (p) { return h('a', { href: '#' + p, 'aria-current': p === cur ? 'page' : null }, icon(p), PAGES[p][0]); }),
      h('button', { type: 'button', 'aria-current': other ? 'page' : null, onclick: function () {
        dialog('Разделы', function (close) { return h('nav', { cls: 'nav', 'aria-label': 'Все разделы', onclick: function (e) { if (e.target.closest('a')) close(); } }, links(cur)); });
      } }, icon(other ? cur : 'more'), other ? PAGES[cur][0].split(' ')[0] : 'Ещё'));
  }
  function links(cur) {
    return GROUPS.map(function (g) {
      return h('ul', null, g.map(function (p) {
        return h('li', null, h('a', { href: '#' + p, 'aria-current': p === cur ? 'page' : null }, icon(p), PAGES[p][0], p === 'update' && updateReady ? h('span', { cls: 'mark', title: 'Есть новая версия' }) : null));
      }));
    });
  }

  var turn = 0;
  function show() {
    if (!mainEl || !me) return Promise.resolve();
    var p = page(), my = ++turn;
    timers.splice(0).forEach(clearInterval);
    drawNav();
    document.title = PAGES[p][0] + ', TorrStream';
    // Раздел собирается в новый узел: опоздавший ответ прежнего раздела пишет в снятый
    var same = mainEl.dataset.page === p;
    var next = h('main', { cls: same ? 'main' : 'main fresh', id: 'main', tabindex: '-1' }, h('p', { cls: 'muted' }, 'Загрузка…'));
    next.dataset.page = p;
    if (!same) { mainEl.replaceWith(next); mainEl = next; window.scrollTo(0, 0); }
    return Promise.resolve().then(function () { return PAGES[p][1](next); }).catch(function (e) {
      fill(next, header(PAGES[p][0]), h('p', { cls: 'error' }, e.message), h('div', { cls: 'block' }, h('button', { type: 'button', onclick: show }, 'Повторить')));
    }).then(function () {
      if (same && my === turn) { mainEl.replaceWith(next); mainEl = next; }
    });
  }

  function logo() { return h('div', { cls: 'logo' }, h('i', { 'aria-hidden': 'true' }), 'TorrStream'); }

  function shell() {
    navEl = h('nav', { cls: 'nav', 'aria-label': 'Разделы' });
    tabsEl = h('nav', { cls: 'tabs', 'aria-label': 'Быстрый переход' });
    mainEl = h('main', { cls: 'main', id: 'main' });
    fill(document.getElementById('app'), h('div', { cls: 'shell' }, h('div', { cls: 'side' }, logo(), navEl,
      h('div', { cls: 'who' }, h('b', { 'aria-hidden': 'true' }, me.login.charAt(0)), h('span', { title: 'Вы вошли как ' + me.login }, me.login), button('Выйти', function () { return api('/api/account/logout', 'POST', {}).then(function () { keepToken(''); return start(); }); }, 'link'))), mainEl, tabsEl));
    show();
    api('/api/admin/update').then(function (d) { updateReady = !!d.available; if (navEl) drawNav(); }, function () { });
  }

  function gate(first) {
    var login = h('input', { type: 'text', autocomplete: 'username', autocapitalize: 'none', required: true }), pass = h('input', { type: 'password', autocomplete: first ? 'new-password' : 'current-password', required: true });
    var code = h('input', { type: 'text', autocomplete: 'off', required: true });
    var fields = [field('Логин', login, first ? 'Латинские буквы и цифры, от 3' : null), field('Пароль', pass, first ? 'От 6 символов' : null)];
    if (first && state.setupCodeRequired) fields.push(field('Код из журнала сервера', code, 'Сервер напечатал его при запуске'));
    fill(document.getElementById('app'), h('main', { cls: 'hall gate', id: 'main' }, h('div', { cls: 'about' }, logo(),
      h('h1', null, first ? 'Создайте администратора' : 'Вход в управление сервером'),
      h('p', null, first ? 'Он будет управлять сервером и учётными записями остальных.' : 'Нужна учётная запись администратора.')),
      h('div', { cls: 'card' }, form('form', fields, first ? 'Создать' : 'Войти', function () {
        var body = { login: login.value.trim(), password: pass.value, code: code.value };
        return (first ? api('/api/admin/setup', 'POST', body) : api('/api/account/login', 'POST', { login: body.login, password: body.password })).then(function (d) {
          if (!first && d.role !== 'admin') throw new Error('Учётная запись ' + d.login + ' не управляет сервером. Войдите под администратором.');
          keepToken(d.token);
          if (d.recoveryCode) {
            dialog('Код восстановления пароля', function (close) {
              return [h('p', null, 'Запишите его: по нему вы зададите новый пароль, если забудете этот. Больше он не покажется.'), h('p', { cls: 'code' }, d.recoveryCode),
                h('div', { cls: 'actions' }, copy(d.recoveryCode), h('button', { type: 'button', cls: 'primary', onclick: close }, 'Записано'))];
            }, start);
          } else return start();
        });
      }))));
    login.focus();
  }

  function start() {
    timers.splice(0).forEach(clearInterval);
    return api('/api/admin/state').then(function (d) {
      // Токен устарел — может подойти cookie
      if (!d.user && token) { keepToken(''); return start(); }
      state = d;
      me = d.user && d.user.role === 'admin' ? d.user : null;
      if (me) shell(); else { mainEl = navEl = null; gate(!d.hasAdmin); }
    }).catch(function () {
      fill(document.getElementById('app'), h('main', { cls: 'hall gate', id: 'main' }, h('div', { cls: 'about' }, logo(), h('h1', null, 'Сервер не отвечает'), h('p', null, 'Проверьте, что он запущен.'), h('div', { cls: 'tools' }, h('button', { type: 'button', cls: 'primary', onclick: start }, 'Повторить')))));
    });
  }

  window.addEventListener('hashchange', function () {
    [].forEach.call(document.querySelectorAll('dialog[open]'), function (d) { d.close(); });
    show();
  });
  start();
})();
