import { createHash } from 'node:crypto';
import type { ToolRegistry, ToolResult, ToolContext } from './registry.ts';
import { InstagramClient, LinkedInClient, SocialError, type PostResult } from '../integrations/social.ts';
import { BlueskyClient, FacebookPageClient, TelegramClient, resolveMetaPage } from '../integrations/channels.ts';
import { NotConnectedError } from '../core/integrations.ts';
import { optionalString, requireString, ToolInputError } from './validate.ts';
import { rejectPlaceholders } from '../agents/style.ts';
import { truncate } from '../core/util.ts';

// Free channels only. X was removed on purpose: it bills per post.
const PLATFORMS = ['facebook', 'instagram', 'linkedin', 'bluesky', 'telegram'] as const;
type Platform = (typeof PLATFORMS)[number];

/** OAuth-backed platforms; bluesky and telegram are configured with .env keys instead. */
const PROVIDER_FOR: Partial<Record<Platform, 'linkedin' | 'meta'>> = {
  facebook: 'meta',
  instagram: 'meta',
  linkedin: 'linkedin',
};

const MAX_LENGTH: Record<Platform, number> = {
  facebook: 5000,
  instagram: 2200,
  linkedin: 3000,
  bluesky: 300,
  telegram: 4000,
};

function channelStatus(ctx: ToolContext, platform: Platform): { connected: boolean; label: string; account: string | null } {
  const provider = PROVIDER_FOR[platform];
  if (provider) {
    const status = ctx.integrations.status(provider);
    return { connected: status.connected, label: status.label, account: status.account ?? null };
  }
  if (platform === 'bluesky') {
    const { handle, appPassword } = ctx.config.integrations.bluesky;
    return { connected: Boolean(handle && appPassword), label: 'Bluesky (set BLUESKY_HANDLE and BLUESKY_APP_PASSWORD in .env)', account: handle || null };
  }
  const { botToken, chatId } = ctx.config.integrations.telegram;
  return { connected: Boolean(botToken && chatId), label: 'Telegram (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env)', account: chatId || null };
}

async function publish(
  ctx: ToolContext,
  platform: Platform,
  text: string,
  imageUrl: string | null,
  link: string | null,
): Promise<PostResult> {
  if (platform === 'facebook' || platform === 'instagram') {
    const token = await ctx.integrations.tokenRecord('meta');
    const graphVersion = ctx.config.integrations.meta.graphVersion;
    const page = await resolveMetaPage(ctx.http, graphVersion, await ctx.integrations.accessToken('meta'), token.externalId);
    if (platform === 'facebook') {
      return new FacebookPageClient({ http: ctx.http, graphVersion, pageId: page.pageId, pageToken: page.pageToken }).post(text, link);
    }
    if (!imageUrl) {
      throw new ToolInputError('Instagram requires imageUrl: it fetches images from a public HTTPS URL and cannot upload local bytes.');
    }
    if (!page.instagramId) {
      throw new SocialError('No Instagram professional account is linked to the Facebook Page.', { terminal: true });
    }
    return new InstagramClient({
      http: ctx.http,
      tokenProvider: async () => page.pageToken,
      accountIdProvider: async () => page.instagramId,
      graphVersion,
    }).publish({ imageUrl, caption: text });
  }
  if (platform === 'bluesky') {
    return new BlueskyClient({ http: ctx.http, ...ctx.config.integrations.bluesky }).post(text);
  }
  if (platform === 'telegram') {
    return new TelegramClient({ http: ctx.http, ...ctx.config.integrations.telegram }).post(text);
  }
  const token = await ctx.integrations.tokenRecord('linkedin');
  return new LinkedInClient({
    http: ctx.http,
    tokenProvider: () => ctx.integrations.accessToken('linkedin'),
    authorProvider: async () => token.externalId,
    version: ctx.config.integrations.linkedin.version,
  }).post(text);
}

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
      'Publish a post on a connected free channel: facebook (Page), instagram, linkedin, bluesky, telegram. ' +
      'Daily caps and local de-duplication apply. Instagram needs a public HTTPS image URL; Bluesky allows 300 characters. ' +
      'Write one message and adapt it per channel instead of generating separate campaigns.',
    roles: ['marketer'],
    cost: 'free',
    parameters: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: [...PLATFORMS] },
        text: { type: 'string', description: 'Post text. Bluesky: 300 characters max.' },
        imageUrl: { type: 'string', description: 'Instagram only: public HTTPS image URL.' },
        link: { type: 'string', description: 'Facebook only: optional URL shown as a link preview.' },
      },
      required: ['platform', 'text'],
    },
    async handler(rawArgs, ctx): Promise<ToolResult> {
      const platform = requireString(rawArgs, 'platform', { max: 20 }).toLowerCase() as Platform;
      if (!PLATFORMS.includes(platform)) throw new ToolInputError('platform must be one of ' + PLATFORMS.join(', ') + '.');
      const text = requireString(rawArgs, 'text', { max: MAX_LENGTH[platform], min: 5 });
      const imageUrl = optionalString(rawArgs, 'imageUrl', 500);
      const link = optionalString(rawArgs, 'link', 500);
      rejectPlaceholders(text);

      const status = channelStatus(ctx, platform);
      if (!status.connected) {
        return {
          ok: false,
          summary:
            status.label + ' is not connected. Connect it in the dashboard Integrations panel or .env first. ' +
            'Do not fake a post; report this as blocked.',
        };
      }

      const dedupeKey =
        'social.post:' + platform + ':' +
        createHash('sha256').update(text + '|' + (imageUrl ?? '') + '|' + (link ?? '')).digest('hex').slice(0, 20);
      const claim = ctx.ledger.reserve({ companyId: ctx.companyId, kind: 'social.post', dedupeKey }, () =>
        ctx.rate.checkSocialPost(ctx.companyId, platform),
      );
      const existing = claim.existing;
      if (existing?.status === 'pending') {
        return { ok: false, summary: 'This exact post to ' + platform + ' is in progress or its outcome is unknown. Do not resend it.' };
      }
      if (existing) {
        return {
          ok: true,
          summary: 'This exact post was already published on ' + platform + ': ' + existing.external_id,
          data: { reused: true, url: existing.external_id },
        };
      }
      const { rate } = claim;
      if (!rate.allowed) return { ok: false, summary: rate.reason };

      let result;
      try {
        result = await publish(ctx, platform, text, imageUrl ?? null, link ?? null);
      } catch (error) {
        ctx.ledger.release(dedupeKey);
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
        const status = channelStatus(ctx, platform);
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
