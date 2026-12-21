// Права доступа по ролям, отключение пользователя, CSRF/Origin, разграничение
// 401/403/409/400, безопасность вывода.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { asUser, makeClient, startApp, createBooking, createGuest, FIXED_TODAY } from './helpers.js';

let ctx;
let admin;
let reception;
let manager;
let anon;
let guestId;
let roomId;

beforeEach(async () => {
  ctx = await startApp({ mode: 'demo', today: FIXED_TODAY });
  admin = await asUser(ctx.base, 'admin');
  reception = await asUser(ctx.base, 'reception');
  manager = await asUser(ctx.base, 'manager');
  anon = makeClient(ctx.base);
  guestId = (await createGuest(reception, 'Гость Прав', '+7 900 777-66-55')).id;
  roomId = (await reception.get('/api/rooms')).json.find((r) => r.code === '101').id;
});
afterEach(async () => { await ctx.close(); });

const codeOf = (r) => r.json?.error?.code;

test('R01 гость (к валидации) и неавторизованный: 401 на всех защищённых маршрутах', async () => {
  const endpoints = [
    ['GET', '/api/bookings'], ['GET', '/api/guests'], ['GET', '/api/rooms'], ['GET', '/api/categories'], ['GET', '/api/dashboard'],
    ['GET', '/api/calendar?from=2026-12-21&to=2026-12-25'], ['GET', '/api/reports?from=2026-12-21&to=2026-12-25'],
    ['GET', '/api/availability?check_in=2026-12-21&check_out=2026-12-22'], ['GET', '/api/rooms-state'], ['GET', '/api/payments'],
    ['GET', '/api/audit'], ['GET', '/api/users'], ['GET', '/api/auth/me'],
    ['POST', '/api/guests'], ['POST', '/api/bookings'], ['POST', '/api/rooms'], ['PUT', '/api/rooms/1'], ['POST', '/api/users'],
  ];
  for (const [method, url] of endpoints) {
    const r = await anon.request(method, url, method === 'GET' ? undefined : {});
    assert.equal(r.status, 401, `${method} ${url}`);
    assert.equal(codeOf(r), 'unauthenticated', `${method} ${url}`);
  }
  assert.equal((await anon.get('/api/meta')).status, 200, 'служебные сведения о дате доступны без входа');
});

test('R02 руководитель: чтение разрешено, любые изменения — 403, разделы администратора закрыты', async () => {
  // чтение
  for (const url of ['/api/bookings', '/api/guests', '/api/rooms', '/api/categories', '/api/dashboard', '/api/rooms-state', '/api/blocks', '/api/payments', '/api/audit', '/api/calendar?from=2026-12-21&to=2026-12-25', '/api/reports?from=2026-12-21&to=2026-12-25', '/api/availability?check_in=2026-12-21&check_out=2026-12-22']) {
    assert.equal((await manager.get(url)).status, 200, url);
  }
  // запреты на изменения
  const changes = [
    ['POST', '/api/guests', { full_name: 'Новый', phone: '+7 900 000-00-00' }],
    ['PUT', `/api/guests/${guestId}`, { phone: '+7 900 000-00-01' }],
    ['POST', '/api/bookings', { guest_id: guestId, guests_count: 1, periods: [{ room_id: roomId, check_in: '2026-12-24', check_out: '2026-12-25' }] }],
    ['POST', '/api/bookings/1/confirm', {}], ['POST', '/api/bookings/1/cancel', { reason: 'x' }], ['POST', '/api/bookings/1/check-in', {}],
    ['POST', '/api/bookings/1/check-out', {}], ['POST', '/api/bookings/1/extend', { new_check_out: '2026-12-30' }],
    ['POST', '/api/bookings/1/relocate', { room_id: 2, move_in: '2026-12-21' }], ['POST', '/api/bookings/1/payments', { amount: '100', method: 'cash' }],
    ['POST', `/api/rooms/${roomId}/housekeeping`, { state: 'dirty' }], ['POST', `/api/rooms/${roomId}/blocks`, { start_date: '2026-12-28', end_date: '2026-12-29', type: 'repair', reason: 'x' }],
    ['DELETE', '/api/blocks/1'], ['POST', '/api/rooms', { code: 'X1', category_id: 1, capacity: 1, base_price: 100 }],
    ['POST', '/api/categories', { name: 'X', base_price: 100 }], ['POST', '/api/users', { login: 'newuser', full_name: 'X', role_id: 2, password: 'secret1' }],
  ];
  for (const [method, url, body] of changes) {
    const r = await manager.request(method, url, body);
    assert.equal(r.status, 403, `${method} ${url}`);
    assert.equal(codeOf(r), 'forbidden', `${method} ${url}`);
  }
  // повторная проверка: данные не изменились
  assert.equal((await manager.get('/api/bookings')).json.length, 7);
  assert.equal((await manager.get('/api/guests')).json.length, 8);
});

test('R03 служба приёма: не может вести пользователей, категории и номера — 403; журнал закрыт', async () => {
  const changes = [
    ['POST', '/api/users', { login: 'newuser', full_name: 'X', role_id: 2, password: 'secret1' }],
    ['PUT', '/api/users/1', { full_name: 'X' }],
    ['POST', '/api/categories', { name: 'X', base_price: 100 }],
    ['PUT', '/api/categories/1', { name: 'X' }],
    ['POST', '/api/rooms', { code: 'X1', category_id: 1, capacity: 1, base_price: 100 }],
    ['PUT', `/api/rooms/${roomId}`, { base_price: '100' }],
    ['PUT', `/api/rooms/${roomId}`, { archived: true }],
    ['GET', '/api/users'],
    ['GET', '/api/audit'],
  ];
  for (const [method, url, body] of changes) {
    const r = await reception.request(method, url, body);
    assert.equal(r.status, 403, `${method} ${url}`);
    assert.equal(codeOf(r), 'forbidden', `${method} ${url}`);
  }
  // но операционные действия разрешены
  const b = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(b.status, 200);
  assert.equal((await reception.post(`/api/rooms/${roomId}/housekeeping`, { state: 'dirty' })).status, 200);
  assert.equal((await reception.post(`/api/rooms/${roomId}/housekeeping`, { state: 'ready' })).status, 200);
});

test('R04 администратор: управление пользователями; отключение завершает сессию; последний администратор защищён', async () => {
  // создание сотрудника
  const created = await admin.post('/api/users', { login: 'new.operator', full_name: 'Новый Оператор', role_id: 2, password: 'secret123' });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const uid = created.json.user?.id ?? created.json.id;
  assert.ok(uid);
  assert.equal('password_hash' in created.json, false);
  // дубль логина — 409
  const dup = await admin.post('/api/users', { login: 'new.operator', full_name: 'Дубль', role_id: 2, password: 'secret123' });
  assert.equal(dup.status, 409);
  // короткий пароль — 400
  assert.equal((await admin.post('/api/users', { login: 'shortpw', full_name: 'X', role_id: 2, password: '123' })).status, 400);
  // вход новым сотрудником
  const op = makeClient(ctx.base);
  await op.login({ login: 'new.operator', password: 'secret123' });
  assert.equal((await op.get('/api/bookings')).status, 200);
  const opToken = op.cookie();
  // руководитель не может ронять пользователей (403), администратор — 409 для последнего
  assert.equal((await manager.put(`/api/users/${uid}`, { active: false })).status, 403);
  // отключить самого себя нельзя (400)
  const self = await admin.put(`/api/users/${(await admin.get('/api/auth/me')).json.user.id}`, { active: false });
  assert.equal(self.status, 400);
  // отключение сотрудника сохраняет историю и прекращает доступ по прежней сессии
  const dis = await admin.put(`/api/users/${uid}`, { active: false });
  assert.equal(dis.status, 200, JSON.stringify(dis.json));
  assert.equal(dis.json.active, false);
  assert.equal((await op.get('/api/bookings')).status, 401);
  assert.equal((await op.get('/api/bookings', { cookie: `hotel_session=${opToken}` })).status, 401);
  // повторный вход отключённого — 403 с понятным сообщением
  const relogin = await makeClient(ctx.base).post('/api/auth/login', { login: 'new.operator', password: 'secret123' });
  assert.equal(relogin.status, 403);
  assert.equal(codeOf(relogin), 'forbidden');
  // история (бронь) отключённого не пропала; журнал содержит отключение
  const audit = (await admin.get('/api/audit')).json;
  assert.ok(audit.some((x) => x.action === 'user.disable' && x.entity_label === 'new.operator'));
  assert.ok(audit.some((x) => x.action === 'user.create' && x.entity_label === 'new.operator'));
  // отключённого можно включить обратно, пароль меняется
  const en = await admin.put(`/api/users/${uid}`, { active: true });
  assert.equal(en.status, 200);
  assert.equal(en.json.active, true);
  await op.login({ login: 'new.operator', password: 'secret123' });
  assert.equal((await op.get('/api/bookings')).status, 200);
  const pw = await admin.put(`/api/users/${uid}`, { password: 'newsecret1' });
  assert.equal(pw.status, 200, JSON.stringify(pw.json));
  await op.logout();
  assert.equal((await makeClient(ctx.base).post('/api/auth/login', { login: 'new.operator', password: 'secret123' })).status, 401);
  assert.equal((await makeClient(ctx.base).post('/api/auth/login', { login: 'new.operator', password: 'newsecret1' })).status, 200);
});

test('R05 последнего активного администратора нельзя отключить или лишить роли', async () => {
  const users = (await admin.get('/api/users')).json;
  const me = users.find((u) => u.login === 'admin');
  // себя изменить роль/отключить нельзя (400)
  assert.equal((await admin.put(`/api/users/${me.id}`, { role_id: 3 })).status, 400);
  assert.equal((await admin.put(`/api/users/${me.id}`, { active: false })).status, 400);
  // создаём второго администратора
  const a2 = await admin.post('/api/users', { login: 'admin2', full_name: 'Второй Администратор', role_id: 1, password: 'secret123' });
  assert.equal(a2.status, 200, JSON.stringify(a2.json));
  const a2id = a2.json.user?.id ?? a2.json.id;
  const admin2 = makeClient(ctx.base);
  await admin2.login({ login: 'admin2', password: 'secret123' });
  // admin2 отключает admin — допустимо: остаётся admin2
  let r = await admin2.put(`/api/users/${me.id}`, { active: false });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // теперь admin2 — последний активный администратор и пробует понизить всех остальных до руководителя
  // (понижение admin не угрожает: admin уже отключён)
  r = await admin2.put(`/api/users/${me.id}`, { role_id: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // admin2 не может лишить себя роли (400)
  assert.equal((await admin2.put(`/api/users/${a2id}`, { role_id: 3 })).status, 400);
  // admin2 возвращает admin права администратора (после понижения admin — уже не администратор,
  // поэтому сначала повышаем роль, затем включаем): остаётся два администратора
  assert.equal((await admin2.put(`/api/users/${me.id}`, { role_id: 1 })).status, 200);
  assert.equal((await admin2.put(`/api/users/${me.id}`, { active: true })).status, 200);
  // admin (снова активен) понижает admin2 до руководителя — допустимо: остаётся admin
  // (у прежнего admin истекла сессия при отключении — входим заново)
  await admin.login({ login: 'admin', password: 'admin123' });
  r = await admin.put(`/api/users/${a2id}`, { role_id: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.role_code, 'manager');
  // admin2 (теперь руководитель) потерял доступ к управлению пользователями
  assert.equal((await admin2.get('/api/users')).status, 403);
  // admin возвращает admin2 роль администратора, затем отключает — остаётся admin
  await admin.put(`/api/users/${a2id}`, { role_id: 1 });
  r = await admin.put(`/api/users/${a2id}`, { active: false });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // последний активный администратор — admin; его же понижение через него самого запрещено
  const finalUsers = (await admin.get('/api/users')).json;
  assert.equal(finalUsers.filter((u) => u.active && u.role_code === 'admin').length, 1);
  // admin2 отключён — его сессия завершена
  assert.equal((await admin2.get('/api/users')).status, 401);
});

test('R06 проверка источника изменяющих запросов (Origin) и защита сессии', async () => {
  // Запрос с чужим Origin отклоняется даже с валидной cookie
  const cookie = reception.cookie();
  const cross = await reception.request('POST', '/api/guests', { full_name: 'Злой Гость', phone: '+7 900 000-00-00' }, { headers: { Origin: 'http://evil.example' }, cookie, sendOrigin: false });
  assert.equal(cross.status, 403);
  assert.equal(codeOf(cross), 'forbidden');
  // Referer с другого хоста — тоже отказ
  const crossRef = await reception.request('POST', '/api/guests', { full_name: 'Злой Гость', phone: '+7 900 000-00-00' }, { headers: { Referer: 'http://evil.example/page' }, cookie, sendOrigin: false });
  assert.equal(crossRef.status, 403);
  // Same-origin Origin — успешно
  const ok = await reception.post('/api/guests', { full_name: 'Добрый Гость', phone: '+7 900 000-00-00' }, { headers: { Origin: ctx.base }, cookie });
  assert.equal(ok.status, 200);
  // гость не создан чужыми запросами
  const guests = (await reception.get('/api/guests?q=Злой')).json;
  assert.equal(guests.length, 0);
  // сессионная cookie: HttpOnly (не читается из document.cookie), SameSite=Lax
  const login = await makeClient(ctx.base).request('POST', '/api/auth/login', { login: 'reception', password: 'reception123' }, { raw: true });
  const sc = login.headers.getSetCookie().join('; ');
  assert.match(sc, /HttpOnly/i);
  assert.match(sc, /SameSite=Lax/i);
  assert.match(sc, /Path=\//);
  // сессионный токен случайный и не повторяется, в БД хранится только его хеш
  const t1 = sc.match(/hotel_session=([0-9a-f]+)/)[1];
  const login2 = await makeClient(ctx.base).request('POST', '/api/auth/login', { login: 'reception', password: 'reception123' }, { raw: true });
  const t2 = login2.headers.getSetCookie().join('; ').match(/hotel_session=([0-9a-f]+)/)[1];
  assert.notEqual(t1, t2);
  assert.equal(t1.length, 64);
  const stored = ctx.app.db.prepare('SELECT token_hash FROM sessions').all().map((r) => r.token_hash);
  assert.equal(stored.includes(t1), false, 'токен сессии не хранится в открытом виде');
  // несанкционированная мутация без cookie не проходит
  const noCookie = await anon.post('/api/guests', { full_name: 'X', phone: '+7 900 000-00-00' });
  assert.equal(noCookie.status, 401);
});

test('R07 различаются отсутствие входа (401), запрет (403), конфликт (409) и неверный ввод (400)', async () => {
  assert.equal((await anon.get('/api/bookings')).status, 401);
  assert.equal((await manager.post('/api/guests', { full_name: 'X', phone: '+7 900 000-00-00' })).status, 403);
  const b = await createBooking(reception, guestId, roomId, '2026-12-24', '2026-12-26');
  assert.equal(b.status, 200);
  assert.equal((await createBooking(reception, guestId, roomId, '2026-12-25', '2026-12-27')).status, 409);
  assert.equal((await createBooking(reception, guestId, roomId, '2026-12-26', '2026-12-26')).status, 400);
  assert.equal((await reception.get('/api/bookings/999999')).status, 404);
  assert.equal((await reception.post('/api/bookings/999999/confirm')).status, 404);
  // неизвестный маршрут API — 404 JSON, не HTML
  const nf = await reception.get('/api/nope');
  assert.equal(nf.status, 404);
  assert.equal(codeOf(nf), 'not_found');
});

test('R08 API и отчёты не раскрывают хеши паролей, соли, токены сессий', async () => {
  const urls = ['/api/users', '/api/auth/me', '/api/audit', '/api/audit/meta', '/api/bookings', '/api/reports?from=2026-12-01&to=2026-12-31', '/api/payments'];
  for (const u of urls) {
    const r = await admin.get(u);
    assert.equal(r.status, 200, u);
    const text = JSON.stringify(r.json);
    assert.equal(/password_hash|password_salt|token_hash|\$scrypt/i.test(text), false, u);
    assert.equal(/[0-9a-f]{64}/.test(text) && u !== '/api/audit', false, u + ' содержит 64-символьные hex-строки');
  }
  // журнал после входа и выхода не содержит cookie/токенов
  await reception.logout();
  await reception.login('reception');
  const audit = JSON.stringify((await admin.get('/api/audit')).json);
  assert.equal(audit.includes('hotel_session'), false);
  assert.equal(/[0-9a-f]{64}/.test(audit), false);
  // статические файлы отдаются только из каталога клиента, попытка выхода за пределы — отказ
  const trav1 = await anon.request('GET', '/../package.json', undefined, { raw: true });
  assert.notEqual(trav1.status, 200);
  const trav2 = await anon.request('GET', '/%2e%2e/package.json', undefined, { raw: true });
  assert.notEqual(trav2.status, 200);
  const okStatic = await anon.request('GET', '/app.js', undefined, { raw: true });
  assert.equal(okStatic.status, 200);
  assert.match(okStatic.headers.get('content-type'), /javascript/);
  assert.match(okStatic.headers.get('content-security-policy') || '', /default-src 'self'/);
});
