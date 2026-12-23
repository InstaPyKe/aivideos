/**
 * Frontend API client with automatic CSRF header injection and structured error handling.
 */

const API_BASE = (window.API_BASE_URL || '').replace(/\/+$/, '');
let csrfToken = null;

export function setCsrfToken(token) {
  csrfToken = token || null;
}

export function getApiUrl(path) {
  return `${API_BASE}${path}`;
}

export async function apiRequest(path, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
  }
  if (csrfToken && method !== 'GET' && method !== 'HEAD') {
    headers['X-CSRF-Token'] = csrfToken;
  }

  let response;
  try {
    response = await fetch(getApiUrl(path), {
      method,
      headers,
      credentials: 'include',
      body: body !== null ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ApiError('Unable to reach backend server. Ensure the backend API is running.', 0, 'NETWORK_ERROR');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(data.error || `Request failed (HTTP ${response.status})`, response.status, data.code || 'API_ERROR', data);
  }
  return data;
}

export class ApiError extends Error {
  constructor(message, status = 500, code = 'API_ERROR', details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Reliable clipboard copy with Clipboard API + legacy textarea fallback.
 */
export async function copyToClipboard(text) {
  const value = String(text || '');
  if (!value.trim()) {
    return { ok: false, error: 'Caption is empty.' };
  }

  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return { ok: true, method: 'clipboard-api' };
    } catch {
      // Fall through to execCommand fallback
    }
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) return { ok: true, method: 'execCommand-fallback' };
    return { ok: false, error: 'Browser blocked automatic clipboard access. Select the caption box and press Ctrl+C / Cmd+C.' };
  } catch {
    return { ok: false, error: 'Clipboard access failed. Select the caption text manually to copy.' };
  }
}
