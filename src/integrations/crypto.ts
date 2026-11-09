import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Local-at-rest protection for OAuth tokens. A random 256-bit key is created
 * on first run under data/secrets/ and never logged. Losing that file means
 * re-running the OAuth wizard, which is documented in the README.
 */
export function loadOrCreateMasterKey(keyPath: string): Buffer {
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('Master key at ' + keyPath + ' is not a 32-byte key. Delete it and reconnect integrations.');
    return key;
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('base64'), { encoding: 'utf8', mode: 0o600 });
  return key;
}

export function encryptJson(key: Buffer, value: unknown): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join('.');
}

export function decryptJson<T>(key: Buffer, payload: string): T {
  const parts = payload.split('.');
  if (parts.length !== 3) throw new Error('Encrypted payload is malformed.');
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const ciphertext = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8')) as T;
}
