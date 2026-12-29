/**
 * Counting users: once a day, a random number and the kind of computer. Nothing
 * else is sent. Off in the offline demo, under tests, with DO_NOT_TRACK=1, when
 * switched off, and until the person has seen the notice on the dashboard.
 */
import { randomUUID } from 'node:crypto';

export const COUNT_URL = 'https://vqpaedwnplaidxbchcww.supabase.co/functions/v1/track';

export interface CountSettings {
  getSetting<T>(key: string, fallback: T): T;
  setSetting(key: string, value: unknown): void;
}

export function countStatus(store: CountSettings, env: NodeJS.ProcessEnv = process.env) {
  return {
    on: store.getSetting('count_off', false) !== true,
    seen: store.getSetting('count_seen', false) === true,
    blocked: env.DO_NOT_TRACK === '1',
  };
}

/** Records the person's answer to the notice, or a change on the settings screen. */
export function setCounting(store: CountSettings, on: boolean): void {
  store.setSetting('count_off', !on);
  store.setSetting('count_seen', true);
}

/** Sends at most one count a day. Never waits for it and never reports a failure. */
export function countUser(
  store: CountSettings,
  live: boolean,
  { env = process.env as NodeJS.ProcessEnv, send = fetch as typeof fetch, now = new Date() } = {},
): boolean {
  const { on, seen, blocked } = countStatus(store, env);
  if (!live || !on || !seen || blocked || env.NODE_TEST_CONTEXT) return false;
  const today = now.toISOString().slice(0, 10);
  if (store.getSetting('count_last', '') === today) return false;
  let id = store.getSetting('count_id', '');
  if (!id) store.setSetting('count_id', (id = randomUUID()));
  store.setSetting('count_last', today);
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
  send(COUNT_URL, { method: 'POST', body: JSON.stringify({ p: 'openpolsia', k: 'user', id, os }), signal: AbortSignal.timeout(3000) }).catch(() => undefined);
  return true;
}
