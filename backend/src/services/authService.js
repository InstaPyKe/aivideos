import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  randomId,
  randomToken,
  sha256Hex,
  timingSafeEqualHex,
  verifyPassword,
} from '../utils/crypto.js';
import { parseCookies, sanitizeText, serializeCookie } from '../utils/http.js';

export const SESSION_COOKIE_NAME = 'aivideos_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export async function logAudit(db, { userId = null, action, resourceType, resourceId = null, ip = null, userAgent = null, details = {} }) {
  try {
    await db.run(
      `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, ip_address, user_agent, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomId('aud'), userId, action, resourceType, resourceId, ip, userAgent, JSON.stringify(details)],
    );
  } catch (err) {
    console.error('[AuditLog] Failed to record audit log:', err.message);
  }
}

export async function registerUser(db, { email, username, password, ip, userAgent }) {
  const cleanEmail = sanitizeText(email, 160).toLowerCase();
  const cleanUsername = sanitizeText(username, 60);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, status: 400, error: 'Please provide a valid email address.' };
  }
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(cleanUsername)) {
    return { ok: false, status: 400, error: 'Username must be 3–32 characters (letters, numbers, _, ., -).' };
  }
  if (typeof password !== 'string' || password.length < 8) {
    return { ok: false, status: 400, error: 'Password must be at least 8 characters long.' };
  }

  const existing = await db.get(
    `SELECT id FROM users WHERE email = ? OR lower(username) = lower(?)`,
    [cleanEmail, cleanUsername],
  );
  if (existing) {
    return { ok: false, status: 409, error: 'An account with that email or username already exists.' };
  }

  // First user registered becomes admin so the application is immediately manageable
  const countRow = await db.get('SELECT COUNT(*) AS count FROM users');
  const role = !countRow || Number(countRow.count) === 0 ? 'admin' : 'user';

  const { hash, salt } = await hashPassword(password);
  const userId = randomId('usr');

  await db.run(
    `INSERT INTO users (id, email, username, password_hash, password_salt, role, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [userId, cleanEmail, cleanUsername, hash, salt, role],
  );

  await db.run(
    `INSERT OR IGNORE INTO user_preferences (id, user_id) VALUES (?, ?)`,
    [randomId('pref'), userId],
  );

  await logAudit(db, {
    userId,
    action: 'user_registered',
    resourceType: 'user',
    resourceId: userId,
    ip,
    userAgent,
    details: { role },
  });

  const session = await createSession(db, { userId, ip, userAgent });
  const user = await db.get('SELECT id, email, username, role, is_active, created_at FROM users WHERE id = ?', [userId]);
  return { ok: true, status: 201, user, session };
}

export async function loginUser(db, { identifier, password, ip, userAgent }) {
  const cleanId = sanitizeText(identifier, 160).toLowerCase();
  if (!cleanId || !password) {
    return { ok: false, status: 400, error: 'Email/username and password are required.' };
  }

  const user = await db.get(
    `SELECT id, email, username, password_hash, password_salt, role, is_active, created_at
     FROM users
     WHERE lower(email) = ? OR lower(username) = ?`,
    [cleanId, cleanId],
  );

  if (!user) {
    return { ok: false, status: 401, error: 'Invalid credentials.' };
  }
  if (!user.is_active) {
    return { ok: false, status: 403, error: 'This account has been deactivated by an administrator.' };
  }

  const valid = await verifyPassword(password, user.password_hash, user.password_salt);
  if (!valid) {
    await logAudit(db, {
      userId: user.id,
      action: 'login_failed',
      resourceType: 'user',
      resourceId: user.id,
      ip,
      userAgent,
    });
    return { ok: false, status: 401, error: 'Invalid credentials.' };
  }

  await db.run(`UPDATE users SET last_login_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`, [user.id]);
  const session = await createSession(db, { userId: user.id, ip, userAgent });

  await logAudit(db, {
    userId: user.id,
    action: 'login_success',
    resourceType: 'user',
    resourceId: user.id,
    ip,
    userAgent,
  });

  return {
    ok: true,
    status: 200,
    user: {
      id: user.id,
      email: user.email,
      username: user.username,
      role: user.role,
      is_active: user.is_active,
      created_at: user.created_at,
    },
    session,
  };
}

export async function createSession(db, { userId, ip, userAgent }) {
  const rawToken = randomToken(32);
  const tokenHash = await sha256Hex(rawToken);
  const csrfToken = randomToken(24);
  const sessionId = randomId('sess');
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

  await db.run(
    `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, userId, tokenHash, csrfToken, ip || null, userAgent || null, expiresAt],
  );

  return { sessionId, rawToken, csrfToken, expiresAt };
}

export async function authenticateRequest(db, request) {
  const cookies = parseCookies(request.headers.get('cookie') || '');
  const rawToken = cookies[SESSION_COOKIE_NAME];
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const row = await db.get(
    `SELECT s.id AS session_id, s.csrf_token, s.expires_at,
            u.id, u.email, u.username, u.role, u.is_active, u.created_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    [tokenHash],
  );

  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now() || !row.is_active) {
    await db.run('DELETE FROM sessions WHERE id = ?', [row.session_id]);
    return null;
  }

  return {
    sessionId: row.session_id,
    csrfToken: row.csrf_token,
    user: {
      id: row.id,
      email: row.email,
      username: row.username,
      role: row.role,
      is_active: row.is_active,
      created_at: row.created_at,
    },
  };
}

export function verifyCsrf(auth, request) {
  if (!auth) return true;
  const headerToken = request.headers.get('x-csrf-token') || '';
  return timingSafeEqualHex(headerToken, auth.csrfToken);
}

export async function destroySession(db, sessionId) {
  if (!sessionId) return;
  await db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
}

export function buildSessionCookie(rawToken, config) {
  return serializeCookie(SESSION_COOKIE_NAME, rawToken, {
    maxAge: SESSION_TTL_SECONDS,
    path: '/',
    httpOnly: true,
    secure: Boolean(config.cookieSecure),
    sameSite: 'Lax',
  });
}

export function buildClearSessionCookie(config) {
  return serializeCookie(SESSION_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/',
    httpOnly: true,
    secure: Boolean(config.cookieSecure),
    sameSite: 'Lax',
  });
}

/**
 * Encrypted credential storage service.
 * Resolves credentials by checking DB (encrypted with AES-256-GCM) first,
 * then falling back to environment variables. Never exposes decrypted values to API clients.
 */
export async function saveCredential(db, config, { platformSlug, credentialKey, value, userId, metadata = {} }) {
  const cleanVal = String(value ?? '').trim();
  if (!cleanVal) {
    await db.run(
      `DELETE FROM platform_credentials WHERE platform_slug = ? AND credential_key = ?`,
      [platformSlug, credentialKey],
    );
    return { configured: false };
  }

  const { encryptedValue, iv } = await encryptSecret(cleanVal, config.encryptionKey);
  await db.run(
    `INSERT INTO platform_credentials (id, platform_slug, credential_key, encrypted_value, iv, is_configured, metadata_json, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, datetime('now'))
     ON CONFLICT(platform_slug, credential_key) DO UPDATE SET
       encrypted_value = excluded.encrypted_value,
       iv = excluded.iv,
       is_configured = 1,
       metadata_json = excluded.metadata_json,
       updated_by = excluded.updated_by,
       updated_at = datetime('now')`,
    [randomId('cred'), platformSlug, credentialKey, encryptedValue, iv, JSON.stringify(metadata), userId || null],
  );
  return { configured: true };
}

export async function getPlatformCredentials(db, config, platformSlug) {
  const rows = await db.all(
    `SELECT credential_key, encrypted_value, iv, is_configured, updated_at
     FROM platform_credentials
     WHERE platform_slug = ?`,
    [platformSlug],
  );

  const decrypted = {};
  for (const row of rows) {
    if (!row.is_configured) continue;
    try {
      decrypted[row.credential_key] = await decryptSecret(row.encrypted_value, row.iv, config.encryptionKey);
    } catch {
      decrypted[row.credential_key] = '';
    }
  }

  // Merge with environment variables as fallback when DB entry is absent
  const envMap = getEnvCredentialsMap(config, platformSlug);
  const merged = {};
  const keys = new Set([...Object.keys(envMap), ...Object.keys(decrypted)]);
  for (const k of keys) {
    merged[k] = decrypted[k] || envMap[k] || '';
  }
  return merged;
}

export async function getMaskedCredentialStatus(db, config, platformSlug) {
  const rows = await db.all(
    `SELECT credential_key, is_configured, updated_at
     FROM platform_credentials
     WHERE platform_slug = ?`,
    [platformSlug],
  );
  const dbMap = new Map(rows.map((r) => [r.credential_key, r]));
  const envMap = getEnvCredentialsMap(config, platformSlug);
  const allKeys = new Set([...Object.keys(envMap), ...dbMap.keys()]);

  const status = {};
  for (const key of allKeys) {
    const dbRow = dbMap.get(key);
    const hasDb = Boolean(dbRow?.is_configured);
    const hasEnv = Boolean(envMap[key]);
    status[key] = {
      configured: hasDb || hasEnv,
      source: hasDb ? 'database (encrypted)' : hasEnv ? 'environment' : 'missing',
      updatedAt: dbRow?.updated_at || null,
    };
  }
  return status;
}

function getEnvCredentialsMap(config, slug) {
  if (slug === 'ai') {
    return {
      openai_api_key: config.ai.openaiApiKey,
      gemini_api_key: config.ai.geminiApiKey,
    };
  }
  return {};
}
