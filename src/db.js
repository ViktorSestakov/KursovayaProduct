// Схема данных SQLite и подключение к БД.
// Соответствие логической модели главы 2: роли, пользователи, категории, номера,
// гости, бронирования, периоды размещения, периоды недоступности (ремонт/иная),
// оплаты, возвраты, журнал операций. Денежные суммы хранятся в целых копейках.

import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

INSERT OR IGNORE INTO roles (id, code, name) VALUES
  (1, 'admin', 'Администратор системы'),
  (2, 'reception', 'Сотрудник службы приёма'),
  (3, 'manager', 'Руководитель');

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role_id INTEGER NOT NULL REFERENCES roles(id),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  base_price INTEGER NOT NULL CHECK (base_price >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND capacity <= 20),
  amenities TEXT NOT NULL DEFAULT '',
  base_price INTEGER NOT NULL CHECK (base_price >= 0),
  housekeeping TEXT NOT NULL DEFAULT 'ready' CHECK (housekeeping IN ('ready', 'dirty')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_rooms_category ON rooms(category_id);

CREATE TABLE IF NOT EXISTS guests (
  id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guests_phone ON guests(phone);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  guest_id INTEGER NOT NULL REFERENCES guests(id),
  guests_count INTEGER NOT NULL CHECK (guests_count >= 1),
  status TEXT NOT NULL CHECK (status IN ('new', 'confirmed', 'checked_in', 'checked_out', 'cancelled')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  cancel_reason TEXT,
  cancelled_by INTEGER REFERENCES users(id),
  cancelled_at TEXT,
  title TEXT NOT NULL DEFAULT '',
  CHECK (status != 'cancelled' OR (cancel_reason IS NOT NULL AND trim(cancel_reason) != ''))
);
CREATE INDEX IF NOT EXISTS idx_bookings_guest ON bookings(guest_id);
CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings(status);

-- Один или несколько периодов размещения в составе брони.
-- original_price сохраняет согласованную при бронировании цену, price — текущую согласованную цену.
CREATE TABLE IF NOT EXISTS stay_periods (
  id INTEGER PRIMARY KEY,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  planned_check_in TEXT NOT NULL,
  planned_check_out TEXT NOT NULL,
  actual_check_in TEXT,
  actual_check_out TEXT,
  price_per_night INTEGER NOT NULL CHECK (price_per_night >= 0),
  original_price INTEGER NOT NULL CHECK (original_price >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (planned_check_out > planned_check_in)
);
CREATE INDEX IF NOT EXISTS idx_periods_booking ON stay_periods(booking_id);
CREATE INDEX IF NOT EXISTS idx_periods_room ON stay_periods(room_id);
CREATE INDEX IF NOT EXISTS idx_periods_dates ON stay_periods(planned_check_in, planned_check_out);

-- История изменений условий до заезда (исходные и новые значения).
CREATE TABLE IF NOT EXISTS booking_history (
  id INTEGER PRIMARY KEY,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  period_id INTEGER REFERENCES stay_periods(id),
  changed_by INTEGER NOT NULL REFERENCES users(id),
  changed_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_booking_history_booking ON booking_history(booking_id);

-- Периоды недоступности номера: ремонт или иная причина. type: repair | other.
CREATE TABLE IF NOT EXISTS room_blocks (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('repair', 'other')),
  reason TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  cancelled_by INTEGER REFERENCES users(id),
  cancelled_at TEXT,
  cancel_reason TEXT,
  CHECK (end_date > start_date)
);
CREATE INDEX IF NOT EXISTS idx_blocks_room ON room_blocks(room_id);
CREATE INDEX IF NOT EXISTS idx_blocks_dates ON room_blocks(start_date, end_date);

-- Оплаты (amount > 0) и возвраты (kind = 'refund', amount > 0 — положительная сумма возврата).
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  booking_id INTEGER NOT NULL REFERENCES bookings(id),
  kind TEXT NOT NULL CHECK (kind IN ('payment', 'refund')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL CHECK (method IN ('cash', 'card', 'bank_transfer')),
  paid_at TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_booking ON payments(booking_id);
CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(paid_at);

-- Журнал операций: кто, что, объект, прежние и новые значения.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  user_login TEXT,
  user_role TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  entity_label TEXT,
  old_value TEXT,
  new_value TEXT,
  details TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
`;

/**
 * Открывает БД, включает внешние ключи и применяет схему.
 * При создании новой БД возвращает true в created.
 */
export function openDatabase(dbPath) {
  let created = false;
  if (dbPath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
    created = !fs.existsSync(dbPath);
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec(SCHEMA_SQL);
  return { db, created };
}

/** Выполняет fn внутри BEGIN IMMEDIATE; при исключении откатывает всё.
 * Вложенные вызовы используют SAVEPOINT, поэтому вложенная операция откатывается отдельно,
 * а вся внешняя транзакция — при необработанном исключении. */
export function withTransaction(db, fn) {
  if (db.isTransaction || db._txDepth > 0) {
    const name = `sp_${savepointCounter++}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      try { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); } catch { /* игнорируем */ }
      throw err;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  db._txDepth = 1;
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // уже откатано
    }
    throw err;
  } finally {
    db._txDepth = 0;
  }
}
let savepointCounter = 0;

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('hex');
}
