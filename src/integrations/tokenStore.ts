import fs from 'node:fs';
import path from 'node:path';
import { decryptJson, encryptJson, loadOrCreateMasterKey } from './crypto.ts';

export interface StoredToken {
  provider: string;
  account: string | null;
  externalId: string | null;
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  scopes: string[];
  expiresAt: string | null;
  updatedAt: string;
}

interface StoreFile {
  version: 1;
  tokens: Record<string, StoredToken>;
}

/**
 * Encrypted, atomic, local token store. One record per provider (this is a
 * single-operator app, not a multi-tenant service).
 */
export class TokenStore {
  private readonly file: string;
  private readonly key: Buffer;
  private cache: StoreFile | null = null;

  constructor(file: string, keyPath: string) {
    this.file = file;
    this.key = loadOrCreateMasterKey(keyPath);
  }

  private load(): StoreFile {
    if (this.cache) return this.cache;
    if (!fs.existsSync(this.file)) {
      this.cache = { version: 1, tokens: {} };
      return this.cache;
    }
    try {
      const payload = fs.readFileSync(this.file, 'utf8').trim();
      this.cache = payload ? decryptJson<StoreFile>(this.key, payload) : { version: 1, tokens: {} };
    } catch {
      // A corrupt store must not brick the app: reset and force reconnects.
      this.cache = { version: 1, tokens: {} };
    }
    return this.cache;
  }

  private save(data: StoreFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const payload = encryptJson(this.key, data);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.cache = data;
  }

  get(provider: string): StoredToken | null {
    return this.load().tokens[provider] ?? null;
  }

  list(): StoredToken[] {
    return Object.values(this.load().tokens);
  }

  set(token: StoredToken): void {
    const data = this.load();
    data.tokens[token.provider] = token;
    this.save(data);
  }

  delete(provider: string): void {
    const data = this.load();
    if (!data.tokens[provider]) return;
    delete data.tokens[provider];
    this.save(data);
  }

  has(provider: string): boolean {
    return Boolean(this.load().tokens[provider]);
  }
}
