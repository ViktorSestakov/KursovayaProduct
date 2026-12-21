// Клиентское приложение (обычный JavaScript, без сборки и фреймворков).
// Один файл: HTTP-клиент, роутер по hash, разделы по ролям, формы и диалоги.

'use strict';

// ============ Утилиты ============
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = Boolean(v);
    else if (k === 'selected') el.selected = Boolean(v);
    else if (k === 'disabled') el.disabled = true;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) { c.forEach(add); return; }
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  children.forEach(add);
  return el;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
function fmtDate(d) {
  if (!d) return '—';
  const [y, m, dd] = d.split('-').map(Number);
  return `${dd} ${MONTHS[m - 1]} ${y}`;
}
function fmtDateShort(d) { if (!d) return '—'; const [, m, dd] = d.split('-').map(Number); return `${dd}.${pad2(m)}`; }
function fmtStamp(dt) {
  if (!dt) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(dt);
  if (!m) return dt;
  return `${m[3]}.${m[2]}.${m[1]} ${m[4]}:${m[5]}`;
}
function fmtMoney(kop) {
  if (kop === null || kop === undefined) return '—';
  const sign = kop < 0 ? '−' : '';
  const abs = Math.abs(kop);
  const rub = Math.floor(abs / 100);
  const k = abs % 100;
  return `${sign}${String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}${k ? ',' + pad2(k) : ''} ₽`;
}
function rubToKop(v) {
  const s = String(v ?? '').trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  const [r, k = ''] = s.split('.');
  return Number(r) * 100 + Number(k.padEnd(2, '0'));
}
function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const debounce = (fn, ms = 250) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
function debounceAsync(fn, ms = 250) {
  let t; let seq = 0;
  return (...a) => new Promise((resolve) => {
    clearTimeout(t);
    const my = ++seq;
    t = setTimeout(() => { Promise.resolve(fn(...a)).then((v) => { if (my === seq) resolve(v); }); }, ms);
  });
}

const STATUS = {
  new: { label: 'Оформлено', cls: 'badge-accent' },
  confirmed: { label: 'Подтверждено', cls: 'badge-ok' },
  checked_in: { label: 'Заселено', cls: 'badge-ok' },
  checked_out: { label: 'Завершено', cls: 'badge-muted' },
  cancelled: { label: 'Отменено', cls: 'badge-danger' },
};
const METHODS = { cash: 'Наличные', card: 'Карта', bank_transfer: 'Банковский перевод' };
const BLOCK_TYPES = { repair: 'Ремонт', other: 'Иная недоступность' };
const ROLES = { admin: 'Администратор', reception: 'Служба приёма', manager: 'Руководитель' };
const HOUSEKEEPING = { ready: 'Готов', dirty: 'Требует уборки' };
const AUDIT_ACTIONS = {
  'user.create': 'Создан пользователь', 'user.update': 'Изменён пользователь', 'user.disable': 'Пользователь отключён',
  'category.create': 'Создана категория', 'category.update': 'Изменена категория',
  'room.create': 'Создан номер', 'room.update': 'Изменён номер', 'room.archive': 'Номер в архиве', 'room.unarchive': 'Номер возвращён из архива',
  'housekeeping.mark_ready': 'Номер подготовлен', 'housekeeping.mark_dirty': 'Номер требует уборки',
  'block.create_repair': 'Назначен ремонт', 'block.create_other': 'Назначена недоступность', 'block.cancel': 'Недоступность снята',
  'guest.create': 'Создан гость', 'guest.update': 'Изменён гость',
  'booking.create': 'Создана бронь', 'booking.update': 'Изменены условия', 'booking.update_periods': 'Изменены периоды',
  'booking.confirm': 'Бронь подтверждена', 'booking.cancel': 'Бронь отменена',
  'booking.check_in': 'Заселение', 'booking.check_out': 'Выезд', 'booking.extend': 'Продление', 'booking.relocate': 'Переселение',
  'booking.recalc': 'Перерасчёт', 'payment.create': 'Оплата', 'payment.refund': 'Возврат',
  'auth.login': 'Вход в систему', 'auth.logout': 'Выход из системы',
};
const ENTITY_TYPES = { user: 'Пользователь', category: 'Категория', room: 'Номер', room_block: 'Недоступность', guest: 'Гость', booking: 'Бронза', payment: 'Оплата' };
const actionLabel = (a) => AUDIT_ACTIONS[a] || a;
const entityLabel = (t) => ENTITY_TYPES[t] || t;
function statusBadge(status) { const s = STATUS[status] || { label: status, cls: '' }; return h('span', { class: `badge ${s.cls}` }, s.label); }

// ============ HTTP-клиент ============
async function api(method, url, body) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  let res;
  try { res = await fetch(url, opts); } catch { throw new Error('Нет связи с сервером. Проверьте, что приложение запущено.'); }
  let data = null;
  try { data = await res.json(); } catch { /* пусто */ }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Ошибка ${res.status}`);
    err.status = res.status; err.code = data?.error?.code; err.details = data?.error?.details;
    if (res.status === 401 && state.user) { state.user = null; renderLogin(); }
    throw err;
  }
  return data;
}

// ============ Состояние приложения ============
const state = {
  user: null, today: null, meta: null,
  route: '', data: null, filters: {}, tab: '', expanded: {},
  categories: [], rooms: [],
};

function navigate(path, opts = {}) {
  const target = '#' + path;
  if (location.hash !== target) { history.pushState(null, '', target); }
  loadRoute();
}
// Ссылки и переходы по истории обрабатывает hashchange. pushState вызывает loadRoute вручную.
function parseHash() {
  const raw = location.hash.replace(/^#/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const query = Object.fromEntries(new URLSearchParams(queryPart).entries());
  return { path: pathPart || '/', parts, query };
}

// ============ Уведомления и диалоги ============
function toast(message, kind = '') {
  const el = h('div', { class: `toast ${kind === 'ok' ? 'toast-ok' : kind === 'err' ? 'toast-err' : ''}`, role: 'status' }, message);
  $('#toast-wrap').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

/** Модальное окно с произвольным содержимым. Возвращает { dialog, body, foot, close }. */
function openDialog(title, { wide = false } = {}) {
  const dialog = h('dialog', {});
  const body = h('div', { class: 'dialog-body' });
  const foot = h('div', { class: 'dialog-foot' });
  const head = h('div', { class: 'dialog-head' },
    h('h2', {}, title),
    h('button', { type: 'button', class: 'btn btn-sm', 'aria-label': 'Закрыть', onclick: () => dialog.close() }, '✕'));
  dialog.appendChild(head); dialog.appendChild(body); dialog.appendChild(foot);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  document.body.appendChild(dialog);
  dialog.showModal();
  return { dialog, body, head, foot, close: () => dialog.close() };
}

function formError(container, message) {
  let el = $('.form-error', container);
  if (!el) { el = h('div', { class: 'form-error', role: 'alert' }); container.appendChild(el); }
  el.textContent = message;
}
function clearFormError(container) { $('.form-error', container)?.remove(); }

/** Простая форма: fieldDefs = [{name, label, type, value, options, required, hint, min, step, placeholder, datalist}] */
function buildForm(fieldDefs, { grid = true } = {}) {
  const form = h('form', { class: grid ? 'form-grid' : '', novalidate: true });
  const fields = {};
  for (const def of fieldDefs) {
    const wrap = h('div', { class: 'field' });
    const id = `f_${def.name}_${Math.random().toString(36).slice(2, 7)}`;
    wrap.appendChild(h('label', { for: id }, def.label + (def.required ? ' *' : '')));
    let input;
    if (def.type === 'select') {
      input = h('select', { id, name: def.name, disabled: def.disabled });
      const opts = def.options || [];
      if (def.placeholder) input.appendChild(h('option', { value: '' }, def.placeholder));
      for (const o of opts) input.appendChild(h('option', { value: String(o.value) }, o.label));
      if (def.value !== undefined && def.value !== null) input.value = String(def.value);
    } else if (def.type === 'textarea') {
      input = h('textarea', { id, name: def.name, placeholder: def.placeholder || '', disabled: def.disabled });
      if (def.value !== undefined && def.value !== null) input.value = String(def.value);
    } else if (def.type === 'checkbox') {
      input = h('input', { id, name: def.name, type: 'checkbox', checked: Boolean(def.value), disabled: def.disabled });
    } else {
      input = h('input', { id, name: def.name, type: def.type || 'text', disabled: def.disabled, placeholder: def.placeholder || '', autocomplete: 'off' });
      if (def.min !== undefined) input.min = def.min;
      if (def.step !== undefined) input.step = def.step;
      if (def.value !== undefined && def.value !== null) input.value = String(def.value);
      if (def.type === 'date' && input.value && !/^\d{4}-\d{2}-\d{2}$/.test(input.value)) input.value = '';
      if (def.datalist) {
        input.setAttribute('list', id + '_list');
        const dl = h('datalist', { id: id + '_list' });
        for (const v of def.datalist) dl.appendChild(h('option', { value: v }));
        wrap.appendChild(dl);
      }
    }
    if (def.required) input.required = true;
    if (def.autofocus) input.autofocus = true;
    wrap.appendChild(input);
    if (def.hint) wrap.appendChild(h('div', { class: 'hint' }, def.hint));
    form.appendChild(wrap);
    fields[def.name] = input;
  }
  return { form, fields };
}
function readForm(fields) {
  const out = {};
  for (const [k, el] of Object.entries(fields)) {
    out[k] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return out;
}

/** Диалог подтверждения. Возвращает Promise<boolean>. */
function confirmDialog(title, message, { confirmLabel = 'Подтвердить', danger = false, inputLabel = null, inputPlaceholder = '', required = false } = {}) {
  return new Promise((resolve) => {
    const d = openDialog(title);
    const content = h('div', {});
    const p = h('div', {}, message);
    content.appendChild(p);
    let input = null;
    if (inputLabel) {
      const f = h('div', { class: 'field' }); f.style.marginTop = '10px';
      f.appendChild(h('label', { for: 'confirm-input' }, inputLabel + (required ? ' *' : '')));
      input = h('input', { id: 'confirm-input', type: 'text', placeholder: inputPlaceholder, autocomplete: 'off' });
      f.appendChild(input); content.appendChild(f);
    }
    d.body.appendChild(content);
    let done = false;
    const finish = (v) => { if (done) return; done = true; d.close(); resolve(v); };
    d.foot.appendChild(h('button', { type: 'button', class: 'btn', onclick: () => finish(false) }, 'Отмена'));
    d.foot.appendChild(h('button', {
      type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`,
      onclick: () => {
        if (required && input && !input.value.trim()) { formError(content, 'Заполните обязательное поле'); return; }
        finish(input ? input.value.trim() : true);
      },
    }, confirmLabel));
    d.dialog.addEventListener('close', () => finish(false));
    if (input) input.focus(); else d.foot.querySelector('button:last-child').focus();
  });
}

/** Запуск действия с блокировкой кнопки и уведомлением об ошибке. */
async function runAction(btn, fn, { success = null } = {}) {
  const original = btn?.disabled;
  if (btn) btn.disabled = true;
  try {
    const result = await fn();
    if (success) toast(success, 'ok');
    return result;
  } catch (err) {
    toast(err.message || 'Ошибка', 'err');
    return null;
  } finally {
    if (btn) btn.disabled = original || false;
  }
}

// ============ Навигация и роли ============
const NAV_ITEMS = [
  { id: 'today', label: 'Сегодня', href: '#/', roles: ['admin', 'reception', 'manager'] },
  { id: 'rooms', label: 'Номера', href: '#/rooms', roles: ['admin', 'reception', 'manager'] },
  { id: 'guests', label: 'Гости', href: '#/guests', roles: ['admin', 'reception', 'manager'] },
  { id: 'bookings', label: 'Бронирования', href: '#/bookings', roles: ['admin', 'reception', 'manager'] },
  { id: 'calendar', label: 'Календарь', href: '#/calendar', roles: ['admin', 'reception', 'manager'] },
  { id: 'users', label: 'Пользователи', href: '#/users', roles: ['admin'] },
  { id: 'payments', label: 'Оплаты', href: '#/payments', roles: ['admin', 'reception', 'manager'] },
  { id: 'states', label: 'Состояние номеров', href: '#/states', roles: ['admin', 'reception', 'manager'] },
  { id: 'reports', label: 'Отчёты', href: '#/reports', roles: ['admin', 'reception', 'manager'] },
  { id: 'audit', label: 'История операций', href: '#/audit', roles: ['admin', 'manager'] },
];
const canEdit = () => state.user && (state.user.role_code === 'admin' || state.user.role_code === 'reception');
const isAdmin = () => state.user && state.user.role_code === 'admin';
const canEditRooms = () => state.user && state.user.role_code === 'admin';
const canSeeAudit = () => state.user && (state.user.role_code === 'admin' || state.user.role_code === 'manager');

function renderNav() {
  const nav = $('#sidebar');
  nav.innerHTML = '';
  const current = parseHash().parts[0] || 'today';
  for (const item of NAV_ITEMS) {
    if (!state.user || !item.roles.includes(state.user.role_code)) continue;
    nav.appendChild(h('a', { href: item.href, 'aria-current': current === item.id ? 'page' : null }, item.label));
  }
}

function setupShell() {
  $('#topbar').hidden = false;
  $('#sidebar').hidden = false;
  $('#topbar-date').textContent = state.today ? `Сегодня: ${fmtDate(state.today)}` : '';
  $('#topbar-user').textContent = state.user ? `${state.user.full_name} — ${ROLES[state.user.role_code] || state.user.role_code}` : '';
  renderNav();
}
function hideShell() {
  $('#topbar').hidden = true;
  $('#sidebar').hidden = true;
  $('#sidebar').classList.remove('open');
  $('#menu-btn').setAttribute('aria-expanded', 'false');
}

function renderLogin(message = '') {
  hideShell();
  const main = replaceView();
  const err = h('div', { class: 'form-error', role: 'alert', hidden: !message }, message);
  const { form, fields } = buildForm([
    { name: 'login', label: 'Логин', required: true, autofocus: true, placeholder: 'Логин сотрудника' },
    { name: 'password', label: 'Пароль', type: 'password', required: true },
  ]);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const btn = $('button[type=submit]', form);
    btn.disabled = true;
    try {
      const res = await api('POST', '/api/auth/login', { login: fields.login.value, password: fields.password.value });
      state.user = res.user; state.today = res.today; state.meta = res;
      setupShell();
      navigate('/');
    } catch (ex) {
      err.textContent = ex.message; err.hidden = false;
    } finally { btn.disabled = false; }
  });
  form.appendChild(err);
  form.appendChild(h('div', { class: 'form-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Войти')));
  main.appendChild(h('div', { class: 'login-box' },
    h('h1', {}, 'Гостиница «Урал»'),
    h('div', { class: 'page-sub' }, 'Управление номерным фондом'),
    form,
    h('div', { class: 'small muted', style: 'margin-top:12px' }, 'Доступ только для сотрудников. Пароли хранятся в виде хешей scrypt.')));
  fields.login.focus();
}

// ============ Роутинг ============
const ROUTES = {
  today: renderToday,
  rooms: renderRooms,
  guests: renderGuests,
  bookings: renderBookings,
  calendar: renderCalendar,
  users: renderUsers,
  payments: renderPayments,
  states: renderStates,
  reports: renderReports,
  audit: renderAudit,
  login: renderLogin,
};

// Каждый переход получает свой контейнер. Поздний ответ с прошлого
// экрана обновит только отсоединённый узел, даже при повторном входе.
function replaceView() {
  const previous = $('#main');
  const next = previous.cloneNode(false);
  previous.replaceWith(next);
  return next;
}

async function loadRoute() {
  if (!state.user) { renderLogin(); return; }
  const { path, parts, query } = parseHash();
  const section = parts[0] || 'today';
  renderNav();
  $('#sidebar').classList.remove('open');
  const main = replaceView();
  const loading = h('div', { class: 'loading', role: 'status' }, 'Загрузка…');
  main.appendChild(loading);
  const fn = ROUTES[section];
  if (!fn || !NAV_ITEMS.find((n) => n.id === section)?.roles.includes(state.user.role_code)) {
    if (section === 'login') { renderLogin(); return; }
    main.innerHTML = '';
    main.appendChild(h('div', { class: 'panel' }, h('h1', {}, 'Раздел недоступен'), h('p', {}, 'У выбранной учётной записи нет доступа к этому разделу.')));
    return;
  }
  try {
    await fn(main, { parts, query });
  } catch (err) {
    if (!main.isConnected) return;
    main.innerHTML = '';
    if (err.status === 401) { renderLogin(); return; }
    main.appendChild(h('div', { class: 'panel' }, h('h2', {}, 'Не удалось загрузить данные'), h('div', { class: 'form-error' }, err.message), h('div', { class: 'form-actions' }, h('button', { class: 'btn', onclick: () => loadRoute() }, 'Повторить'))));
  }
}

// ============ Раздел «Сегодня» ============
async function renderToday(main, { query }) {
  const date = query.date || state.today;
  const data = await api('GET', `/api/dashboard?date=${encodeURIComponent(date)}`);
  main.innerHTML = '';
  const head = h('div', { class: 'page-head' },
    h('h1', {}, date === state.today ? 'Сегодняшняя смена' : `Смена на ${fmtDate(date)}`),
    h('span', { class: 'page-sub' }, `${fmtDate(date)} · ${WEEKDAYS[new Date(date + 'T12:00:00').getDay()]}`),
    h('span', { class: 'spacer' }),
    canEdit() && h('button', { type: 'button', class: 'btn btn-primary', onclick: () => openBookingDialog({ checkIn: date === state.today ? date : date }) }, 'Новая бронь'));
  main.appendChild(head);
  const navRow = h('div', { class: 'btn-row', style: 'margin-bottom:10px' },
    h('button', { class: 'btn btn-sm', onclick: () => navigate(`/?date=${addDays(date, -1)}`) }, '← Предыдущий день'),
    h('button', { class: 'btn btn-sm', onclick: () => navigate(`/?date=${state.today}`), disabled: date === state.today }, 'Сегодня'),
    h('button', { class: 'btn btn-sm', onclick: () => navigate(`/?date=${addDays(date, 1)}`) }, 'Следующий день →'));
  main.appendChild(navRow);

  if (data.arrivals.length) {
    const cat = h('table', {}, h('thead', {}, h('tr', {}, ['Код', 'Гость', 'Номер', 'Гостей', 'Заезд', 'Выезд', 'Цена/ночь', 'Статус', ''].map((t) => h('th', {}, t)))));
    const tb = h('tbody');
    for (const a of data.arrivals) {
      const row = h('tr', {},
        h('td', {}, h('a', { href: `#/bookings/b/${a.booking_id}` }, a.code)),
        h('td', {}, a.guest_name), h('td', {}, a.room_code), h('td', { class: 'num' }, a.guests_count),
        h('td', {}, fmtDate(a.check_in)), h('td', {}, fmtDate(a.check_out)), h('td', { class: 'num' }, fmtMoney(a.price_per_night)),
        h('td', {}, statusBadge(a.status)), h('td', { class: 'actions' }));
      if (canEdit()) {
        const act = h('td', { class: 'actions' });
        if (a.status === 'new') act.appendChild(h('button', { class: 'btn btn-sm', onclick: async (e) => { const r = await runAction(e.target, () => api('POST', `/api/bookings/${a.booking_id}/confirm`), { success: 'Бронь подтверждена' }); if (r) loadRoute(); } }, 'Подтвердить'));
        act.appendChild(h('button', { class: 'btn btn-sm btn-primary', onclick: (e) => doCheckIn(e.target, a.booking_id) }, 'Заселить'));
        act.appendChild(h('button', { class: 'btn btn-sm btn-link', onclick: () => openBookingDialog({ id: a.booking_id }) }, 'Открыть'));
        row.replaceChild(act, row.lastChild);
      }
      tb.appendChild(row);
    }
    cat.appendChild(tb);
    main.appendChild(h('section', { class: 'panel', 'aria-label': 'Ожидаемые заезды' }, h('div', { class: 'panel-head' }, h('h2', {}, `Ожидаемые заезды — ${data.arrivals.length}`)), h('div', { class: 'table-wrap' }, cat)));
  } else {
    main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Ожидаемые заезды')), h('div', { class: 'empty' }, 'На этот день заездов нет.')));
  }

  // Выезды (проживающие, у которых плановый выезд <= даты)
  const depRows = data.departures.length ? data.departures : [];
  if (depRows.length) {
    const cat = h('table', {}, h('thead', {}, h('tr', {}, ['Код', 'Гость', 'Номер', 'Плановый выезд', 'Статус', '', ''].map((t) => h('th', {}, t)))));
    const tb = h('tbody');
    for (const d of depRows) {
      const act = h('td', { class: 'actions' });
      if (canEdit()) act.appendChild(h('button', { class: 'btn btn-sm btn-primary', onclick: (e) => doCheckOut(e.target, d.booking_id, d.room_code) }, 'Выселить'));
      tb.appendChild(h('tr', {},
        h('td', {}, h('a', { href: `#/bookings/b/${d.booking_id}` }, d.code)), h('td', {}, d.guest_name), h('td', {}, d.room_code),
        h('td', {}, fmtDate(d.check_out) + (d.due ? ' (просрочен)' : '')),
        h('td', {}, statusBadge(d.status)),
        h('td', { class: 'actions' }, h('button', { class: 'btn btn-sm btn-link', onclick: () => openBookingDialog({ id: d.booking_id }) }, 'Открыть')),
        act));
    }
    cat.appendChild(tb);
    main.appendChild(h('section', { class: 'panel', 'aria-label': 'Выезды' }, h('div', { class: 'panel-head' }, h('h2', {}, `Выезды — ${depRows.length}`)), h('div', { class: 'table-wrap' }, cat)));
  } else {
    main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Выезды')), h('div', { class: 'empty' }, 'На этот день выездов нет.')));
  }

  // Проживающие
  if (data.staying.length) {
    const cat = h('table', {}, h('thead', {}, h('tr', {}, ['Код', 'Гость', 'Номер', 'Заезд (план / факт)', 'Выезд (план)', 'Действия'].map((t) => h('th', {}, t)))));
    const tb = h('tbody');
    for (const s of data.staying) {
      const act = h('td', { class: 'actions' });
      const row = h('tr', {},
        h('td', {}, h('a', { href: `#/bookings/b/${s.booking_id}` }, s.code)), h('td', {}, s.guest_name), h('td', {}, s.room_code),
        h('td', {}, `${fmtDate(s.check_in)} / ${s.actual_check_in ? fmtDate(s.actual_check_in.slice(0, 10)) : '—'}`),
        h('td', {}, fmtDate(s.check_out)),
        act);
      if (canEdit()) {
        const rowBtns = h('div', { class: 'btn-row' });
        rowBtns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openBookingDialog({ id: s.booking_id }) }, 'Открыть'));
        rowBtns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openExtendDialog(s) }, 'Продлить'));
        rowBtns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openRelocateDialog(s) }, 'Переселить'));
        act.appendChild(rowBtns);
      } else {
        act.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openBookingDialog({ id: s.booking_id }) }, 'Открыть'));
      }
      tb.appendChild(row);
    }
    cat.appendChild(tb);
    main.appendChild(h('section', { class: 'panel', 'aria-label': 'Проживающие' }, h('div', { class: 'panel-head' }, h('h2', {}, `Проживающие — ${data.staying.length}`)), h('div', { class: 'table-wrap' }, cat)));
  } else {
    main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Проживающие')), h('div', { class: 'empty' }, 'Сейчас никто не проживает.')));
  }

  // Номера: краткая сводка и уборка
  const occ = data.rooms.filter((r) => r.occupied).length;
  const dirty = data.rooms.filter((r) => !r.archived && !r.occupied && !r.active_block && r.housekeeping === 'dirty');
  const free = data.rooms.filter((r) => !r.archived && !r.occupied && !r.active_block && r.housekeeping === 'ready');
  const strip = h('div', { class: 'rooms-strip' });
  for (const r of data.rooms.filter((x) => !x.archived)) {
    const status = ROOM_STATE[r.occupied ? 'occupied' : r.active_block || r.housekeeping];
    strip.appendChild(h('span', { class: `room-chip ${status.chip}`, title: status.label }, `${r.code} · ${status.label}`));
  }
  const panelRooms = h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Номера'), h('span', { class: 'spacer' }), h('a', { href: '#/states' }, 'Состояние номеров →')));
  panelRooms.appendChild(strip);
  if (dirty.length) {
    panelRooms.appendChild(h('hr', { class: 'hr' }));
    panelRooms.appendChild(h('h3', {}, 'Требуют уборки'));
    const row = h('div', { class: 'btn-row', style: 'margin-top:6px' });
    for (const r of dirty) {
      row.appendChild(h('span', { class: 'room-chip warn' }, r.code));
      if (canEdit()) row.appendChild(h('button', { class: 'btn btn-sm', onclick: async (e) => { const ok = await runAction(e.target, () => api('POST', `/api/rooms/${r.id}/housekeeping`, { state: 'ready' }), { success: `Номер ${r.code} подготовлен` }); if (ok) loadRoute(); } }, `Отметить «Подготовлен» (${r.code})`));
    }
    panelRooms.appendChild(row);
  }
  panelRooms.appendChild(h('div', { class: 'small muted', style: 'margin-top:8px' }, `Свободно и готово: ${free.length} · Занято: ${occ} · Требует уборки: ${dirty.length} · Недоступно: ${data.rooms.filter(r => !r.archived && !r.occupied && r.active_block).length}`));
  main.appendChild(panelRooms);
}

async function doCheckIn(btn, bookingId) {
  btn.disabled = true;
  try {
    await api('POST', `/api/bookings/${bookingId}/check-in`, {});
    toast('Заселение выполнено', 'ok');
    loadRoute();
  } catch (err) { toast(err.message, 'err'); btn.disabled = false; }
}

async function doCheckOut(btn, bookingId, roomCode) {
  // Перерасчёт до сохранения: при досрочном выезде итог считается по фактическому сроку.
  let quote = null;
  try { quote = await api('GET', `/api/bookings/${bookingId}/checkout-quote`); } catch (err) { toast(err.message, 'err'); return false; }
  let message = `Завершить проживание в номере ${roomCode} и перевести номер в состояние «Требует уборки»?`;
  if (quote && !quote.regular) {
    const balance = quote.balance;
    const tail = balance.debt > 0 ? `Долг после перерасчёта: ${fmtMoney(balance.debt)}.` : balance.overpay > 0 ? `Переплата: ${fmtMoney(balance.overpay)}.` : 'Оплачено полностью.';
    message += `\n\nДосрочный выезд (${fmtDate(quote.checkout_date)}): итог по фактическому сроку ${fmtMoney(quote.total)} вместо ${fmtMoney(quote.planned_total)}. ${tail}`;
  }
  if (await confirmDialog('Выселение гостя', message, { confirmLabel: 'Выселить' })) {
    const result = await runAction(btn, () => api('POST', `/api/bookings/${bookingId}/check-out`, {}), { success: `Гость выселен, номер ${roomCode} требует уборки` });
    if (result) { loadRoute(); return true; }
  }
}

// ============ Диалоги бронирования ============
async function ensureRefs() {
  const [categories, rooms] = await Promise.all([api('GET', '/api/categories'), api('GET', '/api/rooms')]);
  state.categories = categories; state.rooms = rooms;
}

function openExtendDialog(stay) {
  const d = openDialog(`Продлить проживание — ${stay.code} (номер ${stay.room_code})`);
  const { form, fields } = buildForm([
    { name: 'new_check_out', label: 'Новый выезд', type: 'date', value: addDays(stay.check_out, 1), required: true, hint: `Текущая дата выезда: ${fmtDate(stay.check_out)}` },
    { name: 'reason', label: 'Причина изменения', type: 'text', placeholder: 'Необязательно' },
  ], { grid: false });
  d.body.appendChild(form);
  d.foot.appendChild(h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { type: 'button', class: 'btn btn-primary', onclick: async (e) => {
    clearFormError(d.body);
    const v = readForm(fields);
    try {
      await api('POST', `/api/bookings/${stay.booking_id}/extend`, { new_check_out: v.new_check_out, reason: v.reason });
      d.close(); toast('Проживание продлено', 'ok'); loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Продлить'));
  fields.new_check_out.focus();
}

async function openRelocateDialog(stay) {
  await ensureRefs();
  const d = openDialog(`Переселить — ${stay.code}`);
  const hints = h('div', { class: 'small muted' }, 'Ночь переселения относится к новому номеру. Прежний номер переводится в «Требует уборки».');
  const info = h('div', { class: 'form-info', hidden: true });
  const roomOptions = state.rooms.filter((r) => !r.archived && r.id !== stay.room_id).map((r) => ({ value: r.id, label: `${r.code} — ${r.category_name}, до ${r.capacity} гостей, ${fmtMoney(r.base_price)}/ночь` }));
  const { form, fields } = buildForm([
    { name: 'move_in', label: 'Дата переселения', type: 'date', value: stay.actual_check_in ? stay.actual_check_in.slice(0, 10) : state.today, min: state.today, required: true, hint: `Раньше даты выезда (${fmtDate(stay.check_out)})` },
    { name: 'room_id', label: 'Новый номер', type: 'select', options: roomOptions, placeholder: 'Выберите номер', required: true },
    { name: 'price_per_night', label: 'Согласованная цена за ночь, ₽', type: 'text', placeholder: 'Оставить прежнюю' },
    { name: 'reason', label: 'Примечание', type: 'text', placeholder: 'Необязательно' },
  ]);
  d.body.appendChild(hints); d.body.appendChild(info); d.body.appendChild(form);
  d.foot.appendChild(h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { type: 'button', class: 'btn btn-primary', onclick: async () => {
    clearFormError(d.body);
    const v = readForm(fields);
    const body = { room_id: Number(v.room_id), move_in: v.move_in };
    if (v.price_per_night !== '') body.price_per_night = v.price_per_night;
    try {
      await api('POST', `/api/bookings/${stay.booking_id}/relocate`, body);
      d.close(); toast('Гость переселен', 'ok'); loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Переселить'));
  fields.move_in.focus();
}

/**
 * Диалог создания новой брони (или открытия существующей: { id }).
 * Шаги подбора делаются запросами к /api/availability.
 */
async function openBookingDialog({ id = null, checkIn = null, checkOut = null, guestId = null, guestName = null, guestPhone = null } = {}) {
  await ensureRefs();
  const editing = id ? await api('GET', `/api/bookings/${id}`) : null;
  const d = openDialog(editing ? `Бронь ${editing.code}` : 'Новая бронь');
  d.dialog.style.maxWidth = 'min(760px, calc(100vw - 20px))';
  const canModify = canEdit() && (!editing || ['new', 'confirmed'].includes(editing.status));
  const body = d.body;

  // --- карточка существующей брони ---
  if (editing) {
    body.appendChild(renderBookingDetails(editing, { onChanged: () => { d.close(); loadRoute(); } }));
    if (canEdit()) {
      const actions = h('div', { class: 'panel-head', style: 'margin-top:12px' }, h('h3', {}, 'Действия'));
      body.appendChild(actions);
      const row = h('div', { class: 'btn-row' });
      const st = editing.status;
      if (st === 'new') row.appendChild(h('button', { class: 'btn btn-sm', onclick: async (e) => { const r = await runAction(e.target, () => api('POST', `/api/bookings/${editing.id}/confirm`), { success: 'Бронь подтверждена' }); if (r) { d.close(); loadRoute(); } } }, 'Подтвердить'));
      if (st === 'new' || st === 'confirmed') {
        row.appendChild(h('button', { class: 'btn btn-sm btn-primary', onclick: async (e) => { const r = await runAction(e.target, () => api('POST', `/api/bookings/${editing.id}/check-in`, {}), { success: 'Заселение выполнено' }); if (r) { d.close(); loadRoute(); } } }, 'Заселить'));
        row.appendChild(h('button', { class: 'btn btn-sm btn-danger', onclick: async () => {
          const reason = await confirmDialog('Отмена брони', 'Отмена освобождает срок и необратима. Укажите причину отмены.', { confirmLabel: 'Отменить бронь', danger: true, inputLabel: 'Причина отмены', required: true, inputPlaceholder: 'Например: гость отказался' });
          if (reason) { const r = await runAction(null, () => api('POST', `/api/bookings/${editing.id}/cancel`, { reason }), { success: 'Бронь отменена' }); if (r) { d.close(); loadRoute(); } }
        } }, 'Отменить'));
      }
      if (st === 'checked_in') {
        row.appendChild(h('button', { class: 'btn btn-sm', onclick: async (e) => { if (await doCheckOut(e.target, editing.id, editing.periods.at(-1).room_code)) d.close(); } }, 'Выселить'));
        row.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openExtendDialog({ booking_id: editing.id, code: editing.code, room_code: editing.periods[editing.periods.length - 1].room_code, check_out: editing.periods[editing.periods.length - 1].check_out }) }, 'Продлить'));
        row.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openRelocateDialog({ booking_id: editing.id, code: editing.code, room_id: editing.periods[editing.periods.length - 1].room_id, room_code: editing.periods[editing.periods.length - 1].room_code, check_out: editing.periods[editing.periods.length - 1].check_out, actual_check_in: editing.periods[editing.periods.length - 1].actual_check_in, guests_count: editing.guests_count }) }, 'Переселить'));
      }
      body.appendChild(row);
      if (canModify) {
        body.appendChild(h('hr', { class: 'hr' }));
        body.appendChild(renderBookingEditor(editing, d));
      }
    }
    if (canEdit()) body.appendChild(renderPaymentPanel(editing, d));
    d.foot.appendChild(h('button', { type: 'button', class: 'btn', onclick: () => d.close() }, 'Закрыть'));
    return;
  }

  // --- новая бронь ---
  const formHost = h('div');
  body.appendChild(formHost);
  const guestSearch = h('input', { id: 'bk-guest-search', type: 'search', placeholder: 'Поиск гостя по ФИО или телефону', autocomplete: 'off' });
  const guestList = h('div', { class: 'table-wrap', style: 'max-height:140px; overflow-y:auto; margin-top:4px' });
  const guestChosen = h('div', { class: 'form-info', hidden: true });
  const guestsCount = h('input', { id: 'bk-guests-count', type: 'number', min: 1, max: 20, value: 1 });
  const inDate = h('input', { id: 'bk-check-in', type: 'date', value: checkIn || state.today });
  const outDate = h('input', { id: 'bk-check-out', type: 'date', value: checkOut || addDays(checkIn || state.today, 1) });
  const catSel = h('select', { id: 'bk-category' });
  catSel.appendChild(h('option', { value: '' }, 'Любая категория'));
  for (const c of state.categories) catSel.appendChild(h('option', { value: String(c.id) }, `${c.name} (от ${fmtMoney(c.base_price)})`));
  const availHost = h('div', { style: 'margin-top:6px' });
  const periodSel = h('select', { id: 'bk-period-room' });
  const periodPrice = h('input', { id: 'bk-period-price', type: 'text', inputmode: 'decimal' });
  const quoteHost = h('div', { style: 'margin-top:8px' });
  const titleInput = h('input', { id: 'bk-title', type: 'text', placeholder: 'Необязательно' });
  let chosenGuest = null;
  let selectedRoomId = null;

  const field = (label, el, hint) => {
    const w = h('div', { class: 'field' }); w.appendChild(h('label', { for: el.id }, label)); w.appendChild(el);
    if (hint) w.appendChild(h('div', { class: 'hint' }, hint));
    return w;
  };

  const grid1 = h('div', { class: 'form-grid' },
    field('Гость', guestSearch, 'Начните ввод — список обновится. Если гостя нет, создайте его ниже.'),
    field('Число гостей', guestsCount, 'Целое число, не больше вместимости номера'),
    field('Заезд', inDate), field('Выезд', outDate),
    field('Категория', catSel, 'Необязательно — для подбора на весь срок'));
  formHost.appendChild(grid1);
  formHost.appendChild(guestList);
  formHost.appendChild(guestChosen);

  // Создание нового гостя «на месте»
  const newGuestBtn = h('button', { type: 'button', class: 'btn btn-sm btn-link' }, 'Создать нового гостя');
  const newGuestHost = h('div', { hidden: true, style: 'margin-top:6px' });
  formHost.appendChild(h('div', { style: 'margin:6px 0' }, newGuestBtn));
  formHost.appendChild(newGuestHost);
  newGuestBtn.addEventListener('click', () => {
    newGuestHost.hidden = !newGuestHost.hidden;
    if (!newGuestHost.hidden && !newGuestHost.firstChild) {
      const ng = buildForm([
        { name: 'full_name', label: 'ФИО гостя', required: true },
        { name: 'phone', label: 'Телефон', required: true, placeholder: '+7 900 000-00-00' },
      ]);
      const btn = h('button', { type: 'button', class: 'btn btn-sm btn-primary' }, 'Создать и выбрать');
      btn.addEventListener('click', async () => {
        clearFormError(newGuestHost);
        const v = readForm(ng.fields);
        try {
          const g = await api('POST', '/api/guests', v);
          chooseGuest(g);
          newGuestHost.hidden = true; newGuestHost.innerHTML = '';
          newGuestBtn.textContent = 'Создать нового гостя';
        } catch (err) { formError(newGuestHost, err.message); }
      });
      newGuestHost.appendChild(ng.form);
      newGuestHost.appendChild(h('div', { class: 'form-actions' }, btn));
    }
    newGuestBtn.textContent = newGuestHost.hidden ? 'Создать нового гостя' : 'Скрыть';
  });

  function chooseGuest(g) {
    chosenGuest = g;
    guestChosen.hidden = false;
    guestChosen.textContent = `Выбран гость: ${g.full_name}, ${g.phone}`;
    guestList.innerHTML = '';
  }
  // Гость, выбранный за пределами диалога (из карточки гостя): подставляем сразу и убираем из списка поиска
  if (guestId) chooseGuest({ id: guestId, full_name: guestName || '', phone: guestPhone || '' });

  const loadGuests = debounceAsync(async () => {
    const q = guestSearch.value.trim();
    try {
      const list = await api('GET', `/api/guests?q=${encodeURIComponent(q)}`);
      guestList.innerHTML = '';
      if (!list.length) { guestList.appendChild(h('div', { class: 'empty' }, 'Гости не найдены. Создайте нового гостя.')); return; }
      const t = h('table', {}, h('tbody'));
      for (const g of list.slice(0, 30)) {
        t.querySelector('tbody').appendChild(h('tr', {},
          h('td', {}, g.full_name), h('td', {}, g.phone),
          h('td', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => chooseGuest(g) }, 'Выбрать'))));
      }
      guestList.appendChild(t);
    } catch (err) { guestList.textContent = err.message; }
  }, 200);
  guestSearch.addEventListener('input', () => loadGuests());

  const loadAvailability = debounceAsync(async () => {
    availHost.innerHTML = ''; periodSel.innerHTML = ''; selectedRoomId = null;
    const s = inDate.value, e = outDate.value;
    if (!s || !e) return;
    const params = new URLSearchParams({ check_in: s, check_out: e, guests: guestsCount.value || '1' });
    if (catSel.value) params.set('category_id', catSel.value);
    try {
      const res = await api('GET', `/api/availability?${params.toString()}`);
      const head = h('div', { class: 'panel-head' }, h('h3', {}, `Свободные номера на ${res.nights} ноч.`), h('span', { class: 'small muted' }, 'Кликните по номеру, чтобы выбрать'));
      availHost.appendChild(head);
      if (!res.rooms.length) { availHost.appendChild(h('div', { class: 'empty' }, 'На выбранные даты подходящих свободных номеров нет. Измените даты, число гостей или категорию.')); return; }
      const cat = h('table', {}, h('thead', {}, h('tr', {}, ['Номер', 'Категория', 'Вместимость', 'Цена/ночь', `Итого за ${res.nights} ноч.`, ''].map((x) => h('th', {}, x)))));
      const tb = h('tbody');
      for (const r of res.rooms) {
        const tr = h('tr', {},
          h('td', {}, r.code), h('td', {}, r.category_name), h('td', { class: 'num' }, r.capacity), h('td', { class: 'num' }, fmtMoney(r.base_price)),
          h('td', { class: 'num' }, fmtMoney(r.total)),
          h('td', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-sm', onclick: () => selectRoom(r, res) }, 'Выбрать')));
        tb.appendChild(tr);
      }
      cat.appendChild(tb);
      const wrap = h('div', { class: 'table-wrap', style: 'max-height:200px; overflow-y:auto' }, cat);
      availHost.appendChild(wrap);
    } catch (err) {
      availHost.appendChild(h('div', { class: 'form-error' }, err.message));
    }
  }, 250);

  function selectRoom(r, res) {
    selectedRoomId = r.id;
    periodSel.innerHTML = '';
    const opt = h('option', { value: String(r.id), selected: true }, `${r.code} — ${r.category_name}, ${fmtMoney(r.base_price)}/ночь`);
    periodSel.appendChild(opt);
    periodPrice.value = (r.base_price / 100).toString();
    // подсветить выбранную строку
    $$('tr', availHost).forEach((tr) => tr.classList.remove('selected-row'));
    availHost.dataset.room = r.code;
    toast(`Выбран номер ${r.code}`, 'ok');
    updateQuote();
  }

  const periodGrid = h('div', { class: 'form-grid', style: 'margin-top:10px' },
    field('Номер', periodSel), field('Согласованная цена за ночь, ₽', periodPrice, 'По умолчанию — базовая цена номера; изменение цены не трогает уже существующие брони'));
  formHost.appendChild(availHost);
  formHost.appendChild(periodGrid);
  formHost.appendChild(quoteHost);
  formHost.appendChild(h('div', { class: 'form-grid', style: 'margin-top:10px' }, field('Комментарий к брони', titleInput)));

  // Скрытый выбор номера для читаемости: periodSel синхронизирован с выбранным номером.
  periodSel.addEventListener('change', () => { selectedRoomId = Number(periodSel.value); updateQuote(); });
  const quoteSeq = { n: 0 };
  async function updateQuote() {
    quoteHost.innerHTML = '';
    if (!selectedRoomId) return;
    const periods = [{
      room_id: selectedRoomId, check_in: inDate.value, check_out: outDate.value,
      ...(periodPrice.value !== '' ? { price_per_night: periodPrice.value } : {}),
    }];
    const my = ++quoteSeq.n;
    try {
      const q = await api('POST', '/api/bookings/quote', { guests_count: Number(guestsCount.value || 1), periods });
      if (my !== quoteSeq.n) return;
      const it = q.items[0];
      quoteHost.appendChild(h('div', { class: 'form-info', role: 'status' }, `Расчёт до сохранения: ${it.nights} ноч. × ${fmtMoney(it.pricePerNight)} = ${fmtMoney(it.amount)}`));
    } catch (err) {
      if (my !== quoteSeq.n) return;
      quoteHost.appendChild(h('div', { class: 'form-error' }, err.message));
    }
  }
  for (const el of [inDate, outDate, guestsCount, catSel]) el.addEventListener('change', () => { selectedRoomId = null; loadAvailability(); });
  periodPrice.addEventListener('input', debounce(updateQuote, 300));

  const submitRow = h('div', { class: 'form-actions' },
    h('button', { type: 'button', class: 'btn btn-primary', id: 'bk-submit' }, 'Оформить бронь (статус «Оформлено»)'),
    h('span', { class: 'small muted' }, 'Бронь оформляется без заселения; заселение — отдельным действием.'));
  formHost.appendChild(submitRow);

  const submitBtn = $('#bk-submit', formHost);
  submitBtn.addEventListener('click', async () => {
    clearFormError(formHost);
    submitBtn.disabled = true;
    try {
      if (!chosenGuest) throw new Error('Выберите или создайте гостя');
      if (!selectedRoomId) throw new Error('Выберите свободный номер из списка подбора');
      const body = {
        guest_id: chosenGuest.id,
        guests_count: Number(guestsCount.value),
        title: titleInput.value,
        periods: [{ room_id: selectedRoomId, check_in: inDate.value, check_out: outDate.value, ...(periodPrice.value !== '' ? { price_per_night: periodPrice.value } : {}) }],
      };
      const b = await api('POST', '/api/bookings', body);
      d.close(); toast(`Бронь ${b.code} оформлена`, 'ok'); loadRoute();
    } catch (err) {
      formError(formHost, err.message);
      submitBtn.disabled = false;
    } finally { submitBtn.disabled = false; }
  });

  loadAvailability();
  loadGuests();
  guestSearch.focus();
}

/** Блок «Изменить условия» для существующей брони в статусах Оформлено/Подтверждено. */
function renderBookingEditor(booking, d) {
  const formHost = h('div', {});
  formHost.appendChild(h('h3', {}, 'Изменение условий до заселения'));
  formHost.appendChild(h('div', { class: 'small muted', style: 'margin:4px 0 8px' }, 'Исходные значения сохраняются в истории изменений. Занятость проверяется с исключением только заменяемого периода.'));
  const guests = h('input', { type: 'number', min: 1, max: 20, value: booking.guests_count, id: 'ed-guests' });
  const roomSel = h('select', { id: 'ed-room' });
  for (const r of state.rooms.filter((x) => !x.archived || x.id === booking.periods[0].room_id)) roomSel.appendChild(h('option', { value: String(r.id), selected: r.id === booking.periods[0].room_id }, `${r.code}${r.archived ? ' (архив)' : ''} — ${r.category_name}`));
  const ci = h('input', { type: 'date', value: booking.periods[0].check_in, id: 'ed-ci' });
  const co = h('input', { type: 'date', value: booking.periods[0].check_out, id: 'ed-co' });
  const price = h('input', { type: 'text', value: (booking.periods[0].price_per_night / 100).toString(), id: 'ed-price' });
  const reason = h('input', { type: 'text', placeholder: 'Необязательно', id: 'ed-reason' });
  if (booking.periods.length > 1) formHost.appendChild(h('div', { class: 'small muted' }, `В брони ${booking.periods.length} периода, редактируется первый.`));
  const f = (label, el) => { const w = h('div', { class: 'field' }); w.appendChild(h('label', { for: el.id }, label)); w.appendChild(el); return w; };
  formHost.appendChild(h('div', { class: 'form-grid' }, f('Число гостей', guests), f('Номер', roomSel), f('Заезд', ci), f('Выезд', co), f('Согласованная цена за ночь, ₽', price), f('Причина изменения', reason)));
  const saveBtn = h('button', { type: 'button', class: 'btn btn-sm btn-primary' }, 'Сохранить изменения');
  saveBtn.addEventListener('click', async () => {
    clearFormError(formHost);
    try {
      await api('PUT', `/api/bookings/${booking.id}`, {
        guests_count: Number(guests.value),
        periods: [{ room_id: Number(roomSel.value), check_in: ci.value, check_out: co.value, price_per_night: price.value }],
        reason: reason.value,
      });
      d.close(); toast('Условия брони изменены', 'ok'); loadRoute();
    } catch (err) { formError(formHost, err.message); }
  });
  formHost.appendChild(h('div', { class: 'form-actions' }, saveBtn));
  return formHost;
}

/** Панель оплат и возвратов для брони в диалоге. */
function renderPaymentPanel(booking, d) {
  const host = h('div', {});
  host.appendChild(h('hr', { class: 'hr' }));
  host.appendChild(h('h3', {}, 'Оплаты и возвраты'));
  const list = h('div', { class: 'table-wrap', style: 'margin:6px 0' });
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Дата', 'Тип', 'Сумма', 'Способ', 'Комментарий', 'Сотрудник'].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const p of booking.payments) {
    tb.appendChild(h('tr', {}, h('td', {}, fmtDate(p.paid_at)), h('td', {}, p.kind === 'refund' ? 'Возврат' : 'Оплата'), h('td', { class: 'num' }, fmtMoney(p.amount)), h('td', {}, p.method_label), h('td', {}, p.comment || '—'), h('td', {}, p.created_by_name)));
  }
  if (!booking.payments.length) tb.appendChild(h('tr', {}, h('td', { colspan: 6, class: 'empty' }, 'Оплат пока нет')));
  table.appendChild(tb); list.appendChild(table);
  host.appendChild(list);

  const kind = h('select', { id: 'pay-kind' }, h('option', { value: 'payment' }, 'Оплата'), h('option', { value: 'refund' }, 'Возврат'));
  const amount = h('input', { id: 'pay-amount', type: 'text', inputmode: 'decimal', placeholder: 'Сумма, ₽' });
  const method = h('select', { id: 'pay-method' }, ...Object.entries(METHODS).map(([v, l]) => h('option', { value: v }, l)));
  const paidAt = h('input', { id: 'pay-date', type: 'date', value: state.today });
  const comment = h('input', { id: 'pay-comment', type: 'text', placeholder: 'Необязательно' });
  const f = (label, el) => { const w = h('div', { class: 'field' }); w.appendChild(h('label', { for: el.id }, label)); w.appendChild(el); return w; };
  host.appendChild(h('div', { class: 'form-grid' }, f('Тип операции', kind), f('Сумма, ₽', amount), f('Способ', method), f('Дата операции', paidAt), f('Комментарий', comment)));
  const btn = h('button', { type: 'button', class: 'btn btn-sm btn-primary' }, 'Провести операцию');
  btn.addEventListener('click', async () => {
    clearFormError(host);
    try {
      if (kind.value === 'refund') {
        const ok = await confirmDialog('Возврат средств', `Вернуть гостю ${fmtMoney(rubToKop(amount.value)) || amount.value} ₽ по брони ${booking.code}? Денежный перевод не выполняется — фиксируется только запись.`, { confirmLabel: 'Зафиксировать возврат' });
        if (!ok) return;
      }
      await api('POST', `/api/bookings/${booking.id}/payments`, { kind: kind.value, amount: amount.value, method: method.value, paid_at: paidAt.value, comment: comment.value });
      d.close(); toast(kind.value === 'refund' ? 'Возврат зафиксирован' : 'Оплата принята', 'ok'); loadRoute();
    } catch (err) { formError(host, err.message); }
  });
  host.appendChild(h('div', { class: 'form-actions' }, btn));
  return host;
}

/** Карточка брони: периоды, расчёт, состояние. */
function renderBookingDetails(b, { onChanged } = {}) {
  const host = h('div', {});
  const kv = h('dl', { class: 'kv' });
  const add = (k, v) => { kv.appendChild(h('dt', {}, k)); kv.appendChild(h('dd', {}, v)); };
  add('Гость', '—');
  kv.lastChild.innerHTML = '';
  kv.lastChild.appendChild(h('a', { href: `#/guests/g/${b.guest_id}` }, b.guest_name));
  kv.lastChild.appendChild(document.createTextNode(` · ${b.guest_phone}`));
  add('Гостей', String(b.guests_count));
  add('Состояние', statusBadge(b.status));
  add('Оформлена', `${fmtStamp(b.created_at)} · ${b.created_by_name}`);
  if (b.title) add('Комментарий', b.title);
  if (b.cancel_reason) add('Причина отмены', `${b.cancel_reason} (${fmtStamp(b.cancelled_at)})`);
  host.appendChild(kv);

  host.appendChild(h('h3', { style: 'margin-top:10px' }, 'Периоды размещения'));
  const t = h('div', { class: 'table-wrap' });
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Номер', 'Заезд', 'Выезд', 'Факт. заезд', 'Факт. выезд', 'Ночей', 'Цена/ночь', 'Сумма'].map((x) => h('th', {}, x)))));
  const tb = h('tbody');
  for (const p of b.periods) {
    tb.appendChild(h('tr', {}, h('td', {}, p.room_code), h('td', {}, fmtDate(p.check_in)), h('td', {}, fmtDate(p.check_out)),
      h('td', {}, p.actual_check_in ? fmtDate(p.actual_check_in.slice(0, 10)) : '—'), h('td', {}, p.actual_check_out ? fmtDate(p.actual_check_out.slice(0, 10)) : '—'),
      h('td', { class: 'num' }, p.nights), h('td', { class: 'num' }, fmtMoney(p.price_per_night)), h('td', { class: 'num' }, fmtMoney(p.amount))));
  }
  table.appendChild(tb); t.appendChild(table);
  host.appendChild(t);

  const totals = h('div', { class: 'totals-row' },
    h('div', {}, h('div', { class: 'k' }, 'Начислено'), h('div', { class: 'v' }, fmtMoney(b.total))),
    h('div', {}, h('div', { class: 'k' }, 'Внесено (за вычетом возвратов)'), h('div', { class: 'v' }, fmtMoney(b.net))),
    h('div', {}, h('div', { class: 'k' }, b.overpay > 0 ? 'Переплата' : 'Долг'), h('div', { class: 'v', style: b.debt > 0 ? 'color:var(--danger)' : b.overpay > 0 ? 'color:var(--warn)' : '' }, b.debt > 0 ? fmtMoney(b.debt) : b.overpay > 0 ? fmtMoney(b.overpay) : '0 ₽')));
  host.appendChild(totals);
  host.appendChild(h('div', { class: 'small muted' }, `Оплачено: ${fmtMoney(b.paid)} · Возвращено: ${fmtMoney(b.refunded)} · Итого = ${fmtMoney(b.total)}`));

  if (b.history && b.history.length) {
    host.appendChild(h('h3', { style: 'margin-top:10px' }, 'Изменения условий'));
    const hl = h('div', { class: 'table-wrap' });
    const ht = h('table', {}, h('thead', {}, h('tr', {}, ['Когда', 'Кто', 'Изменение', 'Прежнее', 'Новое', 'Причина'].map((x) => h('th', {}, x)))));
    const hb = h('tbody');
    const kindLabels = { guests_count: 'Число гостей', period_add: 'Добавлен период', period_remove: 'Удалён период', period_update: 'Изменён период', extend: 'Продление' };
    const show = (v) => {
      if (v === null || v === undefined) return '—';
      if (typeof v === 'number') return String(v);
      if (typeof v === 'object') return `№${v.room}, ${v.check_in} — ${v.check_out}, ${fmtMoney(v.price_per_night)}`;
      return String(v);
    };
    for (const x of b.history) {
      hb.appendChild(h('tr', {}, h('td', {}, fmtStamp(x.changed_at)), h('td', {}, x.user_name), h('td', {}, kindLabels[x.kind] || x.kind), h('td', {}, show(x.old_value)), h('td', {}, show(x.new_value)), h('td', {}, x.reason || '—')));
    }
    ht.appendChild(hb); hl.appendChild(ht); host.appendChild(hl);
  }
  if (b.payments && b.payments.length) {
    host.appendChild(h('h3', { style: 'margin-top:10px' }, 'Оплаты и возвраты'));
    const pl = h('div', { class: 'table-wrap' });
    const pt = h('table', {}, h('thead', {}, h('tr', {}, ['Дата', 'Тип', 'Сумма', 'Способ', 'Комментарий', 'Сотрудник'].map((x) => h('th', {}, x)))));
    const pb = h('tbody');
    for (const p of b.payments) pb.appendChild(h('tr', {}, h('td', {}, fmtDate(p.paid_at)), h('td', {}, p.kind === 'refund' ? 'Возврат' : 'Оплата'), h('td', { class: 'num' }, fmtMoney(p.amount)), h('td', {}, p.method_label), h('td', {}, p.comment || '—'), h('td', {}, p.created_by_name)));
    pt.appendChild(pb); pl.appendChild(pt); host.appendChild(pl);
  }
  return host;
}

// ============ Универсальный «редактировать» для номера/категории/гостя/пользователя ============

// ============ Раздел «Номера» ============
async function renderRooms(main, { query }) {
  await ensureRefs();
  const blocks = await api('GET', '/api/blocks');
  main.innerHTML = '';
  const head = h('div', { class: 'page-head' }, h('h1', {}, 'Номера и категории'), h('span', { class: 'spacer' }));
  if (canEditRooms()) {
    head.appendChild(h('button', { class: 'btn', onclick: () => openCategoryDialog() }, 'Новая категория'));
    head.appendChild(h('button', { class: 'btn btn-primary', onclick: () => openRoomDialog() }, 'Новый номер'));
  }
  main.appendChild(head);

  // Категории
  const catTable = h('table', {}, h('thead', {}, h('tr', {}, ['Название', 'Базовая цена', 'Номеров', ''].map((t) => h('th', {}, t)))));
  const ctb = h('tbody');
  for (const c of state.categories) {
    const count = state.rooms.filter((r) => r.category_id === c.id && !r.archived).length;
    const tr = h('tr', {}, h('td', {}, c.name), h('td', { class: 'num' }, fmtMoney(c.base_price)), h('td', { class: 'num' }, count));
    if (canEditRooms()) tr.appendChild(h('td', { class: 'actions' }, h('button', { class: 'btn btn-sm', onclick: () => openCategoryDialog(c) }, 'Изменить')));
    else tr.appendChild(h('td', {}));
    ctb.appendChild(tr);
  }
  catTable.appendChild(ctb);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Категории'), h('span', { class: 'small muted' }, 'Изменение базовой цены не влияет на существующие брони')), h('div', { class: 'table-wrap' }, catTable)));

  // Номера
  const showArchived = query.archived === '1';
  const rooms = state.rooms;
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Обозначение', 'Категория', 'Вмест.', 'Цена/ночь', 'Удобства', 'Состояние', 'Архив', ''].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const r of rooms) {
    if (r.archived && !showArchived) continue;
    let st;
    if (r.archived) st = h('span', { class: 'badge badge-muted' }, 'В архиве');
    else if (r.occupied) st = h('span', { class: 'badge badge-danger' }, 'Занят');
    else if (r.active_block) st = h('span', { class: 'badge ' + ROOM_STATE[r.active_block].cls }, ROOM_STATE[r.active_block].label);
    else if (r.housekeeping === 'dirty') st = h('span', { class: 'badge badge-warn' }, 'Требует уборки');
    else st = h('span', { class: 'badge badge-ok' }, 'Готов');
    const act = h('td', { class: 'actions' });
    const row = h('tr', {}, h('td', {}, r.code), h('td', {}, r.category_name), h('td', { class: 'num' }, r.capacity), h('td', { class: 'num' }, fmtMoney(r.base_price)), h('td', { class: 'small' }, r.amenities || '—'), h('td', {}, st), h('td', {}, r.archived ? 'да' : 'нет'), act);
    if (canEditRooms()) {
      const btns = h('div', { class: 'btn-row' });
      btns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openRoomDialog(r) }, 'Изменить'));
      if (!r.archived) btns.appendChild(h('button', { class: 'btn btn-sm btn-danger', onclick: async () => {
        if (await confirmDialog('Перенос в архив', `Номер ${r.code} будет недоступен для бронирования и подбора. История сохранится.`, { confirmLabel: 'В архив', danger: true })) {
          const ok = await runAction(null, () => api('PUT', `/api/rooms/${r.id}`, { archived: true }), { success: `Номер ${r.code} в архиве` }); if (ok) loadRoute();
        }
      } }, 'В архив'));
      else btns.appendChild(h('button', { class: 'btn btn-sm', onclick: async (e) => { const ok = await runAction(e.target, () => api('PUT', `/api/rooms/${r.id}`, { archived: false }), { success: `Номер ${r.code} возвращён из архива` }); if (ok) loadRoute(); } }, 'Вернуть из архива'));
      act.appendChild(btns);
    }
    tb.appendChild(row);
  }
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 8, class: 'empty' }, 'Номеров нет. Добавьте первый номер.')));
  table.appendChild(tb);
  const panelHead = h('div', { class: 'panel-head' }, h('h2', {}, 'Номера'), h('span', { class: 'spacer' }),
    h('a', { href: showArchived ? '#/rooms' : '#/rooms?archived=1', class: 'small' }, showArchived ? 'Скрыть архивные' : 'Показать архивные'));
  main.appendChild(h('section', { class: 'panel' }, panelHead, h('div', { class: 'table-wrap' }, table)));

  // Недоступность
  const bl = blocks.slice(0, 20);
  const bt = h('table', {}, h('thead', {}, h('tr', {}, ['Номер', 'Период', 'Тип', 'Причина', 'Кем назначено', ''].map((t) => h('th', {}, t)))));
  const bb = h('tbody');
  for (const b of bl) {
    const tr = h('tr', {}, h('td', {}, b.room_code), h('td', {}, `${fmtDate(b.start_date)} — ${fmtDate(b.end_date)}`), h('td', {}, BLOCK_TYPES[b.type] || b.type), h('td', {}, b.reason), h('td', {}, fmtStamp(b.created_at)));
    if (canEdit() && b.start_date > state.today) tr.appendChild(h('td', { class: 'actions' }, h('button', { class: 'btn btn-sm', onclick: async () => {
      if (await confirmDialog('Снятие недоступности', `Снять период «${BLOCK_TYPES[b.type]}» для номера ${b.room_code} (${b.start_date} — ${b.end_date})? Доступно только для будущего периода.`, { confirmLabel: 'Снять' })) {
        const ok = await runAction(null, () => api('DELETE', `/api/blocks/${b.id}`), { success: 'Недоступность снята' }); if (ok) loadRoute();
      }
    } }, 'Снять')));
    else tr.appendChild(h('td', {}));
    bb.appendChild(tr);
  }
  if (!bb.children.length) bb.appendChild(h('tr', {}, h('td', { colspan: 6, class: 'empty' }, 'Действующих и будущих периодов недоступности нет.')));
  bt.appendChild(bb);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Недоступность номеров (ремонт и иное)')), h('div', { class: 'table-wrap' }, bt)));
}

function openCategoryDialog(cat = null) {
  const d = openDialog(cat ? `Категория «${cat.name}»` : 'Новая категория');
  const { form, fields } = buildForm([
    { name: 'name', label: 'Название', required: true, value: cat?.name || '' },
    { name: 'base_price', label: 'Базовая цена, ₽', type: 'text', inputmode: 'decimal', required: true, value: cat ? (cat.base_price / 100).toString() : '' },
  ]);
  d.body.appendChild(form);
  d.foot.appendChild(h('button', { class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { class: 'btn btn-primary', onclick: async () => {
    clearFormError(d.body);
    try {
      const v = readForm(fields);
      if (cat) await api('PUT', `/api/categories/${cat.id}`, v); else await api('POST', '/api/categories', v);
      d.close(); toast('Сохранено', 'ok'); loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Сохранить'));
  fields.name.focus();
}

function openRoomDialog(room = null) {
  const d = openDialog(room ? `Номер ${room.code}` : 'Новый номер');
  const catOpts = state.categories.map((c) => ({ value: c.id, label: `${c.name} (${fmtMoney(c.base_price)})` }));
  const { form, fields } = buildForm([
    { name: 'code', label: 'Обозначение', required: true, value: room?.code || '', placeholder: 'Например: 104' },
    { name: 'category_id', label: 'Категория', type: 'select', options: catOpts, required: true, value: room?.category_id ?? state.categories[0]?.id },
    { name: 'capacity', label: 'Вместимость (гостей)', type: 'number', min: 1, max: 20, required: true, value: room?.capacity ?? 2 },
    { name: 'base_price', label: 'Базовая цена за ночь, ₽', type: 'text', inputmode: 'decimal', required: true, value: room ? (room.base_price / 100).toString() : '' },
    { name: 'amenities', label: 'Удобства', type: 'textarea', value: room?.amenities || '', placeholder: 'Wi-Fi, телевизор, душ' },
  ]);
  d.body.appendChild(form);
  d.foot.appendChild(h('button', { class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { class: 'btn btn-primary', onclick: async () => {
    clearFormError(d.body);
    try {
      const v = readForm(fields);
      const body = { code: v.code, category_id: Number(v.category_id), capacity: Number(v.capacity), base_price: v.base_price, amenities: v.amenities };
      if (room) await api('PUT', `/api/rooms/${room.id}`, body); else await api('POST', '/api/rooms', body);
      d.close(); toast('Номер сохранён', 'ok'); loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Сохранить'));
  fields.code.focus();
}

// ============ Раздел «Гости» ============
async function renderGuests(main, { parts, query }) {
  main.innerHTML = '';
  if (parts[1] === 'g' && parts[2]) { await renderGuestCard(main, Number(parts[2])); return; }
  const q = query.q || '';
  const list = await api('GET', `/api/guests?q=${encodeURIComponent(q)}`);
  const head = h('div', { class: 'page-head' }, h('h1', {}, 'Гости'), h('span', { class: 'spacer' }));
  if (canEdit()) head.appendChild(h('button', { class: 'btn btn-primary', onclick: () => openGuestDialog() }, 'Новый гость'));
  main.appendChild(head);
  const search = h('input', { type: 'search', value: q, placeholder: 'Поиск по ФИО или телефону', 'aria-label': 'Поиск гостей' });
  search.style.maxWidth = '320px';
  const doSearch = debounce(() => navigate(`/guests?q=${encodeURIComponent(search.value.trim())}`), 350);
  search.addEventListener('input', doSearch);
  main.appendChild(h('div', { class: 'panel' }, h('div', { class: 'form-grid' }, h('div', { class: 'field' }, h('label', { for: 'guest-search' }, 'Поиск'), Object.assign(search, { id: 'guest-search' })))));
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['ФИО', 'Телефон', 'Примечание', ''].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const g of list) {
    const tr = h('tr', {}, h('td', {}, h('a', { href: `#/guests/g/${g.id}` }, g.full_name)), h('td', {}, g.phone), h('td', { class: 'small' }, g.note || '—'),
      h('td', { class: 'actions' }, h('button', { class: 'btn btn-sm', onclick: () => { state.pendingGuest = g; navigate('/bookings/new'); } }, 'Новая бронь')));
    if (canEdit()) tr.lastChild.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openGuestDialog(g) }, 'Изменить'));
    tb.appendChild(tr);
  }
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 4, class: 'empty' }, q ? 'Гости не найдены.' : 'Гостей пока нет.')));
  table.appendChild(tb);
  main.appendChild(h('div', { class: 'table-wrap' }, table));
  if (state.pendingGuest) {
    const g = state.pendingGuest; state.pendingGuest = null;
    openBookingDialog({ guestId: g.id, guestName: g.full_name, guestPhone: g.phone });
  }
}

function openGuestDialog(guest = null, { preset = null, onSaved = null } = {}) {
  const d = openDialog(guest ? `Гость: ${guest.full_name}` : 'Новый гость');
  const { form, fields } = buildForm([
    { name: 'full_name', label: 'ФИО', required: true, value: guest?.full_name || preset?.full_name || '' },
    { name: 'phone', label: 'Телефон', required: true, value: guest?.phone || preset?.phone || '', placeholder: '+7 900 000-00-00' },
    { name: 'note', label: 'Примечание', type: 'textarea', value: guest?.note || '' },
  ]);
  d.body.appendChild(form);
  d.foot.appendChild(h('button', { class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { class: 'btn btn-primary', onclick: async () => {
    clearFormError(d.body);
    try {
      const v = readForm(fields);
      const saved = guest ? await api('PUT', `/api/guests/${guest.id}`, v) : await api('POST', '/api/guests', v);
      d.close(); toast('Гость сохранён', 'ok');
      if (onSaved) onSaved(saved); else loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Сохранить'));
  fields.full_name.focus();
}

async function renderGuestCard(main, id) {
  const [guest, bookings] = await Promise.all([api('GET', `/api/guests/${id}`), api('GET', `/api/guests/${id}/bookings`)]);
  main.innerHTML = '';
  const head = h('div', { class: 'page-head' }, h('a', { href: '#/guests', class: 'btn btn-sm' }, '← Все гости'), h('h1', {}, guest.full_name), h('span', { class: 'spacer' }));
  if (canEdit()) {
    head.appendChild(h('button', { class: 'btn', onclick: () => openGuestDialog(guest) }, 'Изменить'));
    head.appendChild(h('button', { class: 'btn btn-primary', onclick: () => openBookingDialog({ guestId: guest.id, guestName: guest.full_name, guestPhone: guest.phone }) }, 'Новая бронь'));
  }
  main.appendChild(head);
  main.appendChild(h('section', { class: 'panel' }, h('dl', { class: 'kv' }, h('dt', {}, 'Телефон'), h('dd', {}, guest.phone), h('dt', {}, 'Примечание'), h('dd', {}, guest.note || '—'), h('dt', {}, 'В системе с'), h('dd', {}, fmtStamp(guest.created_at)))));
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Код', 'Оформлена', 'Состояние', 'Причина отмены'].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const b of bookings) tb.appendChild(h('tr', {}, h('td', {}, h('a', { href: `#/bookings/b/${b.id}` }, b.code)), h('td', {}, fmtStamp(b.created_at)), h('td', {}, statusBadge(b.status)), h('td', {}, b.cancel_reason || '—')));
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 4, class: 'empty' }, 'Броней нет.')));
  table.appendChild(tb);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'История броней')), h('div', { class: 'table-wrap' }, table)));
}

// ============ Раздел «Бронирования» ============
async function renderBookings(main, { parts, query }) {
  await ensureRefs();
  main.innerHTML = '';
  if (parts[1] === 'b' && parts[2]) { await renderBookingCard(main, Number(parts[2])); return; }
  if (parts[1] === 'new') {
    main.appendChild(h('div', { class: 'page-head' }, h('h1', {}, 'Новая бронь')));
    main.appendChild(h('div', { class: 'panel' }, h('div', { class: 'small muted' }, 'Диалог подбора гостя и номера открыт. После закрытия вы получите список броней.'), h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', onclick: () => openBookingDialog() }, 'Открыть подбор'))));
    openBookingDialog();
    return;
  }
  const f = { q: query.q || '', status: query.status || '', room_id: query.room_id || '', category_id: query.category_id || '', from: query.from || '', to: query.to || '' };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) params.set(k, v);
  const list = await api('GET', `/api/bookings?${params.toString()}`);
  const head = h('div', { class: 'page-head' }, h('h1', {}, 'Бронирования'), h('span', { class: 'page-sub' }, `Найдено: ${list.length}`), h('span', { class: 'spacer' }));
  if (canEdit()) head.appendChild(h('button', { class: 'btn btn-primary', onclick: () => openBookingDialog() }, 'Новая бронь'));
  main.appendChild(head);

  // Фильтры
  const qI = h('input', { type: 'text', value: f.q, placeholder: 'Код или гость', 'aria-label': 'Поиск по коду или гостю' });
  const stSel = h('select', { 'aria-label': 'Статус' }, h('option', { value: '' }, 'Все статусы'), ...Object.entries(STATUS).map(([v, s]) => h('option', { value: v, selected: f.status === v }, s.label)));
  const roomSel = h('select', { 'aria-label': 'Номер' }, h('option', { value: '' }, 'Любой номер'), ...state.rooms.map((r) => h('option', { value: String(r.id), selected: String(f.room_id) === String(r.id) }, r.code)));
  const catSel = h('select', { 'aria-label': 'Категория' }, h('option', { value: '' }, 'Любая категория'), ...state.categories.map((c) => h('option', { value: String(c.id), selected: String(f.category_id) === String(c.id) }, c.name)));
  const fromI = h('input', { type: 'date', value: f.from, 'aria-label': 'Период с' });
  const toI = h('input', { type: 'date', value: f.to, 'aria-label': 'Период по' });
  const fld = (label, el) => { const w = h('div', { class: 'field' }); w.appendChild(h('label', {}, label)); w.appendChild(el); return w; };
  const apply = () => {
    const np = new URLSearchParams();
    const vals = { q: qI.value.trim(), status: stSel.value, room_id: roomSel.value, category_id: catSel.value, from: fromI.value, to: toI.value };
    for (const [k, v] of Object.entries(vals)) if (v) np.set(k, v);
    const qs = np.toString();
    navigate('/bookings' + (qs ? '?' + qs : ''));
  };
  const filterRow = h('div', { class: 'panel' }, h('div', { class: 'form-grid' },
    fld('Поиск', qI), fld('Статус', stSel), fld('Номер', roomSel), fld('Категория', catSel), fld('Период с', fromI), fld('Период по', toI)));
  filterRow.appendChild(h('div', { class: 'form-actions' }, h('button', { type: 'button', class: 'btn btn-primary', onclick: apply }, 'Применить'), h('button', { type: 'button', class: 'btn', onclick: () => navigate('/bookings') }, 'Сбросить')));
  filterRow.addEventListener('change', apply);
  qI.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
  main.appendChild(filterRow);

  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Код', 'Гость', 'Номер', 'Заезд', 'Выезд', 'Гостей', 'Начислено', 'Внесено', 'Долг/переплата', 'Состояние', ''].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const b of list) {
    const fin = b.debt > 0
      ? h('td', { class: 'num', style: 'color:var(--danger)' }, `Долг ${fmtMoney(b.debt)}`)
      : b.overpay > 0 ? h('td', { class: 'num', style: 'color:var(--warn)' }, `Переплата ${fmtMoney(b.overpay)}`) : h('td', { class: 'num' }, '—');
    tb.appendChild(h('tr', {},
      h('td', {}, h('a', { href: `#/bookings/b/${b.id}` }, b.code)),
      h('td', {}, b.guest_name),
      h('td', {}, b.room_codes.join(', ')),
      h('td', {}, fmtDate(b.check_in)), h('td', {}, fmtDate(b.check_out)),
      h('td', { class: 'num' }, b.guests_count),
      h('td', { class: 'num' }, fmtMoney(b.total)), h('td', { class: 'num' }, fmtMoney(b.net)), fin,
      h('td', {}, statusBadge(b.status)),
      h('td', { class: 'actions' }, h('button', { class: 'btn btn-sm', onclick: () => openBookingDialog({ id: b.id }) }, 'Открыть'))));
  }
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 11, class: 'empty' }, 'Броней не найдено. Измените фильтры или создайте новую бронь.')));
  table.appendChild(tb);
  main.appendChild(h('div', { class: 'table-wrap' }, table));
}

async function renderBookingCard(main, id) {
  const b = await api('GET', `/api/bookings/${id}`);
  main.innerHTML = '';
  const head = h('div', { class: 'page-head' }, h('a', { href: '#/bookings', class: 'btn btn-sm' }, '← Все брони'), h('h1', {}, `Бронь ${b.code}`), h('span', { class: 'spacer' }));
  if (canEdit()) head.appendChild(h('button', { class: 'btn', onclick: () => openBookingDialog({ id }) }, 'Действия и изменение'));
  main.appendChild(head);
  main.appendChild(h('section', { class: 'panel' }, renderBookingDetails(b)));
  const hist = await api('GET', `/api/bookings/${id}/history`);
  const ht = h('table', {}, h('thead', {}, h('tr', {}, ['Когда', 'Сотрудник', 'Действие', 'Объект', 'Изменения'].map((t) => h('th', {}, t)))));
  const hb = h('tbody');
  for (const a of hist) hb.appendChild(renderAuditRow(a));
  if (!hb.children.length) hb.appendChild(h('tr', {}, h('td', { colspan: 5, class: 'empty' }, 'Операций по брони нет.')));
  ht.appendChild(hb);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Связанные операции')), h('div', { class: 'table-wrap' }, ht)));
}

// ============ Раздел «Календарь» ============
async function renderCalendar(main, { query }) {
  main.innerHTML = '';
  const from = query.from || addDays(state.today, -3);
  let to = query.to || addDays(from, 13);
  const selDate = query.date || null;
  const q = { from, to };
  if (selDate) q.date = selDate;
  const qs = new URLSearchParams(q).toString();
  const [cal, dayData] = await Promise.all([
    api('GET', `/api/calendar?${new URLSearchParams({ from, to }).toString()}`),
    selDate ? api('GET', `/api/dashboard?date=${encodeURIComponent(selDate)}`) : Promise.resolve(null),
  ]);
  const head = h('div', { class: 'page-head' }, h('h1', {}, 'Календарь занятости'), h('span', { class: 'page-sub' }, `${fmtDate(cal.from)} — ${fmtDate(cal.to)}`), h('span', { class: 'spacer' }));
  main.appendChild(head);
  const navBtns = h('div', { class: 'btn-row', style: 'margin-bottom:8px' },
    h('button', { class: 'btn btn-sm', onclick: () => navigate('/calendar?' + new URLSearchParams({ from: addDays(from, -7), to: addDays(from, -1), ...(selDate ? { date: selDate } : {}) })) }, '← Предыдущие 7 дней'),
    h('button', { class: 'btn btn-sm', onclick: () => navigate('/calendar?' + new URLSearchParams({ from: addDays(state.today, -1), to: addDays(state.today, 12) })) }, 'К сегодняшнему дню'),
    h('button', { class: 'btn btn-sm', onclick: () => navigate('/calendar?' + new URLSearchParams({ from: addDays(to, 1), to: addDays(to, 7), ...(selDate ? { date: selDate } : {}) })) }, 'Следующие 7 дней →'));
  const fromI = h('input', { type: 'date', value: from, 'aria-label': 'С даты' });
  const toI = h('input', { type: 'date', value: to, 'aria-label': 'По дату' });
  const go = () => navigate('/calendar?' + new URLSearchParams({ from: fromI.value, to: toI.value }));
  navBtns.appendChild(fromI); navBtns.appendChild(toI);
  navBtns.appendChild(h('button', { class: 'btn btn-sm', onclick: go }, 'Показать'));
  main.appendChild(navBtns);

  const legend = h('div', { class: 'legend' },
    h('span', {}, h('i', { style: 'background:#dbe6f3' }), 'Бронь (заезд — выезд)'), h('span', {}, h('i', { style: 'background:#bcd3ea' }), 'Заселен'),
    h('span', {}, h('i', { style: 'background:repeating-linear-gradient(135deg,#f3d9d4,#f3d9d4 4px,#f8e9e6 4px,#f8e9e6 8px)' }), 'Ремонт'), h('span', {}, h('i', { style: 'background:#eee9dc' }), 'Иная недоступность'),
    h('span', {}, h('i', { style: 'background:#fff' }), 'Свободно'), h('span', {}, 'Ночь относится к столбцу даты заезда; выезд в эту дату номер не занимает.'));
  main.appendChild(legend);

  const table = h('table', { class: 'calendar' });
  const thead = h('thead');
  const htr = h('tr', {}, h('th', { class: 'room-col' }, 'Номер'));
  cal.dates.forEach((d) => {
    const dt = new Date(d + 'T12:00:00');
    const wd = dt.getDay();
    const cls = ['day', (wd === 0 || wd === 6) ? 'weekend' : '', d === state.today ? 'today' : '', selDate === d ? 'sel' : ''].join(' ').trim();
    htr.appendChild(h('th', { class: cls, title: fmtDate(d), onclick: () => navigate('/calendar?' + new URLSearchParams({ ...(selDate === d ? {} : { date: d }), from, to })) }, `${fmtDateShort(d)}`, h('br'), WEEKDAYS[wd]));
  });
  thead.appendChild(htr); table.appendChild(thead);
  const tbody = h('tbody');
  for (const r of cal.rooms) {
    const tr = h('tr', {}, h('td', { class: 'room-col' }, r.code));
    r.cells.forEach((c, i) => {
      const d = cal.dates[i];
      const tcls = selDate === d ? 'today' : '';
      let td;
      if (c.kind === 'free') td = h('td', { class: `cell cell-free ${tcls}`, title: `${r.code}: свободно на ${fmtDate(d)}` });
      else if (c.kind === 'booking') {
        const startCell = c.check_in === d;
        td = h('td', { class: `cell cell-busy status-${c.status} ${startCell ? 'cell-start' : ''} ${tcls}`, title: `${c.code} · ${c.guest_name} · ${c.check_in} — ${c.check_out} · ${STATUS[c.status]?.label || c.status}` },
          (startCell || i === 0) ? c.code.replace(/^BK-?/, '') : '');
        td.addEventListener('click', () => navigate(`/bookings/b/${c.booking_id}?from=calendar`));
      } else {
        td = h('td', { class: `cell ${c.kind === 'repair' ? 'cell-repair' : 'cell-other'} ${tcls}`, title: `${BLOCK_TYPES[c.kind]}: ${c.reason}` }, i === 0 || cal.dates[i - 1] !== d && c.kind === 'repair' ? '' : '');
      }
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  main.appendChild(h('div', { class: 'calendar-wrap' }, table));

  if (dayData) {
    const panel = h('section', { class: 'panel', style: 'margin-top:12px' });
    panel.appendChild(h('div', { class: 'panel-head' }, h('h2', {}, `На дату ${fmtDate(selDate)}`), h('span', { class: 'spacer' }), h('button', { class: 'btn btn-sm', onclick: () => navigate('/calendar?' + new URLSearchParams({ from, to })) }, 'Снять выбор')));
    const lists = [
      ['Ожидаемые заезды', dayData.arrivals, (a) => `${a.code} · ${a.guest_name} · номер ${a.room_code} · до ${fmtDate(a.check_out)}`],
      ['Ожидаемые выезды', dayData.departures, (d) => `${d.code} · ${d.guest_name} · номер ${d.room_code} · плановый выезд ${fmtDate(d.check_out)}`],
      ['Проживающие', dayData.staying, (s) => `${s.code} · ${s.guest_name} · номер ${s.room_code} · до ${fmtDate(s.check_out)}`],
    ];
    for (const [title, items, fmt] of lists) {
      panel.appendChild(h('h3', {}, `${title} — ${items.length}`));
      if (!items.length) panel.appendChild(h('div', { class: 'empty' }, 'Нет'));
      else {
        const ul = h('ul', { style: 'margin:4px 0 10px; padding-left:18px' });
        for (const it of items) ul.appendChild(h('li', {}, h('a', { href: `#/bookings/b/${it.booking_id}` }, fmt(it))));
        panel.appendChild(ul);
      }
    }
    panel.appendChild(h('h3', {}, `Ремонт и недоступность на дату — ${dayData.blocks.length}`));
    if (!dayData.blocks.length) panel.appendChild(h('div', { class: 'empty' }, 'Нет'));
    else {
      const ul = h('ul', { style: 'margin:4px 0 10px; padding-left:18px' });
      for (const b of dayData.blocks) ul.appendChild(h('li', {}, `Номер ${b.code || b.room_code}: ${BLOCK_TYPES[b.type]} «${b.reason}» до ${fmtDate(b.end_date)}`));
      panel.appendChild(ul);
    }
    main.appendChild(panel);
  } else {
    main.appendChild(h('div', { class: 'small muted', style: 'margin-top:8px' }, 'Нажмите на дату в шапке календаря, чтобы увидеть заезды, выезды и проживающих на этот день. Нажмите на ячейку брони, чтобы открыть её.'));
  }
}

// ============ Раздел «Пользователи» ============
async function renderUsers(main) {
  const [users, roles] = await Promise.all([api('GET', '/api/users'), api('GET', '/api/roles')]);
  main.innerHTML = '';
  main.appendChild(h('div', { class: 'page-head' }, h('h1', {}, 'Пользователи'), h('span', { class: 'page-sub' }, 'Администратор системы создаёт и отключает сотрудников, назначает роли'), h('span', { class: 'spacer' }), h('button', { class: 'btn btn-primary', onclick: () => openUserDialog(null, roles) }, 'Новый пользователь')));
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['ФИО', 'Логин', 'Роль', 'Статус', 'Создан', ''].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const u of users) {
    const isSelf = u.id === state.user.id;
    const tr = h('tr', {}, h('td', {}, u.full_name + (isSelf ? ' (вы)' : '')), h('td', {}, u.login), h('td', {}, ROLES[u.role_code] || u.role_name),
      h('td', {}, u.active ? h('span', { class: 'badge badge-ok' }, 'Активен') : h('span', { class: 'badge badge-muted' }, 'Отключён')),
      h('td', {}, fmtStamp(u.created_at)),
      h('td', { class: 'actions' }, h('div', { class: 'btn-row' },
        h('button', { class: 'btn btn-sm', onclick: () => openUserDialog(u, roles) }, 'Изменить'),
        u.active
          ? h('button', { class: 'btn btn-sm btn-danger', disabled: isSelf, onclick: async () => {
            if (await confirmDialog('Отключение пользователя', `Отключить ${u.full_name} (${u.login})? Его сессия будет завершена, история сохранится.`, { confirmLabel: 'Отключить', danger: true })) {
              const ok = await runAction(null, () => api('PUT', `/api/users/${u.id}`, { active: false }), { success: 'Пользователь отключён' }); if (ok) loadRoute();
            }
          } }, 'Отключить')
          : h('button', { class: 'btn btn-sm', onclick: async (e) => { const ok = await runAction(e.target, () => api('PUT', `/api/users/${u.id}`, { active: true }), { success: 'Пользователь включён' }); if (ok) loadRoute(); } }, 'Включить'))));
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  main.appendChild(h('div', { class: 'table-wrap' }, table));
}

function openUserDialog(user, roles) {
  const d = openDialog(user ? `Пользователь ${user.login}` : 'Новый пользователь');
  const roleOpts = roles.map((r) => ({ value: r.id, label: `${r.name}` }));
  const { form, fields } = buildForm([
    { name: 'full_name', label: 'ФИО', required: true, value: user?.full_name || '' },
    { name: 'login', label: 'Логин', required: true, value: user?.login || '', hint: 'Латинские буквы, цифры, «_», «.», «-»; начинается с буквы' },
    { name: 'role_id', label: 'Роль', type: 'select', options: roleOpts, required: true, value: user?.role_id ?? 2 },
    { name: 'password', label: user ? 'Новый пароль (необязательно)' : 'Пароль', type: 'password', required: !user, hint: 'Не менее 6 символов' },
  ]);
  d.body.appendChild(form);
  d.foot.appendChild(h('button', { class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { class: 'btn btn-primary', onclick: async () => {
    clearFormError(d.body);
    try {
      const v = readForm(fields);
      const body = { full_name: v.full_name, login: v.login, role_id: Number(v.role_id) };
      if (v.password) body.password = v.password;
      if (user) await api('PUT', `/api/users/${user.id}`, body); else await api('POST', '/api/users', body);
      d.close(); toast('Пользователь сохранён', 'ok'); loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Сохранить'));
  fields.full_name.focus();
}

// ============ Раздел «Оплаты» ============
async function renderPayments(main, { query }) {
  main.innerHTML = '';
  const kind = query.kind || '';
  const from = query.from || '';
  const to = query.to || '';
  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const list = await api('GET', `/api/payments?${params.toString()}`);
  main.appendChild(h('div', { class: 'page-head' }, h('h1', {}, 'Оплаты и возвраты'), h('span', { class: 'page-sub' }, 'Денежные переводы не выполняются — фиксируются только полученные суммы и возвраты'), h('span', { class: 'spacer' })));
  const kindSel = h('select', {}, h('option', { value: '' }, 'Все операции'), h('option', { value: 'payment', selected: kind === 'payment' }, 'Оплаты'), h('option', { value: 'refund', selected: kind === 'refund' }, 'Возвраты'));
  const fromI = h('input', { type: 'date', value: from });
  const toI = h('input', { type: 'date', value: to });
  const apply = () => {
    const np = new URLSearchParams();
    if (kindSel.value) np.set('kind', kindSel.value);
    if (fromI.value) np.set('from', fromI.value);
    if (toI.value) np.set('to', toI.value);
    navigate('/payments' + (np.toString() ? '?' + np.toString() : ''));
  };
  const fld = (label, el) => { const w = h('div', { class: 'field' }); w.appendChild(h('label', {}, label)); w.appendChild(el); return w; };
  main.appendChild(h('div', { class: 'panel' }, h('div', { class: 'form-grid' }, fld('Тип', kindSel), fld('Дата с', fromI), fld('Дата по', toI)), h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', onclick: apply }, 'Применить'), h('button', { class: 'btn', onclick: () => navigate('/payments') }, 'Сбросить'))));
  const totalPay = list.filter((p) => p.kind === 'payment').reduce((s, p) => s + p.amount, 0);
  const totalRef = list.filter((p) => p.kind === 'refund').reduce((s, p) => s + p.amount, 0);
  main.appendChild(h('div', { class: 'totals-row' }, h('div', {}, h('div', { class: 'k' }, 'Оплат'), h('div', { class: 'v' }, fmtMoney(totalPay))), h('div', {}, h('div', { class: 'k' }, 'Возвратов'), h('div', { class: 'v' }, fmtMoney(totalRef)))));
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Дата', 'Бронь', 'Гость', 'Тип', 'Сумма', 'Способ', 'Комментарий', 'Сотрудник'].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const p of list) {
    tb.appendChild(h('tr', {}, h('td', {}, fmtDate(p.paid_at)), h('td', {}, h('a', { href: `#/bookings/b/${p.booking_id}` }, p.booking_code)), h('td', {}, p.guest_name),
      h('td', {}, p.kind === 'refund' ? h('span', { class: 'badge badge-warn' }, 'Возврат') : h('span', { class: 'badge badge-ok' }, 'Оплата')),
      h('td', { class: 'num' }, fmtMoney(p.amount)), h('td', {}, p.method_label), h('td', {}, p.comment || '—'), h('td', {}, p.created_by_name)));
  }
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 8, class: 'empty' }, 'Операций не найдено.')));
  table.appendChild(tb);
  main.appendChild(h('div', { class: 'table-wrap' }, table));
}

// ============ Раздел «Состояние номеров» ============
const ROOM_STATE = {
  ready: { label: 'Свободен', cls: 'badge-ok', chip: 'ok' },
  occupied: { label: 'Занят', cls: 'badge-danger', chip: 'danger' },
  dirty: { label: 'Требует уборки', cls: 'badge-warn', chip: 'warn' },
  repair: { label: 'Ремонт', cls: 'badge-danger', chip: 'danger' },
  other: { label: 'Недоступен', cls: 'badge-warn', chip: 'warn' },
  archived: { label: 'Архив', cls: 'badge-muted', chip: 'muted' },
};

async function renderStates(main, { query }) {
  main.innerHTML = '';
  const rooms = await api('GET', '/api/rooms-state');
  main.appendChild(h('div', { class: 'page-head' }, h('h1', {}, 'Состояние номеров'), h('span', { class: 'page-sub' }, 'Готовность, проживание, ремонт и состоявшиеся переселения'), h('span', { class: 'spacer' })));
  const filter = query.state || '';
  const counts = {};
  for (const r of rooms) counts[r.status] = (counts[r.status] || 0) + 1;
  const strip = h('div', { class: 'btn-row', style: 'margin-bottom:10px' });
  strip.appendChild(h('a', { class: `btn btn-sm ${!filter ? 'btn-primary' : ''}`, href: '#/states' }, `Все (${rooms.length})`));
  for (const [k, s] of Object.entries(ROOM_STATE)) {
    if (!(counts[k] > 0) && filter !== k) continue;
    strip.appendChild(h('a', { class: `btn btn-sm ${filter === k ? 'btn-primary' : ''}`, href: `#/states?state=${k}` }, `${s.label} (${counts[k] || 0})`));
  }
  main.appendChild(strip);

  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Номер', 'Категория', 'Состояние', 'Проживание / ближайшая бронь / недоступность', 'Действия'].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const r of rooms) {
    if (filter && r.status !== filter) continue;
    const st = ROOM_STATE[r.status] || { label: r.status, cls: '' };
    let info;
    if (r.status === 'occupied' && r.stay) info = `${r.stay.code} · ${r.stay.guest_name} · до ${fmtDate(r.stay.check_out)}`;
    else if (r.status === 'repair' || r.status === 'other') info = `${r.block.reason} · до ${fmtDate(r.block.end_date)}`;
    else if (r.next_booking) info = `Ближайшая бронь ${r.next_booking.code}: ${fmtDate(r.next_booking.planned_check_in)} — ${fmtDate(r.next_booking.planned_check_out)}`;
    else info = '—';
    const btns = h('div', { class: 'btn-row' });
    if (canEdit()) {
      if (!r.archived) {
        if (r.status === 'dirty') btns.appendChild(h('button', { class: 'btn btn-sm btn-primary', onclick: async (e) => { const ok = await runAction(e.target, () => api('POST', `/api/rooms/${r.id}/housekeeping`, { state: 'ready' }), { success: `Номер ${r.code} подготовлен` }); if (ok) loadRoute(); } }, 'Подготовлен'));
        else if (r.status === 'ready') btns.appendChild(h('button', { class: 'btn btn-sm', onclick: async (e) => { const ok = await runAction(e.target, () => api('POST', `/api/rooms/${r.id}/housekeeping`, { state: 'dirty' }), { success: 'Отмечено «Требует уборки»' }); if (ok) loadRoute(); } }, 'Требует уборки'));
        if (r.status === 'occupied' && r.stay) {
          btns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openRelocateDialog({ booking_id: r.stay.booking_id, code: r.stay.code, room_id: r.id, room_code: r.code, check_out: r.stay.check_out, actual_check_in: r.stay.actual_check_in, guests_count: r.stay.guests_count }) }, 'Переселить'));
          btns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openExtendDialog({ booking_id: r.stay.booking_id, code: r.stay.code, room_code: r.code, check_out: r.stay.check_out }) }, 'Продлить'));
        }
        if (!r.stay) btns.appendChild(h('button', { class: 'btn btn-sm', onclick: () => openBlockDialog(r) }, r.status === 'repair' || r.status === 'other' ? 'Недоступность' : 'Ремонт / недоступность'));
      }
    }
    tb.appendChild(h('tr', {}, h('td', {}, r.code), h('td', {}, r.category_name), h('td', {}, h('span', { class: `badge ${st.cls}` }, st.label)),
      h('td', {}, info, r.stay ? ' · ' : null, r.stay ? h('a', { href: `#/bookings/b/${r.stay.booking_id}` }, 'открыть бронь') : null),
      h('td', { class: 'actions' }, btns.children.length ? btns : h('span', { class: 'small muted' }, '—'))));
  }
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 5, class: 'empty' }, 'Номеров в таком состоянии нет.')));
  table.appendChild(tb);
  main.appendChild(h('div', { class: 'table-wrap' }, table));
}

function openBlockDialog(room) {
  const d = openDialog(`Ремонт или недоступность — номер ${room.code}`);
  const { form, fields } = buildForm([
    { name: 'type', label: 'Тип', type: 'select', options: [{ value: 'repair', label: 'Ремонт' }, { value: 'other', label: 'Иная недоступность' }], value: 'repair' },
    { name: 'start_date', label: 'Начало', type: 'date', value: state.today, required: true },
    { name: 'end_date', label: 'Окончание', type: 'date', value: addDays(state.today, 2), required: true, hint: 'В день окончания номер снова доступен для уборки' },
    { name: 'reason', label: 'Причина', type: 'text', required: true, placeholder: 'Например: покраска стен' },
  ]);
  d.body.appendChild(h('div', { class: 'small muted', style: 'margin-bottom:8px' }, 'Период не должен пересекаться с активными бронями и другими периодами недоступности. В период ремонта номер не предлагается для брони и заселения.'));
  d.body.appendChild(form);
  d.foot.appendChild(h('button', { class: 'btn', onclick: () => d.close() }, 'Отмена'));
  d.foot.appendChild(h('button', { class: 'btn btn-primary', onclick: async () => {
    clearFormError(d.body);
    try {
      const v = readForm(fields);
      await api('POST', `/api/rooms/${room.id}/blocks`, { type: v.type, start_date: v.start_date, end_date: v.end_date, reason: v.reason });
      d.close(); toast('Период недоступности назначен', 'ok'); loadRoute();
    } catch (err) { formError(d.body, err.message); }
  } }, 'Назначить'));
  fields.reason.focus();
}

// ============ Раздел «Отчёты» ============
async function renderReports(main, { query }) {
  main.innerHTML = '';
  const from = query.from || addDays(state.today, -29);
  const to = query.to || addDays(state.today, 1);
  const fromI = h('input', { type: 'date', value: from, 'aria-label': 'Начало периода' });
  const toI = h('input', { type: 'date', value: to, 'aria-label': 'Конец периода (не включая)' });
  const go = () => navigate('/reports?' + new URLSearchParams({ from: fromI.value, to: toI.value }));
  const quick = (days) => { fromI.value = addDays(state.today, -days + 1); toI.value = addDays(state.today, 1); go(); };
  main.appendChild(h('div', { class: 'page-head' }, h('h1', {}, 'Отчёты за период'), h('span', { class: 'page-sub' }, 'Период [начало, конец): учитываются пересечения с границами'), h('span', { class: 'spacer' })));
  const fld = (label, el) => { const w = h('div', { class: 'field' }); w.appendChild(h('label', {}, label)); w.appendChild(el); return w; };
  main.appendChild(h('div', { class: 'panel' }, h('div', { class: 'form-grid' }, fld('Начало (включительно)', fromI), fld('Конец (не включая)', toI)),
    h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', onclick: go }, 'Сформировать'), h('button', { class: 'btn', onclick: () => quick(7) }, '7 дней'), h('button', { class: 'btn', onclick: () => quick(30) }, '30 дней'))));

  const rep = await api('GET', `/api/reports?${new URLSearchParams({ from, to }).toString()}`);
  const t = rep.occupancy.totals;
  const loadStr = (v) => (v === null || v === undefined ? '—' : `${v.toFixed(1).replace('.', ',')} %`);
  main.appendChild(h('div', { class: 'panel' },
    h('h2', {}, `Сводка за ${fmtDate(rep.from)} — ${fmtDate(addDays(rep.to, -1))} (${rep.days} дн.)`),
    h('div', { class: 'totals-row' },
      h('div', {}, h('div', { class: 'k' }, 'Фактическая загрузка (занятые / доступные)'), h('div', { class: 'v' }, loadStr(t.load))),
      h('div', {}, h('div', { class: 'k' }, 'Занятые номеро-сутки (факт)'), h('div', { class: 'v' }, t.occupied)),
      h('div', {}, h('div', { class: 'k' }, 'Доступные номеро-сутки'), h('div', { class: 'v' }, t.available)),
      h('div', {}, h('div', { class: 'k' }, 'Исключено (недоступность)'), h('div', { class: 'v' }, t.blocked)),
      h('div', {}, h('div', { class: 'k' }, 'План занятых суток (справочно)'), h('div', { class: 'v' }, t.plan_occupied)),
      h('div', {}, h('div', { class: 'k' }, 'Всего номеро-суток в периоде'), h('div', { class: 'v' }, t.room_days))),
    h('div', { class: 'small muted' }, 'Факт: состоявшиеся ночёвки (заселённые периоды, включая прошедшие ночи текущего проживания). Будущие брони не входят. При переселении каждая ночь считается один раз в соответствующем номере. Из доступных исключены периоды недоступности без двойного вычитания.')));

  // Фактическая загрузка по номерам
  const rt = h('table', {}, h('thead', {}, h('tr', {}, ['Номер', 'Категория', 'Доступно', 'Занято (факт)', 'Исключено', 'Загрузка', 'Статус'].map((x) => h('th', {}, x)))));
  const rb = h('tbody');
  for (const r of rep.occupancy.rooms) {
    rb.appendChild(h('tr', {}, h('td', {}, r.code), h('td', {}, r.category), h('td', { class: 'num' }, r.available), h('td', { class: 'num' }, r.occupied), h('td', { class: 'num' }, r.blocked), h('td', { class: 'num' }, loadStr(r.load)), h('td', {}, r.archived ? 'Архив' : 'Действует')));
  }
  rb.appendChild(h('tr', { style: 'font-weight:600' }, h('td', {}, 'Итого'), h('td', {}), h('td', { class: 'num' }, t.available), h('td', { class: 'num' }, t.occupied), h('td', { class: 'num' }, t.blocked), h('td', { class: 'num' }, loadStr(t.load)), h('td', {})));
  rt.appendChild(rb);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Фактическая загрузка по номерам')), h('div', { class: 'table-wrap' }, rt)));

  // Брони
  const c = rep.bookings.counts;
  const ct = h('div', { class: 'totals-row' });
  for (const [k, s] of Object.entries(STATUS)) ct.appendChild(h('div', {}, h('div', { class: 'k' }, s.label), h('div', { class: 'v' }, c[k] || 0)));
  const bt = h('table', {}, h('thead', {}, h('tr', {}, ['Код', 'Гость', 'Период', 'Состояние', 'Начислено', 'Внесено', 'Долг'].map((x) => h('th', {}, x)))));
  const bb = h('tbody');
  for (const b of rep.bookings.list) bb.appendChild(h('tr', {}, h('td', {}, h('a', { href: `#/bookings/b/${b.id}` }, b.code)), h('td', {}, b.guest_name), h('td', {}, `${b.check_in} — ${b.check_out}`), h('td', {}, statusBadge(b.status)), h('td', { class: 'num' }, fmtMoney(b.total)), h('td', { class: 'num' }, fmtMoney(b.net)), h('td', { class: 'num' }, b.debt > 0 ? fmtMoney(b.debt) : '—')));
  if (!bb.children.length) bb.appendChild(h('tr', {}, h('td', { colspan: 7, class: 'empty' }, 'Броней, пересекающих период, нет.')));
  bt.appendChild(bb);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, `Бронирования за период — ${rep.bookings.total}`)), ct, h('div', { class: 'table-wrap' }, bt)));

  // Оплаты и возвраты
  const opTable = (list, emptyText) => {
    const t2 = h('table', {}, h('thead', {}, h('tr', {}, ['Дата', 'Бронь', 'Гость', 'Сумма', 'Способ', 'Комментарий'].map((x) => h('th', {}, x)))));
    const b2 = h('tbody');
    for (const p of list) b2.appendChild(h('tr', {}, h('td', {}, fmtDate(p.paid_at)), h('td', {}, h('a', { href: `#/bookings/b/${p.booking_id}` }, p.booking_code)), h('td', {}, p.guest_name), h('td', { class: 'num' }, fmtMoney(p.amount)), h('td', {}, p.method_label), h('td', {}, p.comment || '—')));
    if (!b2.children.length) b2.appendChild(h('tr', {}, h('td', { colspan: 6, class: 'empty' }, emptyText)));
    t2.appendChild(b2); return t2;
  };
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Оплаты по дате операции'), h('span', { class: 'spacer' }), h('strong', {}, fmtMoney(rep.payments.total))), h('div', { class: 'table-wrap' }, opTable(rep.payments.list, 'Оплат за период нет.'))));
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Возвраты по дате операции'), h('span', { class: 'spacer' }), h('strong', {}, fmtMoney(rep.refunds.total))), h('div', { class: 'table-wrap' }, opTable(rep.refunds.list, 'Возвратов за период нет.'))));

  // Задолженности
  const dt = h('table', {}, h('thead', {}, h('tr', {}, ['Бронь', 'Гость', 'Состояние', 'Начислено', 'Внесено с учётом возвратов', 'Долг', 'Просрочен'].map((x) => h('th', {}, x)))));
  const db2 = h('tbody');
  for (const dd of rep.debts.list) db2.appendChild(h('tr', {}, h('td', {}, h('a', { href: `#/bookings/b/${dd.booking_id}` }, dd.code)), h('td', {}, dd.guest_name), h('td', {}, statusBadge(dd.status)), h('td', { class: 'num' }, fmtMoney(dd.total)), h('td', { class: 'num' }, fmtMoney(dd.net)), h('td', { class: 'num', style: 'color:var(--danger)' }, fmtMoney(dd.debt)), h('td', {}, rep.debts.overdue.includes(dd.booking_id) ? 'да' : 'нет')));
  if (!db2.children.length) db2.appendChild(h('tr', {}, h('td', { colspan: 7, class: 'empty' }, 'Задолженностей нет.')));
  dt.appendChild(db2);
  main.appendChild(h('section', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, 'Задолженности'), h('span', { class: 'spacer' }), h('strong', {}, fmtMoney(rep.debts.total))), h('div', { class: 'table-wrap' }, dt)));
}

// ============ Раздел «История операций» ============
function renderAuditRow(a) {
  const parts = [];
  const push = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && ('before' in v || 'after' in v)) parts.push(`${k}: ${fmtAuditVal(v.before)} → ${fmtAuditVal(v.after)}`);
      else parts.push(`${k}: ${fmtAuditVal(v)}`);
    }
  };
  push(a.old_value); push(a.new_value); push(a.details);
  return h('tr', {}, h('td', { class: 'nowrap' }, fmtStamp(a.at)), h('td', {}, `${a.user_login || '—'}`), h('td', {}, actionLabel(a.action)), h('td', {}, `${entityLabel(a.entity_type)}${a.entity_label ? ' · ' + a.entity_label : ''} (ID ${a.entity_id ?? '—'})`), h('td', { class: 'small' }, parts.join('; ')));
}
function fmtAuditVal(v) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (typeof v === 'number') {
    // Денежные поля в журнале хранятся в копейках — выводим рубли, если поле похоже на сумму.
    return String(v);
  }
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return fmtDate(s);
  return s;
}

async function renderAudit(main, { query }) {
  main.innerHTML = '';
  const meta = await api('GET', '/api/audit/meta');
  const users = await api('GET', '/api/users').catch(() => []);
  const f = { from: query.from || '', to: query.to || '', user_id: query.user_id || '', entity_type: query.entity_type || '', entity_label: query.entity_label || '' };
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) params.set(k, v);
  const list = await api('GET', `/api/audit?${params.toString()}`);
  main.appendChild(h('div', { class: 'page-head' }, h('h1', {}, 'История операций'), h('span', { class: 'page-sub' }, 'Журнал: дата, время, сотрудник, действие, объект, прежние и новые значения'), h('span', { class: 'spacer' })));
  const fromI = h('input', { type: 'date', value: f.from }); const toI = h('input', { type: 'date', value: f.to });
  const userSel = h('select', {}, h('option', { value: '' }, 'Все сотрудники'), ...users.map((u) => h('option', { value: String(u.id), selected: String(f.user_id) === String(u.id) }, `${u.full_name} (${u.login})`)));
  const entSel = h('select', {}, h('option', { value: '' }, 'Все объекты'), ...meta.entities.map((e) => h('option', { value: e, selected: f.entity_type === e }, entityLabel(e))));
  const labelI = h('input', { type: 'text', value: f.entity_label, placeholder: 'Код брони, номер…' });
  const apply = () => {
    const np = new URLSearchParams();
    const vals = { from: fromI.value, to: toI.value, user_id: userSel.value, entity_type: entSel.value, entity_label: labelI.value.trim() };
    for (const [k, v] of Object.entries(vals)) if (v) np.set(k, v);
    navigate('/audit' + (np.toString() ? '?' + np.toString() : ''));
  };
  const fld = (label, el) => { const w = h('div', { class: 'field' }); w.appendChild(h('label', {}, label)); w.appendChild(el); return w; };
  const fp = h('div', { class: 'panel' }, h('div', { class: 'form-grid' }, fld('Дата с', fromI), fld('Дата по', toI), fld('Сотрудник', userSel), fld('Объект', entSel), fld('Подстрока в объекте', labelI)), h('div', { class: 'form-actions' }, h('button', { class: 'btn btn-primary', onclick: apply }, 'Применить'), h('button', { class: 'btn', onclick: () => navigate('/audit') }, 'Сбросить')));
  fp.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT') apply(); });
  main.appendChild(fp);
  const table = h('table', {}, h('thead', {}, h('tr', {}, ['Дата и время', 'Сотрудник', 'Действие', 'Объект', 'Изменения'].map((t) => h('th', {}, t)))));
  const tb = h('tbody');
  for (const a of list) tb.appendChild(renderAuditRow(a));
  if (!tb.children.length) tb.appendChild(h('tr', {}, h('td', { colspan: 5, class: 'empty' }, 'Записей не найдено.')));
  table.appendChild(tb);
  main.appendChild(h('div', { class: 'table-wrap' }, table));
  main.appendChild(h('div', { class: 'small muted', style: 'margin-top:6px' }, `Показано ${list.length} записей (не более 500 последних).`));
}

// ============ Старт ============
async function init() {
  try {
    const me = await api('GET', '/api/auth/me');
    state.user = me.user; state.today = me.today;
    setupShell();
    await loadRoute();
  } catch {
    renderLogin();
  }
  $('#logout-btn').addEventListener('click', async () => {
    try { await api('POST', '/api/auth/logout', {}); } catch { /* игнорируем */ }
    state.user = null; renderLogin();
  });
  $('#menu-btn').addEventListener('click', () => {
    const nav = $('#sidebar'); const open = nav.classList.toggle('open');
    $('#menu-btn').setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  // Закрытие меню по клику вне
  document.addEventListener('click', (e) => {
    const nav = $('#sidebar');
    if (nav.classList.contains('open') && !nav.contains(e.target) && e.target.id !== 'menu-btn') { nav.classList.remove('open'); $('#menu-btn').setAttribute('aria-expanded', 'false'); }
  });
  window.addEventListener('hashchange', () => { if (state.user) loadRoute(); });
}
init();

// Экспорт для отладки в консоли браузера
window.__hotel = { state, api, navigate };
