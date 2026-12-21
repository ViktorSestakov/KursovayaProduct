// Служебный слой: пользователи, категории, номера, гости, бронирования, проживание,
// оплаты и возвраты, отчёты, календарь, журнал операций.
// Все изменения выполняются в транзакции BEGIN IMMEDIATE вместе с записью журнала.

import { randomBytes } from 'node:crypto';
import { withTransaction } from './db.js';
import { addDays, nightsBetween } from './config.js';
import {
  AppError, BLOCK_TYPES, METHODS, ROLES, STATUSES, badRequest, calculateBalance, calculateTotal,
  canTransition, clampRange, conflict, forbidden, formatKopecks, intValue, nightsOf, normalizeRange,
  notFound, overlaps, parseDate, parseRublesToKopecks,
} from './domain.js';
import { hashPassword, verifyPassword, sha256 } from './auth.js';

const LOGIN_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{2,31}$/;

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const requireText = (v, field, { max = 200, min = 1 } = {}) => {
  const s = str(v);
  if (s.length < min) throw badRequest(`Поле «${field}» обязательно для заполнения`);
  if (s.length > max) throw badRequest(`Поле «${field}» не должно превышать ${max} символов`);
  return s;
};
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

const parseJson = (text) => {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const CHANGED_FIELDS = {
  rooms: { code: 'Обозначение', category_id: 'Категория', capacity: 'Вместимость', amenities: 'Удобства', base_price: 'Базовая цена', housekeeping: 'Готовность', archived: 'Архив' },
  categories: { name: 'Название', base_price: 'Базовая цена' },
  guests: { full_name: 'ФИО', phone: 'Телефон', note: 'Примечание' },
  users: { full_name: 'ФИО', login: 'Логин', role_id: 'Роль', active: 'Активен' },
};

export function createServices(db, { clock, sessionTtlHours = 12 }) {
  const nowStamp = () => clock.stamp();

  // ---------- Журнал ----------
  function writeAudit(user, action, entityType, entityId, entityLabel, oldValue, newValue, details) {
    db.prepare(
      `INSERT INTO audit_log (at, user_id, user_login, user_role, action, entity_type, entity_id, entity_label, old_value, new_value, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      nowStamp(), user?.id ?? null, user?.login ?? null, user?.role_code ?? null, action, entityType,
      entityId === null || entityId === undefined ? null : String(entityId), entityLabel ?? null,
      oldValue === undefined ? null : JSON.stringify(oldValue), newValue === undefined ? null : JSON.stringify(newValue),
      details === undefined ? null : JSON.stringify(details)
    );
  }

  // ---------- Пользователи и сессии ----------
  function publicUser(row) {
    if (!row) return null;
    return {
      id: row.id, login: row.login, full_name: row.full_name, role_id: row.role_id,
      role_code: row.role_code, role_name: row.role_name, active: Boolean(row.active),
      created_at: row.created_at, updated_at: row.updated_at, disabled_at: row.disabled_at,
    };
  }

  const USER_SELECT = `SELECT u.*, r.code AS role_code, r.name AS role_name FROM users u JOIN roles r ON r.id = u.role_id`;

  function listRoles() {
    return db.prepare('SELECT id, code, name FROM roles ORDER BY id').all();
  }

  function listUsers() {
    return db.prepare(`${USER_SELECT} ORDER BY r.id, u.login`).all().map(publicUser);
  }

  function getUser(id) {
    const row = db.prepare(`${USER_SELECT} WHERE u.id = ?`).get(id);
    if (!row) throw notFound('Пользователь не найден');
    return publicUser(row);
  }

  function assertAdminRemains(actor, target, newRoleCode, newActive) {
    const isActiveAdmin = target.active && target.role_code === 'admin';
    if (!isActiveAdmin) return;
    const loses = !newActive || newRoleCode !== 'admin';
    if (!loses) return;
    const others = db.prepare(`${USER_SELECT} WHERE u.active = 1 AND r.code = 'admin' AND u.id != ?`).get(target.id);
    if (!others) throw conflict('Нельзя отключить или лишить роли последнего активного администратора системы', 'last_admin');
  }

  function createUser(actor, data) {
    return withTransaction(db, () => {
      const login = requireText(data.login, 'Логин', { max: 32 });
      if (!LOGIN_RE.test(login) || login.length < 3) throw badRequest('Логин: 3–32 символа, начинается с латинской буквы, допустимы латинские буквы, цифры, «_», «.», «-»');
      if (login.length > 32) throw badRequest('Логин не должен превышать 32 символа');
      const fullName = requireText(data.full_name, 'ФИО', { max: 120 });
      const roleId = intValue(data.role_id, 'Роль');
      const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
      if (!role) throw badRequest('Указана несуществующая роль');
      const password = String(data.password ?? '');
      if (password.length < 6) throw badRequest('Пароль должен содержать не менее 6 символов');
      if (password.length > 200) throw badRequest('Пароль слишком длинный');
      if (db.prepare('SELECT 1 AS x FROM users WHERE login = ?').get(login)) throw conflict('Пользователь с таким логином уже существует', 'duplicate');
      const { hash, salt } = hashPassword(password);
      const now = nowStamp();
      const r = db.prepare(
        `INSERT INTO users (login, full_name, role_id, password_hash, password_salt, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
      ).run(login, fullName, roleId, hash, salt, now, now);
      const id = Number(r.lastInsertRowid);
      writeAudit(actor, 'user.create', 'user', id, login, null, { login, full_name: fullName, role_code: role.code });
      return getUser(id);
    });
  }

  function updateUser(actor, id, data) {
    return withTransaction(db, () => {
      const target = getUser(id);
      const fullName = data.full_name !== undefined ? requireText(data.full_name, 'ФИО', { max: 120 }) : target.full_name;
      const roleId = data.role_id !== undefined ? intValue(data.role_id, 'Роль') : target.role_id;
      const role = db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId);
      if (!role) throw badRequest('Указана несуществующая роль');
      let login = target.login;
      if (data.login !== undefined && str(data.login) !== target.login) {
        login = requireText(data.login, 'Логин', { max: 32 });
        if (!LOGIN_RE.test(login)) throw badRequest('Логин: 3–32 символа, начинается с латинской буквы, допустимы латинские буквы, цифры, «_», «.», «-»');
        if (db.prepare('SELECT 1 AS x FROM users WHERE login = ? AND id != ?').get(login, id)) throw conflict('Пользователь с таким логином уже существует', 'duplicate');
      }
      const active = data.active !== undefined ? (data.active ? 1 : 0) : (target.active ? 1 : 0);
      if (target.id === actor.id && role.code !== target.role_code) throw badRequest('Нельзя изменить собственную роль');
      if (target.id === actor.id && !active) throw badRequest('Нельзя отключить собственную учётную запись');
      assertAdminRemains(actor, target, role.code, active);
      let newPassword = null;
      if (data.password !== undefined && data.password !== null && data.password !== '') {
        if (data.password === null) {
          // null означает «не менять пароль» (форма может присылать пустое поле)
        } else {
          newPassword = String(data.password);
          if (newPassword.length < 6) throw badRequest('Пароль должен содержать не менее 6 символов');
          if (newPassword.length > 200) throw badRequest('Пароль слишком длинный');
        }
      }
      const now = nowStamp();
      db.prepare('UPDATE users SET login = ?, full_name = ?, role_id = ?, active = ?, updated_at = ?, disabled_at = ? WHERE id = ?')
        .run(login, fullName, roleId, active, now, active ? null : (target.disabled_at || now), id);
      if (newPassword) {
        const { hash, salt } = hashPassword(newPassword);
        db.prepare('UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?').run(hash, salt, now, id);
      }
      if (!active) db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, id);
      const updated = getUser(id);
      const changed = {};
      for (const k of ['login', 'full_name', 'role_code', 'active']) {
        const before = k === 'active' ? target.active : target[k];
        const after = k === 'active' ? updated.active : updated[k];
        if (before !== after) {
          const label = CHANGED_FIELDS.users[k === 'role_code' ? 'role_id' : k] || k;
          changed[label] = { before, after };
        }
      }
      if (newPassword) changed['Пароль'] = { before: '***', after: '*** (изменён)' };
      if (Object.keys(changed).length) {
        writeAudit(actor, !active && target.active ? 'user.disable' : 'user.update', 'user', id, login, null, changed);
      }
      return updated;
    });
  }

  /** Создаёт сессию и возвращает токен (в БД — только хеш). */
  function createSession(userId, userAgent) {
    const token = randomBytes(32).toString('hex');
    const now = clock.now();
    const created = clock.stamp();
    const expires = new Date(now.getTime() + sessionTtlHours * 3600 * 1000);
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), userId, created, expires.toISOString(), (userAgent || '').slice(0, 200));
    return { token, expiresAt: expires.toISOString() };
  }

  function hashToken(token) {
    // sha256, чтобы токен сессии не хранился в БД в открытом виде
    return sha256(token);
  }

  function loginWithPassword(login, password, userAgent) {
    const row = db.prepare(`${USER_SELECT} WHERE u.login = ?`).get(str(login));
    if (!row) throw new AppError(401, 'invalid_credentials', 'Неверный логин или пароль');
    if (!verifyPassword(password, row.password_salt, row.password_hash)) throw new AppError(401, 'invalid_credentials', 'Неверный логин или пароль');
    if (!row.active) throw forbidden('Учётная запись отключена администратором');
    const s = createSession(row.id, userAgent);
    writeAudit(publicUser(row), 'auth.login', 'user', row.id, row.login, null, null);
    return { token: s.token, expiresAt: s.expiresAt, user: publicUser(row) };
  }

  /** Ищет активную сессию по токену из cookie. Возвращает пользователя или null. */
  function authenticate(token) {
    if (!token) return null;
    const row = db.prepare(
      `${USER_SELECT} JOIN sessions s ON s.user_id = u.id WHERE s.token_hash = ?`
    ).get(hashToken(token));
    if (!row) return null;
    const s = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token));
    if (!s || s.revoked_at) return null;
    const now = clock.now();
    const expires = new Date(s.expires_at);
    const expired = Number.isNaN(expires.getTime()) ? true : expires.getTime() <= now.getTime();
    // При фиксированном времени отключаем проверку срока, иначе сессия мгновенно протухнет.
    if (!clock.fixed && expired) return null;
    if (!row.active) return null;
    return publicUser(row);
  }

  function revokeSession(token) {
    if (!token) return;
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(nowStamp(), hashToken(token));
  }

  function logout(user, token) {
    const found = db.prepare(`${USER_SELECT} JOIN sessions s ON s.user_id = u.id WHERE s.token_hash = ?`).get(hashToken(token));
    revokeSession(token);
    if (found) writeAudit(user, 'auth.logout', 'user', found.id, found.login, null, null);
  }

  // ---------- Категории ----------
  function listCategories() {
    return db.prepare('SELECT * FROM categories ORDER BY name').all();
  }
  function getCategory(id) {
    const row = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
    if (!row) throw notFound('Категория не найдена');
    return row;
  }
  function createCategory(actor, data) {
    return withTransaction(db, () => {
      const name = requireText(data.name, 'Название', { max: 80 });
      const price = parseRublesToKopecks(data.base_price, 'Базовая цена');
      if (db.prepare('SELECT 1 AS x FROM categories WHERE name = ?').get(name)) throw conflict('Категория с таким названием уже существует', 'duplicate');
      const now = nowStamp();
      const r = db.prepare('INSERT INTO categories (name, base_price, created_at, updated_at) VALUES (?, ?, ?, ?)').run(name, price, now, now);
      const id = Number(r.lastInsertRowid);
      writeAudit(actor, 'category.create', 'category', id, name, null, { name, base_price: price });
      return getCategory(id);
    });
  }
  function updateCategory(actor, id, data) {
    return withTransaction(db, () => {
      const cat = getCategory(id);
      const name = data.name !== undefined ? requireText(data.name, 'Название', { max: 80 }) : cat.name;
      const price = data.base_price !== undefined ? parseRublesToKopecks(data.base_price, 'Базовая цена') : cat.base_price;
      if (db.prepare('SELECT 1 AS x FROM categories WHERE name = ? AND id != ?').get(name, id)) throw conflict('Категория с таким названием уже существует', 'duplicate');
      db.prepare('UPDATE categories SET name = ?, base_price = ?, updated_at = ? WHERE id = ?').run(name, price, nowStamp(), id);
      const updated = getCategory(id);
      const changed = {};
      if (cat.name !== updated.name) changed['Название'] = { before: cat.name, after: updated.name };
      if (cat.base_price !== updated.base_price) changed['Базовая цена'] = { before: cat.base_price, after: updated.base_price };
      if (Object.keys(changed).length) writeAudit(actor, 'category.update', 'category', id, name, null, changed);
      return updated;
    });
  }

  // ---------- Номера ----------
  function categoryMap() {
    const m = new Map();
    for (const c of listCategories()) m.set(c.id, c);
    return m;
  }
  function roomOut(row, cats, activeStayRoomIds) {
    const cat = row.category_id ? cats.get(row.category_id) : null;
    return {
      id: row.id, code: row.code, category_id: row.category_id, category_name: cat?.name || null,
      capacity: row.capacity, amenities: row.amenities, base_price: row.base_price,
      housekeeping: row.housekeeping, archived: Boolean(row.archived),
      created_at: row.created_at, updated_at: row.updated_at, archived_at: row.archived_at,
      active_block: currentBlocks(row.id)[0]?.type ?? null,
      occupied: activeStayRoomIds ? activeStayRoomIds.has(row.id) : false,
    };
  }
  /** Номера, фактически занятые на сегодня (проверенная бронь с фактическим заездом и без фактического выезда). */
  function activeStayRoomIds() {
    const today = clock.today();
    return new Set(db.prepare(
      "SELECT DISTINCT sp.room_id FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id WHERE b.status = 'checked_in' AND sp.actual_check_in IS NOT NULL AND (sp.actual_check_in IS NULL OR substr(sp.actual_check_in,1,10) <= ?) AND (sp.actual_check_out IS NULL OR substr(sp.actual_check_out,1,10) > ?)"
    ).all(today, today).map((r) => r.room_id));
  }
  function listRooms({ includeArchived = true } = {}) {
    const cats = categoryMap();
    const occ = activeStayRoomIds();
    const rows = includeArchived
      ? db.prepare('SELECT * FROM rooms ORDER BY archived, code').all()
      : db.prepare('SELECT * FROM rooms WHERE archived = 0 ORDER BY code').all();
    return rows.map((r) => roomOut(r, cats, occ));
  }
  function getRoom(id) {
    const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
    if (!row) throw notFound('Номер не найден');
    return roomOut(row, categoryMap(), activeStayRoomIds());
  }
  function validateRoomFields(data) {
    const code = requireText(data.code, 'Обозначение', { max: 20 });
    const categoryId = intValue(data.category_id, 'Категория');
    const category = db.prepare('SELECT * FROM categories WHERE id = ?').get(categoryId);
    if (!category) throw badRequest('Указана несуществующая категория');
    const capacity = intValue(data.capacity, 'Вместимость', { min: 1, max: 20 });
    const amenities = str(data.amenities).slice(0, 500);
    const basePrice = data.base_price === undefined || data.base_price === '' ? category.base_price : parseRublesToKopecks(data.base_price, 'Базовая цена');
    return { code, categoryId, capacity, amenities, basePrice };
  }
  function createRoom(actor, data) {
    return withTransaction(db, () => {
      const f = validateRoomFields(data);
      if (db.prepare('SELECT 1 AS x FROM rooms WHERE code = ?').get(f.code)) throw conflict('Номер с таким обозначением уже существует', 'duplicate');
      const now = nowStamp();
      const r = db.prepare(
        `INSERT INTO rooms (code, category_id, capacity, amenities, base_price, housekeeping, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ready', 0, ?, ?)`
      ).run(f.code, f.categoryId, f.capacity, f.amenities, f.basePrice, now, now);
      const id = Number(r.lastInsertRowid);
      writeAudit(actor, 'room.create', 'room', id, f.code, null, { code: f.code, category_id: f.categoryId, capacity: f.capacity, base_price: f.basePrice, amenities: f.amenities });
      return getRoom(id);
    });
  }
  function currentBlocks(roomId) {
    const today = clock.today();
    return db.prepare('SELECT * FROM room_blocks WHERE room_id = ? AND cancelled_at IS NULL AND start_date <= ? AND end_date > ? ORDER BY start_date').all(roomId, today, today);
  }
  function updateRoom(actor, id, data) {
    return withTransaction(db, () => {
      const room = getRoom(id);
      const merged = {
        code: data.code !== undefined ? data.code : room.code,
        category_id: data.category_id !== undefined ? data.category_id : room.category_id,
        capacity: data.capacity !== undefined ? data.capacity : room.capacity,
        amenities: data.amenities !== undefined ? data.amenities : room.amenities,
        base_price: data.base_price !== undefined ? data.base_price : room.base_price,
      };
      const f = validateRoomFields(merged);
      if (db.prepare('SELECT 1 AS x FROM rooms WHERE code = ? AND id != ?').get(f.code, id)) throw conflict('Номер с таким обозначением уже существует', 'duplicate');
      const archivedNow = room.archived;
      let archived = archivedNow;
      if (data.archived !== undefined) {
        archived = Boolean(data.archived);
        if (archived && !archivedNow) {
          const occupied = db.prepare("SELECT 1 AS x FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id WHERE sp.room_id = ? AND b.status = 'checked_in' AND (sp.actual_check_out IS NULL OR substr(sp.actual_check_out,1,10) > ?)").get(id, clock.today());
          if (occupied) throw conflict('Нельзя перенести номер в архив: в нём есть незавершённое проживание', 'room_occupied');
          const today = clock.today();
          const future = db.prepare(
            `SELECT 1 AS x FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id
             WHERE sp.room_id = ? AND b.status IN ('new','confirmed') AND sp.planned_check_out > ? LIMIT 1`
          ).get(id, today);
          if (future) throw conflict('Нельзя перенести номер в архив: есть текущие или будущие активные брони', 'room_has_bookings');
          const blocks = db.prepare('SELECT 1 AS x FROM room_blocks WHERE room_id = ? AND cancelled_at IS NULL AND end_date > ?').get(id, today);
          if (blocks) throw conflict('Нельзя перенести номер в архив: есть действующий период недоступности', 'room_has_blocks');
        }
        if (!archived && archivedNow && actor.role_code !== 'admin') {
          throw forbidden('Возврат номера из архива доступен только администратору системы');
        }
      }
      const now = nowStamp();
      db.prepare(
        `UPDATE rooms SET code = ?, category_id = ?, capacity = ?, amenities = ?, base_price = ?, archived = ?, archived_at = ?, updated_at = ? WHERE id = ?`
      ).run(f.code, f.categoryId, f.capacity, f.amenities, f.basePrice, archived ? 1 : 0, archived ? (archivedNow ? room.archived_at : now) : null, now, id);
      const updated = getRoom(id);
      const changed = {};
      if (room.code !== updated.code) changed['Обозначение'] = { before: room.code, after: updated.code };
      if (room.category_id !== updated.category_id) changed['Категория'] = { before: room.category_name, after: updated.category_name };
      if (room.capacity !== updated.capacity) changed['Вместимость'] = { before: room.capacity, after: updated.capacity };
      if (room.amenities !== updated.amenities) changed['Удобства'] = { before: room.amenities, after: updated.amenities };
      if (room.base_price !== updated.base_price) changed['Базовая цена'] = { before: room.base_price, after: updated.base_price };
      if (room.archived !== updated.archived) changed['Архив'] = { before: room.archived, after: updated.archived };
      if (Object.keys(changed).length) {
        const action = room.archived !== updated.archived ? (updated.archived ? 'room.archive' : 'room.unarchive') : 'room.update';
        writeAudit(actor, action, 'room', id, updated.code, null, changed);
      }
      return updated;
    });
  }
  function setHousekeeping(actor, id, state) {
    return withTransaction(db, () => {
      const room = getRoom(id);
      if (state !== 'ready' && state !== 'dirty') throw badRequest('Недопустимое состояние готовности номера');
      if (room.archived) throw conflict('Номер находится в архиве', 'room_archived');
      if (room.occupied) throw conflict('Сначала оформите выезд или переселение гостя', 'room_occupied');
      {
        const blocked = currentBlocks(id);
        if (blocked.length) {
          const b = blocked[0];
          throw conflict(`Номер недоступен до ${b.end_date} (${BLOCK_TYPES[b.type]}: ${b.reason})`, 'room_blocked');
        }
      }
      const now = nowStamp();
      db.prepare('UPDATE rooms SET housekeeping = ?, updated_at = ? WHERE id = ?').run(state, now, id);
      if (room.housekeeping !== state) {
        writeAudit(actor, state === 'ready' ? 'housekeeping.mark_ready' : 'housekeeping.mark_dirty', 'room', id, room.code, null, { 'Готовность': { before: room.housekeeping, after: state } });
      }
      return getRoom(id);
    });
  }

  // ---------- Недоступность (ремонт / иная) ----------
  function listBlocks({ roomId = null, from = null, to = null } = {}) {
    const rows = db.prepare(
      `SELECT rb.*, r.code AS room_code FROM room_blocks rb JOIN rooms r ON r.id = rb.room_id
       WHERE rb.cancelled_at IS NULL ORDER BY rb.start_date DESC, rb.id DESC`
    ).all();
    return rows.filter((b) => {
      if (roomId && b.room_id !== roomId) return false;
      if (from && b.end_date <= from) return false;
      if (to && b.start_date >= to) return false;
      return true;
    });
  }
  function createBlock(actor, roomId, data) {
    return withTransaction(db, () => {
      const room = getRoom(roomId);
      if (room.archived) throw conflict('Нельзя зарегистрировать ремонт для архивного номера', 'room_archived');
      const { start, end } = normalizeRange(data.start_date ?? data.startDate ?? data.start, data.end_date ?? data.endDate ?? data.end, { startField: 'Начало', endField: 'Окончание' });
      const type = data.type && BLOCK_TYPES[data.type] ? data.type : (data.type ? null : 'repair');
      if (!type) throw badRequest('Укажите тип недоступности: ремонт или иная причина');
      const reason = requireText(data.reason, 'Причина', { max: 300 });
      const clash = db.prepare(
        `SELECT sp.id, sp.planned_check_in, sp.planned_check_out, b.code FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id
         WHERE sp.room_id = ? AND b.status IN ('new','confirmed','checked_in') AND sp.planned_check_in < ? AND sp.planned_check_out > ? LIMIT 1`
      ).get(roomId, end, start);
      if (clash) {
        throw conflict(`Период недоступности пересекается с бронью ${clash.code} на номер ${room.code} (${clash.planned_check_in} — ${clash.planned_check_out})`, 'block_overlap');
      }
      if (room.occupied && start <= clock.today() && clock.today() < end)
        throw conflict('Сначала оформите выезд или переселение гостя', 'room_occupied');
      const clashBlock = db.prepare(
        'SELECT * FROM room_blocks WHERE room_id = ? AND cancelled_at IS NULL AND start_date < ? AND end_date > ? LIMIT 1'
      ).get(roomId, end, start);
      if (clashBlock) {
        throw conflict(`Пересекается с периодом недоступности ${clashBlock.start_date} — ${clashBlock.end_date} (${clashBlock.reason})`, 'block_overlap');
      }
      const r = db.prepare(
        'INSERT INTO room_blocks (room_id, start_date, end_date, type, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(roomId, start, end, type, reason, actor.id, nowStamp());
      const id = Number(r.lastInsertRowid);
      writeAudit(actor, type === 'repair' ? 'block.create_repair' : 'block.create_other', 'room_block', id, `${room.code}: ${BLOCK_TYPES[type]}`, null, { room_code: room.code, start_date: start, end_date: end, type, reason });
      return { id, room_id: roomId, room_code: room.code, start_date: start, end_date: end, type, reason, created_by: actor.id };
    });
  }
  function cancelBlock(actor, id) {
    return withTransaction(db, () => {
      const b = db.prepare('SELECT rb.*, r.code AS room_code FROM room_blocks rb JOIN rooms r ON r.id = rb.room_id WHERE rb.id = ?').get(id);
      if (!b) throw notFound('Период недоступности не найден');
      if (b.cancelled_at) throw conflict('Период недоступности уже снят', 'already_cancelled');
      if (b.start_date <= clock.today()) throw conflict('Можно снять только будущий период недоступности', 'block_started');
      db.prepare('UPDATE room_blocks SET cancelled_at = ?, cancelled_by = ? WHERE id = ?').run(nowStamp(), actor.id, id);
      writeAudit(actor, 'block.cancel', 'room_block', id, `${b.room_code}: ${b.reason}`, null, { 'Недоступность': { before: `${b.start_date} — ${b.end_date} (${b.reason})`, after: 'снята' } });
      return { ...b, cancelled_at: nowStamp(), cancelled_by: actor.id };
    });
  }

  // ---------- Гости ----------
  function guestOut(row) {
    return { id: row.id, full_name: row.full_name, phone: row.phone, note: row.note, created_at: row.created_at, updated_at: row.updated_at };
  }
  function listGuests(query = '') {
    const q = str(query);
    if (!q) return db.prepare('SELECT * FROM guests ORDER BY full_name, id').all().map(guestOut);
    const like = `%${likeEscape(q)}%`;
    return db.prepare("SELECT * FROM guests WHERE full_name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' ORDER BY full_name, id").all(like, like).map(guestOut);
  }
  function getGuest(id) {
    const row = db.prepare('SELECT * FROM guests WHERE id = ?').get(id);
    if (!row) throw notFound('Гость не найден');
    return guestOut(row);
  }
  function validateGuest(data) {
    const fullName = requireText(data.full_name, 'ФИО', { max: 120 });
    const phone = requireText(data.phone, 'Телефон', { max: 40 });
    if (!/^[0-9+()\-\s.]{5,40}$/.test(phone)) throw badRequest('Телефон должен содержать только цифры, пробелы, «+», «-», «(», «)» и точку');
    const note = str(data.note).slice(0, 500);
    return { fullName, phone, note };
  }
  function createGuest(actor, data) {
    return withTransaction(db, () => {
      const g = validateGuest(data);
      const now = nowStamp();
      const r = db.prepare('INSERT INTO guests (full_name, phone, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(g.fullName, g.phone, g.note, now, now);
      const id = Number(r.lastInsertRowid);
      writeAudit(actor, 'guest.create', 'guest', id, g.fullName, null, { full_name: g.fullName, phone: g.phone });
      return getGuest(id);
    });
  }
  function updateGuest(actor, id, data) {
    return withTransaction(db, () => {
      const guest = getGuest(id);
      const g = validateGuest({
        full_name: data.full_name !== undefined ? data.full_name : guest.full_name,
        phone: data.phone !== undefined ? data.phone : guest.phone,
        note: data.note !== undefined ? data.note : guest.note,
      });
      db.prepare('UPDATE guests SET full_name = ?, phone = ?, note = ?, updated_at = ? WHERE id = ?').run(g.fullName, g.phone, g.note, nowStamp(), id);
      const updated = getGuest(id);
      const changed = {};
      if (guest.full_name !== updated.full_name) changed['ФИО'] = { before: guest.full_name, after: updated.full_name };
      if (guest.phone !== updated.phone) changed['Телефон'] = { before: guest.phone, after: updated.phone };
      if (guest.note !== updated.note) changed['Примечание'] = { before: guest.note, after: updated.note };
      if (Object.keys(changed).length) writeAudit(actor, 'guest.update', 'guest', id, updated.full_name, null, changed);
      return updated;
    });
  }
  function guestBookings(guestId) {
    getGuest(guestId);
    return db.prepare('SELECT * FROM bookings WHERE guest_id = ? ORDER BY id DESC').all(guestId);
  }

  // ---------- Бронирования: вспомогательное ----------
  const ACTIVE_STATUSES = ['new', 'confirmed', 'checked_in'];
  const ACTIVE_SQL = "('new','confirmed','checked_in')";

  function bookingPeriodsRaw(bookingId) {
    return db.prepare(
      `SELECT sp.*, r.code AS room_code, r.archived AS room_archived, c.name AS category_name, c.id AS category_id
       FROM stay_periods sp JOIN rooms r ON r.id = sp.room_id JOIN categories c ON c.id = r.category_id
       WHERE sp.booking_id = ? ORDER BY sp.planned_check_in, sp.id`
    ).all(bookingId);
  }
  function bookingPaymentsRaw(bookingId) {
    return db.prepare(
      `SELECT p.*, u.full_name AS created_by_name, u.login AS created_by_login FROM payments p JOIN users u ON u.id = p.created_by
       WHERE p.booking_id = ? ORDER BY p.paid_at, p.id`
    ).all(bookingId);
  }
  function bookingHistoryRaw(bookingId) {
    return db.prepare(
      `SELECT h.*, u.full_name AS user_name, u.login AS user_login FROM booking_history h JOIN users u ON u.id = h.changed_by
       WHERE h.booking_id = ? ORDER BY h.id`
    ).all(bookingId).map((h) => ({ id: h.id, kind: h.kind, changed_at: h.changed_at, changed_by: h.changed_by, user_name: h.user_name, user_login: h.user_login, period_id: h.period_id, old_value: parseJson(h.old_value), new_value: parseJson(h.new_value), reason: h.reason }));
  }
  /** Итоговая стоимость периода: для завершённого с фактическим выездом — по фактическому сроку. */
  function effectiveEnd(p) {
    if (p.actual_check_out) {
      const d = p.actual_check_out.slice(0, 10);
      if (d < p.planned_check_out) return d;
    }
    return p.planned_check_out;
  }
  function effectivePrice(p) {
    // при досрочном выезде применяется та же согласованная цена ночи
    return p.price_per_night;
  }
  function recalcTotals(bookingId) {
    const periods = bookingPeriodsRaw(bookingId);
    const total = periods.reduce((sum, p) => sum + nightsBetween(p.planned_check_in, effectiveEnd(p)) * effectivePrice(p), 0);
    return { total, periods };
  }
  /** Итог по фактическому сроку последнего периода (досрочный выезд) для показа перерасчёта до сохранения. */
  function bookingOut(row, { withDetails = false } = {}) {
    // Итог по фактическому сроку: при досрочном выезде применяется фактическая дата выезда последнего периода.
    const periods = bookingPeriodsRaw(row.id).map((p) => {
      const end = effectiveEnd(p);
      const nights = Math.max(0, nightsBetween(p.planned_check_in, end));
      return {
        id: p.id, room_id: p.room_id, room_code: p.room_code, category_name: p.category_name, room_archived: Boolean(p.room_archived),
        check_in: p.planned_check_in, check_out: p.planned_check_out, planned_check_in: p.planned_check_in, planned_check_out: p.planned_check_out,
        actual_check_in: p.actual_check_in, actual_check_out: p.actual_check_out,
        price_per_night: p.price_per_night, original_price: p.original_price,
        nights, amount: p.price_per_night * nights,
      };
    });
    const total = periods.reduce((sum, p) => sum + p.amount, 0);
    const payments = bookingPaymentsRaw(row.id).map((p) => ({ id: p.id, kind: p.kind, amount: p.amount, method: p.method, method_label: METHODS[p.method], paid_at: p.paid_at, comment: p.comment, created_by: p.created_by, created_by_name: p.created_by_name }));
    const balance = calculateBalance(total, payments);
    const out = {
      id: row.id, code: row.code, guest_id: row.guest_id, guest_name: row.guest_name, guest_phone: row.guest_phone,
      guests_count: row.guests_count, status: row.status, created_by: row.created_by, created_by_name: row.created_by_name,
      created_at: row.created_at, updated_at: row.updated_at, cancel_reason: row.cancel_reason, cancelled_by: row.cancelled_by,
      cancelled_at: row.cancelled_at, title: row.title,
      check_in: periods.length ? periods[0].check_in : null, check_out: periods.length ? periods.reduce((m, p) => (p.check_out > m ? p.check_out : m), periods[0].check_out) : null,
      room_codes: [...new Set(periods.map((p) => p.room_code))],
      total, paid: balance.paid, refunded: balance.refunded, net: balance.net, debt: balance.debt, overpay: balance.overpay,
      periods: periods.map((p) => ({ id: p.id, room_id: p.room_id, room_code: p.room_code, category_name: p.category_name, check_in: p.check_in, check_out: p.check_out, price_per_night: p.price_per_night, original_price: p.original_price, actual_check_in: p.actual_check_in, actual_check_out: p.actual_check_out, nights: p.nights, amount: p.amount })),
    };
    if (withDetails) {
      out.payments = payments;
      out.history = bookingHistoryRaw(row.id);
    }
    return out;
  }
  function bookingRow(id) {
    const row = db.prepare(
      `SELECT b.*, g.full_name AS guest_name, g.phone AS guest_phone, u.full_name AS created_by_name
       FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN users u ON u.id = b.created_by WHERE b.id = ?`
    ).get(id);
    if (!row) throw notFound('Бронь не найдена');
    return row;
  }
  function getBooking(id) {
    return bookingOut(bookingRow(id), { withDetails: true });
  }

  function normalizePeriodInputs(periods) {
    if (!Array.isArray(periods) || periods.length === 0) throw badRequest('Укажите хотя бы один период размещения');
    if (periods.length > 10) throw badRequest('Слишком много периодов размещения');
    const list = periods.map((p, idx) => {
      const roomId = intValue(p.room_id ?? p.roomId, `Номер периода ${idx + 1}`);
      const { start, end } = normalizeRange(p.check_in ?? p.checkIn, p.check_out ?? p.checkOut, { startField: `Заезд периода ${idx + 1}`, endField: `Выезд периода ${idx + 1}` });
      let price = null;
      if (p.price_per_night !== undefined && p.price_per_night !== null && p.price_per_night !== '') {
        price = parseRublesToKopecks(p.price_per_night, 'Согласованная цена');
      }
      return { roomId, start, end, price };
    });
    const sorted = [...list].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].end) {
        throw badRequest(`Периоды размещения пересекаются по времени: ${sorted[i - 1].start}—${sorted[i - 1].end} и ${sorted[i].start}—${sorted[i].end}`);
      }
    }
    return list;
  }

  // ---------- Проверка занятости и доступности ----------
  /** Активные периоды с пересечением [start, end), исключая переданные periodIds. */
  function overlappingPeriods(roomId, start, end, excludePeriodIds = []) {
    const ex = excludePeriodIds.length ? `AND sp.id NOT IN (${excludePeriodIds.map(() => '?').join(',')})` : '';
    return db.prepare(
      `SELECT sp.id, sp.booking_id, sp.planned_check_in, sp.planned_check_out, b.code, b.status
       FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id
       WHERE sp.room_id = ? AND b.status IN ${ACTIVE_SQL} AND sp.planned_check_in < ? AND sp.planned_check_out > ? ${ex}
       ORDER BY sp.planned_check_in`
    ).all(roomId, end, start, ...excludePeriodIds);
  }
  function overlappingBlocks(roomId, start, end, excludeBlockIds = []) {
    const ex = excludeBlockIds.length ? `AND rb.id NOT IN (${excludeBlockIds.map(() => '?').join(',')})` : '';
    return db.prepare(
      `SELECT rb.* FROM room_blocks rb WHERE rb.room_id = ? AND rb.cancelled_at IS NULL AND rb.start_date < ? AND rb.end_date > ? ${ex}`
    ).all(roomId, end, start, ...excludeBlockIds);
  }
  function bookingBlockClash(roomId, start, end, excludePeriodIds = []) {
    const rows = overlappingPeriods(roomId, start, end, excludePeriodIds);
    const r = db.prepare('SELECT code FROM rooms WHERE id = ?').get(roomId);
    if (rows.length) {
      const o = rows[0];
      throw conflict(`Номер ${r?.code || roomId} занят бронью ${o.code} на период ${o.planned_check_in} — ${o.planned_check_out}`, 'room_busy');
    }
    const b = overlappingBlocks(roomId, start, end);
    if (b.length) {
      throw conflict(`Номер ${r?.code || roomId} недоступен на ${b[0].start_date} — ${b[0].end_date} (${BLOCK_TYPES[b[0].type]}: ${b[0].reason})`, 'room_blocked');
    }
  }
  function roomActiveStay(roomId) {
    const rows = overlappingPeriods(roomId, '0000-01-01', '9999-12-31').filter((r) => r.status === 'checked_in');
    return rows[0] || null;
  }
  /**
   * Список доступных номеров на период [start, end) для guestsCount гостей.
   * Цена в результате — действующая базовая цена номера.
   */
  function availability({ start, end, guests = null, categoryId = null }) {
    const rng = normalizeRange(start, end, { startField: 'Заезд', endField: 'Выезд' });
    if (guests !== null && guests !== undefined && guests !== '') {
      guests = intValue(guests, 'Число гостей', { min: 1, max: 50 });
    } else guests = null;
    if (categoryId !== null && categoryId !== undefined && categoryId !== '') categoryId = intValue(categoryId, 'Категория');
    else categoryId = null;
    const nights = nightsBetween(rng.start, rng.end);
    const rooms = db.prepare(
      `SELECT r.*, c.name AS category_name FROM rooms r JOIN categories c ON c.id = r.category_id WHERE r.archived = 0 ORDER BY r.code`
    ).all();
    const result = [];
    for (const room of rooms) {
      if (categoryId && room.category_id !== categoryId) continue;
      if (guests && room.capacity < guests) continue;
      if (overlappingPeriods(room.id, rng.start, rng.end).length) continue;
      if (overlappingBlocks(room.id, rng.start, rng.end).length) continue;
      result.push({ ...room, price_per_night: room.base_price, total: room.base_price * nights });
    }
    return { start: rng.start, end: rng.end, nights, rooms: result };
  }

  function nextBookingCode() {
    let n = db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM bookings').get().n;
    for (let i = 0; i < 10000; i++, n++) {
      const code = `BK-${String(n).padStart(5, '0')}`;
      if (!db.prepare('SELECT 1 AS x FROM bookings WHERE code = ?').get(code)) return code;
    }
    return `BK-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  /** Создаёт бронь внутри текущей транзакции. */
  function createBookingTx(actor, data) {
    const guest = getGuest(intValue(data.guest_id ?? data.guestId, 'Гость'));
    const guestsCount = intValue(data.guests_count ?? data.guestsCount, 'Число гостей', { min: 1, max: 50 });
    const periods = normalizePeriodInputs(data.periods);
    const title = str(data.title).slice(0, 200);
    const printed = periods.map((p) => {
      const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(p.roomId);
      if (!room) throw badRequest(`Номер с идентификатором ${p.roomId} не найден`);
      if (room.archived) throw conflict(`Номер ${room.code} находится в архиве и недоступен для бронирования`, 'room_archived');
      if (guestsCount > room.capacity) throw badRequest(`Число гостей (${guestsCount}) превышает вместимость номера ${room.code} (${room.capacity})`);
      bookingBlockClash(room.id, p.start, p.end);
      return { ...p, room, price: p.price === null ? room.base_price : p.price };
    });
    const code = str(data.code) || nextBookingCode();
    if (!/^[A-Za-z0-9-]{3,20}$/.test(code)) throw badRequest('Код брони: 3–20 символов (латинские буквы, цифры, дефис)');
    if (db.prepare('SELECT 1 AS x FROM bookings WHERE code = ?').get(code)) throw conflict('Бронь с таким кодом уже существует', 'duplicate');
    const now = nowStamp();
    const r = db.prepare(
      `INSERT INTO bookings (code, guest_id, guests_count, status, created_by, created_at, updated_at, title) VALUES (?, ?, ?, 'new', ?, ?, ?, ?)`
    ).run(code, guest.id, guestsCount, actor.id, now, now, title);
    const bookingId = Number(r.lastInsertRowid);
    for (const p of printed) {
      db.prepare(
        `INSERT INTO stay_periods (booking_id, room_id, planned_check_in, planned_check_out, price_per_night, original_price, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(bookingId, p.room.id, p.start, p.end, p.price, p.price, now, now);
    }
    const total = calculateTotal(printed.map((p) => ({ id: 0, roomId: p.room.id, checkIn: p.start, checkOut: p.end, pricePerNight: p.price }))).total;
    writeAudit(actor, 'booking.create', 'booking', bookingId, code, null, {
      code, guest: guest.full_name, guests_count: guestsCount,
      periods: printed.map((p) => ({ room: p.room.code, check_in: p.start, check_out: p.end, price_per_night: p.price })),
      total,
    });
    return bookingId;
  }

  function createBooking(actor, data) {
    return withTransaction(db, () => bookingOut(bookingRow(createBookingTx(actor, data)), { withDetails: true }));
  }

  function assertBookingRole(actor, booking, action) {
    if (actor.role_code !== 'reception' && actor.role_code !== 'admin') throw forbidden(`Недостаточно прав: ${action} доступно службе приёма и администратору`);
  }
  function assertReception(actor, action) {
    if (actor.role_code !== 'reception' && actor.role_code !== 'admin') throw forbidden(`Недостаточно прав: ${action} доступно службе приёма и администратору`);
  }

  function confirmBooking(actor, id) {
    assertReception(actor, 'подтверждение брони');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (b.status !== 'new') throw conflict(`Подтвердить можно только бронь в состоянии «${STATUSES[b.status]}»`, 'invalid_transition');
      // Повторная проверка занятости на случай, если за время оформления номер заняли.
      for (const p of bookingPeriodsRaw(id)) bookingBlockClash(p.room_id, p.planned_check_in, p.planned_check_out, [p.id]);
      db.prepare("UPDATE bookings SET status = 'confirmed', updated_at = ? WHERE id = ?").run(nowStamp(), id);
      writeAudit(actor, 'booking.confirm', 'booking', id, b.code, null, { 'Статус': { before: STATUSES[b.status], after: STATUSES.confirmed } });
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  function cancelBooking(actor, id, reason) {
    assertReception(actor, 'отмена брони');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (b.status !== 'new' && b.status !== 'confirmed') throw conflict(`Отменить можно только бронь в состоянии «Оформлено» или «Подтверждено» (текущее: «${STATUSES[b.status]}»)`, 'invalid_transition');
      const why = requireText(reason, 'Причина отмены', { max: 300 });
      const now = nowStamp();
      db.prepare("UPDATE bookings SET status = 'cancelled', cancel_reason = ?, cancelled_by = ?, cancelled_at = ?, updated_at = ? WHERE id = ?").run(why, actor.id, now, now, id);
      writeAudit(actor, 'booking.cancel', 'booking', id, b.code, null, { 'Статус': { before: STATUSES[b.status], after: STATUSES.cancelled }, 'Причина отмены': why });
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  /**
   * Изменение условий брони до заезда (периоды, число гостей). Исходные значения сохраняются в booking_history.
   * data: { guests_count?, periods?: [...], reason? }
   */
  function updateBooking(actor, id, data) {
    assertReception(actor, 'изменение брони');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (b.status !== 'new' && b.status !== 'confirmed') throw conflict('Изменять условия можно только до заселения (бронь «Оформлено» или «Подтверждено»)', 'invalid_transition');
      const oldPeriods = bookingPeriodsRaw(id);
      let newGuests = b.guests_count;
      if (data.guests_count !== undefined) newGuests = intValue(data.guests_count, 'Число гостей', { min: 1, max: 50 });
      let printed = null;
      let matches = null;
      if (data.periods !== undefined) {
        const periods = normalizePeriodInputs(data.periods);
        if (oldPeriods.some((o) => o.actual_check_in || o.actual_check_out)) throw conflict('Нельзя изменить периоды после фиксации заезда', 'invalid_transition');
        printed = periods.map((p) => {
          const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(p.roomId);
          if (!room) throw badRequest(`Номер с идентификатором ${p.roomId} не найден`);
          if (room.archived) throw conflict(`Номер ${room.code} находится в архиве`, 'room_archived');
          if (newGuests > room.capacity) throw badRequest(`Число гостей (${newGuests}) превышает вместимость номера ${room.code} (${room.capacity})`);
          return { ...p, room, price: p.price === null ? room.base_price : p.price };
        });
        // Сопоставление нового и старого наборов периодов:
        // 1) одинаковый набор полей (номер, даты, цена) — период остаётся без изменений, идентификатор сохраняется;
        // 2) иначе — тот же номер и те же даты (изменена цена) — заменяемый период с прежним идентификатором.
        const key = (x) => `${x.roomId ?? x.room_id}|${x.start ?? x.planned_check_in}|${x.end ?? x.planned_check_out}|${x.price ?? x.price_per_night}`;
        const sameKey = (x) => `${x.roomId ?? x.room_id}|${x.start ?? x.planned_check_in}|${x.end ?? x.planned_check_out}`;
        const oldByKey = new Map(oldPeriods.map((o) => [key(o), o]));
        const oldBySame = new Map();
        for (const o of oldPeriods) { const k = sameKey(o); if (!oldBySame.has(k)) oldBySame.set(k, []); oldBySame.get(k).push(o); }
        const newBySame = new Map();
        for (const p of printed) { const k = sameKey(p); if (!newBySame.has(k)) newBySame.set(k, []); newBySame.get(k).push(p); }
        matches = new Map();
        const taken = new Set();
        for (const p of printed) {
          const o = oldByKey.get(key(p));
          if (o && !taken.has(o.id)) { matches.set(p, o); taken.add(o.id); }
        }
        for (const p of printed) {
          if (matches.has(p)) continue;
          // изменена только цена — переиспользуем период с тем же номером и датами
          if (oldBySame.get(sameKey(p))?.length === 1 && newBySame.get(sameKey(p))?.length === 1) {
            const o = oldBySame.get(sameKey(p))[0];
            if (!taken.has(o.id)) { matches.set(p, o); taken.add(o.id); continue; }
          }
        }
        // Исключаем из проверки занятости только заменяемые периоды (у них сохраняется идентификатор).
        const kept = new Set(matches.values());
        for (const p of printed) {
          if (matches.has(p)) continue;
          bookingBlockClash(p.room.id, p.start, p.end, [...kept].map((o) => o.id));
        }
      } else {
        // меняется только число гостей — проверить вместимость во всех периодах
        for (const o of oldPeriods) {
          const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(o.room_id);
          if (newGuests > room.capacity) throw badRequest(`Число гостей (${newGuests}) превышает вместимость номера ${room.code} (${room.capacity})`);
        }
      }
      const now = nowStamp();
      const reason = str(data.reason) || null;
      const hist = db.prepare('INSERT INTO booking_history (booking_id, period_id, changed_by, changed_at, kind, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      if (newGuests !== b.guests_count) {
        db.prepare('UPDATE bookings SET guests_count = ?, updated_at = ? WHERE id = ?').run(newGuests, now, id);
        hist.run(id, null, actor.id, now, 'guests_count', JSON.stringify(b.guests_count), JSON.stringify(newGuests), reason);
        writeAudit(actor, 'booking.update', 'booking', id, b.code, null, { 'Число гостей': { before: b.guests_count, after: newGuests } });
      }
      if (printed) {
        const keptOld = new Set(matches.values());
        for (const p of printed) {
          const newVal = { room: p.room.code, check_in: p.start, check_out: p.end, price_per_night: p.price };
          const o = matches.get(p);
          if (o) {
            if (o.price_per_night === p.price) continue; // без изменений — период сохранён как есть
            db.prepare('UPDATE stay_periods SET price_per_night = ?, updated_at = ? WHERE id = ?').run(p.price, now, o.id);
            hist.run(id, o.id, actor.id, now, 'period_update', JSON.stringify({ room: o.room_code, check_in: o.planned_check_in, check_out: o.planned_check_out, price_per_night: o.price_per_night }), JSON.stringify(newVal), reason);
            continue;
          }
          const r = db.prepare(
            `INSERT INTO stay_periods (booking_id, room_id, planned_check_in, planned_check_out, price_per_night, original_price, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(id, p.room.id, p.start, p.end, p.price, p.price, now, now);
          hist.run(id, Number(r.lastInsertRowid), actor.id, now, 'period_add', null, JSON.stringify(newVal), reason);
        }
        // Удалённые периоды: запись в историю хранит старые значения, period_id = NULL (периода уже нет)
        for (const o of oldPeriods) {
          if (!keptOld.has(o)) {
            hist.run(id, null, actor.id, now, 'period_remove', JSON.stringify({ room: o.room_code, check_in: o.planned_check_in, check_out: o.planned_check_out, price_per_night: o.price_per_night }), null, reason);
            db.prepare('DELETE FROM stay_periods WHERE id = ?').run(o.id);
          }
        }
        db.prepare('UPDATE bookings SET updated_at = ? WHERE id = ?').run(now, id);
        writeAudit(actor, 'booking.update_periods', 'booking', id, b.code, null, {
          'Периоды': {
            before: oldPeriods.map((o) => ({ room: o.room_code, check_in: o.planned_check_in, check_out: o.planned_check_out, price_per_night: o.price_per_night })),
            after: printed.map((p) => ({ room: p.room.code, check_in: p.start, check_out: p.end, price_per_night: p.price })),
          },
        });
      }
      if (!printed && newGuests === b.guests_count) throw badRequest('Нет изменений для сохранения');
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  // ---------- Заселение, выезд, продление, переселение ----------
  function checkIn(actor, id) {
    assertReception(actor, 'заселение');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (!canTransition(b.status, 'checked_in')) throw conflict(`Заселить можно только бронь в состоянии «Оформлено» или «Подтверждено» (текущее: «${STATUSES[b.status]}»)`, 'invalid_transition');
      const today = clock.today();
      const periods = bookingPeriodsRaw(id);
      if (periods.some((p) => p.planned_check_out <= today)) throw conflict('Срок брони истёк: дата выезда должна быть позже сегодняшней', 'booking_expired');
      if (periods.some((p) => p.planned_check_in > today)) throw conflict(`Заселение возможно с ${periods[0].planned_check_in}: дата заезда позже сегодняшней`, 'check_in_too_early');
      for (const p of periods) {
        const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(p.room_id);
        if (room.archived) throw conflict(`Номер ${room.code} находится в архиве`, 'room_archived');
        if (room.housekeeping !== 'ready') throw conflict(`Номер ${room.code} не подготовлен (требует уборки). Отметьте готовность перед заселением.`, 'room_not_ready');
        const block = overlappingBlocks(room.id, today, p.planned_check_out);
        if (block.length) throw conflict(`Номер ${room.code} недоступен до ${block[0].end_date} (${BLOCK_TYPES[block[0].type]}: ${block[0].reason})`, 'room_blocked');
        const stay = roomActiveStay(room.id);
        if (stay) throw conflict(`В номере ${room.code} уже проживает бронь ${stay.code}`, 'room_occupied');
        const other = overlappingPeriods(room.id, p.planned_check_in, p.planned_check_out, [p.id]);
        if (other.length) throw conflict(`Номер ${room.code} пересекается с бронью ${other[0].code} (${other[0].planned_check_in} — ${other[0].planned_check_out})`, 'room_busy');
      }
      // Для брони с несколькими периодами заезд фиксируется в первом периоде.
      const first = periods[0];
      const now = nowStamp();
      db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').run('checked_in', now, id);
      db.prepare('UPDATE stay_periods SET actual_check_in = ?, updated_at = ? WHERE id = ?').run(`${today}T${now.slice(11)}`, now, first.id);
      // Все последующие периоды также фиксируют заезд в свою дату (если уже наступила)
      writeAudit(actor, 'booking.check_in', 'booking', id, b.code, null, { 'Статус': { before: STATUSES[b.status], after: STATUSES.checked_in }, 'Фактический заезд': `${today}`, 'Номер': first.room_code });
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  function checkOutQuote(bookingId, checkoutDate) {
    const periods = bookingPeriodsRaw(bookingId);
    const open = periods.filter((p) => !p.actual_check_out);
    if (!open.length) return null;
    const last = open[open.length - 1];
    const date = checkoutDate || clock.today();
    if (!last.actual_check_in) throw badRequest("Гость ещё не заселён");
    if (date < last.actual_check_in.slice(0, 10) || date >= last.planned_check_out) return null;
    const total = periods.reduce((sum, p) => sum + nightsBetween(p.planned_check_in, p.id === last.id ? date : p.planned_check_out) * p.price_per_night, 0);
    const pays = bookingPaymentsRaw(bookingId).map((p) => ({ kind: p.kind, amount: p.amount }));
    return { total, balance: calculateBalance(total, pays), checkout_date: date, planned_total: recalcTotals(bookingId).total };
  }
  function bookingFinancials(bookingId) {
    const totals = recalcTotals(bookingId);
    const pays = bookingPaymentsRaw(bookingId).map((p) => ({ kind: p.kind, amount: p.amount }));
    return { total: totals.total, balance: calculateBalance(totals.total, pays) };
  }

  function checkOut(actor, id, data = {}) {
    assertReception(actor, 'выезд');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (b.status !== 'checked_in') throw conflict(`Завершить проживание можно только из состояния «Заселено» (текущее: «${STATUSES[b.status]}»)`, 'invalid_transition');
      const today = clock.today();
      const periods = bookingPeriodsRaw(id);
      if (data.checkout_date !== undefined && data.checkout_date !== null && data.checkout_date !== '') {
        const d = parseDate(data.checkout_date, 'Дата выезда');
        if (d !== today) throw badRequest('Дата выезда может быть только сегодняшней');
      }
      // Последний период закрывается, предыдущие уже закрыты переселением.
      const open = periods.filter((p) => !p.actual_check_out);
      if (!open.length) throw conflict('Нет открытого периода проживания', 'invalid_state');
      const last = open[open.length - 1];
      const before = bookingFinancials(id).total;
      const now = nowStamp();
      db.prepare('UPDATE stay_periods SET actual_check_out = ?, updated_at = ? WHERE id = ?').run(`${today}T${now.slice(11)}`, now, last.id);
      db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').run('checked_out', now, id);
      db.prepare("UPDATE rooms SET housekeeping = 'dirty', updated_at = ? WHERE id = ?").run(now, last.room_id);
      const after = bookingFinancials(id).total;
      writeAudit(actor, 'booking.check_out', 'booking', id, b.code, null, {
        'Статус': { before: STATUSES[b.status], after: STATUSES.checked_out }, 'Фактический выезд': `${today}`,
        'Номер': last.room_code, 'Готовность номера': { before: 'ready', after: 'dirty' },
      });
      if (before !== after) writeAudit(actor, 'booking.recalc', 'booking', id, b.code, null, { 'Начислено': { before, after } });
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  function extendBooking(actor, id, data) {
    assertReception(actor, 'продление');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (b.status !== 'checked_in') throw conflict('Продлить можно только активное проживание («Заселено»)', 'invalid_transition');
      const newEnd = data.new_check_out ?? data.newCheckOut;
      parseDate(newEnd, 'Новый выезд');
      const periods = bookingPeriodsRaw(id);
      const open = periods.filter((p) => !p.actual_check_out);
      if (!open.length) throw conflict('Нет открытого периода проживания', 'invalid_state');
      const last = open[open.length - 1];
      if (newEnd <= last.planned_check_out) throw badRequest(`Новая дата выезда (${newEnd}) должна быть позже текущей (${last.planned_check_out})`);
      if (nightsBetween(last.planned_check_out, newEnd) > 365) throw badRequest('Продление более чем на 365 ночей не поддерживается');
      // Конфликт с другими бронями/ремонтами в старом номере на добавляемые ночи [текущий выезд, новый выезд)
      bookingBlockClash(last.room_id, last.planned_check_out, newEnd, [last.id]);
      const now = nowStamp();
      db.prepare('UPDATE stay_periods SET planned_check_out = ?, updated_at = ? WHERE id = ?').run(newEnd, now, last.id);
      db.prepare('UPDATE bookings SET updated_at = ? WHERE id = ?').run(now, id);
      db.prepare('INSERT INTO booking_history (booking_id, period_id, changed_by, changed_at, kind, old_value, new_value, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, last.id, actor.id, now, 'extend', JSON.stringify({ check_out: last.planned_check_out, price_per_night: last.price_per_night }),
          JSON.stringify({ check_out: newEnd, price_per_night: last.price_per_night }), str(data.reason) || null);
      writeAudit(actor, 'booking.extend', 'booking', id, b.code, null, {
        'Выезд': { before: last.planned_check_out, after: newEnd }, 'Номер': last.room_code, 'Добавлено ночей': nightsBetween(last.planned_check_out, newEnd),
      });
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  /**
   * Переселение в готовый свободный номер. Ночь переезда относится к новому номеру:
   * старый период закрывается датой переселения (actual_check_out), новый начинается с этой даты.
   */
  function relocateBooking(actor, id, data) {
    assertReception(actor, 'переселение');
    return withTransaction(db, () => {
      const b = bookingRow(id);
      if (b.status !== 'checked_in') throw conflict('Переселить можно только активное проживание («Заселено»)', 'invalid_transition');
      const roomId = intValue(data.room_id ?? data.roomId, 'Новый номер');
      const moveIn = parseDate(data.move_in ?? data.moveIn, 'Дата переселения');
      const today = clock.today();
      if (moveIn !== today) throw badRequest('Переселение оформляется на сегодняшнюю дату (фиксируется фактический переезд)');
      const periods = bookingPeriodsRaw(id);
      const open = periods.filter((p) => !p.actual_check_out);
      if (!open.length) throw conflict('Нет открытого периода проживания', 'invalid_state');
      const last = open[open.length - 1];
      if (moveIn >= last.planned_check_out) throw badRequest(`Дата переселения (${moveIn}) должна быть раньше даты выезда (${last.planned_check_out})`);
      const newRoom = db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
      if (!newRoom) throw badRequest('Новый номер не найден');
      if (newRoom.archived) throw conflict(`Номер ${newRoom.code} находится в архиве`, 'room_archived');
      if (newRoom.id === last.room_id) throw conflict(`Бронь уже проживает в номере ${newRoom.code}`, 'same_room');
      if (newRoom.housekeeping !== 'ready') throw conflict(`Номер ${newRoom.code} не готов к заселению (требует уборки)`, 'room_not_ready');
      if (b.guests_count > newRoom.capacity) throw badRequest(`Число гостей (${b.guests_count}) превышает вместимость номера ${newRoom.code} (${newRoom.capacity})`);
      const block = overlappingBlocks(newRoom.id, moveIn, last.planned_check_out);
      if (block.length) throw conflict(`Номер ${newRoom.code} недоступен на ${block[0].start_date} — ${block[0].end_date} (${block[0].reason})`, 'room_blocked');
      const stay = roomActiveStay(newRoom.id);
      if (stay) throw conflict(`В номере ${newRoom.code} уже проживает бронь ${stay.code}`, 'room_occupied');
      const clash = overlappingPeriods(newRoom.id, moveIn, last.planned_check_out);
      if (clash.length) throw conflict(`Номер ${newRoom.code} пересекается с бронью ${clash[0].code} (${clash[0].planned_check_in} — ${clash[0].planned_check_out})`, 'room_busy');
      let price = last.price_per_night;
      if (data.price_per_night !== undefined && data.price_per_night !== null && data.price_per_night !== '') {
        price = parseRublesToKopecks(data.price_per_night, 'Согласованная цена');
      } else if (data.use_room_price) {
        price = newRoom.base_price;
      }
      const before = bookingFinancials(id).total;
      const now = nowStamp();
      db.prepare('UPDATE stay_periods SET planned_check_out = ?, actual_check_out = ?, updated_at = ? WHERE id = ?').run(moveIn, `${moveIn}T${now.slice(11)}`, now, last.id);
      db.prepare(
        `INSERT INTO stay_periods (booking_id, room_id, planned_check_in, planned_check_out, actual_check_in, price_per_night, original_price, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, newRoom.id, moveIn, last.planned_check_out, `${moveIn}T${now.slice(11)}`, price, price, now, now);
      db.prepare("UPDATE rooms SET housekeeping = 'dirty', updated_at = ? WHERE id = ?").run(now, last.room_id);
      db.prepare('UPDATE bookings SET updated_at = ? WHERE id = ?').run(now, id);
      const after = bookingFinancials(id).total;
      writeAudit(actor, 'booking.relocate', 'booking', id, b.code, null, {
        'Переселение': { from_room: last.room_code, to_room: newRoom.code, date: moveIn }, 'Цена ночи': { before: last.price_per_night, after: price },
        'Начислено': { before, after }, 'Готовность прежнего номера': { before: 'ready', after: 'dirty' },
      });
      return bookingOut(bookingRow(id), { withDetails: true });
    });
  }

  // ---------- Оплаты и возвраты ----------
  function createPayment(actor, bookingId, data) {
    assertReception(actor, 'внесение оплаты');
    return withTransaction(db, () => {
      const b = bookingRow(bookingId);
      const kind = data.kind || 'payment';
      if (kind !== 'payment' && kind !== 'refund') throw badRequest('Не указан тип операции');
      const amount = parseRublesToKopecks(data.amount, kind === 'refund' ? 'Сумма возврата' : 'Сумма оплаты');
      if (amount <= 0) throw badRequest('Сумма должна быть больше нуля');
      if (!METHODS[data.method]) throw badRequest('Укажите способ оплаты: наличные, карта или банковский перевод');
      let paidAt = data.paid_at ?? data.paidAt;
      if (!paidAt) paidAt = clock.today();
      paidAt = parseDate(paidAt, 'Дата операции');
      const comment = str(data.comment).slice(0, 300);
      if (kind === 'refund') {
        if (b.status === 'cancelled') {
          // возврат по отменённой брони допустим — деньги нужно вернуть гостю
        }
        const fin = bookingFinancials(bookingId);
        const net = fin.balance.net;
        if (amount > net) {
          throw conflict(`Возврат ${formatKopecks(amount)} превышает внесённую сумму за вычетом предыдущих возвратов (${formatKopecks(net)})`, 'refund_exceeds_paid');
        }
      }
      const now = nowStamp();
      const r = db.prepare('INSERT INTO payments (booking_id, kind, amount, method, paid_at, comment, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(bookingId, kind, amount, data.method, paidAt, comment, actor.id, now);
      const id = Number(r.lastInsertRowid);
      writeAudit(actor, kind === 'refund' ? 'payment.refund' : 'payment.create', 'payment', id, b.code, null, {
        kind, amount, method: METHODS[data.method], paid_at: paidAt, comment,
      });
      const out = bookingOut(bookingRow(bookingId), { withDetails: true });
      out.payment = { id, kind, amount, method: data.method, paid_at: paidAt, comment };
      return out;
    });
  }

  // ---------- Списки с фильтрами ----------
  function listBookings(filters = {}) {
    const where = [];
    const params = [];
    const q = str(filters.q ?? filters.search);
    if (q) {
      const like = `%${likeEscape(q)}%`;
      where.push("(b.code LIKE ? ESCAPE '\\' OR g.full_name LIKE ? ESCAPE '\\' OR g.phone LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    if (filters.status) {
      const list = String(filters.status).split(',').filter(Boolean);
      if (list.some((s) => !STATUSES[s])) throw badRequest('Недопустимый статус в фильтре');
      where.push(`b.status IN (${list.map(() => '?').join(',')})`); params.push(...list);
    }
    if (filters.room_id || filters.category_id) {
      const sub = [];
      const sp = [];
      if (filters.room_id) { sub.push('sp.room_id = ?'); sp.push(intValue(filters.room_id, 'Номер')); }
      if (filters.category_id) { sub.push('r.category_id = ?'); sp.push(intValue(filters.category_id, 'Категория')); }
      where.push(`EXISTS (SELECT 1 FROM stay_periods sp JOIN rooms r ON r.id = sp.room_id WHERE sp.booking_id = b.id AND ${sub.join(' AND ')})`);
      params.push(...sp);
    }
    if (filters.from || filters.to) {
      const from = filters.from ? parseDate(filters.from, 'Период с') : '0000-01-01';
      const to = filters.to ? parseDate(filters.to, 'Период по') : '9999-12-31';
      where.push('EXISTS (SELECT 1 FROM stay_periods sp WHERE sp.booking_id = b.id AND sp.planned_check_in < ? AND sp.planned_check_out > ?)');
      params.push(to, from);
    }
    const sql = `SELECT b.*, g.full_name AS guest_name, g.phone AS guest_phone, u.full_name AS created_by_name
       FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN users u ON u.id = b.created_by
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY b.created_at DESC, b.id DESC`;
    return db.prepare(sql).all(...params).map((r) => bookingOut(r));
  }

  // ---------- Сегодняшняя смена ----------
  function arrivalsDepartures(date) {
    const d = parseDate(date, 'Дата');
    const arr = db.prepare(
      `SELECT sp.*, b.code, b.status, b.guests_count, g.full_name AS guest_name, r.code AS room_code
       FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id JOIN guests g ON g.id = b.guest_id JOIN rooms r ON r.id = sp.room_id
       WHERE b.status IN ('new','confirmed') AND sp.planned_check_in = ? ORDER BY r.code`
    ).all(d).map((p) => ({ period_id: p.id, booking_id: p.booking_id, code: p.code, status: p.status, guest_name: p.guest_name, guests_count: p.guests_count, room_id: p.room_id, room_code: p.room_code, check_in: p.planned_check_in, check_out: p.planned_check_out, price_per_night: p.price_per_night }));
    const dep = db.prepare(
      `SELECT sp.*, b.code, b.status, b.guests_count, g.full_name AS guest_name, r.code AS room_code
       FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id JOIN guests g ON g.id = b.guest_id JOIN rooms r ON r.id = sp.room_id
       WHERE b.status = 'checked_in' AND sp.actual_check_out IS NULL AND sp.planned_check_out <= ? ORDER BY r.code`
    ).all(d).map((p) => ({ period_id: p.id, booking_id: p.booking_id, code: p.code, status: p.status, guest_name: p.guest_name, guests_count: p.guests_count, room_id: p.room_id, room_code: p.room_code, check_in: p.planned_check_in, check_out: p.planned_check_out, due: p.planned_check_out < d, price_per_night: p.price_per_night }));
    const staying = db.prepare(
      `SELECT sp.*, b.code, b.status, b.guests_count, g.full_name AS guest_name, r.code AS room_code
       FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id JOIN guests g ON g.id = b.guest_id JOIN rooms r ON r.id = sp.room_id
       WHERE b.status = 'checked_in' AND sp.actual_check_out IS NULL ORDER BY r.code`
    ).all().map((p) => ({ period_id: p.id, booking_id: p.booking_id, code: p.code, status: p.status, guest_name: p.guest_name, guests_count: p.guests_count, room_id: p.room_id, room_code: p.room_code, check_in: p.planned_check_in, check_out: p.planned_check_out, actual_check_in: p.actual_check_in, price_per_night: p.price_per_night }));
    const expectedOut = db.prepare(
      `SELECT sp.*, b.code, b.status, g.full_name AS guest_name, r.code AS room_code
       FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id JOIN guests g ON g.id = b.guest_id JOIN rooms r ON r.id = sp.room_id
       WHERE b.status IN ('new','confirmed') AND sp.planned_check_out = ? ORDER BY r.code`
    ).all(d).map((p) => ({ period_id: p.id, booking_id: p.booking_id, code: p.code, status: p.status, guest_name: p.guest_name, room_code: p.room_code, check_out: p.planned_check_out }));
    const rooms = listRooms();
    const occ = activeStayRoomIds();
    const blocksToday = listBlocks({ from: d, to: addDays(d, 1) });
    const dirtyRooms = rooms.filter((r) => !r.archived && !r.active_block && r.housekeeping === 'dirty' && !occ.has(r.id));
    return { date: d, arrivals: arr, departures: dep, staying, expected_departures: expectedOut, rooms: rooms.map((r) => ({ ...r, occupied: occ.has(r.id) })), blocks: blocksToday, dirty_rooms: dirtyRooms };
  }

  // ---------- Состояние номеров ----------
  function roomStates() {
    const rooms = listRooms();
    const today = clock.today();
    const stays = db.prepare(
      `SELECT sp.*, b.code, b.guests_count, g.full_name AS guest_name FROM stay_periods sp
       JOIN bookings b ON b.id = sp.booking_id
       JOIN guests g ON g.id = b.guest_id WHERE b.status = 'checked_in' AND sp.actual_check_out IS NULL`
    ).all();
    const stayByRoom = new Map();
    for (const s of stays) stayByRoom.set(s.room_id, s);
    const nextBookings = db.prepare(
      `SELECT sp.room_id, sp.planned_check_in, sp.planned_check_out, b.code FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id
       WHERE b.status IN ('new','confirmed') AND sp.planned_check_out > ? ORDER BY sp.planned_check_in`
    ).all(today);
    const nextByRoom = new Map();
    for (const n of nextBookings) if (!nextByRoom.has(n.room_id)) nextByRoom.set(n.room_id, n);
    const blocks = listBlocks({ from: today, to: null });
    const blockByRoom = new Map();
    for (const b of blocks) {
      const cur = blockByRoom.get(b.room_id);
      if (!cur || b.start_date < cur.start_date) blockByRoom.set(b.room_id, b);
    }
    return rooms.map((r) => {
      const stay = stayByRoom.get(r.id) || null;
      const block = blockByRoom.get(r.id) || null;
      let status;
      if (r.archived) status = 'archived';
      else if (stay) status = 'occupied';
      else if (block && block.start_date <= today) status = block.type === 'repair' ? 'repair' : 'other';
      else if (r.housekeeping === 'dirty') status = 'dirty';
      else status = 'ready';
      return {
        ...r, status,
        stay: stay ? { booking_id: stay.booking_id, code: stay.code, guest_name: stay.guest_name, guests_count: stay.guests_count, check_in: stay.planned_check_in, check_out: stay.planned_check_out, actual_check_in: stay.actual_check_in } : null,
        block: block ? { id: block.id, start_date: block.start_date, end_date: block.end_date, type: block.type, reason: block.reason } : null,
        next_booking: nextByRoom.get(r.id) || null,
      };
    });
  }

  // ---------- Календарь ----------
  function calendar({ from, to }) {
    const startRange = parseDate(from, 'Начало периода');
    const endRange = parseDate(to, 'Окончание периода');
    if (endRange <= startRange) throw badRequest('Конец периода должен быть позже начала');
    const days = nightsBetween(startRange, endRange);
    if (days > 92) throw badRequest('Слишком большой период календаря (максимум 92 дня)');
    const dates = nightsOf(startRange, endRange);
    const rooms = db.prepare('SELECT id, code, category_id, archived, housekeeping FROM rooms ORDER BY archived, code').all();
    const periods = db.prepare(
      `SELECT sp.id, sp.booking_id, sp.room_id, sp.planned_check_in, sp.planned_check_out, sp.actual_check_out, sp.price_per_night, b.code, b.status, b.guest_id, g.full_name AS guest_name
       FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id JOIN guests g ON g.id = b.guest_id
       WHERE b.status IN ${ACTIVE_SQL} AND sp.planned_check_in < ? AND sp.planned_check_out > ? ORDER BY sp.planned_check_in, sp.id`
    ).all(endRange, startRange);
    const blocks = db.prepare(
      "SELECT rb.* FROM room_blocks rb WHERE rb.cancelled_at IS NULL AND rb.start_date < ? AND rb.end_date > ? ORDER BY rb.start_date"
    ).all(endRange, startRange);
    const rows = rooms.map((room) => {
      const cells = dates.map((d) => {
        const b = blocks.find((bl) => bl.room_id === room.id && bl.start_date <= d && d < bl.end_date);
        if (b) return { kind: b.type, block_id: b.id, label: BLOCK_TYPES[b.type], reason: b.reason };
        // действующий период: в т.ч. выехавший сегодня (actual_check_out = d) ещё занимает ночь d-1, а ночь d уже свободна
        const p = periods.find((sp) => sp.room_id === room.id && sp.planned_check_in <= d && d < (sp.actual_check_out ? sp.actual_check_out.slice(0, 10) : sp.planned_check_out));
        if (p) return { kind: 'booking', booking_id: p.booking_id, code: p.code, status: p.status, guest_name: p.guest_name, check_in: p.planned_check_in, check_out: p.planned_check_out };
        return { kind: 'free' };
      });
      return { room_id: room.id, code: room.code, archived: Boolean(room.archived), housekeeping: room.housekeeping, cells };
    });
    return { from: startRange, to: endRange, dates, rooms: rows, blocks: blocks.map((b) => ({ ...b })) };
  }

  // ---------- Отчёты ----------
  function periodStats(from, to) {
    if (to <= from) throw badRequest('Конец периода должен быть позже начала');
    const fromD = parseDate(from, 'Начало периода');
    const toD = parseDate(to, 'Окончание периода');
    const today = clock.today();
    const days = nightsBetween(fromD, toD);
    const rooms = db.prepare('SELECT r.*, c.name AS category_name, COALESCE(r.archived_at, r.created_at) AS room_start FROM rooms r JOIN categories c ON c.id = r.category_id ORDER BY r.code').all();
    // Все ночи в отчёте
    const dates = nightsOf(fromD, toD);
    const dateIndex = new Map(dates.map((d, i) => [d, i]));
    const blocks = db.prepare('SELECT * FROM room_blocks WHERE cancelled_at IS NULL AND start_date < ? AND end_date > ?').all(toD, fromD);
    const allPeriods = db.prepare(
      `SELECT sp.*, b.code, b.status FROM stay_periods sp JOIN bookings b ON b.id = sp.booking_id
       WHERE b.status != 'cancelled' AND sp.planned_check_in < ? AND (sp.actual_check_in IS NULL OR substr(sp.actual_check_in,1,10) < ?)`
    ).all(toD, toD);
    const realizedPeriods = allPeriods.filter((p) => p.actual_check_in && p.actual_check_in.slice(0, 10) <= today);
    const perRoom = new Map(rooms.map((r) => [r.id, { id: r.id, code: r.code, category: r.category_name, archived: Boolean(r.archived), available: 0, occupied: 0, blocked: 0, load: null }]));
    for (const room of rooms) {
      const acc = perRoom.get(room.id);
      for (const d of dates) {
        if (room.archived && d >= room.room_start.slice(0, 10)) continue; // архивный номер не даёт доступных суток после архивации
        if (blocks.some((b) => b.room_id === room.id && b.start_date <= d && d < b.end_date)) { acc.blocked += 1; continue; }
        acc.available += 1;
      }
    }
    // Фактическая занятость: ночь d занята, если период фактически заселён не позже d и d < дата освобождения (фактическая или плановая)
    const occupiedKey = new Set();
    for (const p of realizedPeriods) {
      const inDate = p.actual_check_in.slice(0, 10);
      const endDate = endOfOccupancy(p, today);
      for (let d = inDate; d < endDate; d = addDays(d, 1)) {
        if (!dateIndex.has(d)) continue;
        const key = `${p.room_id}|${d}`;
        if (occupiedKey.has(key)) continue;
        occupiedKey.add(key);
        perRoom.get(p.room_id).occupied += 1;
      }
    }
    // Плановая занятость (справочно): все брони, кроме отменённых и завершённых до начала периода
    const planKey = new Set();
    for (const p of allPeriods) {
      if (p.status === 'cancelled') continue;
      const endDate = p.actual_check_out ? (p.actual_check_out.slice(0, 10) < p.planned_check_out ? p.actual_check_out.slice(0, 10) : p.planned_check_out) : p.planned_check_out;
      for (let d = p.planned_check_in; d < endDate; d = addDays(d, 1)) {
        if (!dateIndex.has(d)) continue;
        const key = `${p.room_id}|${d}`;
        if (blocks.some((b) => b.room_id === p.room_id && b.start_date <= d && d < b.end_date)) continue;
        planKey.add(key);
      }
    }
    const rows = [...perRoom.values()].map((r) => ({ ...r, load: r.available > 0 ? (r.occupied / r.available) * 100 : null }));
    const totalAvailable = rows.reduce((s, r) => s + r.available, 0);
    const totalOccupied = rows.reduce((s, r) => s + r.occupied, 0);
    const totalBlocked = rows.reduce((s, r) => s + r.blocked, 0);
    return {
      from: fromD, to: toD, days, dates,
      rooms: rows,
      totals: { room_days: rows.length * days, available: totalAvailable, occupied: totalOccupied, blocked: totalBlocked, plan_occupied: planKey.size, load: totalAvailable > 0 ? (totalOccupied / totalAvailable) * 100 : null },
    };
  }

  /** Дата освобождения номера периодом (для фактической занятости). */
  function endOfOccupancy(p, today) {
    if (p.actual_check_out) return p.actual_check_out.slice(0, 10);
    if (p.planned_check_out <= today) return p.planned_check_out; // проживание ещё не завершено, но плановый выезд наступил — считаем ночи по плану до сегодня
    return addDays(today, 1) < p.planned_check_out ? addDays(today, 1) : p.planned_check_out;
  }

  function buildReport(from, to) {
    const f = parseDate(from, 'Начало периода');
    const t = parseDate(to, 'Окончание периода');
    if (t <= f) throw badRequest('Конец периода должен быть позже начала');
    if (nightsBetween(f, t) > 3660) throw badRequest('Слишком длинный период отчёта');
    const stats = periodStats(f, t);
    // Брони с пересечением периода
    const bookingRows = db.prepare(
      `SELECT DISTINCT b.*, g.full_name AS guest_name, g.phone AS guest_phone, u.full_name AS created_by_name
       FROM bookings b JOIN guests g ON g.id = b.guest_id JOIN users u ON u.id = b.created_by
       WHERE EXISTS (SELECT 1 FROM stay_periods sp WHERE sp.booking_id = b.id AND sp.planned_check_in < ? AND sp.planned_check_out > ?)
       ORDER BY b.id`
    ).all(t, f);
    const bookings = bookingRows.map((b) => {
      const o = bookingOut(b);
      const realized = db.prepare('SELECT 1 AS x FROM stay_periods WHERE booking_id = ? AND actual_check_in IS NOT NULL').get(b.id);
      const inPeriod = db.prepare("SELECT 1 AS x FROM stay_periods WHERE booking_id = ? AND planned_check_in < ? AND planned_check_out > ?").get(b.id, t, f);
      return { ...o, realized: Boolean(realized), in_period: Boolean(inPeriod) };
    });
    const bookingCounts = {};
    for (const s of Object.keys(STATUSES)) bookingCounts[s] = bookings.filter((b) => b.status === s).length;
    const ops = db.prepare(
      `SELECT p.*, b.code, b.status AS booking_status, g.full_name AS guest_name, u.full_name AS created_by_name
       FROM payments p JOIN bookings b ON b.id = p.booking_id JOIN guests g ON g.id = b.guest_id JOIN users u ON u.id = p.created_by
       WHERE p.paid_at >= ? AND p.paid_at < ? ORDER BY p.paid_at, p.id`
    ).all(f, t).map((p) => ({ id: p.id, booking_id: p.booking_id, booking_code: p.code, kind: p.kind, amount: p.amount, method: p.method, method_label: METHODS[p.method], paid_at: p.paid_at, comment: p.comment, guest_name: p.guest_name, created_by_name: p.created_by_name }));
    const payments = ops.filter((o) => o.kind === 'payment');
    const refunds = ops.filter((o) => o.kind === 'refund');
    const totalPayments = payments.reduce((s, p) => s + p.amount, 0);
    const totalRefunds = refunds.reduce((s, p) => s + p.amount, 0);
    // Задолженности: все брони, у которых начислено больше внесённого (за вычетом возвратов)
    const allBookings = db.prepare(
      `SELECT b.id, b.code, b.status, b.guest_id, b.guests_count, g.full_name AS guest_name FROM bookings b JOIN guests g ON g.id = b.guest_id ORDER BY b.id`
    ).all();
    const debts = [];
    for (const b of allBookings) {
      if (b.status === 'cancelled') continue;
      const fin = bookingFinancials(b.id);
      if (fin.balance.debt > 0) debts.push({ booking_id: b.id, code: b.code, status: b.status, guest_name: b.guest_name, total: fin.total, paid: fin.balance.paid, refunded: fin.balance.refunded, net: fin.balance.net, debt: fin.balance.debt });
    }
    const overdueDebts = debts.filter((d) => {
      const row = db.prepare('SELECT MIN(sp.planned_check_out) AS m FROM stay_periods sp WHERE sp.booking_id = ?').get(d.booking_id);
      return d.status === 'checked_out' || (row && row.m < clock.today());
    });
    return {
      from: f, to: t, days: stats.days,
      occupancy: { rooms: stats.rooms, totals: stats.totals },
      bookings: { counts: bookingCounts, total: bookings.length, list: bookings },
      payments: { list: payments, total: totalPayments, count: payments.length },
      refunds: { list: refunds, total: totalRefunds, count: refunds.length },
      debts: { list: debts, total: debts.reduce((s, d) => s + d.debt, 0), overdue: overdueDebts.map((d) => d.booking_id) },
    };
  }

  // ---------- Журнал ----------
  function listAudit(filters = {}) {
    const where = [];
    const params = [];
    if (filters.from) { where.push('at >= ?'); params.push(`${parseDate(filters.from, 'Дата с')}T00:00:00`); }
    if (filters.to) { where.push('at <= ?'); params.push(`${parseDate(filters.to, 'Дата по')}T23:59:59`); }
    if (filters.user_id) { where.push('user_id = ?'); params.push(intValue(filters.user_id, 'Сотрудник')); }
    if (filters.entity_type) { where.push('entity_type = ?'); params.push(str(filters.entity_type)); }
    if (filters.entity_id) { where.push('entity_id = ?'); params.push(str(filters.entity_id)); }
    let limit = 500;
    if (filters.limit) limit = intValue(filters.limit, 'Лимит', { min: 1, max: 2000 });
    const rows = db.prepare(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${limit}`).all(...params);
    return rows.filter((r) => {
      if (filters.entity_label && !String(r.entity_label || '').toLowerCase().includes(str(filters.entity_label).toLowerCase())) return false;
      return true;
    }).map((r) => ({
      id: r.id, at: r.at, user_id: r.user_id, user_login: r.user_login, user_role: r.user_role, action: r.action,
      entity_type: r.entity_type, entity_id: r.entity_id, entity_label: r.entity_label,
      old_value: parseJson(r.old_value), new_value: parseJson(r.new_value), details: parseJson(r.details),
    }));
  }

  function auditForEntity(entityType, entityId) {
    return db.prepare('SELECT * FROM audit_log WHERE entity_type = ? AND entity_id = ? ORDER BY id DESC LIMIT 200').all(entityType, String(entityId)).map((r) => ({
      id: r.id, at: r.at, user_login: r.user_login, action: r.action, entity_type: r.entity_type, entity_id: r.entity_id, entity_label: r.entity_label,
      old_value: parseJson(r.old_value), new_value: parseJson(r.new_value),
    }));
  }

  function auditActions() {
    return db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all().map((r) => r.action);
  }
  function auditEntities() {
    return db.prepare('SELECT DISTINCT entity_type FROM audit_log ORDER BY entity_type').all().map((r) => r.entity_type);
  }

  return {
    clock, db,
    writeAudit,
    listRoles, listUsers, getUser, createUser, updateUser, createSession, authenticate, revokeSession, logout, loginWithPassword,
    listCategories, getCategory, createCategory, updateCategory,
    listRooms, getRoom, createRoom, updateRoom, setHousekeeping,
    listBlocks, createBlock, cancelBlock,
    listGuests, getGuest, createGuest, updateGuest, guestBookings,
    listBookings, getBooking, createBooking, updateBooking, confirmBooking, cancelBooking,
    checkIn, checkOut, extendBooking, relocateBooking, createPayment,
    availability, arrivalsDepartures, roomStates, calendar, buildReport, periodStats, checkOutQuote,
    listAudit, auditForEntity, auditActions, auditEntities,
  };
}
