import crypto from 'node:crypto';
import { getEnvOrFile } from './env';

const ENCRYPTED_PREFIX = 'enc:v1:';

function deriveKey(rawKey?: string): Buffer | null {
  const secret = rawKey ?? getEnvOrFile('APP_ENCRYPTION_KEY');
  if (!secret || secret.trim() === '') return null;
  const trimmed = secret.trim();
  // Accept 64-char hex directly as 32-byte key, otherwise SHA-256 derive
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

export function isEncryptedValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX);
}

export function encryptString(plaintext: string, rawKey?: string): string {
  if (!plaintext) return plaintext;
  if (isEncryptedValue(plaintext)) return plaintext;
  const key = deriveKey(rawKey);
  if (!key) return plaintext;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return `${ENCRYPTED_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptString(ciphertext: string, rawKey?: string): string {
  if (!ciphertext || !isEncryptedValue(ciphertext)) return ciphertext;
  const key = deriveKey(rawKey);
  if (!key) {
    console.warn(
      'Encrypted config value encountered but APP_ENCRYPTION_KEY is not set.',
    );
    return ciphertext;
  }

  const payload = ciphertext.slice(ENCRYPTED_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload');
  }

  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString(
    'utf8',
  );
}

const SECRET_KEY_PATTERN =
  /(password|passwd|secret|apikey|api_key|token|private_?key|authorization)/i;

export function encryptSecretsInObject(obj: any, rawKey?: string): any {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => encryptSecretsInObject(item, rawKey));
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY_PATTERN.test(k) && typeof v === 'string' && v.length > 0) {
      out[k] = encryptString(v, rawKey);
    } else if (v && typeof v === 'object') {
      out[k] = encryptSecretsInObject(v, rawKey);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function decryptSecretsInObject(obj: any, rawKey?: string): any {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => decryptSecretsInObject(item, rawKey));
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isEncryptedValue(v)) {
      try {
        out[k] = decryptString(v as string, rawKey);
      } catch (err) {
        console.error(`Failed to decrypt secret field "${k}":`, err);
        out[k] = '';
      }
    } else if (v && typeof v === 'object') {
      out[k] = decryptSecretsInObject(v, rawKey);
    } else {
      out[k] = v;
    }
  }
  return out;
}
