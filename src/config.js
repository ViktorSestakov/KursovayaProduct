// Конфигурация приложения, работа с текущим временем гостиницы (Екатеринбург).
// Все даты проживания — календарные строки YYYY-MM-DD, без привязки к UTC-полуночи.
// Тесты могут зафиксировать "сегодня"/"сейчас", передав фиксированную дату через
// createClock({ fixedNow: 'YYYY-MM-DD' }) и передав часы в createApp({ clock }).

export const HOTEL_TIME_ZONE = 'Asia/Yekaterinburg';

const pad2 = (n) => String(n).padStart(2, '0');

export function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function addDays(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Количество ночей между двумя календарными датами (end > start). */
export function nightsBetween(start, end) {
  const [y1, m1, d1] = start.split('-').map(Number);
  const [y2, m2, d2] = end.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

/** Локальные дата и время в часовом поясе гостиницы. */
export function localParts(date = new Date(), timeZone = HOTEL_TIME_ZONE) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}:${parts.second}`;
  return { day, time, iso: `${day}T${time}` };
}

/**
 * Часы приложения. По умолчанию используется реальное время.
 * fixedNow — календарная дата (YYYY-MM-DD) гостиницы для детерминированных тестов.
 */
export function createClock({ fixedNow = null, now = null } = {}) {
  const realNow = now ? () => new Date(now) : () => new Date();
  return {
    fixed: Boolean(fixedNow || now),
    now() {
      return realNow();
    },
    /**
     * Календарная дата и время в формате YYYY-MM-DDTHH:MM:SS для меток времени.
     * При фиксированной дате время берётся из реального момента, а дата — из fixedNow.
     */
    stamp() {
      const p = localParts(realNow());
      const day = fixedNow || p.day;
      return `${day}T${p.time}`;
    },
    today() {
      return fixedNow || localParts(realNow()).day;
    },
  };
}

export function loadConfig(env = process.env) {
  const port = Number(env.PORT || 3081);
  const dbPath = env.DB_PATH || env.HOTEL_DB || 'data/hotel.sqlite';
  const host = env.HOST || '127.0.0.1';
  return {
    port: Number.isFinite(port) ? port : 3081,
    host,
    dbPath,
    publicDir: env.PUBLIC_DIR || null,
    // Срок жизни сессии в часах.
    sessionTtlHours: Number(env.SESSION_TTL_HOURS || 12),
    // По умолчанию разрешены запросы только с того же хоста (Origin проверяется отдельно).
    allowedHosts: env.ALLOWED_HOSTS ? env.ALLOWED_HOSTS.split(',').map((s) => s.trim()) : null,
    fixedNow: env.FIXED_NOW || null,
  };
}
