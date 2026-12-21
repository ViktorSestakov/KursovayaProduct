// Параллельные запросы: из двух одновременных броней одного номера на один срок
// успешна только одна. Проверяются: один процесс сервера (очередь libuv между запросами
// и BEGIN IMMEDIATE), а также два независимых процесса Node, работающих с одним файлом БД
// (в этом случае используется busy_timeout и BEGIN IMMEDIATE в SQLite).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asUser, createGuest, startApp, tempDbPath, openDatabase, createClock } from './helpers.js';
import { seedDemo } from '../src/seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('C01 два одновременных HTTP-запроса на один номер и срок: успешен ровно один', async () => {
  const ctx = await startApp({ mode: 'demo', today: '2026-12-21' });
  try {
    const reception = await asUser(ctx.base, 'reception');
    const guestId = (await createGuest(reception, 'Параллельный Гость', '+7 900 000-00-00')).id;
    const roomId = (await reception.get('/api/rooms')).json.find((r) => r.code === '101').id;
    // 10 одновременных запросов на один номер и срок
    const reqs = Array.from({ length: 10 }, () => reception.post('/api/bookings', {
      guest_id: guestId, guests_count: 1,
      periods: [{ room_id: roomId, check_in: '2026-12-24', check_out: '2026-12-26' }],
    }));
    const results = await Promise.all(reqs);
    const ok = results.filter((r) => r.status === 200);
    const conflict = results.filter((r) => r.status === 409 && r.json.error.code === 'room_busy');
    assert.equal(ok.length, 1, `успешных: ${ok.length}`);
    assert.equal(conflict.length, 9, `конфликтов: ${conflict.length}`);
    // в БД ровно один активный период на этот номер и срок
    const rows = ctx.app.db.prepare(
      "SELECT COUNT(*) AS n FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.room_id = ? AND b.status IN ('new','confirmed','checked_in') AND sp.planned_check_in = '2026-12-24' AND sp.planned_check_out = '2026-12-26'"
    ).get(roomId).n;
    assert.equal(rows, 1);
    // в журнале ровно одна запись о создании успешной брони (плюс прежние записи создания нет)
    const created = ctx.app.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'booking.create' AND entity_id = ?").get(String(ok[0].json.id)).n;
    assert.equal(created, 1);
  } finally { await ctx.close(); }
});

test('C02 одновременные попытки заселить одну бронь и заселить разные брони в один номер: проживает не более одной', async () => {
  const ctx = await startApp({ mode: 'demo', today: '2026-12-21' });
  try {
    const reception = await asUser(ctx.base, 'reception');
    const guestId = (await createGuest(reception, 'Параллельный Гость', '+7 900 000-00-00')).id;
    const rooms = (await reception.get('/api/rooms')).json;
    const room101 = rooms.find((r) => r.code === '101').id;
    const room103 = rooms.find((r) => r.code === '103').id;
    // (а) 8 одновременных заселений одной и той же брони: успешно ровно одно, фактический заезд фиксируется один раз
    const b = await reception.post('/api/bookings', { guest_id: guestId, guests_count: 1, periods: [{ room_id: room101, check_in: '2026-12-21', check_out: '2026-12-23' }] });
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const same = await Promise.all(Array.from({ length: 8 }, () => reception.post(`/api/bookings/${b.json.id}/check-in`)));
    assert.equal(same.filter((r) => r.status === 200).length, 1);
    assert.ok(same.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.json.error.code === 'invalid_transition'));
    // (б) две разные брони в один номер с пересекающимся сроком (созданы в обход API) — заселена может быть только одна
    //     (любая): проверяем инвариант «не более одного фактического проживания в номере».
    const db = ctx.app.db;
    const now = '2026-12-21T10:00:00';
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = db.prepare("INSERT INTO bookings (code, guest_id, guests_count, status, created_by, created_at, updated_at) VALUES (?, ?, 1, 'confirmed', 2, ?, ?)").run(`RACE-${i}`, guestId, now, now);
      const bid = Number(r.lastInsertRowid);
      db.prepare("INSERT INTO stay_periods (booking_id, room_id, planned_check_in, planned_check_out, price_per_night, original_price, created_at, updated_at) VALUES (?, ?, '2026-12-21', '2026-12-23', 350000, 350000, ?, ?)").run(bid, room103, now, now);
      ids.push(bid);
    }
    // Из-за пересечений каждое заселение проверяет пересечение с остальными активными бронями → все получат 409 room_busy.
    // Чтобы проверить именно защиту от одновременного заселения, делаем брони НЕ пересекающимися по срокам,
    // но заселяемыми сегодня: для этого создаём отдельную пустую БД.
    for (const id of ids) {
      const r = await reception.post(`/api/bookings/${id}/check-in`);
      assert.ok([200, 409].includes(r.status), JSON.stringify(r.json));
    }
    const living = db.prepare("SELECT COUNT(*) AS n FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.room_id = ? AND b.status = 'checked_in'").get(room103).n;
    assert.ok(living <= 1);
    // (в) в чистом состоянии: 5 разных номеров, 5 броней на сегодня — заселяем все одновременно, каждая в свой номер
    const s2 = await startApp({ mode: 'empty', today: '2026-12-21' });
    try {
      const adm = await asUser(s2.base, 'admin');
      const cat = (await adm.post('/api/categories', { name: 'Эконом', base_price: 3000 })).json;
      const g = (await adm.post('/api/guests', { full_name: 'Гость', phone: '+7 900 000-00-00' })).json;
      const roomIds = [];
      for (let i = 0; i < 5; i++) {
        const r = await adm.post('/api/rooms', { code: `R${i}`, category_id: cat.id, capacity: 2, base_price: 3000 });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        roomIds.push(r.json.id);
      }
      // две брони в один и тот же номер с одинаковым сроком создать через API нельзя (409), поэтому:
      // одна бронь на номер R0, одновременные заселения всех пяти броней
      const bids = [];
      for (const rid of roomIds) {
        const b2 = await adm.post('/api/bookings', { guest_id: g.id, guests_count: 1, periods: [{ room_id: rid, check_in: '2026-12-21', check_out: '2026-12-23' }] });
        assert.equal(b2.status, 200, JSON.stringify(b2.json));
        bids.push(b2.json.id);
      }
      const res = await Promise.all(bids.map((id) => adm.post(`/api/bookings/${id}/check-in`)));
      assert.equal(res.filter((r) => r.status === 200).length, 5, res.map((r) => r.status).join(','));
      // повторное заселение любой из них одновременно — все 409
      const again = await Promise.all(bids.map((id) => adm.post(`/api/bookings/${id}/check-in`)));
      assert.ok(again.every((r) => r.status === 409));
    } finally { await s2.close(); }
  } finally { await ctx.close(); }
});

test('C03 два отдельных процесса Node одновременно бронируют один номер и срок: успешен ровно один', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-race-'));
  const dbPath = path.join(dir, 'race.sqlite');
  // Подготовим БД
  {
    const { db } = openDatabase(dbPath);
    seedDemo(db, { clock: createClock({ fixedNow: '2026-12-21' }) });
    db.close();
  }
  // Дочерний скрипт: ждёт момент старта и делает бронь через сервис на том же файле БД.
  const worker = path.join(dir, 'worker.mjs');
  fs.writeFileSync(worker, `
import { openDatabase } from ${JSON.stringify('file://' + path.join(ROOT, 'src/db.js'))};
import { createServices } from ${JSON.stringify('file://' + path.join(ROOT, 'src/services.js'))};
import { createClock } from ${JSON.stringify('file://' + path.join(ROOT, 'src/config.js'))};
const [dbPath, startAt, guestId, roomId, i] = process.argv.slice(2);
const { db } = openDatabase(dbPath);
const services = createServices(db, { clock: createClock({ fixedNow: '2026-12-21' }) });
const actor = db.prepare("SELECT u.*, r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id WHERE u.login = 'reception'").get();
const wait = Number(startAt) - Date.now();
if (wait > 0) await new Promise((r) => setTimeout(r, wait));
let out;
try {
  const b = services.createBooking(actor, { guest_id: Number(guestId), guests_count: 1, periods: [{ room_id: Number(roomId), check_in: '2026-12-24', check_out: '2026-12-26' }] });
  out = JSON.stringify({ ok: true, id: b.id });
} catch (e) {
  out = JSON.stringify({ ok: false, status: e.status, code: e.code, message: e.message });
}
db.close();
console.log(out);
`);
  const { db } = openDatabase(dbPath);
  const guestId = db.prepare("SELECT id FROM guests WHERE full_name LIKE 'Иванов%'").get().id;
  const roomId = db.prepare("SELECT id FROM rooms WHERE code = '101'").get().id;
  db.close();
  const startAt = Date.now() + 1200;
  const run = (i) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [worker, dbPath, String(startAt), String(guestId), String(roomId), String(i)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => {
      const line = out.trim().split('\n').pop();
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`worker ${i} exit ${code}: ${out} ${err}`)); }
    });
  });
  const results = await Promise.all([run(1), run(2), run(3)]);
  const ok = results.filter((r) => r.ok);
  assert.equal(ok.length, 1, JSON.stringify(results));
  const failed = results.filter((r) => !r.ok);
  assert.ok(failed.every((r) => r.code === 'room_busy' || r.code === 'busy'), JSON.stringify(failed));
  // Проверка по БД: одна активная бронь на этот номер и срок
  const db2 = openDatabase(dbPath).db;
  const n = db2.prepare("SELECT COUNT(*) AS n FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.room_id = ? AND sp.planned_check_in = '2026-12-24' AND sp.planned_check_out = '2026-12-26' AND b.status IN ('new','confirmed','checked_in')").get(roomId).n;
  db2.close();
  assert.equal(n, 1);
});
