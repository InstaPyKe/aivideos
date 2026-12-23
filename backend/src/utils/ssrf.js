/**
 * SSRF & Media URL validator.
 * Rejects non-HTTP(S) schemes, credentials in URLs, private/loopback/link-local
 * IP literals, cloud metadata endpoints, and (in Node.js) DNS records resolving
 * to private ranges unless explicitly allowlisted for local automated tests.
 */

const dnsCache = new Map();
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIPv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
  if (normalized.startsWith('fe80:')) return true; // link-local
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) return isPrivateIPv4(mapped);
  }
  return false;
}

function isIpLiteral(hostname) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return 'ipv4';
  if (hostname.includes(':')) return 'ipv6';
  return null;
}

export async function validateExternalMediaUrl(rawUrl, options = {}) {
  const { allowLocalhostForTests = false } = options;

  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { valid: false, reason: 'Invalid URL format' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, reason: 'Only http:// and https:// URLs are permitted' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'URLs with embedded credentials are not permitted' };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    return { valid: false, reason: 'URL hostname is missing' };
  }

  const isLocalTestHost = allowLocalhostForTests && (host === '127.0.0.1' || host === 'localhost');
  if (isLocalTestHost) {
    return { valid: true, url: parsed.toString() };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return { valid: false, reason: 'Local and internal hostnames are blocked for security (SSRF protection)' };
  }

  const ipType = isIpLiteral(host);
  if (ipType === 'ipv4' && isPrivateIPv4(host)) {
    return { valid: false, reason: 'Private or loopback IPv4 addresses are blocked (SSRF protection)' };
  }
  if (ipType === 'ipv6' && isPrivateIPv6(host)) {
    return { valid: false, reason: 'Private or loopback IPv6 addresses are blocked (SSRF protection)' };
  }

  // In Node.js runtime, verify DNS resolution does not point to private IP space (cached 5m per host for fast batch fetch)
  if (!ipType && typeof process !== 'undefined' && process.versions?.node) {
    const cached = dnsCache.get(host);
    if (cached && cached.expiresAt > Date.now()) {
      if (!cached.valid) return { valid: false, reason: cached.reason };
      return { valid: true, url: parsed.toString() };
    }
    try {
      const dns = await import('node:dns/promises');
      const records = await dns.lookup(host, { all: true });
      for (const rec of records) {
        if (rec.family === 4 && isPrivateIPv4(rec.address)) {
          const reason = 'Hostname resolved to a private IPv4 address (SSRF protection)';
          dnsCache.set(host, { valid: false, reason, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
          return { valid: false, reason };
        }
        if (rec.family === 6 && isPrivateIPv6(rec.address)) {
          const reason = 'Hostname resolved to a private IPv6 address (SSRF protection)';
          dnsCache.set(host, { valid: false, reason, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
          return { valid: false, reason };
        }
      }
      dnsCache.set(host, { valid: true, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
    } catch {
      return { valid: false, reason: 'Could not resolve media hostname via DNS' };
    }
  }

  return { valid: true, url: parsed.toString() };
}

export function sanitizePublicUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
