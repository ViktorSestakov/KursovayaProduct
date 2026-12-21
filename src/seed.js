// Наполнение БД: начальный администратор и демонстрационные данные.
// Демоданные привязаны к дате первого запуска (anchor), которая сохраняется в служебной таблице meta.

import { addDays } from './config.js';
import { createServices } from './services.js';
import { withTransaction } from './db.js';

export const DEMO_USERS = [
  { login: 'admin', full_name: 'Ольга Кузнецова', role: 'admin', password: 'admin123' },
  { login: 'reception', full_name: 'Анна Смирнова', role: 'reception', password: 'reception123' },
  { login: 'manager', full_name: 'Виктор Павлов', role: 'manager', password: 'manager123' },
];

export function ensureMeta(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
}
export function getMeta(db, key) {
  ensureMeta(db);
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}
export function setMeta(db, key, value) {
  ensureMeta(db);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export function roleId(db, code) {
  return db.prepare('SELECT id FROM roles WHERE code = ?').get(code).id;
}

function actorRow(db, login) {
  const row = db.prepare('SELECT u.*, r.code AS role_code FROM users u JOIN roles r ON r.id = u.role_id WHERE u.login = ?').get(login);
  return row ? { id: row.id, login: row.login, role_code: row.role_code } : null;
}

/**
 * Начальный администратор для рабочей БД: создаётся, только если пользователей нет.
 * Пароль берётся из ADMIN_PASSWORD или по умолчанию admin123 (с предупреждением).
 */
export function seedInitial(db, { clock, log = () => {} } = {}) {
  const services = createServices(db, { clock });
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return { created: false };
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  withTransaction(db, () => {
    services.createUser(null, { login: 'admin', full_name: 'Администратор системы', role_id: roleId(db, 'admin'), password });
    services.createCategory(null, { name: 'Стандарт', base_price: 3500 });
    services.createCategory(null, { name: 'Комфорт', base_price: 4500 });
    services.createCategory(null, { name: 'Сьют', base_price: 7000 });
  });
  if (!process.env.ADMIN_PASSWORD) return { created: true, warn: 'Создан администратор admin с паролем по умолчанию admin123 — смените пароль после первого входа.' };
  return { created: true };
}

/**
 * Заполняет БД демонстрационными вымышленными данными. Вызывается на специально созданной
 * демонстрационной БД (npm run demo). Повторный вызов на той же БД ничего не дублирует.
 */
export function seedDemo(db, { clock, log = () => {} }) {
  const services = createServices(db, { clock });
  ensureMeta(db);
  let anchor = getMeta(db, 'demo_anchor');
  if (!anchor) {
    anchor = clock.today();
    setMeta(db, 'demo_anchor', anchor);
  }
  const d = (offset) => addDays(anchor, offset);

  withTransaction(db, () => {
    for (const u of DEMO_USERS) {
      if (db.prepare('SELECT 1 AS x FROM users WHERE login = ?').get(u.login)) continue;
      services.createUser(null, { login: u.login, full_name: u.full_name, role_id: roleId(db, u.role), password: u.password });
    }
  });
  const admin = actorRow(db, 'admin');
  const reception = actorRow(db, 'reception');

  // Категории и номера
  const categories = {};
  for (const [name, price] of [['Стандарт', 3500], ['Комфорт', 4500], ['Сьют', 7000]]) {
    categories[name] = db.prepare('SELECT * FROM categories WHERE name = ?').get(name)
      || services.createCategory(admin, { name, base_price: price });
  }
  const roomSpecs = [
    ['101', 'Стандарт', 2, 'Wi-Fi, телевизор, душ', 3500],
    ['102', 'Стандарт', 2, 'Wi-Fi, телевизор, душ', 3500],
    ['103', 'Стандарт', 1, 'Wi-Fi, телевизор, душ', 3500],
    ['201', 'Комфорт', 3, 'Wi-Fi, телевизор, кондиционер, мини-бар', 4500],
    ['202', 'Комфорт', 3, 'Wi-Fi, телевизор, кондиционер, мини-бар', 4500],
    ['301', 'Сьют', 4, 'Wi-Fi, телевизор, кондиционер, ванна, мини-бар', 7000],
    ['302', 'Сьют', 4, 'Wi-Fi, телевизор, кондиционер, ванна, мини-бар', 7000],
  ];
  const rooms = {};
  for (const [code, cat, capacity, amenities, price] of roomSpecs) {
    rooms[code] = db.prepare('SELECT * FROM rooms WHERE code = ?').get(code)
      || services.createRoom(admin, { code, category_id: categories[cat].id, capacity, amenities, base_price: price });
  }

  // Гости (вымышленные)
  const guests = {};
  for (const [key, name, phone] of [
    ['ivanov', 'Иванов Иван Иванович', '+7 900 100-10-10'],
    ['petrova', 'Петрова Мария Сергеевна', '+7 900 200-20-20'],
    ['sidorov', 'Сидоров Алексей Петрович', '+7 900 300-30-30'],
    ['kuznetsova', 'Кузнецова Елена Викторовна', '+7 900 400-40-40'],
    ['morozov', 'Морозов Дмитрий Андреевич', '+7 900 500-50-50'],
    ['volkova', 'Волкова Ольга Николаевна', '+7 900 600-60-60'],
    ['sokolov', 'Соколов Павел Игоревич', '+7 900 700-70-70'],
  ]) {
    guests[key] = db.prepare('SELECT * FROM guests WHERE full_name = ?').get(name)
      || services.createGuest(reception, { full_name: name, phone });
  }

  const hasBooking = (code) => Boolean(db.prepare('SELECT 1 AS x FROM bookings WHERE code = ?').get(code));

  // 1) Прошедшее завершённое проживание с оплатой и возвратом.
  // Пример главы 2: 2 ночи по 3 500 ₽ = 7 000 ₽; оплата 8 000 ₽ (переплата 1 000 ₽), возврат 1 000 ₽, остаток 0.
  if (!hasBooking('BK-HIST-1')) {
    const b = services.createBooking(reception, {
      code: 'BK-HIST-1', guest_id: guests.ivanov.id, guests_count: 2, title: 'Прежнее проживание',
      periods: [{ room_id: rooms['101'].id, check_in: d(-12), check_out: d(-10), price_per_night: 3500 }],
    });
    // Историческое проживание фиксируется напрямую: в прошлом «сегодня» заселиться через API нельзя.
    db.prepare("UPDATE bookings SET status = 'checked_out', updated_at = ? WHERE id = ?").run(`${d(-10)}T12:00:00`, b.id);
    db.prepare('UPDATE stay_periods SET actual_check_in = ?, actual_check_out = ? WHERE booking_id = ?').run(`${d(-11)}T14:00:00`, `${d(-10)}T11:00:00`, b.id);
    services.writeAudit(reception, 'booking.check_in', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Заселено' }, 'Фактический заезд': d(-11) });
    services.writeAudit(reception, 'booking.check_out', 'booking', b.id, b.code, null, { 'Статус': { before: 'Заселено', after: 'Завершено' }, 'Фактический выезд': d(-10) });
    services.createPayment(reception, b.id, { amount: '8000', method: 'card', paid_at: d(-12), comment: 'Предоплата картой' });
    services.createPayment(reception, b.id, { kind: 'refund', amount: '1000', method: 'card', paid_at: d(-10), comment: 'Возврат переплаты' });
  }

  // 2) Выезжающий сегодня гость (номер 201, заехал 2 дня назад, выезд сегодня, оплачен).
  if (!hasBooking('BK-TODAY-OUT')) {
    const b = services.createBooking(reception, {
      code: 'BK-TODAY-OUT', guest_id: guests.petrova.id, guests_count: 1, title: 'Выезд сегодня',
      periods: [{ room_id: rooms['201'].id, check_in: d(-2), check_out: d(0), price_per_night: 4500 }],
    });
    services.writeAudit(reception, 'booking.confirm', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Подтверждено' } });
    db.prepare("UPDATE bookings SET status = 'checked_in', updated_at = ? WHERE id = ?").run(`${d(-1)}T14:00:00`, b.id);
    db.prepare('UPDATE stay_periods SET actual_check_in = ? WHERE booking_id = ?').run(`${d(-1)}T14:05:00`, b.id);
    services.writeAudit(reception, 'booking.check_in', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Заселено' }, 'Фактический заезд': d(-1) });
    services.createPayment(reception, b.id, { amount: '9000', method: 'card', paid_at: d(-1), comment: 'Оплата при заезде' });
  }

  // 3) Ожидаемый заезд сегодня с частичной предоплатой (номер 202).
  if (!hasBooking('BK-TODAY-IN')) {
    const b = services.createBooking(reception, {
      code: 'BK-TODAY-IN', guest_id: guests.sidorov.id, guests_count: 2, title: 'Заезд сегодня',
      periods: [{ room_id: rooms['202'].id, check_in: d(0), check_out: d(2), price_per_night: 4500 }],
    });
    services.writeAudit(reception, 'booking.confirm', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Подтверждено' } });
    services.createPayment(reception, b.id, { amount: '3000', method: 'cash', paid_at: d(0), comment: 'Частичная предоплата' });
  }

  // 4) Ещё один ожидаемый заезд сегодня (сьют 301).
  if (!hasBooking('BK-TODAY-IN2')) {
    services.createBooking(reception, {
      code: 'BK-TODAY-IN2', guest_id: guests.kuznetsova.id, guests_count: 2, title: 'Заезд сегодня, сьют',
      periods: [{ room_id: rooms['301'].id, check_in: d(0), check_out: d(3), price_per_night: 7000 }],
    });
  }

  // 5) Проживающий с долгом (номер 102, выезд через 3 дня).
  if (!hasBooking('BK-STAY-DEBT')) {
    const b = services.createBooking(reception, {
      code: 'BK-STAY-DEBT', guest_id: guests.morozov.id, guests_count: 2, title: 'Проживание с долгом',
      periods: [{ room_id: rooms['102'].id, check_in: d(-1), check_out: d(3), price_per_night: 3500 }],
    });
    services.writeAudit(reception, 'booking.confirm', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Подтверждено' } });
    db.prepare("UPDATE bookings SET status = 'checked_in', updated_at = ? WHERE id = ?").run(`${d(-1)}T13:00:00`, b.id);
    db.prepare('UPDATE stay_periods SET actual_check_in = ? WHERE booking_id = ?').run(`${d(-1)}T13:10:00`, b.id);
    services.writeAudit(reception, 'booking.check_in', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Заселено' }, 'Фактический заезд': d(-1) });
    services.createPayment(reception, b.id, { amount: '5000', method: 'card', paid_at: d(-1), comment: 'Аванс' });
  }

  // 6) Будущая подтверждённая бронь с полной предоплатой (номер 103).
  if (!hasBooking('BK-FUTURE')) {
    const b = services.createBooking(reception, {
      code: 'BK-FUTURE', guest_id: guests.volkova.id, guests_count: 1, title: 'Будущая поездка',
      periods: [{ room_id: rooms['103'].id, check_in: d(5), check_out: d(7), price_per_night: 3500 }],
    });
    services.writeAudit(reception, 'booking.confirm', 'booking', b.id, b.code, null, { 'Статус': { before: 'Оформлено', after: 'Подтверждено' } });
    services.createPayment(reception, b.id, { amount: '7000', method: 'bank_transfer', paid_at: d(0), comment: 'Оплата по счёту' });
  }

  // 7) Отменённая бронь (номер 302).
  if (!hasBooking('BK-CANCELLED')) {
    const b = services.createBooking(reception, {
      code: 'BK-CANCELLED', guest_id: guests.sokolov.id, guests_count: 2, title: 'Отменённая бронь',
      periods: [{ room_id: rooms['302'].id, check_in: d(2), check_out: d(4), price_per_night: 7000 }],
    });
    services.cancelBooking(reception, b.id, 'Перенос поездки на следующий месяц');
  }

  // 8) Ремонт сьюта 302 (номер недоступен для брони и заселения в этот период).
  if (!db.prepare('SELECT 1 AS x FROM room_blocks WHERE room_id = ? AND reason = ?').get(rooms['302'].id, 'Замена сантехники')) {
    services.createBlock(reception, rooms['302'].id, { start_date: d(3), end_date: d(6), type: 'repair', reason: 'Замена сантехники' });
  }

  // 9) Номер 303 в состоянии «Требует уборки».
  if (!db.prepare('SELECT 1 AS x FROM rooms WHERE code = ?').get('303')) {
    const r = services.createRoom(admin, { code: '303', category_id: categories['Сьют'].id, capacity: 4, amenities: 'Wi-Fi, телевизор, ванна', base_price: 7000 });
    services.setHousekeeping(admin, r.id, 'dirty');
  }

  log(`Демоданные готовы (дата привязки: ${anchor})`);
  return { anchor };
}
