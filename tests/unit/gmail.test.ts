import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMimeMessage } from '../../src/integrations/gmail.ts';

/** The Subject header with its folded continuation lines. */
function subjectHeader(raw: string): string {
  const match = raw.split('\r\n\r\n')[0].match(/^Subject: [^\r\n]*(?:\r\n [^\r\n]*)*/m);
  assert.ok(match, 'no Subject header');
  return match[0];
}

test('gmail: a non-ASCII subject goes out as RFC 2047 encoded words', () => {
  const subject = 'Re: Café quote \u2013 next steps \u{1F44D} ' + '\u00fc'.repeat(60);
  const header = subjectHeader(buildMimeMessage({ to: 'customer@example.com', subject, body: 'Thanks' }));

  for (const line of header.split('\r\n')) {
    assert.match(line, /^[\x20-\x7e]*$/);
    assert.ok(line.length <= 76, 'line too long: ' + line.length);
  }
  const words = header.slice('Subject: '.length).split('\r\n ');
  const decoded = words.map((word) => {
    const match = word.match(/^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/);
    assert.ok(match, 'not an encoded word: ' + word);
    // Each word must decode on its own: no character may be split across two.
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(match[1], 'base64'));
  });
  assert.equal(decoded.join(''), subject);
});

test('gmail: a plain ASCII subject is sent unchanged', () => {
  const raw = buildMimeMessage({ to: 'customer@example.com', subject: 'Re: your question', body: 'Thanks' });
  assert.equal(subjectHeader(raw), 'Subject: Re: your question');
});
