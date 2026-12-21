// Аутентификация: пароли через node:crypto scrypt с индивидуальной солью,
// случайные идентификаторы сессий (в БД хранится только SHA-256 хеш токена),
// проверка Origin изменяющих запросов (защита от CSRF).

import { scryptSync, timingSafeEqual, randomBytes, createHash } from 'node:crypto';

const SCRYPT_KEYLEN = 64;
export const SESSION_COOKIE = 'hotel_session';

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const hash = scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex');
  return { hash, salt };
}

export function verifyPassword(password, salt, expectedHash) {
  try {
    const actual = scryptSync(String(password), salt, SCRYPT_KEYLEN);
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function newSessionToken() {
  return randomBytes(32).toString('hex');
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(val);
    } catch {
      out[name] = val;
    }
  }
  return out;
}

export function sessionCookie(token, { maxAgeSeconds = 0, secure = false } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/**
 * Проверка источника изменяющего запроса.
 * Если Origin/Referer присутствуют — их хост должен совпадать с Host запроса.
 * Для одного и того же приложения на loopback браузеры всегда передают Origin у POST/PUT/DELETE,
 * поэтому запрос без Origin из браузера от другого сайта отклоняется (мы требуем Origin
 * для небезопасных методов, кроме случаев, когда Origin отсутствует у не-браузерных клиентов
 * и запрос не содержит cookie аутентификации... см. requireOrigin).
 */
export function checkOrigin(req, { requireOrigin = false } = {}) {
  const host = req.headers.host || '';
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  if (!origin && !referer) return { ok: !requireOrigin, reason: requireOrigin ? 'missing_origin' : null };
  let sourceHost = null;
  try {
    sourceHost = new URL(origin || referer).host;
  } catch {
    return { ok: false, reason: 'bad_origin' };
  }
  if (sourceHost !== host) return { ok: false, reason: 'cross_origin' };
  return { ok: true };
}
