// HTTP-слой: раздача статики (только из каталога клиента) и JSON API.
// Проверка прав для каждого запроса: отсутствие входа (401), запрет (403),
// конфликт (409), неверный ввод (400). Сессия — HttpOnly cookie + SameSite=Lax.
// Для изменяющих запросов проверяется Origin (защита от CSRF).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import * as domainCalc from './domain.js';
import { createClock, loadConfig, localParts } from './config.js';
import { AppError, METHODS as domainMethods, ROLES, badRequest, forbidden, notFound, unauthenticated } from './domain.js';
import {
  SESSION_COOKIE, checkOrigin, clearSessionCookie, parseCookies, sessionCookie,
} from './auth.js';
import { createServices } from './services.js';
import { seedInitial } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '..', 'client');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
};

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Создаёт приложение (без запуска сервера) для тестов и CLI.
 * Возвращает { server, services, db, clock, config, listen(), close() }.
 */
export function createApp(options = {}) {
  const config = { ...loadConfig(options.env || process.env), ...(options.config || {}) };
  const clock = options.clock || createClock({ fixedNow: config.fixedNow || null });
  const dbPath = options.dbPath || config.dbPath;
  const { db, created } = openDatabase(dbPath);
  const services = createServices(db, { clock, sessionTtlHours: config.sessionTtlHours });
  if (options.seed !== false && db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
    seedInitial(db, { clock });
  }
  const publicDir = options.publicDir || config.publicDir || DEFAULT_PUBLIC_DIR;

  // ----- чтение тела запроса -----
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) {
          reject(new AppError(413, 'too_large', 'Слишком большой запрос'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        const text = Buffer.concat(chunks).toString('utf8');
        const type = (req.headers['content-type'] || '').toLowerCase();
        if (!type.startsWith('application/json')) return reject(new AppError(415, 'unsupported_media_type', 'Ожидается Content-Type: application/json'));
        try {
          const data = JSON.parse(text);
          if (data === null || typeof data !== 'object' || Array.isArray(data)) return reject(badRequest('Тело запроса должно быть JSON-объектом'));
          resolve(data);
        } catch {
          reject(badRequest('Некорректный JSON в теле запроса'));
        }
      });
      req.on('error', (err) => reject(err));
    });
  }

  function sendJson(res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...SECURITY_HEADERS, ...extraHeaders });
    res.end(body);
  }

  function sendError(res, err) {
    if (err instanceof AppError) {
      const payload = { error: { code: err.code, message: err.message } };
      if (err.details !== undefined) payload.error.details = err.details;
      return sendJson(res, err.status, payload);
    }
    console.error('[server] internal error:', err && err.stack ? err.stack : err);
    return sendJson(res, 500, { error: { code: 'internal', message: 'Внутренняя ошибка сервера' } });
  }

  // ----- статика -----
  function serveStatic(req, res, pathname) {
    const resolvedDir = path.resolve(publicDir);
    const rel = pathname === '/' ? '/index.html' : pathname;
    let decoded;
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      return sendError(res, badRequest('Некорректный путь'));
    }
    const filePath = path.resolve(resolvedDir, '.' + decoded);
    if (filePath !== resolvedDir && !filePath.startsWith(resolvedDir + path.sep)) {
      return sendError(res, new AppError(403, 'forbidden', 'Доступ запрещён'));
    }
    fs.stat(filePath, (err, st) => {
      if (err || !st.isFile()) return sendError(res, notFound('Файл не найден'));
      const ext = path.extname(filePath).toLowerCase();
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, ...SECURITY_HEADERS };
      if (ext === '.html') headers['Cache-Control'] = 'no-cache';
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
    });
  }

  // ----- сессия и права -----
  function getToken(req) {
    return parseCookies(req.headers.cookie)[SESSION_COOKIE] || null;
  }

  const ROUTES = [];
  function route(method, pattern, handler, opts = {}) {
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/:[A-Za-z_]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
    ROUTES.push({ method, regex, keys, handler, ...opts });
  }

  const idParam = (v, name = 'Идентификатор') => {
    if (!/^\d+$/.test(v)) throw badRequest(`Поле «${name}» должно быть целым числом`);
    return Number(v);
  };

  // ===== Публичные (без входа) =====
  route('GET', '/api/meta', () => ({ hotel: { name: 'Гостиница «Урал»', timezone: 'Asia/Yekaterinburg' }, today: clock.today(), now: clock.now().toISOString() }), { public: true });
  route('POST', '/api/auth/login', async (ctx) => {
    const { login, password } = ctx.body;
    if (typeof login !== 'string' || typeof password !== 'string' || !login.trim() || !password) throw badRequest('Укажите логин и пароль');
    const result = services.loginWithPassword(login, password, ctx.req.headers['user-agent']);
    ctx.res.setHeader('Set-Cookie', sessionCookie(result.token, { maxAgeSeconds: config.sessionTtlHours * 3600 }));
    return { user: result.user, today: clock.today() };
  }, { public: true });
  route('POST', '/api/auth/logout', (ctx) => {
    if (ctx.token) services.logout(ctx.user, ctx.token);
    ctx.res.setHeader('Set-Cookie', clearSessionCookie());
    return { ok: true };
  }, { public: true });

  // ===== Сессия =====
  route('GET', '/api/auth/me', (ctx) => ({ user: ctx.user, today: clock.today() }), { anyAuth: true });

  // ===== Пользователи / справочники (администратор) =====
  route('GET', '/api/roles', () => services.listRoles(), { anyAuth: true });
  route('GET', '/api/users', () => services.listUsers(), { roles: ['admin'] });
  route('GET', '/api/users/:id', (ctx) => services.getUser(idParam(ctx.params.id)), { roles: ['admin'] });
  route('POST', '/api/users', (ctx) => services.createUser(ctx.user, ctx.body), { roles: ['admin'] });
  route('PUT', '/api/users/:id', (ctx) => services.updateUser(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin'] });

  // ===== Категории =====
  route('GET', '/api/categories', () => services.listCategories(), { anyAuth: true });
  route('POST', '/api/categories', (ctx) => services.createCategory(ctx.user, ctx.body), { roles: ['admin'] });
  route('PUT', '/api/categories/:id', (ctx) => services.updateCategory(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin'] });

  // ===== Номера =====
  route('GET', '/api/rooms', (ctx) => services.listRooms({ includeArchived: ctx.query.include_archived !== '0' }), { anyAuth: true });
  route('GET', '/api/rooms/:id', (ctx) => services.getRoom(idParam(ctx.params.id)), { anyAuth: true });
  route('POST', '/api/rooms', (ctx) => services.createRoom(ctx.user, ctx.body), { roles: ['admin'] });
  route('PUT', '/api/rooms/:id', (ctx) => services.updateRoom(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin'] });
  route('POST', '/api/rooms/:id/housekeeping', (ctx) => services.setHousekeeping(ctx.user, idParam(ctx.params.id), ctx.body.state), { roles: ['admin', 'reception'] });
  route('GET', '/api/rooms/:id/history', (ctx) => services.auditForEntity('room', idParam(ctx.params.id)), { anyAuth: true });

  // ===== Недоступность (ремонт/иная) =====
  route('GET', '/api/blocks', (ctx) => services.listBlocks({ roomId: ctx.query.room_id ? idParam(ctx.query.room_id, 'Номер') : null, from: ctx.query.from || null, to: ctx.query.to || null }), { anyAuth: true });
  route('POST', '/api/rooms/:id/blocks', (ctx) => services.createBlock(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });
  route('DELETE', '/api/blocks/:id', (ctx) => services.cancelBlock(ctx.user, idParam(ctx.params.id)), { roles: ['admin', 'reception'] });

  // ===== Гости =====
  route('GET', '/api/guests', (ctx) => services.listGuests(ctx.query.q || ''), { anyAuth: true });
  route('GET', '/api/guests/:id', (ctx) => services.getGuest(idParam(ctx.params.id)), { anyAuth: true });
  route('GET', '/api/guests/:id/bookings', (ctx) => services.guestBookings(idParam(ctx.params.id)).map((b) => ({ id: b.id, code: b.code, status: b.status, created_at: b.created_at, cancel_reason: b.cancel_reason })), { anyAuth: true });
  route('POST', '/api/guests', (ctx) => services.createGuest(ctx.user, ctx.body), { roles: ['admin', 'reception'] });
  route('PUT', '/api/guests/:id', (ctx) => services.updateGuest(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });

  // ===== Бронирования =====
  route('GET', '/api/availability', (ctx) => services.availability({ start: ctx.query.check_in, end: ctx.query.check_out, guests: ctx.query.guests || null, categoryId: ctx.query.category_id || null }), { anyAuth: true });
  route('GET', '/api/bookings', (ctx) => services.listBookings(ctx.query), { anyAuth: true });
  route('GET', '/api/bookings/:id', (ctx) => services.getBooking(idParam(ctx.params.id)), { anyAuth: true });
  route('POST', '/api/bookings/quote', (ctx) => {
    // Предварительный расчёт стоимости до сохранения (проверяет даты/вместимость, не пишет в БД)
    const b = ctx.body;
    if (!Array.isArray(b.periods) || !b.periods.length) throw badRequest('Укажите хотя бы один период размещения');
    const { normalizeRange, parseRublesToKopecks, calculateTotal } = domainCalc;
    const guestsCount = b.guests_count !== undefined ? Number(b.guests_count) : null;
    if (guestsCount !== null && (!Number.isInteger(guestsCount) || guestsCount < 1)) throw badRequest('Число гостей должно быть целым числом от 1');
    const items = b.periods.map((p, i) => {
      const { start, end } = normalizeRange(p.check_in, p.check_out, { startField: `Заезд периода ${i + 1}`, endField: `Выезд периода ${i + 1}` });
      const roomId = Number(p.room_id);
      const room = services.listRooms().find((r) => r.id === roomId);
      if (!room) throw badRequest(`Номер периода ${i + 1} не найден`);
      if (guestsCount !== null && guestsCount > room.capacity) throw badRequest(`Число гостей (${guestsCount}) превышает вместимость номера ${room.code} (${room.capacity})`);
      const price = p.price_per_night !== undefined && p.price_per_night !== null && p.price_per_night !== ''
        ? parseRublesToKopecks(p.price_per_night, 'Согласованная цена') : room.base_price;
      return { periodId: i + 1, roomId, checkIn: start, checkOut: end, pricePerNight: price };
    });
    const sorted = [...items].sort((a, b2) => (a.checkIn < b2.checkIn ? -1 : 1));
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].checkIn < sorted[i - 1].checkOut) throw badRequest('Периоды размещения пересекаются по времени');
    }
    const calc = calculateTotal(items);
    return { items: calc.items, total: calc.total };
  }, { anyAuth: true });
  route('POST', '/api/bookings', (ctx) => services.createBooking(ctx.user, ctx.body), { roles: ['admin', 'reception'] });
  route('PUT', '/api/bookings/:id', (ctx) => services.updateBooking(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });
  route('POST', '/api/bookings/:id/confirm', (ctx) => services.confirmBooking(ctx.user, idParam(ctx.params.id)), { roles: ['admin', 'reception'] });
  route('POST', '/api/bookings/:id/cancel', (ctx) => services.cancelBooking(ctx.user, idParam(ctx.params.id), ctx.body.reason), { roles: ['admin', 'reception'] });
  route('POST', '/api/bookings/:id/check-in', (ctx) => services.checkIn(ctx.user, idParam(ctx.params.id)), { roles: ['admin', 'reception'] });
  route('POST', '/api/bookings/:id/check-out', (ctx) => services.checkOut(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });
  route('GET', '/api/bookings/:id/checkout-quote', (ctx) => {
    const q = services.checkOutQuote(idParam(ctx.params.id), ctx.query.date || null);
    if (!q) return { regular: true };
    return q;
  }, { anyAuth: true });
  route('POST', '/api/bookings/:id/extend', (ctx) => services.extendBooking(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });
  route('POST', '/api/bookings/:id/relocate', (ctx) => services.relocateBooking(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });
  route('POST', '/api/bookings/:id/payments', (ctx) => services.createPayment(ctx.user, idParam(ctx.params.id), ctx.body), { roles: ['admin', 'reception'] });
  route('GET', '/api/bookings/:id/history', (ctx) => services.auditForEntity('booking', idParam(ctx.params.id)), { anyAuth: true });
  route('GET', '/api/payments', (ctx) => {
    const params = [];
    const where = [];
    if (ctx.query.booking_id) { where.push('p.booking_id = ?'); params.push(idParam(ctx.query.booking_id, 'Бронь')); }
    if (ctx.query.kind) { where.push('p.kind = ?'); params.push(String(ctx.query.kind)); }
    if (ctx.query.from) { where.push('p.paid_at >= ?'); params.push(String(ctx.query.from)); }
    if (ctx.query.to) { where.push('p.paid_at <= ?'); params.push(String(ctx.query.to)); }
    const rows = db.prepare(
      `SELECT p.*, b.code AS booking_code, g.full_name AS guest_name, u.full_name AS created_by_name
       FROM payments p JOIN bookings b ON b.id = p.booking_id JOIN guests g ON g.id = b.guest_id JOIN users u ON u.id = p.created_by
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.paid_at DESC, p.id DESC LIMIT 1000`
    ).all(...params);
    return rows.map((p) => ({ id: p.id, booking_id: p.booking_id, booking_code: p.booking_code, guest_name: p.guest_name, kind: p.kind, amount: p.amount, method: p.method, method_label: domainMethods[p.method], paid_at: p.paid_at, comment: p.comment, created_by_name: p.created_by_name }));
  }, { anyAuth: true });

  // ===== Смена, состояние, календарь, отчёты, журнал =====
  route('GET', '/api/dashboard', (ctx) => services.arrivalsDepartures(ctx.query.date || clock.today()), { anyAuth: true });
  route('GET', '/api/rooms-state', () => services.roomStates(), { anyAuth: true });
  route('GET', '/api/calendar', (ctx) => services.calendar({ from: ctx.query.from, to: ctx.query.to }), { anyAuth: true });
  route('GET', '/api/reports', (ctx) => services.buildReport(ctx.query.from, ctx.query.to), { anyAuth: true });
  route('GET', '/api/audit', (ctx) => services.listAudit(ctx.query), { roles: ['admin', 'manager'] });
  route('GET', '/api/audit/meta', () => ({ actions: services.auditActions(), entities: services.auditEntities() }), { roles: ['admin', 'manager'] });

  // ----- обработка запроса -----
  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendError(res, badRequest('Некорректный адрес запроса'));
    }
    const pathname = url.pathname;
    const method = req.method.toUpperCase();
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, notFound('Маршрут не найден'));
      return serveStatic(req, res, pathname);
    }
    const token = getToken(req);
    const user = services.authenticate(token);
    // Origin проверяется для всех изменяющих методов API. Разрешаем запросы без Origin от не-браузерных клиентов
    // (curl, тесты), но при наличии cookie сессии требуем совпадения Origin, если он передан.
    if (method !== 'GET' && method !== 'HEAD') {
      const originCheck = checkOrigin(req, { requireOrigin: false });
      if (!originCheck.ok) return sendError(res, forbidden('Запрос отклонён: источник не совпадает с приложением'));
    }
    // Найти маршрут
    let match = null;
    for (const r of ROUTES) {
      if (r.method !== method) continue;
      const m = r.regex.exec(pathname);
      if (m) {
        match = { r, m };
        break;
      }
    }
    if (!match) return sendError(res, notFound('Маршрут не найден'));
    const { r, m } = match;
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const query = Object.fromEntries(url.searchParams.entries());
    try {
      // Права
      if (!r.public && !r.anyAuth) {
        if (!user) throw unauthenticated();
        if (r.roles && !r.roles.includes(user.role_code)) throw forbidden();
      }
      if (r.anyAuth && !user) throw unauthenticated();
      let body = {};
      if (method !== 'GET' && method !== 'HEAD') {
        // Тело читается для всех методов, кроме GET/HEAD; пустое тело допустимо (POST без тела).
        const hasBody = req.headers['content-length'] && req.headers['content-length'] !== '0';
        const hasType = (req.headers['content-type'] || '').toLowerCase().startsWith('application/json');
        body = (hasBody || hasType) ? await readJsonBody(req) : {};
      }
      const ctx = { req, res, user, token, params, query, body, services, clock };
      const result = await r.handler(ctx);
      if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
    } catch (err) {
      if (!res.headersSent) sendError(res, err);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) sendError(res, err);
    });
  });

  return {
    server, services, db, clock, config, created, publicDir,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    close() {
      return new Promise((resolve) => server.close(() => { try { db.close(); } catch { /* уже закрыта */ } resolve(); }));
    },
  };
}

export { ROLES, localParts };
