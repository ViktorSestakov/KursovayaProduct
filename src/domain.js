// Предметные правила: деньги, календарные интервалы, переходы состояний, расчёт стоимости.
// Модуль не обращается к БД — только чистые функции, чтобы правила были проверяемы отдельно.

import { addDays, isValidDate, nightsBetween } from './config.js';

export const METHODS = {
  cash: 'Наличные',
  card: 'Карта',
  bank_transfer: 'Банковский перевод',
};

export const BLOCK_TYPES = {
  repair: 'Ремонт',
  other: 'Иная недоступность',
};

export const STATUSES = {
  new: 'Оформлено',
  confirmed: 'Подтверждено',
  checked_in: 'Заселено',
  checked_out: 'Завершено',
  cancelled: 'Отменено',
};

export const ROLES = { admin: 'Администратор', reception: 'Служба приёма', manager: 'Руководитель' };

export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) => new AppError(400, 'validation', message, details);
export const unauthenticated = (message = 'Требуется вход') => new AppError(401, 'unauthenticated', message);
export const forbidden = (message = 'Недостаточно прав для выполнения операции') => new AppError(403, 'forbidden', message);
export const notFound = (message = 'Запись не найдена') => new AppError(404, 'not_found', message);
export const conflict = (message, code = 'conflict', details) => new AppError(409, code, message, details);

/** Строгий неотрицательный/любой целочисленный разбор из JSON-значения. */
export function intValue(value, field, { min = null, max = null } = {}) {
  let n = value;
  if (typeof n === 'string' && /^-?\d+$/.test(n.trim())) n = Number(n.trim());
  if (typeof n !== 'number' || !Number.isInteger(n)) {
    throw badRequest(`Поле «${field}» должно быть целым числом`);
  }
  if (min !== null && n < min) throw badRequest(`Поле «${field}» не может быть меньше ${min}`);
  if (max !== null && n > max) throw badRequest(`Поле «${field}» не может быть больше ${max}`);
  return n;
}

/** Денежная сумма: рубли в целых копейках. Принимает целое число рублей или строку «2500» / «2500,50». */
export function parseRublesToKopecks(value, field = 'Сумма', { min = 0 } = {}) {
  let kopecks;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw badRequest(`Поле «${field}» должно быть указано в целых рублях`);
    kopecks = value * 100;
  } else if (typeof value === 'string') {
    const s = value.trim().replace(/\s/g, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) throw badRequest(`Поле «${field}» должно быть числом в рублях (до 2 знаков после запятой)`);
    const [rub, kop = ''] = s.split('.');
    kopecks = Number(rub) * 100 + Number(kop.padEnd(2, '0'));
  } else {
    throw badRequest(`Поле «${field}» должно быть числом`);
  }
  if (!Number.isSafeInteger(kopecks)) throw badRequest(`Поле «${field}» слишком велико`);
  if (kopecks < min) throw badRequest(`Поле «${field}» не может быть отрицательным`);
  return kopecks;
}

export function formatKopecks(kopecks) {
  if (kopecks === null || kopecks === undefined) return '—';
  const sign = kopecks < 0 ? '-' : '';
  const abs = Math.abs(kopecks);
  const rub = Math.floor(abs / 100);
  const kop = abs % 100;
  const grouped = String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${sign}${grouped}${kop ? ',' + String(kop).padStart(2, '0') : ''} ₽`;
}

export function parseDate(value, field = 'Дата') {
  if (!isValidDate(value)) throw badRequest(`Поле «${field}» должно быть датой в формате ГГГГ-ММ-ДД`);
  return value;
}

/** Проверка периода [start, end): end строго позже start. */
export function normalizeRange(start, end, { startField = 'Заезд', endField = 'Выезд' } = {}) {
  parseDate(start, startField);
  parseDate(end, endField);
  if (end <= start) throw badRequest(`Дата «${endField}» должна быть строго позже даты «${startField}»`);
  if (nightsBetween(start, end) > 3650) throw badRequest('Период слишком длинный');
  return { start, end };
}

/** Пересечение полуинтервалов [startA, endA) и [startB, endB): startA < endB && endA > startB. */
export function overlaps(a, b) {
  return a.start < b.end && a.end > b.start;
}

/** Пересечение с границами отчёта [from, to). */
export function clampRange(range, from, to) {
  const start = range.start > from ? range.start : from;
  const end = range.end < to ? range.end : to;
  return start < end ? { start, end } : null;
}

/** Ночные даты периода [start, end): start, start+1, ..., end-1. */
export function nightsOf(start, end) {
  const out = [];
  for (let d = start; d < end; d = addDays(d, 1)) out.push(d);
  return out;
}

export const BOOKING_TRANSITIONS = {
  new: ['confirmed', 'checked_in', 'cancelled'],
  confirmed: ['checked_in', 'cancelled'],
  checked_in: ['checked_out'],
  checked_out: [],
  cancelled: [],
};

export function canTransition(from, to) {
  return (BOOKING_TRANSITIONS[from] || []).includes(to);
}

/**
 * Расчёт стоимости брони по периодам размещения.
 * period: { id, roomId, checkIn, checkOut, pricePerNight } — ночи [checkIn, checkOut).
 */
export function calculateTotal(periods) {
  const items = periods.map((p) => {
    const nights = nightsBetween(p.checkIn, p.checkOut);
    if (nights <= 0) throw badRequest('Выезд должен быть строго позже заезда');
    return { periodId: p.id, roomId: p.roomId, checkIn: p.checkIn, checkOut: p.checkOut, nights, pricePerNight: p.pricePerNight, amount: nights * p.pricePerNight };
  });
  return { items, total: items.reduce((s, i) => s + i.amount, 0) };
}

/** Финансовое состояние по операциям: начислено, внесено за вычетом возвратов, долг/переплата. */
export function calculateBalance(total, payments) {
  let paid = 0;
  let refunded = 0;
  for (const p of payments) {
    if (p.kind === 'payment') paid += p.amount;
    else if (p.kind === 'refund') refunded += p.amount;
  }
  const net = paid - refunded;
  const debt = Math.max(0, total - net);
  const overpay = Math.max(0, net - total);
  return { total, paid, refunded, net, debt, overpay };
}

export function roomStatusLabel(room, activeStay) {
  if (room.archived) return { code: 'archived', label: 'Архив', tone: 'muted' };
  if (activeStay) return { code: 'occupied', label: 'Занят', tone: 'danger' };
  if (room.housekeeping === 'dirty') return { code: 'dirty', label: 'Требует уборки', tone: 'warning' };
  return { code: 'ready', label: 'Готов', tone: 'ok' };
}
