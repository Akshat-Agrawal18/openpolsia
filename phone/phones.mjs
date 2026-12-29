// Who may connect: one-time pairing codes, and a long secret per paired phone (only its hash is stored).
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const LIFE_MS = 10 * 60_000;
const TRIES = 5;

export function createPhones(dir, now = Date.now) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'phones.json');
  const digest = (text) => createHash('sha256').update(String(text)).digest();
  let phones = [];
  try { phones = JSON.parse(readFileSync(file, 'utf8')).phones || []; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const save = () => {
    writeFileSync(`${file}.tmp`, JSON.stringify({ phones }, null, 2), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  let pending = null;

  return {
    // The code on screen. A new one appears when it runs out or is used.
    code() {
      if (!pending || now() > pending.until) {
        pending = { code: Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join(''), until: now() + LIFE_MS, tries: 0 };
      }
      return pending.code;
    },
    cancel() { pending = null; },
    // Trade a code for a phone secret. Five wrong guesses burn the code.
    claim(code, name) {
      const given = String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!pending || now() > pending.until) return null;
      if (given !== pending.code) {
        pending.tries += 1;
        if (pending.tries >= TRIES) pending = null;
        return null;
      }
      pending = null;
      const token = randomBytes(32).toString('base64url');
      phones.push({ id: randomBytes(4).toString('hex'), name: String(name || 'Phone').slice(0, 60), hash: digest(token).toString('hex'), added: new Date(now()).toISOString() });
      save();
      return token;
    },
    check(token) {
      if (!token) return false;
      const given = digest(token);
      return phones.some((p) => timingSafeEqual(given, Buffer.from(p.hash, 'hex')));
    },
    list: () => phones.map(({ id, name, added }) => ({ id, name, added })),
    remove(id) {
      phones = phones.filter((p) => p.id !== id);
      save();
    },
  };
}
