// Pure Web-Standard JS helpers (ZERO node:* imports) shared by Deno Edge Functions and Node tests.

export function parseRetryAfterSec(headerValue, nowMs = Date.now(), fallbackSec = 3600) {
  if (headerValue == null) return fallbackSec;
  const raw = String(headerValue).trim();
  if (!raw) return fallbackSec;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    return Math.max(1, Math.ceil(Number(raw)));
  }
  const parsedMs = Date.parse(raw);
  if (!Number.isNaN(parsedMs)) {
    return Math.max(1, Math.ceil((parsedMs - nowMs) / 1000));
  }
  return fallbackSec;
}

export function istanbulDateString(nowInput = new Date()) {
  const dt = nowInput instanceof Date ? nowInput : new Date(nowInput);
  // Europe/Istanbul is permanently UTC+3 (no DST since 2016)
  const tr = new Date(dt.getTime() + 3 * 60 * 60 * 1000);
  return tr.toISOString().slice(0, 10);
}

export function isDeadlineExpiredIstanbul(deadlineIso, nowInput = new Date()) {
  const raw = String(deadlineIso || '').trim();
  if (!raw) return false;
  const nowMs = nowInput instanceof Date ? nowInput.getTime() : Date.parse(String(nowInput));
  if (Number.isNaN(nowMs)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const endOfDayIstanbulMs = Date.parse(`${raw}T23:59:59+03:00`);
    return nowMs > endOfDayIstanbulMs;
  }
  const explicitMs = Date.parse(raw);
  return !Number.isNaN(explicitMs) && nowMs > explicitMs;
}
