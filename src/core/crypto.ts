import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

/**
 * Derives a deterministic 32-byte key from TENANT_KEY_SECRET (or an explicit secret).
 * Never log the secret or plaintext API keys.
 */
function deriveKey(secret?: string): Buffer {
  const raw = secret ?? process.env.TENANT_KEY_SECRET;
  if (!raw || raw.length < 16) {
    throw new Error('TENANT_KEY_SECRET must be set (at least 16 characters) to encrypt tenant API keys');
  }
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function hashApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

export function deriveTenantIdFromApiKey(apiKey: string): string {
  return `t_${hashApiKey(apiKey).slice(0, 16)}`;
}

export function encryptApiKey(apiKey: string, secret?: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptApiKey(encoded: string, secret?: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted API key format');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(secret);
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Redacts an API key for safe inclusion in error messages or diagnostics.
 */
export function redactApiKey(apiKey: string): string {
  if (!apiKey) return '[empty]';
  return `[key:${hashApiKey(apiKey).slice(0, 8)}]`;
}
