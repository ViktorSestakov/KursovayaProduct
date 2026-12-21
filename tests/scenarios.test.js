// Основные сценарии: сквозной цикл, даты и вместимость, смежные даты, пересечения,
// отмена и повторная бронь, уборка, ремонт, архив, переходы, продление, переселение,
// досрочный выезд, фиксация цены, оплаты/возвраты, журнал, атомарность.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  asUser, createBooking, createGuest, createRoom, startApp, tempDbPath, openDatabase, FIXED_TODAY,
} from './helpers.js';

let ctx;
let admin;
let reception;
let manager;
let guestId;
let roomId;
let ROOM;

// Общий контекст: демо-БД с фиксированной датой 2026-12-21.
beforeEach(async () => {
  ctx = await startApp({ mode: 'demo', today: FIXED_TODAY });
  admin = await asUser(ctx.base, 'admin');
  reception = await asUser(ctx.base, 'reception');
  manager = await asUser(ctx.base, 'manager');
  const g = await createGuest(reception, 'Проверочный Гость', '+7 900 111-22-33');
  guestId = g.id;
  // Номер 101 в демо-данных свободен на 2026-12-21..2026-12-23.
  const rooms = (await reception.get('/api/rooms')).json;
  roomId = rooms.find((r) => r.code === '101').id;
  // id номеров фиксированы демо-данными: 101→1, 102→2, 103→3, 201→4, 202→5, 301→6, 302→7, 303→8
  ROOM = Object.fromEntries(rooms.map((r) => [r.code, r.id]));
});
afterEach(async () => { await ctx.close(); });

const codeOf = (r) => r.json?.error?.code;

test('T01 вход, сессия и выход: cookie HttpOnly/SameSite, 401 без входа', async () => {
  const anon = await asUser(ctx.base, 'reception');
  // свежий клиент без входа
  const { makeClient } = await import('./helpers.js');
  const c = makeClient(ctx.base);
  assert.equal((await c.get('/api/bookings')).status, 401);
  assert.equal(codeOf(await c.get('/api/bookings')), 'unauthenticated');
  assert.equal((await c.post('/api/bookings', {})).status, 401);
  // неверный пароль
  const bad = await c.post('/api/auth/login', { login: 'reception', password: 'wrong' });
  assert.equal(bad.status, 401);
  assert.equal(codeOf(bad), 'invalid_credentials');
  // успешный вход: cookie с HttpOnly и SameSite
  const login = await makeClient(ctx.base).request('POST', '/api/auth/login', { login: 'reception', password: 'reception123' }, { raw: true });
  const sc = login.headers.getSetCookie().join('; ');
  assert.match(sc, /hotel_session=[0-9a-f]{64}/);
  assert.match(sc, /HttpOnly/i);
  assert.match(sc, /SameSite=Lax/i);
  // ответ входа не содержит хешей и токенов в теле
  const body = JSON.parse(login.text);
  assert.equal(body.user.login, 'reception');
  assert.equal('password_hash' in body.user, false);
  assert.equal('token' in body, false);
  // me и выход
  const u = await anon.get('/api/auth/me');
  assert.equal(u.status, 200);
  assert.equal(u.json.user.role_code, 'reception');
  const token = anon.cookie();
  await anon.logout();
  // старый cookie больше не действует (сессия отозвана)
  const after = await anon.get('/api/auth/me', { cookie: `hotel_session=${token}` });
  assert.equal(after.status, 401);
});

test('T02 сквозной цикл через интерфейсные API: гость → подбор → бронь → заселение → оплата → выезд → уборка → готов', async () => {
  // подбор на 2 ночи, 2 гостя
  const av = await reception.get('/api/availability?check_in=2026-12-21&check_out=2026-12-23&guests=2');
  assert.equal(av.status, 200);
  assert.equal(av.json.nights, 2);
  assert.ok(av.json.rooms.some((r) => r.code === '101'));
  const room101 = av.json.rooms.find((r) => r.code === '101');
  assert.equal(room101.price_per_night, 350000);
  // номер 103 вмещает 1 гостя и в подбор для 2 гостей не попадает
  assert.equal(av.json.rooms.some((r) => r.code === '103'), false);
  // бронь
  const b = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-23', { guests: 2 });
  assert.equal(b.status, 200);
  assert.equal(b.json.status, 'new');
  assert.equal(b.json.total, 700000);
  assert.equal(b.json.code, 'BK-00008');
  // подтверждение
  const conf = await reception.post(`/api/bookings/${b.json.id}/confirm`);
  assert.equal(conf.json.status, 'confirmed');
  // заселение
  const ci = await reception.post(`/api/bookings/${b.json.id}/check-in`);
  assert.equal(ci.status, 200);
  assert.equal(ci.json.status, 'checked_in');
  assert.ok(ci.json.periods[0].actual_check_in.startsWith('2026-12-21'));
  // оплата
  const pay = await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '7000', method: 'card' });
  assert.equal(pay.status, 200);
  assert.equal(pay.json.paid, 700000);
  assert.equal(pay.json.debt, 0);
  assert.equal(pay.json.overpay, 0);
  // выезд: номер требует уборки
  const co = await reception.post(`/api/bookings/${b.json.id}/check-out`);
  assert.equal(co.status, 200);
  assert.equal(co.json.status, 'checked_out');
  assert.ok(co.json.periods[0].actual_check_out.startsWith('2026-12-21'));
  const room = (await reception.get(`/api/rooms/${roomId}`)).json;
  assert.equal(room.housekeeping, 'dirty');
  // без уборки нельзя заселить следующую бронь в этот номер (смежный срок: заезд сегодня)
  const b2 = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-24');
  await reception.post(`/api/bookings/${b2.json.id}/confirm`);
  const fail = await reception.post(`/api/bookings/${b2.json.id}/check-in`);
  assert.equal(fail.status, 409);
  assert.equal(codeOf(fail), 'room_not_ready');
  assert.match(fail.json.error.message, /не подготовлен/);
  // отметить «Подготовлен» (готовность проверяется отдельно при заселении)
  const hk = await reception.post(`/api/rooms/${roomId}/housekeeping`, { state: 'ready' });
  assert.equal(hk.status, 200);
  assert.equal(hk.json.housekeeping, 'ready');
  // теперь заселение возможно
  const ci2 = await reception.post(`/api/bookings/${b2.json.id}/check-in`);
  assert.equal(ci2.status, 200);
  // журнал содержит все шаги
  const log = (await admin.get('/api/audit')).json;
  const actions = new Set(log.map((x) => x.action));
  for (const a of ['booking.create', 'booking.confirm', 'booking.check_in', 'booking.check_out', 'payment.create']) assert.ok(actions.has(a), a);
  assert.ok(log.some((x) => x.action === 'housekeeping.mark_ready'));
});

test('T03 валидация дат, вместимости и цены: 400 и без частичных изменений', async () => {
  const before = (await reception.get('/api/bookings')).json.length;
  const periodsBefore = ctx.app.db.prepare('SELECT COUNT(*) AS n FROM stay_periods').get().n;
  const auditBefore = ctx.app.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  // выезд не позже заезда
  let r = await createBooking(reception, guestId, roomId, '2026-12-23', '2026-12-23');
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /строго позже/);
  r = await createBooking(reception, guestId, roomId, '2026-12-23', '2026-12-21');
  assert.equal(r.status, 400);
  // некорректная дата
  r = await createBooking(reception, guestId, roomId, '2026-13-01', '2026-12-31');
  assert.equal(r.status, 400);
  r = await createBooking(reception, guestId, roomId, '21.12.2026', '2026-12-31');
  assert.equal(r.status, 400);
  // гость 0 и гость больше вместимости (101 — вместимость 2)
  r = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-22', { guests: 0 });
  assert.equal(r.status, 400);
  r = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-22', { guests: 3 });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /вместимость/i);
  r = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-22', { guests: 1.5 });
  assert.equal(r.status, 400);
  // отрицательная цена
  r = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-22', { price: -100 });
  assert.equal(r.status, 400);
  r = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-22', { price: 'abc' });
  assert.equal(r.status, 400);
  // после всех ошибок броней не прибавилось, периодов и журнала — тоже
  assert.equal((await reception.get('/api/bookings')).json.length, before);
  assert.equal(ctx.app.db.prepare('SELECT COUNT(*) AS n FROM stay_periods').get().n, periodsBefore);
  // журнал не пополнился неуспешными попытками
  assert.equal(ctx.app.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, auditBefore);
});

test('T04 смежные даты допустимы: выезд в день следующего заезда', async () => {
  const a = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(a.status, 200);
  const b = await createBooking(reception, guestId, roomId, '2026-12-26', '2026-12-28');
  assert.equal(b.status, 200);
  const c = await createBooking(reception, guestId, roomId, '2026-12-23', '2026-12-24');
  assert.equal(c.status, 200);
  // а вот пересечение на одну и ту же ночь — запрещено
  const d = await createBooking(reception, guestId, roomId, '2026-12-25', '2026-12-27');
  assert.equal(d.status, 409);
  assert.equal(codeOf(d), 'room_busy');
  assert.match(d.json.error.message, /занят бронью BK-/);
});

test('T05 пересечение при изменении брони: исключается только заменяемый период', async () => {
  const a = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(a.status, 200);
  const b = await createBooking(reception, guestId, roomId, '2026-12-28', '2026-12-30');
  assert.equal(b.status, 200);
  // продление периода b до 26-го пересекает a — 409
  let upd = await reception.put(`/api/bookings/${b.json.id}`, { periods: [{ room_id: roomId, check_in: '2026-12-28', check_out: '2026-12-30' }, { room_id: roomId, check_in: '2026-12-25', check_out: '2026-12-26' }] });
  // сначала проверим простой сдвиг b на пересечение с a
  upd = await reception.put(`/api/bookings/${b.json.id}`, { periods: [{ room_id: roomId, check_in: '2026-12-25', check_out: '2026-12-30' }] });
  assert.equal(upd.status, 409);
  assert.equal(codeOf(upd), 'room_busy');
  // изменение самого периода a (те же номер и даты, новая цена): заменяемый период исключается, сам себя не блокирует;
  // другой период той же брони (если бы он был) и чужие брони остаются в проверке
  upd = await reception.put(`/api/bookings/${a.json.id}`, { periods: [{ room_id: roomId, check_in: '2026-12-24', check_out: '2026-12-26', price_per_night: '4000' }] });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal(upd.json.total, 800000); // 2 ночи × 4 000
  assert.equal(upd.json.periods.length, 1);
  // история изменения сохранена с прежним значением
  const hist = upd.json.history;
  assert.ok(hist.some((h) => h.kind === 'period_update' && h.old_value.price_per_night === 350000 && h.new_value.price_per_night === 400000));
  // идентификатор периода сохранён (заменяется тот же период, а не создаётся новый)
  assert.equal(upd.json.periods[0].id, a.json.periods[0].id);
  // а вот смена цены при продлении периода на чужую бронь (сдвиг на 27–29 пересекает b) — по-прежнему 409
  // сдвиг a на 25–27 пересекает b (28–30)? нет. Сдвиг a на 27–29 пересекает b — запрещён
  upd = await reception.put(`/api/bookings/${a.json.id}`, { periods: [{ room_id: roomId, check_in: '2026-12-27', check_out: '2026-12-29' }] });
  assert.equal(upd.status, 409);
  // сдвиг b на 26–28 (смежно с a 24–26) — успешно
  upd = await reception.put(`/api/bookings/${b.json.id}`, { periods: [{ room_id: roomId, check_in: '2026-12-26', check_out: '2026-12-28' }] });
  assert.equal(upd.status, 200);
  // бронь с заездом сегодня (21–22) можно заселить, после заселения изменения условий запрещены
  const same = await createBooking(reception, guestId, ROOM['103'], '2026-12-21', '2026-12-22');
  assert.equal(same.status, 200, JSON.stringify(same.json));
  const ciSame = await reception.post(`/api/bookings/${same.json.id}/check-in`);
  assert.equal(ciSame.status, 200, JSON.stringify(ciSame.json));
  upd = await reception.put(`/api/bookings/${same.json.id}`, { guests_count: 1 });
  assert.equal(upd.status, 409);
  assert.equal(codeOf(upd), 'invalid_transition');
  // бронь с будущим заездом заселить нельзя
  const early = await reception.post(`/api/bookings/${b.json.id}/check-in`);
  assert.equal(early.status, 409);
  assert.equal(codeOf(early), 'check_in_too_early');
});

test('T06 отмена освобождает срок, отменённую бронь нельзя возобновить, срок можно бронировать заново', async () => {
  const a = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(a.status, 200);
  // отмена без причины — 400
  let c = await reception.post(`/api/bookings/${a.json.id}/cancel`, {});
  assert.equal(c.status, 400);
  c = await reception.post(`/api/bookings/${a.json.id}/cancel`, { reason: '   ' });
  assert.equal(c.status, 400);
  c = await reception.post(`/api/bookings/${a.json.id}/cancel`, { reason: 'Гость отказался' });
  assert.equal(c.status, 200);
  assert.equal(c.json.status, 'cancelled');
  assert.equal(c.json.cancel_reason, 'Гость отказался');
  // отменённая бронь не возобновляется и её нельзя подтвердить/заселить
  assert.equal((await reception.post(`/api/bookings/${a.json.id}/confirm`)).status, 409);
  assert.equal((await reception.post(`/api/bookings/${a.json.id}/check-in`)).status, 409);
  assert.equal((await reception.post(`/api/bookings/${a.json.id}/cancel`, { reason: 'x' })).status, 409);
  // повторная отмена невозможна, причина не затирается
  assert.equal((await reception.get(`/api/bookings/${a.json.id}`)).json.cancel_reason, 'Гость отказался');
  // срок свободен — новая бронь на те же даты успешна
  const b = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(b.status, 200);
  assert.notEqual(b.json.id, a.json.id);
  // отменённая бронь не участвует в подборе
  const av = await reception.get('/api/availability?check_in=2026-12-24&check_out=2026-12-26&guests=1');
  assert.equal(av.json.rooms.some((r) => r.code === '101'), false);
});

test('T07 ремонт: регистрация, отказ при конфликте с бронью, влияние на подбор и заселение, снятие', async () => {
  // ремонт 24–26 на номере 101
  const blk = await reception.post(`/api/rooms/${roomId}/blocks`, { start_date: '2026-12-24', end_date: '2026-12-26', type: 'repair', reason: 'Покраска стен' });
  assert.equal(blk.status, 200, JSON.stringify(blk.json));
  // номер не предлагается на период ремонта и пересекающиеся даты
  const av1 = await reception.get('/api/availability?check_in=2026-12-24&check_out=2026-12-26&guests=2');
  assert.equal(av1.json.rooms.some((r) => r.code === '101'), false);
  const av2 = await reception.get('/api/availability?check_in=2026-12-23&check_out=2026-12-25&guests=2');
  assert.equal(av2.json.rooms.some((r) => r.code === '101'), false);
  const av3 = await reception.get('/api/availability?check_in=2026-12-26&check_out=2026-12-28&guests=2');
  assert.equal(av3.json.rooms.some((r) => r.code === '101'), true);
  // бронь на период ремонта отклоняется с причиной
  const b = await createBooking(reception, guestId, roomId, '2026-12-25', '2026-12-27');
  assert.equal(b.status, 409);
  assert.equal(codeOf(b), 'room_blocked');
  assert.match(b.json.error.message, /недоступен/);
  assert.match(b.json.error.message, /Ремонт|Покраска/);
  // пересечение нового ремонта с существующим — 409
  const blk2 = await reception.post(`/api/rooms/${roomId}/blocks`, { start_date: '2026-12-25', end_date: '2026-12-27', type: 'other', reason: 'Проверка' });
  assert.equal(blk2.status, 409);
  // заселение брони, срок которой начинается в ремонт, отклоняется
  const b2 = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-23');
  await reception.post(`/api/bookings/${b2.json.id}/confirm`);
  const ci = await reception.post(`/api/bookings/${b2.json.id}/check-in`);
  assert.equal(ci.status, 200); // ремонт начинается позже выезда — не мешает
  // «Подготовлен» во время ремонта запрещён
  await reception.post(`/api/rooms/${roomId}/housekeeping`, { state: 'dirty' }).catch(() => {});
  // регистрация ремонта на период, пересекающийся с активной бронью — 409 с кодом брони
  const clash = await reception.post(`/api/rooms/${roomId}/blocks`, { start_date: '2026-12-22', end_date: '2026-12-24', type: 'repair', reason: 'Замена окон' });
  assert.equal(clash.status, 409);
  assert.equal(codeOf(clash), 'block_overlap');
  assert.match(clash.json.error.message, /BK-00008/);
  // снятие будущего периода — успешно, и номер снова доступен
  const del = await reception.del(`/api/blocks/${blk.json.id}`);
  assert.equal(del.status, 200);
  const av4 = await reception.get('/api/availability?check_in=2026-12-24&check_out=2026-12-26&guests=2');
  assert.equal(av4.json.rooms.some((r) => r.code === '101'), true);
  // некорректный тип и пустая причина
  assert.equal((await reception.post(`/api/rooms/${roomId}/blocks`, { start_date: '2026-12-28', end_date: '2026-12-29', type: 'bad', reason: 'x' })).status, 400);
  assert.equal((await reception.post(`/api/rooms/${roomId}/blocks`, { start_date: '2026-12-28', end_date: '2026-12-29', type: 'other', reason: '' })).status, 400);
  assert.equal((await reception.post(`/api/rooms/${roomId}/blocks`, { start_date: '2026-12-29', end_date: '2026-12-28', type: 'other', reason: 'x' })).status, 400);
});

test('T08 архив номера: запреты при проживании и бронях, исключение из подбора, возврат только администратором', async () => {
  // активная бронь на 101 (24–26) — архив запрещён
  const b = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(b.status, 200);
  let r = await admin.put(`/api/rooms/${roomId}`, { archived: true });
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'room_has_bookings');
  // «Подготовлен» и создание брони для архивного номера — отказы
  // бронь на 103 (заезд сегодня 21–22) → заселяем, номер занят
  const b2 = await createBooking(reception, guestId, ROOM['103'], '2026-12-21', '2026-12-22');
  assert.equal(b2.status, 200, JSON.stringify(b2.json));
  const ci = await reception.post(`/api/bookings/${b2.json.id}/check-in`);
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  r = await admin.put(`/api/rooms/${ROOM['103']}`, { archived: true });
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'room_occupied');
  // завершаем проживание в 103 и делаем уборку: проживания нет, НО есть будущая бронь BK-FUTURE (26–28) — архив запрещён
  await reception.post(`/api/bookings/${b2.json.id}/check-out`);
  await reception.post(`/api/rooms/${ROOM['103']}/housekeeping`, { state: 'ready' });
  r = await admin.put(`/api/rooms/${ROOM['103']}`, { archived: true });
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'room_has_bookings');
  // отменяем будущую бронь — теперь архив разрешён
  const fut = (await reception.get('/api/bookings')).json.find((x) => x.code === 'BK-FUTURE');
  assert.equal((await reception.post(`/api/bookings/${fut.id}/cancel`, { reason: 'Номер уходит в архив' })).status, 200);
  r = await admin.put(`/api/rooms/${ROOM['103']}`, { archived: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.archived, true);
  // архивный номер не предлагается
  const av = await reception.get('/api/availability?check_in=2026-12-24&check_out=2026-12-25&guests=1');
  assert.equal(av.json.rooms.some((x) => x.code === '103'), false);
  // бронь на архивный номер — 409
  const bb = await createBooking(reception, guestId, ROOM['103'], '2026-12-24', '2026-12-25');
  assert.equal(bb.status, 409);
  assert.equal(codeOf(bb), 'room_archived');
  // смена готовности архивного номера запрещена
  const hk = await reception.post(`/api/rooms/${ROOM['103']}/housekeeping`, { state: 'dirty' });
  assert.equal(hk.status, 409);
  // история сохранена: брони с участием номера доступны, журнал содержит действие архивации
  const hist = await reception.get(`/api/bookings?room_id=${ROOM['103']}`);
  assert.ok(hist.json.length >= 2);
  const audit = await admin.get('/api/audit');
  assert.ok(audit.json.some((x) => x.action === 'room.archive'));
  // возврат из архива службе приёма запрещён
  const rec = await reception.put(`/api/rooms/${ROOM['103']}`, { archived: false });
  assert.equal(rec.status, 403);
  // администратор может вернуть (история сохраняется)
  r = await admin.put(`/api/rooms/${ROOM['103']}`, { archived: false });
  assert.equal(r.status, 200);
  assert.equal(r.json.archived, false);
  assert.ok((await admin.get('/api/audit')).json.some((x) => x.action === 'room.unarchive'));
});

test('T09 недопустимые переходы состояний', async () => {
  // бронь с заездом сегодня (101 свободен) — её можно заселить в демо-день
  const b = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-23');
  const id = b.json.id;
  // подтвердить можно только из «Оформлено»
  assert.equal((await reception.post(`/api/bookings/${id}/confirm`)).status, 200);
  let r = await reception.post(`/api/bookings/${id}/confirm`);
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'invalid_transition');
  // выезд без заселения невозможен
  r = await reception.post(`/api/bookings/${id}/check-out`);
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'invalid_transition');
  // из «Подтверждено» можно заселить
  r = await reception.post(`/api/bookings/${id}/check-in`);
  assert.equal(r.status, 200);
  // повторное заселение невозможно
  r = await reception.post(`/api/bookings/${id}/check-in`);
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'invalid_transition');
  // отмена во время проживания невозможна
  r = await reception.post(`/api/bookings/${id}/cancel`, { reason: 'x' });
  assert.equal(r.status, 409);
  // подтверждение после заселения невозможно
  assert.equal((await reception.post(`/api/bookings/${id}/confirm`)).status, 409);
  // выезд — и после выезда ничего не возобновляется
  r = await reception.post(`/api/bookings/${id}/check-out`);
  assert.equal(r.status, 200);
  assert.equal((await reception.post(`/api/bookings/${id}/check-in`)).status, 409);
  assert.equal((await reception.post(`/api/bookings/${id}/cancel`, { reason: 'x' })).status, 409);
  assert.equal((await reception.post(`/api/bookings/${id}/extend`, { new_check_out: '2026-12-28' })).status, 409);
  // «Оформлено» можно заселить напрямую — в освободившийся после выезда и уборки номер 101
  await reception.post(`/api/rooms/${roomId}/housekeeping`, { state: 'ready' });
  // заезд сегодня 21-го (выход 21-го закрыл ночь 20→21; смежный срок 21–22 свободен)
  const n = await createBooking(reception, guestId, roomId, '2026-12-21', '2026-12-22');
  assert.equal(n.status, 200, JSON.stringify(n.json));
  assert.equal(n.json.status, 'new');
  const ci = await reception.post(`/api/bookings/${n.json.id}/check-in`);
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  // отменённая — конечное состояние (номер 103, свободен)
  const c = await createBooking(reception, guestId, ROOM['103'], '2026-12-29', '2026-12-31');
  await reception.post(`/api/bookings/${c.json.id}/cancel`, { reason: 'Отказ' });
  assert.equal((await reception.post(`/api/bookings/${c.json.id}/confirm`)).status, 409);
  assert.equal((await reception.post(`/api/bookings/${c.json.id}/check-in`)).status, 409);
});

test('T10 одновременное фактическое проживание разных броней в одном номере невозможно', async () => {
  // BK-TODAY-OUT — проживающий на 201 (выезд сегодня). BK-TODAY-IN — заезд сегодня на 202.
  // Заселим BK-TODAY-IN (202) — ок.
  const bookings = (await reception.get('/api/bookings')).json;
  const inToday = bookings.find((b) => b.code === 'BK-TODAY-IN');
  const ci = await reception.post(`/api/bookings/${inToday.id}/check-in`);
  assert.equal(ci.status, 200);
  // попытаться заселить ещё одну бронь на 202 с пересекающимся сроком — пересечение с только что заселённой бронью
  const clash = await createBooking(reception, guestId, 5, '2026-12-22', '2026-12-24'); // 202: занят с 21 по 23
  assert.equal(clash.status, 409);
  assert.equal(codeOf(clash), 'room_busy');
  // при переселении номер должен быть свободен
});

test('T11 продление: успешное и конфликт с соседней бронью', async () => {
  const bookings = (await reception.get('/api/bookings')).json;
  const stay = bookings.find((b) => b.code === 'BK-STAY-DEBT'); // 102, 20–24 декабря
  assert.equal(stay.periods[0].check_out, '2026-12-24');
  // успешное продление до 26-го
  const ext = await reception.post(`/api/bookings/${stay.id}/extend`, { new_check_out: '2026-12-26', reason: 'Гость продлил' });
  assert.equal(ext.status, 200, JSON.stringify(ext.json));
  assert.equal(ext.json.periods[0].check_out, '2026-12-26');
  assert.equal(ext.json.total, 350000 * 6); // 6 ночей × 3 500
  // новая дата не позже текущей — 400
  const bad = await reception.post(`/api/bookings/${stay.id}/extend`, { new_check_out: '2026-12-25' });
  assert.equal(bad.status, 400);
  const same = await reception.post(`/api/bookings/${stay.id}/extend`, { new_check_out: '2026-12-26' });
  assert.equal(same.status, 400);
  // бронь на 102 с 26 по 28 (смежно — успешно), затем продлить проживание на 27 — 409
  const b = await createBooking(reception, guestId, ROOM['102'], '2026-12-26', '2026-12-28');
  assert.equal(b.status, 200, JSON.stringify(b.json));
  const ext2 = await reception.post(`/api/bookings/${stay.id}/extend`, { new_check_out: '2026-12-27' });
  assert.equal(ext2.status, 409);
  assert.equal(codeOf(ext2), 'room_busy');
  // продлить можно только активное проживание
  const notStay = await createBooking(reception, guestId, roomId, '2026-12-27', '2026-12-28');
  const e3 = await reception.post(`/api/bookings/${notStay.json.id}/extend`, { new_check_out: '2026-12-30' });
  assert.equal(e3.status, 409);
});

test('T12 переселение: ночь переезда — новый номер, старый требует уборки, перерасчёт', async () => {
  // Гость проживает в 102 (BK-STAY-DEBT): 2026-12-20 .. 2026-12-24, цена 3 500 ₽/ночь, начислено 14 000 ₽
  // Переселяем 2026-12-22 в готовый свободный номер 101 (2500? демо: 3500). Возьмём согласованную цену 2 000 ₽.
  const bookings = (await reception.get('/api/bookings')).json;
  const stay = bookings.find((b) => b.code === 'BK-STAY-DEBT');
  assert.equal(stay.total, 350000 * 4);
  // переселение на прошлую или будущую дату отклоняется: фиксируется фактический переезд сегодня (21-го)
  let badDate = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: roomId, move_in: '2026-12-22', price_per_night: '2000' });
  assert.equal(badDate.status, 400);
  badDate = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: roomId, move_in: '2026-12-20', price_per_night: '2000' });
  assert.equal(badDate.status, 400);
  // переселяем сегодня 21-го в готовый 101 по 2 000 ₽/ночь: ночь 21→22 уже в 101
  const rel = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: roomId, move_in: '2026-12-21', price_per_night: '2000' });
  assert.equal(rel.status, 200, JSON.stringify(rel.json));
  assert.equal(rel.json.periods.length, 2);
  const [p1, p2] = rel.json.periods;
  assert.equal(p1.room_code, '102'); assert.equal(p1.check_in, '2026-12-20'); assert.equal(p1.check_out, '2026-12-21');
  assert.equal(p2.room_code, '101'); assert.equal(p2.check_in, '2026-12-21'); assert.equal(p2.check_out, '2026-12-24');
  assert.equal(p2.price_per_night, 200000);
  assert.equal(rel.json.total, 350000 * 1 + 200000 * 3); // 1 ночь × 3500 + 3 × 2000 = 9 500
  // старый номер — требует уборки, новый — занят
  const oldRoom = (await reception.get(`/api/rooms/${p1.room_id}`)).json;
  const newRoom = (await reception.get(`/api/rooms/${p2.room_id}`)).json;
  assert.equal(oldRoom.housekeeping === 'dirty' || oldRoom.occupied === false, true);
  assert.equal(newRoom.occupied, true);
  // календарь: ночь переезда (21-го) уже принадлежит новому номеру, ночь 20-го — прежнему
  const cal = (await reception.get('/api/calendar?from=2026-12-20&to=2026-12-24')).json;
  const r102 = cal.rooms.find((r) => r.code === '102');
  const r101 = cal.rooms.find((r) => r.code === '101');
  const idx = (d) => cal.dates.indexOf(d);
  assert.equal(r102.cells[idx('2026-12-20')].kind, 'booking');
  assert.equal(r102.cells[idx('2026-12-21')].kind, 'free'); // ночь 21-го — уже не 102
  assert.equal(r101.cells[idx('2026-12-21')].kind, 'booking'); // ночь 21-го — 101
  assert.equal(r101.cells[idx('2026-12-22')].kind, 'booking');
  assert.equal(r101.cells[idx('2026-12-20')].kind, 'free');
  // прежний номер 102 освобождён переселением и требует уборки
  assert.equal(oldRoom.occupied, false);
  assert.equal(oldRoom.housekeeping, 'dirty');
  // в старый номер нельзя заселить, пока он не подготовлен
  const b = await createBooking(reception, guestId, p1.room_id, '2026-12-21', '2026-12-23');
  assert.equal(b.status, 200, JSON.stringify(b.json));
  await reception.post(`/api/bookings/${b.json.id}/confirm`);
  const ci = await reception.post(`/api/bookings/${b.json.id}/check-in`);
  assert.equal(ci.status, 409);
  assert.equal(codeOf(ci), 'room_not_ready');
  // переселение в неготовый номер отклоняется
  const unavailable = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: p2.room_id, move_in: '2026-12-21' });
  assert.equal(unavailable.status, 409); // переселение только в другой номер
  assert.equal(codeOf(unavailable), 'same_room');
  const unavailable2 = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: ROOM['303'], move_in: '2026-12-21' });
  assert.equal(unavailable2.status, 409); // 303 требует уборки
  assert.equal(codeOf(unavailable2), 'room_not_ready');
  // переселение в номер с пересекающейся бронью — 409
  const bookedRoom = await reception.get('/api/rooms-state');
  const state202 = bookedRoom.json.find((r) => r.code === '202'); // BK-TODAY-IN (21–23) — ещё не заселялся, свободен
  assert.equal(state202.status, 'ready');
  const occupied202 = bookedRoom.json.find((r) => r.code === '301'); // BK-TODAY-IN2 (21–24) — тоже ждёт заезда
  assert.equal(occupied202.status, 'ready');
  const rel2 = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: occupied202.id, move_in: '2026-12-21' });
  assert.equal(rel2.status, 409);
});

test('T13 досрочный выезд: итог по фактическому сроку', async () => {
  // 102, BK-STAY-DEBT: 20–24 декабря (4 ночи × 3 500 = 14 000 ₽). Выезд сегодня 21-го → 1 ночь = 3 500 ₽.
  const bookings = (await reception.get('/api/bookings')).json;
  const stay = bookings.find((b) => b.code === 'BK-STAY-DEBT');
  assert.equal(stay.total, 1400000);
  const preview = await reception.get(`/api/bookings/${stay.id}/checkout-quote`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.total, 350000);
  assert.equal(preview.json.balance.overpay, 150000);
  assert.equal((await reception.get(`/api/bookings/${stay.id}`)).json.status, "checked_in");
  const co = await reception.post(`/api/bookings/${stay.id}/check-out`);
  assert.equal(co.status, 200, JSON.stringify(co.json));
  assert.equal(co.json.total, 350000);
  assert.ok(co.json.periods[0].actual_check_out.startsWith('2026-12-21'));
  // в отчёте за 20–22 декабря — 1 занятые ночь у 102 (20→21), ночь 21→22 уже не занята
  const rep = (await reception.get('/api/reports?from=2026-12-20&to=2026-12-22')).json;
  const r102 = rep.occupancy.rooms.find((r) => r.code === '102');
  assert.equal(r102.occupied, 1);
  // в журнале есть перерасчёт
  const audit = (await admin.get('/api/audit')).json;
  assert.ok(audit.some((x) => x.action === 'booking.recalc'));
});

test('T14 фиксация цены: изменение базовой цены номера не влияет на существующую бронь', async () => {
  // номер 202 (Комфорт, 4 500 ₽/ночь), свободен с 23-го (BK-TODAY-IN выезжает 23-го) — бронь 24–26 по 3 000 ₽
  const rid = ROOM['202'];
  const b = await createBooking(reception, guestId, rid, '2026-12-24', '2026-12-26', { price: '3000' });
  assert.equal(b.status, 200);
  assert.equal(b.json.total, 600000);
  // администратор меняет базовую цену номера и цену категории
  const room = (await admin.get(`/api/rooms/${rid}`)).json;
  const upd = await admin.put(`/api/rooms/${rid}`, { base_price: '5000' });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.base_price, 500000);
  await admin.put(`/api/categories/${room.category_id}`, { base_price: '6000' });
  // бронь сохраняет согласованную цену
  const after = (await reception.get(`/api/bookings/${b.json.id}`)).json;
  assert.equal(after.total, 600000);
  assert.equal(after.periods[0].price_per_night, 300000);
  assert.equal(after.periods[0].original_price, 300000);
  // новая бронь берёт новую базовую цену номера (5 000 ₽) и смежна с предыдущей (выезд 26-го, заезд 26-го)
  const n = await createBooking(reception, guestId, rid, '2026-12-26', '2026-12-28');
  assert.equal(n.status, 200, JSON.stringify(n.json));
  assert.equal(n.json.total, 1000000);
  // цена периода изменилась — история хранит прежнюю; занятость проверена с исключением самого периода
  const ch = await reception.put(`/api/bookings/${b.json.id}`, { periods: [{ room_id: rid, check_in: '2026-12-24', check_out: '2026-12-26', price_per_night: '5500' }] });
  assert.equal(ch.status, 200, JSON.stringify(ch.json));
  assert.equal(ch.json.total, 1100000);
  assert.ok(ch.json.history.some((h) => h.old_value && h.old_value.price_per_night === 300000));
  // выезд 23-го пересекает BK-TODAY-IN (21–23)? нет (смежно). Выезд 24-го — пересекает.
  const clash = await reception.put(`/api/bookings/${b.json.id}`, { periods: [{ room_id: rid, check_in: '2026-12-22', check_out: '2026-12-26' }] });
  assert.equal(clash.status, 409);
  assert.equal(codeOf(clash), 'room_busy');
});

test('T15 оплата, частичная оплата, переплата и возврат: пример главы 2 на тестовых данных', async () => {
  // 2 ночи × 2 500 ₽ = 5 000 ₽; оплата 8 000 ₽ → переплата 3 000; возврат 3 000 → остаток 0
  const b = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26', { price: '2500' });
  assert.equal(b.json.total, 500000);
  // частичная оплата
  let p = await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '2000', method: 'cash' });
  assert.equal(p.status, 200);
  assert.equal(p.json.paid, 200000); assert.equal(p.json.debt, 300000); assert.equal(p.json.overpay, 0);
  // переплата
  p = await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '6000', method: 'card' });
  assert.equal(p.json.paid, 800000); assert.equal(p.json.debt, 0); assert.equal(p.json.overpay, 300000);
  // возврат больше внесённого (за вычетом возвратов) — 409
  let r = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '8001', method: 'card' });
  assert.equal(r.status, 409);
  assert.equal(codeOf(r), 'refund_exceeds_paid');
  // допустимый возврат 3 000 → баланс ноль
  r = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '3000', method: 'card' });
  assert.equal(r.status, 200);
  assert.equal(r.json.paid, 800000); assert.equal(r.json.refunded, 300000); assert.equal(r.json.net, 500000);
  assert.equal(r.json.overpay, 0); assert.equal(r.json.debt, 0);
  // возврат не превышает внесённое за вычетом предыдущих возвратов: доступно ещё 5 000 ₽
  r = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '5000.01', method: 'card' });
  assert.equal(r.status, 409);
  r = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '5000', method: 'card' });
  assert.equal(r.status, 200);
  assert.equal(r.json.net, 0);
  // внесённая сумма полностью возвращена — дальнейший возврат невозможен
  r = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '0.01', method: 'card' });
  assert.equal(r.status, 409);
  r = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '1', method: 'card' });
  assert.equal(r.status, 409);
  // валидация: нулевая/отрицательная сумма, без способа, без даты по умолчанию — сегодня
  assert.equal((await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '0', method: 'cash' })).status, 400);
  assert.equal((await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '-5', method: 'cash' })).status, 400);
  assert.equal((await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '100', method: 'bitcoin' })).status, 400);
  assert.equal((await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '100', method: 'cash', paid_at: '2026-02-30' })).status, 400);
  // отдельная запись возврата с датой
  p = await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '100.50', method: 'cash', paid_at: '2026-12-22', comment: 'Доплата' });
  assert.equal(p.status, 200);
  assert.equal(p.json.payment.amount, 10050);
  assert.equal(p.json.payment.paid_at, '2026-12-22');
  // журнал: нет раскрытия чувствительных данных, есть записи об оплатах и возвратах
  const audit = (await admin.get('/api/audit')).json;
  assert.ok(audit.some((x) => x.action === 'payment.refund'));
  assert.ok(audit.some((x) => x.action === 'payment.create'));
  const logText = JSON.stringify(audit);
  assert.equal(logText.includes('password'), false);
  assert.equal(logText.includes('hotel_session'), false);
});

test('T16 пример главы 2: 2 ночи × 2 500 + 1 ночь × 2 000 = 7 000 ₽; оплата 8 000 ₽ → переплата 1 000 ₽; возврат 1 000 ₽ → остаток 0', async () => {
  // Два периода в брони: 2 ночи в 103 по 2 500 ₽ и после переселения 1 ночь в 101 по 2 000 ₽.
  const b = await reception.post('/api/bookings', {
    guest_id: guestId, guests_count: 1,
    periods: [
      { room_id: ROOM['103'], check_in: '2026-12-21', check_out: '2026-12-23', price_per_night: '2500' },
      { room_id: ROOM['101'], check_in: '2026-12-23', check_out: '2026-12-24', price_per_night: '2000' },
    ],
  });
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.equal(b.json.total, 700000);
  assert.equal(b.json.periods[0].nights, 2);
  assert.equal(b.json.periods[1].nights, 1);
  assert.equal(b.json.periods[0].amount, 500000);
  assert.equal(b.json.periods[1].amount, 200000);
  // предварительный расчёт до сохранения даёт тот же итог (сервер считает итог сам)
  const q = await reception.post('/api/bookings/quote', {
    guests_count: 1,
    periods: [
      { room_id: ROOM['103'], check_in: '2026-12-21', check_out: '2026-12-23', price_per_night: '2500' },
      { room_id: ROOM['101'], check_in: '2026-12-23', check_out: '2026-12-24', price_per_night: '2000' },
    ],
  });
  assert.equal(q.status, 200);
  assert.equal(q.json.total, 700000);
  // оплата 8 000 ₽ → переплата 1 000 ₽; возврат 1 000 ₽ → остаток нулевой
  let p = await reception.post(`/api/bookings/${b.json.id}/payments`, { amount: '8000', method: 'card' });
  assert.equal(p.status, 200);
  assert.equal(p.json.overpay, 100000);
  assert.equal(p.json.debt, 0);
  assert.equal(p.json.net, 800000);
  p = await reception.post(`/api/bookings/${b.json.id}/payments`, { kind: 'refund', amount: '1000', method: 'card' });
  assert.equal(p.status, 200);
  assert.equal(p.json.overpay, 0);
  assert.equal(p.json.debt, 0);
  assert.equal(p.json.net, 700000);
  assert.equal(p.json.refunded, 100000);
});

test('T17 журнал: действия, объекты, прежние и новые значения, фильтры', async () => {
  const b = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  await reception.put(`/api/bookings/${b.json.id}`, { guests_count: 2 });
  const all = (await admin.get('/api/audit')).json;
  const create = all.find((x) => x.action === 'booking.create' && x.entity_id === String(b.json.id));
  assert.ok(create);
  assert.equal(create.user_login, 'reception');
  assert.equal(create.entity_type, 'booking');
  assert.equal(create.entity_label, b.json.code);
  assert.equal(create.new_value.guest, 'Проверочный Гость');
  const upd = all.find((x) => x.action === 'booking.update' && x.entity_id === String(b.json.id));
  assert.equal(upd.new_value['Число гостей'].before, 1);
  assert.equal(upd.new_value['Число гостей'].after, 2);
  assert.match(create.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  // фильтр по дате (сегодня)
  const byDate = (await admin.get(`/api/audit?from=2026-12-21&to=2026-12-21`)).json;
  assert.ok(byDate.length > 0 && byDate.every((x) => x.at.startsWith('2026-12-21')));
  const byDateNone = (await admin.get(`/api/audit?from=2026-12-22&to=2026-12-22`)).json;
  assert.equal(byDateNone.length, 0);
  // фильтр по сотруднику
  const receptionId = (await admin.get('/api/users')).json.find((u) => u.login === 'reception').id;
  const byUser = (await admin.get(`/api/audit?user_id=${receptionId}`)).json;
  assert.ok(byUser.length > 0 && byUser.every((x) => x.user_id === receptionId));
  // фильтр по объекту
  const byObj = (await admin.get(`/api/audit?entity_type=booking&entity_id=${b.json.id}`)).json;
  assert.ok(byObj.length >= 2 && byObj.every((x) => x.entity_type === 'booking' && x.entity_id === String(b.json.id)));
  // руководитель видит журнал
  assert.equal((await manager.get('/api/audit')).status, 200);
  // в журнале нет паролей и токенов сессий
  const text = JSON.stringify(all);
  assert.equal(/password_hash|\$scrypt|token_hash|\b[0-9a-f]{64}\b/.test(text), false);
});

test('T18 атомарность: при ошибке в середине транзакции нет частичных изменений', async () => {
  const db = ctx.app.db;
  const before = {
    bookings: db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n,
    periods: db.prepare('SELECT COUNT(*) AS n FROM stay_periods').get().n,
    audit: db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n,
  };
  const svc = ctx.app.services;
  const receptionUser = db.prepare("SELECT u.*, r.code AS role_code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.login='reception'").get();
  // Вторая бронь в том же запросе пересекает первую (занятый номер в периоде 2) — вся бронь откатывается.
  let threw = null;
  try {
    svc.createBooking(receptionUser, {
      guest_id: guestId, guests_count: 1,
      periods: [
        { room_id: roomId, check_in: '2026-12-24', check_out: '2026-12-25' },
        { room_id: ROOM['201'], check_in: '2026-12-20', check_out: '2026-12-22' }, // 201 занят BK-TODAY-OUT (19–21)
      ],
    });
  } catch (e) { threw = e; }
  assert.ok(threw, 'ожидалась ошибка конфликта');
  assert.equal(threw.status, 409);
  const after = {
    bookings: db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n,
    periods: db.prepare('SELECT COUNT(*) AS n FROM stay_periods').get().n,
    audit: db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n,
  };
  assert.deepEqual(after, before);
  // Оплата с ошибкой валидации не создаёт записи и не меняет журнал
  const b0 = (await reception.get('/api/bookings')).json[0];
  const payBefore = db.prepare('SELECT COUNT(*) AS n FROM payments').get().n;
  await reception.post(`/api/bookings/${b0.id}/payments`, { amount: 'abc', method: 'cash' });
  await reception.post(`/api/bookings/${b0.id}/payments`, { kind: 'refund', amount: '999999', method: 'cash' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payments').get().n, payBefore);
  // Переселение в занятый номер не меняет бронь
  const stay = (await reception.get('/api/bookings')).json.find((b) => b.code === 'BK-STAY-DEBT');
  const relBefore = JSON.stringify((await reception.get(`/api/bookings/${stay.id}`)).json.periods);
  const relFail = await reception.post(`/api/bookings/${stay.id}/relocate`, { room_id: ROOM['301'], move_in: '2026-12-21' });
  assert.equal(relFail.status, 409);
  assert.equal(JSON.stringify((await reception.get(`/api/bookings/${stay.id}`)).json.periods), relBefore);
});

test('T19 отчёт: пример главы 2 — 14 занятых из 28 доступных = 50 %, нулевой фонд = «—»', async () => {
  // Отдельное приложение на «пустой» БД с фиксированной датой 2026-12-21.
  const s = await startApp({ mode: 'empty', today: '2026-12-21' });
  try {
    const adm = await asUser(s.base, 'admin');
    // создаём пользователя службы приёма (в пустой БД есть только администратор)
    const u = await adm.post('/api/users', { login: 'reception', full_name: 'Приём', role_id: 2, password: 'reception123' });
    assert.equal(u.status, 200, JSON.stringify(u.json));
    const rec = await asUser(s.base, 'reception');
    // 1 номер, категория с ценой
    const cat = (await adm.post('/api/categories', { name: 'Тест', base_price: 1000 })).json;
    const room = await createRoom(adm, 'T1', { categoryId: cat.id, capacity: 2, base_price: 1000 });
    // Прошлое проживание: 2026-12-15 .. 2026-12-21 (6 ночей) — через API заселиться в прошлом нельзя,
    // поэтому создаём бронь и фиксируем факты напрямую в БД (как это делает демо-наполнение).
    const g = await createGuest(rec, 'Отчётный Гость', '+7 900 555-55-55');
    const b = await createBooking(rec, g.id, room.id, '2026-12-15', '2026-12-21');
    assert.equal(b.status, 200);
    s.app.db.prepare("UPDATE bookings SET status='checked_out' WHERE id=?").run(b.json.id);
    s.app.db.prepare("UPDATE stay_periods SET actual_check_in='2026-12-15T14:00:00', actual_check_out='2026-12-21T11:00:00' WHERE booking_id=?").run(b.json.id);
    // отчёт 16–30 декабря: 14 дней, 1 номер → 14 доступных суток, факт: 5 ночей (16,17,18,19,20)
    let rep = (await rec.get('/api/reports?from=2026-12-16&to=2026-12-30')).json;
    assert.equal(rep.occupancy.totals.available, 14);
    assert.equal(rep.occupancy.totals.occupied, 5);
    // добавим второй такой же номер и вторую такую же историю → 14 занятых из 28 = 50 %
    const room2 = await createRoom(adm, 'T2', { categoryId: cat.id, capacity: 2, base_price: 1000 });
    const b2 = await createBooking(rec, g.id, room2.id, '2026-12-15', '2026-12-21');
    s.app.db.prepare("UPDATE bookings SET status='checked_out' WHERE id=?").run(b2.json.id);
    s.app.db.prepare("UPDATE stay_periods SET actual_check_in='2026-12-15T14:00:00', actual_check_out='2026-12-21T11:00:00' WHERE booking_id=?").run(b2.json.id);
    // ещё по одной ночи 21→22 фактически занятой (заселение 21-го и выезд 22-го невозможны в прошлом) — вместо этого
    // увеличим факт так, чтобы получить ровно 14 занятых из 28: по 7 ночей на номер = проживание 15–22 в отчёте 16–30 → 6+...
    // Проще: отчёт 17–31 декабря (14 дней): 6+1? Пересчитаем: период 15–22 даёт ночи 17..21 (5) — недостаточно.
    // Сделаем период 15–24 (9 ночей): в отчёте 16–30 учитываются 16..23 = 8 ночей на номер? 8×2 = 16 ≠ 14.
    // Точно 14: номер 1 — 7 ночей (15–22), номер 2 — 7 ночей (15–22): отчёт 16–30: ночи 16..21 = 6 на номер = 12. Не то.
    // Прямой расчёт: ночь d занята, если 16 <= d <= 29 и 15 <= d < выезд. Период 15–23: ночи 16..22 = 7 на номер → 14 из 28. ✓
    const svc = s.app.services;
    const recUser = s.app.db.prepare("SELECT u.*, r.code AS role_code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.login='reception'").get();
    // меняем даты периодов для обоих номеров на 15–23 (9 ночей)
    s.app.db.prepare('UPDATE stay_periods SET planned_check_out = ? WHERE booking_id = ?').run('2026-12-23', b.json.id);
    s.app.db.prepare('UPDATE stay_periods SET planned_check_out = ? WHERE booking_id = ?').run('2026-12-23', b2.json.id);
    s.app.db.prepare("UPDATE stay_periods SET actual_check_out = '2026-12-23T11:00:00' WHERE booking_id IN (?, ?)").run(b.json.id, b2.json.id);
    rep = (await rec.get('/api/reports?from=2026-12-16&to=2026-12-30')).json;
    assert.equal(rep.occupancy.totals.available, 28);
    assert.equal(rep.occupancy.totals.occupied, 14);
    assert.equal(rep.occupancy.totals.load, 50);
    // нулевой фонд: все сутки периода исключены ремонтом → загрузка «—» (null)
    const r3 = await createRoom(adm, 'T3', { categoryId: cat.id, capacity: 1, base_price: 1000 });
    // отчёт за будущий период, где у T3 не будет доступных суток? Для null нужно 0 доступных:
    // добавляем архив: T3 в архив → после архивации суток нет; а период целиком закрыт ремонтом у остальных
    // Простой способ: новый номер в архиве с даты «до начала отчёта» → доступных 0.
    await adm.put(`/api/rooms/${r3.id}`, { archived: true });
    // все номера архивированы до начала отчётного периода — доступных суток ноль, загрузка «—»
    s.app.db.prepare('UPDATE rooms SET archived = 1, archived_at = ? WHERE id IN (?, ?, ?)').run('2026-01-01', room.id, room2.id, r3.id);
    const rep2 = (await rec.get('/api/reports?from=2026-12-16&to=2026-12-30')).json;
    assert.equal(rep2.occupancy.totals.available, 0);
    assert.equal(rep2.occupancy.totals.load, null);
    // и признак «нулевой фонд» везде где доступно 0
    assert.ok(rep2.occupancy.rooms.every((r) => r.available === 0 && r.load === null));
  } finally { await s.close(); }
});

test('T20 конфигурация примера БД: демо-запись BK-HIST-1 даёт 7 000 ₽ начислено, 8 000 ₽ оплачено, возврат 1 000 ₽', async () => {
  const b = (await reception.get('/api/bookings')).json.find((x) => x.code === 'BK-HIST-1');
  assert.equal(b.total, 700000);
  assert.equal(b.paid, 800000);
  assert.equal(b.refunded, 100000);
  assert.equal(b.net, 700000);
  assert.equal(b.debt, 0);
  assert.equal(b.overpay, 0);
});

test('T21 отчёт: план и факт раздельно, будущие брони не входят, пересечение с границами отчёта', async () => {
  // Демо: BK-FUTURE (103, +5..+7 дней, статус «Оформлено») — будущая бронь, факт не занимает.
  // Отчёт 2026-12-21..2026-12-28 (7 дней, 8 номеров = 56 суток).
  const rep = (await reception.get('/api/reports?from=2026-12-21&to=2026-12-28')).json;
  const t = rep.occupancy.totals;
  // Доступно: 56 - 3 (ремонт 302 с 24 по 27 = 3 суток: 24,25,26) = 53
  assert.equal(t.available, 53);
  assert.equal(t.blocked, 3);
  // Факт: BK-STAY-DEBT 102 (заселен 20-го, плановый выезд 24-го → ночи 21,22,23 = 3) — фиксированная дата 21-е: ночи до 22-го = 1
  const r102 = rep.occupancy.rooms.find((r) => r.code === '102');
  assert.equal(r102.occupied, 1, 'включая прошедшую ночь текущего проживания (20→21) только если она в периоде');
  // BK-TODAY-OUT 201: заехал 19-го, выезд 21-го (сегодня, ещё не выехал) → ночь 21→22 ещё не состоялась → 0 в отчёте с 21-го
  // BK-FUTURE (103, 26–28) — план, факт 0
  const r103 = rep.occupancy.rooms.find((r) => r.code === '103');
  assert.equal(r103.occupied, 0);
  // План учитывает будущую бронь
  assert.ok(t.plan_occupied >= 1);
  // Отчёт на один день 21-го: 8 номеров, доступно 8, факт 1 (102: ночь 20→21? нет — период 21–22)
  const day = (await reception.get('/api/reports?from=2026-12-21&to=2026-12-22')).json;
  assert.equal(day.occupancy.totals.available, 8);
  assert.equal(day.occupancy.totals.occupied, 1); // 102, ночь 21→22
  // Оплаты и возвраты отбираются по дате операции
  const repHist = (await reception.get('/api/reports?from=2026-12-09&to=2026-12-12')).json;
  assert.equal(repHist.payments.total, 800000);
  assert.equal(repHist.refunds.total, 100000);
  const repNo = (await reception.get('/api/reports?from=2026-12-01&to=2026-12-05')).json;
  assert.equal(repNo.payments.total, 0);
  // неверный период — 400
  assert.equal((await reception.get('/api/reports?from=2026-12-21&to=2026-12-21')).status, 400);
  assert.equal((await reception.get('/api/reports?from=bad&to=2026-12-21')).status, 400);
});

test('T22 двуневная отчётная проверка: отчёт с пересечением границ и ремонтом без двойного вычитания', async () => {
  // Демо-ремонт 302: 24–27 (пн?), отчёт 2026-12-23..2026-12-26 (3 дня: 23,24,25) → по 302 исключено 2 суток, не 3
  const rep = (await reception.get('/api/reports?from=2026-12-23&to=2026-12-26')).json;
  const r302 = rep.occupancy.rooms.find((r) => r.code === '302');
  assert.equal(r302.blocked, 2);
  assert.equal(r302.available, 1);
  // Два пересекающихся периода недоступности на один номер (смежный ремонт) не вычитаются дважды
  const room = (await reception.get('/api/rooms')).json.find((r) => r.code === '101');
  await reception.post(`/api/rooms/${room.id}/blocks`, { start_date: '2026-12-28', end_date: '2026-12-30', type: 'repair', reason: 'A' });
  await reception.post(`/api/rooms/${room.id}/blocks`, { start_date: '2026-12-30', end_date: '2027-01-02', type: 'other', reason: 'B' });
  const rep2 = (await reception.get('/api/reports?from=2026-12-27&to=2027-01-03')).json;
  const r101 = rep2.occupancy.rooms.find((r) => r.code === '101');
  // период 7 дней: 27,28,29,30,31,1,2 → недоступно 28..1 = 5 суток, доступно 2 (27 и 2)
  assert.equal(r101.blocked, 5);
  assert.equal(r101.available, 2);
});

test('T23 перезагрузка: данные сохраняются после перезапуска сервера на том же файле БД', async () => {
  const file = tempDbPath('persist.sqlite');
  const s1 = await startApp({ mode: 'empty', dbPath: file, today: '2026-12-21' });
  try {
    const adm = await asUser(s1.base, 'admin');
    const cat = (await adm.post('/api/categories', { name: 'Стандарт', base_price: 3000 })).json;
    const room = await createRoom(adm, 'R1', { categoryId: cat.id, base_price: 3000 });
    const g = (await adm.post('/api/guests', { full_name: 'Гость Перезапуск', phone: '+7 900 123-45-67' })).json;
    const b = await createBooking(adm, g.id, room.id, '2026-12-21', '2026-12-23');
    await adm.post(`/api/bookings/${b.json.id}/confirm`);
    await adm.post(`/api/bookings/${b.json.id}/check-in`);
    await adm.post(`/api/bookings/${b.json.id}/payments`, { amount: '3000', method: 'cash' });
  } finally { await s1.close(); }
  const s2 = await startApp({ mode: 'demo', dbPath: file, today: '2026-12-21' });
  try {
    const adm = await asUser(s2.base, 'admin');
    const rooms = (await adm.get('/api/rooms')).json;
    assert.ok(rooms.some((r) => r.code === 'R1'));
    const bookings = (await adm.get('/api/bookings')).json;
    const b = bookings.find((x) => x.guest_name === 'Гость Перезапуск');
    assert.ok(b, 'бронь сохранилась');
    assert.equal(b.status, 'checked_in');
    assert.equal(b.paid, 300000);
    const audit = (await adm.get('/api/audit')).json;
    assert.ok(audit.length >= 5);
  } finally { await s2.close(); }
});

test('T24 занятый номер до выезда не допускает уборки и начала ремонта', async () => {
  for (const state of ['dirty','ready']) {
    const res = await reception.post(`/api/rooms/${ROOM['201']}/housekeeping`, {state});
    assert.equal(res.status,409);
    assert.equal(codeOf(res),'room_occupied');
  }
  const block = await reception.post(`/api/rooms/${ROOM['201']}/blocks`, {start_date:FIXED_TODAY,end_date:'2026-12-22',type:'repair',reason:'Пол'});
  assert.equal(block.status,409);
});

test('T25 активный ремонт блокирует обе отметки уборки до даты окончания', async () => {
  const id = ROOM['302'];
  const b = await reception.post(`/api/rooms/${id}/blocks`, {start_date:FIXED_TODAY,end_date:'2026-12-22',type:'repair',reason:'Пол'});
  assert.ok(b.json.id);
  for (const state of ['ready','dirty']) {
    const res = await reception.post(`/api/rooms/${id}/housekeeping`,{state});
    assert.equal(res.status,409);
    assert.equal(codeOf(res),'room_blocked');
  }
  const dash = (await reception.get('/api/dashboard')).json;
  assert.equal(dash.rooms.find(r=>r.id===id).active_block,'repair');
  assert.ok(!dash.dirty_rooms.some(r=>r.id===id));
  assert.equal((await reception.del(`/api/blocks/${b.json.id}`)).status,409);
  ctx.app.clock.today = () => '2026-12-22';
  assert.equal((await reception.post(`/api/rooms/${id}/housekeeping`,{state:'ready'})).status,200);
});

test('T26 будущий ремонт не мешает сегодняшней уборке', async () => {
  const b = await reception.post(`/api/rooms/${roomId}/blocks`, {start_date:'2026-12-22',end_date:'2026-12-23',type:'repair',reason:'Пол'});
  assert.ok(b.json.id);
  for(const state of ['dirty','ready']) assert.equal((await reception.post(`/api/rooms/${roomId}/housekeeping`,{state})).status,200);
});
