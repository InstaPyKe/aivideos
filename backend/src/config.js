import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const BACKEND_ROOT = path.resolve(__dirname, '..');
export const PROJECT_ROOT = path.resolve(BACKEND_ROOT, '..');

/**
 * Lightweight zero-dependency .env parser for local Node.js runs.
 * Existing process.env values take precedence over .env file entries.
 */
export function loadDotEnv(envPaths = [
  path.join(BACKEND_ROOT, '.env'),
  path.join(PROJECT_ROOT, '.env'),
]) {
  for (const filePath of envPaths) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex <= 0) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      let val = trimmed.slice(eqIndex + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

/**
 * Normalizes runtime environment configuration from Node process.env.
 */
export function getConfig(envSource = process.env) {
  const env = envSource || {};
  const port = Number(env.PORT || 8787);
  // Bind on 0.0.0.0 by default so both localhost (127.0.0.1) and phones on the same Wi-Fi LAN can connect.
  const host = env.HOST || '0.0.0.0';
  const nodeEnv = env.NODE_ENV || 'development';
  const publicHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const baseUrl = env.APP_BASE_URL || `http://${publicHost}:${port}`;

  return {
    port,
    host,
    nodeEnv,
    isProduction: nodeEnv === 'production',
    baseUrl,
    corsOrigin: env.CORS_ORIGIN || baseUrl,
    databasePath: env.DATABASE_PATH
      ? path.resolve(BACKEND_ROOT, env.DATABASE_PATH)
      : path.join(BACKEND_ROOT, 'data', 'aivideos.db'),
    encryptionKey: env.ENCRYPTION_KEY || 'dev-only-insecure-encryption-key-change-in-production-32bytes',
    sessionSecret: env.SESSION_SECRET || 'dev-only-insecure-session-secret-change-in-production-32bytes',
    cookieSecure: String(env.COOKIE_SECURE || 'false').toLowerCase() === 'true',
    bootstrapAdmin: {
      email: env.BOOTSTRAP_ADMIN_EMAIL || '',
      username: env.BOOTSTRAP_ADMIN_USERNAME || '',
      password: env.BOOTSTRAP_ADMIN_PASSWORD || '',
    },
    enableEmbeddedWorker: String(env.ENABLE_EMBEDDED_WORKER ?? 'true').toLowerCase() === 'true',
    downloadStorageDir: env.DOWNLOAD_STORAGE_DIR
      ? path.resolve(BACKEND_ROOT, env.DOWNLOAD_STORAGE_DIR)
      : 'C:\\Users\\SOOQ ELASER\\Desktop\\video_store',
    maxDownloadSizeMb: Math.max(1, Number(env.MAX_DOWNLOAD_SIZE_MB || 250)),
    downloadExpiryHours: Math.max(0, Number(env.DOWNLOAD_EXPIRY_HOURS ?? 0)), // 0 = keep permanently in local downloads/
    workerPollIntervalMs: Math.max(500, Number(env.WORKER_POLL_INTERVAL_MS || 2000)),
    ai: {
      provider: (env.AI_PROVIDER || 'none').toLowerCase(),
      openaiApiKey: env.OPENAI_API_KEY || '',
      openaiModel: env.OPENAI_MODEL || 'gpt-4o-mini',
      openaiBaseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      geminiApiKey: env.GEMINI_API_KEY || '',
      geminiModel: env.GEMINI_MODEL || 'gemini-2.0-flash',
    },
    rawEnv: env,
  };
}
