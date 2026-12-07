import { getBotConfig } from './config';

export class RateLimitExceededError extends Error {
  public readonly status = 429;
  public readonly code = 'ZA_RATE_LIMITED' as const;
  public readonly retryAfterSeconds: number;
  public readonly retryAfterMinutes: number;
  public readonly scope: 'user' | 'global' | 'upstream';

  constructor(params: {
    message: string;
    retryAfterSeconds: number;
    scope: 'user' | 'global' | 'upstream';
  }) {
    super(params.message);
    this.name = 'RateLimitExceededError';
    this.retryAfterSeconds = Math.max(1, Math.ceil(params.retryAfterSeconds));
    this.retryAfterMinutes = Math.max(1, Math.ceil(this.retryAfterSeconds / 60));
    this.scope = params.scope;
  }
}

const GLOBAL_WINDOW_MS = 60_000;
const USER_WINDOW_MS = 15_000;
const USER_MAX_INTERACTIONS = 5;
const WORKER_RESERVED_SLOTS = 18;

export interface RateLimitSnapshot {
  usedLastMinute: number;
  maxPerMinute: number;
  interactiveLimitPerMinute: number;
  backoffRemainingSeconds: number;
}

export class GlobalRateLimiter {
  private globalTimestamps: number[] = [];
  private userTimestamps = new Map<string, number[]>();
  private upstreamBlockedUntilMs = 0;

  private pruneOld(timestamps: number[], windowMs: number, now: number): number[] {
    const cutoff = now - windowMs;
    let firstValidIdx = 0;
    while (firstValidIdx < timestamps.length && timestamps[firstValidIdx] <= cutoff) {
      firstValidIdx += 1;
    }
    return firstValidIdx === 0 ? timestamps : timestamps.slice(firstValidIdx);
  }

  private getMaxPerMinute(): number {
    try {
      return getBotConfig().zeroAuthRateLimitPerMin;
    } catch {
      return 100;
    }
  }

  public assertUserInteraction(userId: string): void {
    const now = Date.now();
    if (this.upstreamBlockedUntilMs > now) {
      const waitSec = (this.upstreamBlockedUntilMs - now) / 1000;
      throw new RateLimitExceededError({
        message: `ZeroAuth Gateway is cooling down due to high traffic. Please retry in ${Math.ceil(waitSec)}s.`,
        retryAfterSeconds: waitSec,
        scope: 'upstream',
      });
    }

    const recent = this.pruneOld(
      this.userTimestamps.get(userId) ?? [],
      USER_WINDOW_MS,
      now,
    );

    if (recent.length >= USER_MAX_INTERACTIONS) {
      const oldest = recent[0];
      const waitSec = Math.max(1, (oldest + USER_WINDOW_MS - now) / 1000);
      this.userTimestamps.set(userId, recent);
      throw new RateLimitExceededError({
        message: `You are sending commands too fast. Please wait ${Math.ceil(waitSec)} second(s) before trying again.`,
        retryAfterSeconds: waitSec,
        scope: 'user',
      });
    }

    recent.push(now);
    this.userTimestamps.set(userId, recent);

    if (this.userTimestamps.size > 2000) {
      for (const [id, list] of this.userTimestamps.entries()) {
        const cleaned = this.pruneOld(list, USER_WINDOW_MS, now);
        if (cleaned.length === 0) {
          this.userTimestamps.delete(id);
        } else {
          this.userTimestamps.set(id, cleaned);
        }
      }
    }
  }

  public acquireGatewaySlot(kind: 'interactive' | 'worker'): void {
    const now = Date.now();
    if (this.upstreamBlockedUntilMs > now) {
      const waitSec = (this.upstreamBlockedUntilMs - now) / 1000;
      throw new RateLimitExceededError({
        message: `ZeroAuth Gateway traffic protection active. Please retry in ${Math.ceil(waitSec)}s.`,
        retryAfterSeconds: waitSec,
        scope: 'upstream',
      });
    }

    this.globalTimestamps = this.pruneOld(
      this.globalTimestamps,
      GLOBAL_WINDOW_MS,
      now,
    );

    const maxPerMin = this.getMaxPerMinute();
    const limit =
      kind === 'interactive'
        ? Math.max(10, maxPerMin - WORKER_RESERVED_SLOTS)
        : maxPerMin;

    if (this.globalTimestamps.length >= limit) {
      const oldest = this.globalTimestamps[0];
      const waitSec = Math.max(1, (oldest + GLOBAL_WINDOW_MS - now) / 1000);
      throw new RateLimitExceededError({
        message: `Bot gateway traffic limit reached (${limit} req/min). Please retry in ${Math.ceil(waitSec)} second(s).`,
        retryAfterSeconds: waitSec,
        scope: 'global',
      });
    }

    this.globalTimestamps.push(now);
  }

  public recordUpstreamBackoff(retryAfterSeconds: number): void {
    const clamped = Math.min(300, Math.max(2, retryAfterSeconds));
    const until = Date.now() + clamped * 1000;
    if (until > this.upstreamBlockedUntilMs) {
      this.upstreamBlockedUntilMs = until;
    }
  }

  public getSnapshot(): RateLimitSnapshot {
    const now = Date.now();
    this.globalTimestamps = this.pruneOld(
      this.globalTimestamps,
      GLOBAL_WINDOW_MS,
      now,
    );
    const maxPerMinute = this.getMaxPerMinute();
    const interactiveLimitPerMinute = Math.max(
      10,
      maxPerMinute - WORKER_RESERVED_SLOTS,
    );
    const backoffRemainingSeconds =
      this.upstreamBlockedUntilMs > now
        ? Math.ceil((this.upstreamBlockedUntilMs - now) / 1000)
        : 0;

    return {
      usedLastMinute: this.globalTimestamps.length,
      maxPerMinute,
      interactiveLimitPerMinute,
      backoffRemainingSeconds,
    };
  }
}

export const globalRateLimiter = new GlobalRateLimiter();
