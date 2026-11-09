import type { GuardConfig } from './config.ts';
import type { ActionLedger } from './actions.ts';

export interface RateDecision {
  allowed: boolean;
  reason: string;
  usedToday: number;
  capToday: number;
}

const PLATFORM_INTERVAL_MS: Record<string, number> = {
  facebook: 60_000,
  bluesky: 30_000,
  telegram: 30_000,
  linkedin: 60_000,
  instagram: 60_000,
  email: 10_000,
};

/**
 * Local anti-spam and platform-etiquette governor. It sits in front of send and
 * publish calls, enforces the configured daily caps, and refuses bursts.
 */
export class RateGovernor {
  private readonly config: GuardConfig;
  private readonly ledger: ActionLedger;

  constructor(config: GuardConfig, ledger: ActionLedger) {
    this.config = config;
    this.ledger = ledger;
  }

  checkEmailSend(companyId: string): RateDecision {
    return this.check(companyId, 'email.send', this.config.dailyEmailSendCap, 'email');
  }

  checkSocialPost(companyId: string, platform: string): RateDecision {
    const decision = this.check(companyId, 'social.post', this.config.dailySocialPostCap, platform);
    if (!decision.allowed) return decision;
    return decision;
  }

  private check(companyId: string, kind: string, cap: number, intervalKey: string): RateDecision {
    const used = this.ledger.countToday(companyId, kind);
    if (used >= cap) {
      return {
        allowed: false,
        reason: 'Daily cap reached for ' + kind + ' (' + used + '/' + cap + '). The platform limits and your anti-spam rules both win.',
        usedToday: used,
        capToday: cap,
      };
    }
    const latest = this.ledger.latest(companyId, kind);
    const interval = PLATFORM_INTERVAL_MS[intervalKey] ?? 60_000;
    if (latest) {
      const since = Date.now() - new Date(latest.created_at).getTime();
      if (since < interval) {
        return {
          allowed: false,
          reason: 'Too soon: wait ' + Math.ceil((interval - since) / 1000) + 's before the next ' + intervalKey + ' action.',
          usedToday: used,
          capToday: cap,
        };
      }
    }
    return { allowed: true, reason: 'Within caps (' + used + '/' + cap + ' used today).', usedToday: used, capToday: cap };
  }
}
