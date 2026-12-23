/**
 * Web Crypto utilities for Node.js 20+:
 *
 * - Never uses Math.random() for security-sensitive identifiers or tokens.
 * - Uses PBKDF2-SHA256 for password hashing.
 * - Uses AES-256-GCM with random 96-bit IV for encrypting stored API credentials.
 * - Uses constant-time comparison to avoid timing side-channels.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex) {
  if (!hex || typeof hex !== 'string' || hex.length % 2 !== 0) {
    throw new Error('Invalid hex string');
  }
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return arr;
}

export function randomBytes(length = 32) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export function randomToken(byteLength = 32) {
  return toHex(randomBytes(byteLength));
}

export function randomId(prefix = 'id') {
  const uuid = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `${prefix}_${uuid}`;
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return toHex(new Uint8Array(digest));
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

const PBKDF2_ITERATIONS = 210000;

export async function hashPassword(password, existingSaltHex = null) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password must be at least 8 characters');
  }
  const saltBytes = existingSaltHex ? fromHex(existingSaltHex) : randomBytes(16);
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const derivedBits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );
  return {
    hash: toHex(new Uint8Array(derivedBits)),
    salt: toHex(saltBytes),
  };
}

export async function verifyPassword(password, storedHashHex, storedSaltHex) {
  if (!password || !storedHashHex || !storedSaltHex) return false;
  try {
    const { hash } = await hashPassword(password, storedSaltHex);
    return timingSafeEqualHex(hash, storedHashHex);
  } catch {
    return false;
  }
}

async function deriveAesKey(secret) {
  const keyBytes = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(String(secret)));
  return globalThis.crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(plaintext, secretKey) {
  if (!secretKey) throw new Error('Encryption key is required');
  const key = await deriveAesKey(secretKey);
  const iv = randomBytes(12);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoder.encode(String(plaintext)),
  );
  return {
    encryptedValue: toHex(new Uint8Array(ciphertext)),
    iv: toHex(iv),
  };
}

export async function decryptSecret(encryptedHex, ivHex, secretKey) {
  if (!encryptedHex || !ivHex || !secretKey) return '';
  const key = await deriveAesKey(secretKey);
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromHex(ivHex) },
    key,
    fromHex(encryptedHex),
  );
  return decoder.decode(plaintext);
}
