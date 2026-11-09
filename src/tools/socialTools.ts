import { createHash } from 'node:crypto';
import type { ToolRegistry, ToolResult, ToolContext } from './registry.ts';
import { InstagramClient, LinkedInClient, SocialError, XClient } from '../integrations/social.ts';
import { NotConnectedError } from '../core/integrations.ts';
import { optionalString, requireString, ToolInputError } from './validate.ts';
import { truncate } from '../core/util.ts';

const PLATFORMS = ['x', 'linkedin', 'instagram'] as const;
type Platform = (typeof PLATFORMS)[number];

const PROVIDER_FOR: Record<Platform, 'x' | 'linkedin' | 'meta'> = {
  x: 'x',
  linkedin: 'linkedin',
  instagram: 'meta',
};

const MAX_LENGTH: Record<Platform, number> = { x: 280, linkedin: 3000, instagram: 2200 };

function socialError(error: unknown): ToolResult | null {
  if (error instanceof NotConnectedError) return { ok: false, summary: error.message };
  if (error instanceof SocialError) {
    return {
      ok: false,
      summary:
        truncate(error.message, 400) +
        (error.terminal ? ' This is a terminal error: do not retry this exact post.' : ''),
    };
  }
  return null;
}

export function registerSocialTools(registry: ToolRegistry): void {
  registry.register({
    name: 'social.post',
    description:
      'Publish a post on a connected social account. Daily caps and local de-duplication apply. ' +
      'X has no free posting tier, so X posts require an operator approval (money gate) before they are sent. ' +
      'Instagram needs a public HTTPS image URL.',
    roles: ['marketer'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: [...PLATFORMS] },
        text: { type: 'string', description: 'Post text. X: 280 characters max.' },
        imageUrl: { type: 'string', description: 'Instagram only: public HTTPS image URL.' },
        replyTo: { type: 'string', description: 'X only: tweet id to reply to.' },
      },
      required: ['platform', 'text'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const platform = requireString(rawArgs, 'platform', { max: 20 }).toLowerCase() as Platform;
      if (!PLATFORMS.includes(platform)) throw new ToolInputError('platform must be one of ' + PLATFORMS.join(', ') + '.');
      const text = requireString(rawArgs, 'text', { max: MAX_LENGTH[platform], min: 5 });
      const imageUrl = optionalString(rawArgs, 'imageUrl', 500);
      const replyTo = optionalString(rawArgs, 'replyTo', 100);

      const provider = PROVIDER_FOR[platform];
      const status = ctx.integrations.status(provider);
      if (!status.connected) {
        return {
          ok: false,
          summary:
            status.label + ' is not connected. Complete the OAuth wizard in the dashboard Integrations panel first. ' +
            'Do not fake a post; report this as blocked.',
        };
      }

      const rate = ctx.rate.checkSocialPost(ctx.companyId, platform);
      if (!rate.allowed) return { ok: false, summary: rate.reason };

      const dedupeKey =
        'social.post:' + platform + ':' +
        createHash('sha256').update(text + '|' + (imageUrl ?? '') + '|' + (replyTo ?? '')).digest('hex').slice(0, 20);
      const existing = ctx.ledger.find(dedupeKey);
      if (existing && existing.external_id) {
        return {
          ok: true,
          summary: 'This exact post was already published on ' + platform + ': ' + existing.external_id,
          data: { reused: true, url: existing.external_id },
        };
      }

      // X is pay-per-use: route it through the money gate before any request.
      if (platform === 'x') {
        const hasUrl = /https?:\/\//.test(text);
        const costAmount = hasUrl ? 0.2 : 0.015;
        const decision = ctx.guard.authorize(
          {
            companyId: ctx.companyId,
            taskId: ctx.taskId,
            agent: ctx.agent,
            approvalId: ctx.approvalId,
          },
          {
            companyId: ctx.companyId,
            taskId: ctx.taskId,
            agent: ctx.agent,
            kind: 'paid_api_tier',
            title: 'Post on X' + (hasUrl ? ' (contains a link)' : ''),
            description: 'Publishing this post on X costs a per-request fee: ' + text.slice(0, 180),
            costAmount,
            costCurrency: 'USD',
            recurring: false,
            reason: 'X has no free posting tier; every published post is billed.',
            alternatives:
              'Publish the same message on LinkedIn and Instagram through their free APIs, or approve this post deliberately.',
          },
        );
        if (!decision.allowed) {
          ctx.events.emit({
            companyId: ctx.companyId,
            level: 'warn',
            agent: ctx.agent,
            taskId: ctx.taskId,
            type: 'money.gated',
            message: 'Blocked an X post; approval requested with its estimated cost.',
            data: { approvalId: decision.approvalId, cost: costAmount, currency: 'USD' },
          });
          return {
            ok: false,
            awaitingApproval: true,
            approvalId: decision.approvalId || undefined,
            summary: decision.reason + ' ' + decision.guidance,
          };
        }
        ctx.events.emit({
          companyId: ctx.companyId,
          agent: ctx.agent,
          taskId: ctx.taskId,
          type: 'money.approved',
          message: 'Publishing the approved X post.',
          data: { approvalId: ctx.approvalId, cost: costAmount },
        });
      }

      let result;
      try {
        if (platform === 'x') {
          result = await new XClient({
            http: ctx.http,
            tokenProvider: () => ctx.integrations.accessToken('x'),
          }).post(text, replyTo ?? null);
        } else if (platform === 'linkedin') {
          const token = await ctx.integrations.tokenRecord('linkedin');
          result = await new LinkedInClient({
            http: ctx.http,
            tokenProvider: () => ctx.integrations.accessToken('linkedin'),
            authorProvider: async () => token.externalId,
            version: ctx.config.integrations.linkedin.version,
          }).post(text);
        } else {
          if (!imageUrl) {
            throw new ToolInputError(
              'Instagram requires imageUrl: it fetches images from a public HTTPS URL and cannot upload local bytes.',
            );
          }
          const token = await ctx.integrations.tokenRecord('meta');
          result = await new InstagramClient({
            http: ctx.http,
            tokenProvider: () => ctx.integrations.accessToken('meta'),
            accountIdProvider: async () => token.externalId,
            graphVersion: ctx.config.integrations.meta.graphVersion,
          }).publish({ imageUrl, caption: text });
        }
      } catch (error) {
        const handled = socialError(error);
        if (handled) return handled;
        throw error;
      }

      ctx.ledger.record({
        companyId: ctx.companyId,
        kind: 'social.post',
        dedupeKey,
        status: 'posted',
        externalId: result.url ?? result.id,
      });
      const latest = ctx.store.latestMetrics(ctx.companyId).find((metric) => metric.name === 'posts_published');
      ctx.store.recordMetric(ctx.companyId, 'posts_published', (latest?.value ?? 0) + 1, 'marketer');
      ctx.events.emit({
        companyId: ctx.companyId,
        agent: 'marketer',
        taskId: ctx.taskId,
        type: 'social.posted',
        message: 'Published on ' + platform + (result.url ? ': ' + result.url : ' (id ' + result.id + ')'),
        data: { platform, id: result.id, url: result.url },
      });
      return {
        ok: true,
        summary:
          'Published on ' + platform + '.' + (result.url ? ' URL: ' + result.url : ' Post id: ' + result.id) +
          ' Used ' + (rate.usedToday + 1) + '/' + rate.capToday + ' of today\u0027s cap.',
        data: { platform, id: result.id, url: result.url },
      };
    },
  });

  registry.register({
    name: 'social.status',
    description: 'Check which social accounts are connected and how much of today\u0027s posting cap is used.',
    roles: ['marketer', 'ceo', 'analyst'],
    cost: 'free',
    parameters: { type: 'object', properties: {}, required: [] },
    async handler(_rawArgs, ctx): Promise<ToolResult> {
      const rows = PLATFORMS.map((platform) => {
        const status = ctx.integrations.status(PROVIDER_FOR[platform]);
        const rate = ctx.rate.checkSocialPost(ctx.companyId, platform);
        return {
          platform,
          connected: status.connected,
          account: status.account,
          usedToday: rate.usedToday,
          capToday: rate.capToday,
        };
      });
      return {
        ok: true,
        summary: rows
          .map((row) => row.platform + (row.connected ? ' (' + (row.account ?? 'connected') + ')' : ' (not connected)'))
          .join('; '),
        data: { platforms: rows },
      };
    },
  });
}
