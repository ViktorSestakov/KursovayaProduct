// Модульные проверки чистых предметных правил: деньги, интервалы, переходы, расчёт стоимости и баланса.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRublesToKopecks, formatKopecks, overlaps, clampRange, nightsOf, normalizeRange, calculateTotal, calculateBalance,
  canTransition, BOOKING_TRANSITIONS, intValue, AppError,
} from '../src/domain.js';
import { addDays, nightsBetween, isValidDate, createClock, localParts } from '../src/config.js';

test('U01 деньги: рубли → копейки, форматирование', () => {
  assert.equal(parseRublesToKopecks(2500), 250000);
  assert.equal(parseRublesToKopecks('2500'), 250000);
  assert.equal(parseRublesToKopecks('2500,50'), 250050);
  assert.equal(parseRublesToKopecks(' 2 500.5 '), 250050);
  assert.equal(parseRublesToKopecks('0'), 0);
  assert.throws(() => parseRublesToKopecks('-1'), AppError);
  assert.throws(() => parseRublesToKopecks('12,345'), AppError);
  assert.throws(() => parseRublesToKopecks('abc'), AppError);
  assert.throws(() => parseRublesToKopecks(12.5), AppError);
  assert.equal(formatKopecks(250000), '2 500 ₽');
  assert.equal(formatKopecks(250050), '2 500,50 ₽');
  assert.equal(formatKopecks(0), '0 ₽');
  assert.equal(formatKopecks(null), '—');
});

test('U02 календарные даты без сдвига часового пояса', () => {
  assert.ok(isValidDate('2026-12-31'));
  assert.equal(isValidDate('2026-02-29'), false);
  assert.equal(isValidDate('2026-13-01'), false);
  assert.equal(isValidDate('31.12.2026'), false);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(nightsBetween('2026-12-21', '2026-12-23'), 2);
  assert.equal(nightsBetween('2026-12-21', '2026-12-22'), 1);
  assert.deepEqual(nightsOf('2026-12-21', '2026-12-24'), ['2026-12-21', '2026-12-22', '2026-12-23']);
  // сегодня по часовому поясу гостиницы: в 20:00 UTC 31 декабря в Екатеринбурге уже 1 января
  assert.equal(localParts(new Date('2026-12-31T20:30:00Z'), 'Asia/Yekaterinburg').day, '2027-01-01');
  assert.equal(localParts(new Date('2026-12-31T18:59:00Z'), 'Asia/Yekaterinburg').day, '2026-12-31');
  // фиксированная дата для тестов
  const clock = createClock({ fixedNow: '2026-12-21' });
  assert.equal(clock.today(), '2026-12-21');
  assert.equal(clock.fixed, true);
  assert.match(clock.stamp(), /^2026-12-21T\d{2}:\d{2}:\d{2}$/);
});

test('U03 интервалы [start, end): пересечение и смежность', () => {
  const a = { start: '2026-12-20', end: '2026-12-22' };
  assert.equal(overlaps(a, { start: '2026-12-21', end: '2026-12-23' }), true); // одна общая ночь
  assert.equal(overlaps(a, { start: '2026-12-22', end: '2026-12-24' }), false); // смежные
  assert.equal(overlaps({ start: '2026-12-18', end: '2026-12-20' }, a), false); // смежные
  assert.equal(overlaps(a, { start: '2026-12-20', end: '2026-12-22' }), true); // тот же период
  assert.equal(overlaps({ start: '2026-12-21', end: '2026-12-22' }, a), true); // внутри
  assert.deepEqual(clampRange(a, '2026-12-21', '2026-12-30'), { start: '2026-12-21', end: '2026-12-22' });
  assert.deepEqual(clampRange(a, '2026-12-01', '2026-12-21'), { start: '2026-12-20', end: '2026-12-21' });
  assert.equal(clampRange(a, '2026-12-22', '2026-12-30'), null);
  assert.throws(() => normalizeRange('2026-12-22', '2026-12-22'), AppError);
  assert.throws(() => normalizeRange('2026-12-22', '2026-12-21'), AppError);
  assert.deepEqual(normalizeRange('2026-12-21', '2026-12-22'), { start: '2026-12-21', end: '2026-12-22' });
  assert.throws(() => intValue(1.5, 'x'), AppError);
  assert.throws(() => intValue(0, 'x', { min: 1 }), AppError);
  assert.equal(intValue('3', 'x', { min: 1 }), 3);
});

test('U04 расчёт стоимости и финансового состояния: пример главы 2', () => {
  // Две ночи по 2 500 ₽ и одна после переселения по 2 000 ₽ дают 7 000 ₽
  const calc = calculateTotal([
    { id: 1, roomId: 10, checkIn: '2026-12-21', checkOut: '2026-12-23', pricePerNight: 250000 },
    { id: 2, roomId: 11, checkIn: '2026-12-23', checkOut: '2026-12-24', pricePerNight: 200000 },
  ]);
  assert.equal(calc.total, 700000);
  assert.equal(calc.items[0].nights, 2);
  assert.equal(calc.items[1].nights, 1);
  // При оплате 8 000 ₽ переплата 1 000 ₽, после возврата 1 000 ₽ остаток нулевой
  let bal = calculateBalance(700000, [{ kind: 'payment', amount: 800000 }]);
  assert.equal(bal.debt, 0); assert.equal(bal.overpay, 100000); assert.equal(bal.net, 800000);
  bal = calculateBalance(700000, [{ kind: 'payment', amount: 800000 }, { kind: 'refund', amount: 100000 }]);
  assert.equal(bal.debt, 0); assert.equal(bal.overpay, 0); assert.equal(bal.net, 700000); assert.equal(bal.refunded, 100000);
  // Частичная оплата → долг
  bal = calculateBalance(700000, [{ kind: 'payment', amount: 300000 }]);
  assert.equal(bal.debt, 400000); assert.equal(bal.overpay, 0);
});

test('U05 переходы состояний строго по правилам', () => {
  assert.deepEqual(BOOKING_TRANSITIONS.new, ['confirmed', 'checked_in', 'cancelled']);
  assert.deepEqual(BOOKING_TRANSITIONS.confirmed, ['checked_in', 'cancelled']);
  assert.deepEqual(BOOKING_TRANSITIONS.checked_in, ['checked_out']);
  assert.deepEqual(BOOKING_TRANSITIONS.checked_out, []);
  assert.deepEqual(BOOKING_TRANSITIONS.cancelled, []);
  assert.equal(canTransition('new', 'confirmed'), true);
  assert.equal(canTransition('new', 'checked_in'), true);
  assert.equal(canTransition('new', 'checked_out'), false);
  assert.equal(canTransition('confirmed', 'new'), false);
  assert.equal(canTransition('checked_out', 'checked_in'), false);
  assert.equal(canTransition('cancelled', 'new'), false);
  for (const final of ['checked_out', 'cancelled']) for (const to of Object.keys(BOOKING_TRANSITIONS)) assert.equal(canTransition(final, to), false);
});
