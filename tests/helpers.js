// Вспомогательные функции для тестов: поднимается реальный HTTP-сервер приложения
// на временной БД SQLite, запросы идут через fetch с cookie-сессиями.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { createClock } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { seedDemo, seedInitial, setMeta } from '../src/seed.js';

export const FIXED_TODAY = '2026-12-21';
export const AUTH = {
  admin: { login: 'admin', password: 'admin123' },
  reception: { login: 'reception', password: 'reception123' },
  manager: { login: 'manager', password: 'manager123' },
};

export function tempDbPath(name = 'test.sqlite') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-test-'));
  return path.join(dir, name);
}

/**
 * Запускает приложение на временной БД.
 * mode: 'demo' — демоданные с фиксированной датой, 'empty' — только начальный администратор.
 */
export async function startApp({ today = FIXED_TODAY, mode = 'demo', dbPath = null } = {}) {
  const file = dbPath || tempDbPath();
  const clock = createClock({ fixedNow: today });
  if (mode === 'demo') {
    const { db } = openDatabase(file);
    seedDemo(db, { clock });
    db.close();
  }
  const app = createApp({ dbPath: file, clock, seed: mode !== 'demo' });
  // Для 'empty': createApp уже создал начального администратора admin/admin123 (seed по умолчанию включён)
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  return { app, base, dbPath: file, today, async close() { await app.close(); } };
}

export function makeClient(base, { httpClient = globalThis.fetch } = {}) {
  const cookies = new Map();
  async function request(method, url, body, { headers = {}, cookie = null, sendOrigin = true, http = httpClient, raw = false } = {}) {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (sendOrigin && (method !== 'GET' && method !== 'HEAD')) h.Origin = base;
    // cookie: либо не задана (берётся сохранённая сессия), либо готовая строка "a=b; c=d",
    // либо «голый» токен сессии (добавляется как hotel_session=<токен>)
    let cookieValue = cookie;
    if (cookieValue === null || cookieValue === undefined) cookieValue = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    else if (!String(cookieValue).includes('=')) cookieValue = `hotel_session=${cookieValue}`;
    if (cookieValue) h.Cookie = cookieValue;
    const res = await http(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    for (const c of (cookie !== null && cookie !== undefined ? [] : sc)) {
      const [pair] = c.split(';');
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim(); const val = pair.slice(idx + 1).trim();
      if (/Max-Age=0/.test(c) || val === '') cookies.delete(name); else cookies.set(name, val);
    }
    let json = null;
    const text = await res.text();
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return raw ? { status: res.status, text, headers: res.headers } : { status: res.status, json };
  }
  const client = {
    request,
    get: (url, opts) => request('GET', url, undefined, opts),
    post: (url, body = {}, opts) => request('POST', url, body, opts),
    put: (url, body = {}, opts) => request('PUT', url, body, opts),
    del: (url, opts) => request('DELETE', url, undefined, opts),
    async login(who = 'admin', password = null) {
      const cred = typeof who === 'string' ? { login: who, password: password || AUTH[who]?.password || who } : who;
      const r = await request('POST', '/api/auth/login', cred);
      if (r.status !== 200) throw new Error('login failed: ' + JSON.stringify(r.json));
      return r.json.user;
    },
    cookie(name = 'hotel_session') { return cookies.get(name) || null; },
    logout: () => request('POST', '/api/auth/logout', {}),
  };
  return client;
}

export async function asUser(base, who) {
  const c = makeClient(base);
  await c.login(who);
  return c;
}

/** Создаёт гостя, возвращает его id. */
export async function createGuest(c, full_name = 'Тестовый Гость', phone = '+7 900 000-00-00') {
  const r = await c.post('/api/guests', { full_name, phone });
  if (r.status !== 200) throw new Error('guest: ' + JSON.stringify(r.json));
  return r.json;
}

/** Быстрое создание категории и номера администратором. */
export async function createRoom(client, code, { categoryId = null, capacity = 2, base_price = 3500 } = {}) {
  let catId = categoryId;
  if (!catId) {
    const cats = (await client.get('/api/categories')).json;
    catId = cats[0].id;
  }
  const r = await client.post('/api/rooms', { code, category_id: catId, capacity, base_price, amenities: 'Wi-Fi' });
  if (r.status !== 200) throw new Error('room: ' + JSON.stringify(r.json));
  return r.json;
}

/** Создаёт бронь на один период. */
export async function createBooking(c, guestId, roomId, checkIn, checkOut, { guests = 1, price = null, title = '' } = {}) {
  const period = { room_id: roomId, check_in: checkIn, check_out: checkOut };
  if (price !== null) period.price_per_night = price;
  return c.post('/api/bookings', { guest_id: guestId, guests_count: guests, periods: [period], title });
}

export { setMeta, openDatabase, createClock };
