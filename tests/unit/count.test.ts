import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countStatus, countUser, setCounting } from '../../src/core/count.ts';

function fakeStore() {
  const values = new Map<string, unknown>();
  return {
    getSetting: <T>(key: string, fallback: T): T => (values.has(key) ? (values.get(key) as T) : fallback),
    setSetting: (key: string, value: unknown) => void values.set(key, value),
  };
}

test('a user is counted once a day, with nothing but a random number and the computer kind', () => {
  const store = fakeStore();
  const sent: Array<Record<string, string>> = [];
  const send = (async (_url: unknown, init: { body: string }) => void sent.push(JSON.parse(init.body))) as unknown as typeof fetch;
  const at = (day: string) => ({ env: {}, send, now: new Date(day + 'T12:00:00Z') });

  assert.equal(countUser(store, true, at('2027-01-01')), false, 'not before the notice is seen');
  setCounting(store, true);
  assert.equal(countUser(store, false, at('2027-01-01')), false, 'not in the offline demo');
  assert.equal(countUser(store, true, at('2027-01-01')), true);
  assert.equal(countUser(store, true, at('2027-01-01')), false, 'only once a day');
  assert.equal(countUser(store, true, at('2027-01-02')), true);
  assert.equal(countUser(store, true, { ...at('2027-01-03'), env: { DO_NOT_TRACK: '1' } }), false);
  setCounting(store, false);
  assert.equal(countUser(store, true, at('2027-01-04')), false, 'the off switch');

  assert.equal(countStatus(store, {}).on, false);
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(sent[0]!).sort(), ['id', 'k', 'os', 'p']);
  assert.equal(sent[0]!.id, sent[1]!.id);
  assert.match(sent[0]!.id!, /^[0-9a-f-]{36}$/);
});
