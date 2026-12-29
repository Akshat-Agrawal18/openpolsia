import type { ToolRegistry, ToolResult, ToolContext } from './registry.ts';
import { buildMimeMessage, GmailClient, GmailError } from '../integrations/gmail.ts';
import { NotConnectedError } from '../core/integrations.ts';
import { createHash } from 'node:crypto';
import { optionalString, requireString, ToolInputError } from './validate.ts';
import { rejectPlaceholders } from '../agents/style.ts';
import { truncate } from '../core/util.ts';

function gmailFor(ctx: ToolContext): GmailClient {
  return new GmailClient({
    http: ctx.http,
    tokenProvider: () => ctx.integrations.accessToken('google'),
  });
}

function notConnected(error: unknown): ToolResult | null {
  if (error instanceof NotConnectedError) {
    return { ok: false, summary: error.message };
  }
  if (error instanceof GmailError) {
    return {
      ok: false,
      summary:
        'Gmail API error ' + error.status + '. ' +
        (error.status === 401 || error.status === 403
          ? 'The token may have been revoked or the scope is missing; reconnect Gmail in the dashboard.'
          : truncate(error.message, 300)),
    };
  }
  return null;
}

/** The sender's address, or '' when the From header is ambiguous. Quoted names and comments never count. */
export function plainAddress(from: string): string {
  // Comments can nest, so strip until nothing changes.
  let bare = from;
  let before: string;
  do {
    before = bare;
    bare = bare.replace(/"(?:[^"\\]|\\.)*"|\([^()]*\)/g, '');
  } while (bare !== before);
  // A quote or bracket still standing means the header is malformed.
  if (/["()]/.test(bare)) return '';
  const angles = [...bare.matchAll(/<([^<>]*)>/g)];
  if (angles.length > 1) return '';
  const address = (angles[0]?.[1] ?? bare).trim();
  return /^[^\s@<>,;:"()]+@[^\s@<>,;:"()]+$/.test(address) ? address : '';
}

export function registerInboxTools(registry: ToolRegistry): void {
  registry.register({
    name: 'gmail.list',
    description:
      'List recent inbox messages and read their headers and snippets. Read-only; use gmail.reply to answer and gmail.triage to file them.',
    roles: ['ops'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Gmail search query, default "is:unread".' },
        limit: { type: 'number', description: 'Max messages to fetch, 1-10, default 5.' },
      },
      required: [],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const query = optionalString(rawArgs, 'query', 200) ?? 'is:unread';
      const limit = Math.min(10, Math.max(1, Number(rawArgs.limit ?? 5)));
      try {
        const client = gmailFor(ctx);
        const summaries = await client.listMessages(query, limit);
        const messages = [];
        for (const summary of summaries.slice(0, limit)) {
          const message = await client.getMessage(summary.id);
          messages.push({
            id: message.id,
            threadId: message.threadId,
            from: message.from,
            subject: message.subject,
            date: message.date,
            snippet: message.snippet,
            labels: message.labelIds,
          });
        }
        ctx.store.recordMetric(ctx.companyId, 'inbox_polled', 1, 'ops');
        return {
          ok: true,
          summary:
            messages.length === 0
              ? 'No messages matched "' + query + '".'
              : 'Found ' + messages.length + ' message(s) for "' + query + '".',
          data: { messages },
        };
      } catch (error) {
        const handled = notConnected(error);
        if (handled) return handled;
        throw error;
      }
    },
  });

  registry.register({
    name: 'gmail.reply',
    description:
      'Send a reply inside an existing thread. One recipient, existing thread only, subject threaded, daily cap enforced. ' +
      'This sends a real email.',
    roles: ['ops'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'The message being replied to.' },
        body: { type: 'string', description: 'Plain-text reply body.' },
      },
      required: ['messageId', 'body'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const messageId = requireString(rawArgs, 'messageId', { max: 200 });
      const body = requireString(rawArgs, 'body', { max: 6000, min: 10 });
      const client = gmailFor(ctx);
      let original;
      try {
        original = await client.getMessage(messageId);
      } catch (error) {
        const handled = notConnected(error);
        if (handled) return handled;
        throw error;
      }

      const to = plainAddress(original.from);
      if (!to) {
        throw new ToolInputError(
          'Refusing to reply: the original sender could not be resolved to a single address. No bulk replies.',
        );
      }
      if (ctx.config.guards.emailReplyOnlyInThreads && !original.threadId) {
        throw new ToolInputError('Refusing to reply: no thread id. Cold outreach is not allowed.');
      }

      rejectPlaceholders(body);

      const subject = /^re:/i.test(original.subject) ? original.subject : 'Re: ' + original.subject;
      const raw = buildMimeMessage({
        to,
        subject,
        body,
        inReplyTo: original.messageIdHeader,
        references: original.references,
      });

      const dedupeKey =
        'email.reply:' + original.threadId + ':' + createHash('sha256').update(body).digest('hex').slice(0, 16);
      const claim = ctx.ledger.reserve({ companyId: ctx.companyId, kind: 'email.send', dedupeKey }, () =>
        ctx.rate.checkEmailSend(ctx.companyId),
      );
      if (claim.existing?.status === 'pending') {
        return { ok: false, summary: 'This exact reply is in progress or its outcome is unknown. Do not resend it.' };
      }
      if (claim.existing) {
        return { ok: true, summary: 'This exact reply was already sent to thread ' + original.threadId + '.', data: { reused: true } };
      }
      if (!claim.rate.allowed) return { ok: false, summary: claim.rate.reason };

      try {
        const sent = await client.sendRaw(raw, original.threadId);
        ctx.ledger.record({
          companyId: ctx.companyId,
          kind: 'email.send',
          dedupeKey,
          status: 'sent',
          externalId: sent.id,
        });
        const latest = ctx.store.latestMetrics(ctx.companyId).find((metric) => metric.name === 'replies_sent');
        ctx.store.recordMetric(ctx.companyId, 'replies_sent', (latest?.value ?? 0) + 1, 'ops');
        ctx.events.emit({
          companyId: ctx.companyId,
          agent: 'ops',
          taskId: ctx.taskId,
          type: 'email.sent',
          message: 'Replied to "' + original.subject + '" from ' + to,
          data: { messageId: sent.id, threadId: sent.threadId, to },
        });
        return {
          ok: true,
          summary: 'Replied to ' + to + ' in thread ' + sent.threadId + '.',
          data: { id: sent.id, threadId: sent.threadId },
        };
      } catch (error) {
        ctx.ledger.release(dedupeKey);
        const handled = notConnected(error);
        if (handled) return handled;
        throw error;
      }
    },
  });

  registry.register({
    name: 'gmail.triage',
    description:
      'File a message: archive it (remove from inbox), mark it read, or star it. Label changes only; nothing is deleted.',
    roles: ['ops'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string' },
        action: { type: 'string', enum: ['archive', 'mark_read', 'star'] },
      },
      required: ['messageId', 'action'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const messageId = requireString(rawArgs, 'messageId', { max: 200 });
      const action = requireString(rawArgs, 'action', { max: 20 });
      const change =
        action === 'archive'
          ? { removeLabelIds: ['INBOX'] }
          : action === 'mark_read'
            ? { removeLabelIds: ['UNREAD'] }
            : action === 'star'
              ? { addLabelIds: ['STARRED'] }
              : null;
      if (!change) throw new ToolInputError('action must be archive, mark_read or star.');
      try {
        await gmailFor(ctx).modifyMessage(messageId, change);
        return { ok: true, summary: 'Applied ' + action + ' to message ' + messageId + '.' };
      } catch (error) {
        const handled = notConnected(error);
        if (handled) return handled;
        throw error;
      }
    },
  });
}
