/**
 * Sliding-window in-memory rate limiter for API endpoints and platform requests.
 * Per-instance protection suitable for single-node local server and Worker isolates.
 */
export class RateLimiter {
  constructor() {
    this.buckets = new Map();
  }

  check(key, limit, windowMs = 60_000) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const entries = (this.buckets.get(key) || []).filter((ts) => ts > cutoff);

    if (entries.length >= limit) {
      const retryAfterMs = Math.max(1000, entries[0] + windowMs - now);
      this.buckets.set(key, entries);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    entries.push(now);
    this.buckets.set(key, entries);

    // Occasional cleanup to prevent unbounded growth
    if (this.buckets.size > 2000) {
      for (const [k, list] of this.buckets.entries()) {
        if (!list.length || list[list.length - 1] <= cutoff) {
          this.buckets.delete(k);
        }
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - entries.length),
      retryAfterSec: 0,
    };
  }
}

export function safeJsonParse(str, fallback = null) {
  if (str === null || str === undefined) return fallback;
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function clampNumber(val, min, max, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeText(input, maxLength = 4000) {
  if (input === null || input === undefined) return '';
  return String(input).replace(/\u0000/g, '').trim().slice(0, maxLength);
}

export function parseCookies(cookieHeader = '') {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

export function serializeCookie(name, value, options = {}) {
  const segments = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) segments.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.path) segments.push(`Path=${options.path}`);
  if (options.httpOnly) segments.push('HttpOnly');
  if (options.secure) segments.push('Secure');
  if (options.sameSite) segments.push(`SameSite=${options.sameSite}`);
  return segments.join('; ');
}
