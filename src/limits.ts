import type { Clock } from './clock.ts';
import type { Usage } from './types.ts';

/** Prices in US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Some models charge more for the whole request once the prompt passes a size. */
  long_context?: { above_input_tokens: number; input: number; output: number };
}

export function costUsd(usage: Usage, price: Price | undefined): number {
  if (!price) return 0;
  const tier =
    price.long_context && usage.input_tokens > price.long_context.above_input_tokens
      ? price.long_context
      : price;
  return (usage.input_tokens * tier.input + usage.output_tokens * tier.output) / 1_000_000;
}

/**
 * A rough prompt size for reserving budget before the call: about four characters per token
 * plus a little per message. Only the reservation uses it; charges use the provider's counts.
 */
export function estimateInputTokens(texts: string[]): number {
  return texts.reduce((n, t) => n + Math.ceil(t.length / 4) + 4, 0);
}

/** Token bucket: ``perMinute`` requests per minute, with bursts of up to the same number. */
export class RateLimiter {
  private tokens: number;
  private last: number;
  private readonly perMinute: number;
  private readonly clock: Clock;

  constructor(perMinute: number, clock: Clock) {
    this.perMinute = perMinute;
    this.clock = clock;
    this.tokens = perMinute;
    this.last = clock.now();
  }

  /** Take one token; on refusal, returns how long until one is available. */
  take(): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = this.clock.now();
    this.tokens = Math.min(
      this.perMinute,
      this.tokens + ((now - this.last) * this.perMinute) / 60_000,
    );
    this.last = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfterMs: Math.ceil(((1 - this.tokens) * 60_000) / this.perMinute) };
  }
}

export interface BudgetLimits {
  daily_tokens?: number | undefined;
  monthly_usd?: number | undefined;
}

export interface Reservation {
  tokens: number;
  usd: number;
  day: string;
  month: string;
}

export interface BudgetReport {
  day: string;
  month: string;
  tokens_today: number;
  daily_tokens: number | null;
  usd_this_month: number;
  monthly_usd: number | null;
  reserved_tokens: number;
  reserved_usd: number;
}

/**
 * Per-team spend limits: tokens per UTC day and dollars per UTC month.
 *
 * A request first reserves its worst case (estimated prompt plus max_tokens, priced at the
 * dearest target on its route) so concurrent requests cannot overshoot together; when it
 * finishes, the reservation is replaced by what it actually used.
 */
export class Budget {
  private readonly limits: BudgetLimits;
  private readonly clock: Clock;
  private day = '';
  private month = '';
  private tokensToday = 0;
  private usdThisMonth = 0;
  private reservedTokens = 0;
  private reservedUsd = 0;

  constructor(limits: BudgetLimits, clock: Clock) {
    this.limits = limits;
    this.clock = clock;
    this.roll();
  }

  private roll(): void {
    const iso = new Date(this.clock.now()).toISOString();
    const day = iso.slice(0, 10);
    const month = iso.slice(0, 7);
    if (day !== this.day) {
      this.day = day;
      this.tokensToday = 0;
    }
    if (month !== this.month) {
      this.month = month;
      this.usdThisMonth = 0;
    }
  }

  reserve(
    tokens: number,
    usd: number,
  ): { ok: true; reservation: Reservation } | { ok: false; reason: string; retryAfterMs: number } {
    this.roll();
    const { daily_tokens, monthly_usd } = this.limits;
    if (
      daily_tokens !== undefined &&
      this.tokensToday + this.reservedTokens + tokens > daily_tokens
    ) {
      return { ok: false, reason: 'daily token budget', retryAfterMs: this.untilNextDay() };
    }
    if (monthly_usd !== undefined && this.usdThisMonth + this.reservedUsd + usd > monthly_usd) {
      return { ok: false, reason: 'monthly spend budget', retryAfterMs: this.untilNextMonth() };
    }
    this.reservedTokens += tokens;
    this.reservedUsd += usd;
    return { ok: true, reservation: { tokens, usd, day: this.day, month: this.month } };
  }

  /** Swap a reservation for the actual spend (zero if the request failed before any call). */
  settle(reservation: Reservation, usage: Usage, usd: number): void {
    this.reservedTokens -= reservation.tokens;
    this.reservedUsd -= reservation.usd;
    this.roll();
    if (reservation.day === this.day) this.tokensToday += usage.input_tokens + usage.output_tokens;
    if (reservation.month === this.month) this.usdThisMonth += usd;
  }

  report(): BudgetReport {
    this.roll();
    return {
      day: this.day,
      month: this.month,
      tokens_today: this.tokensToday,
      daily_tokens: this.limits.daily_tokens ?? null,
      usd_this_month: round6(this.usdThisMonth),
      monthly_usd: this.limits.monthly_usd ?? null,
      reserved_tokens: this.reservedTokens,
      reserved_usd: round6(this.reservedUsd),
    };
  }

  private untilNextDay(): number {
    const now = new Date(this.clock.now());
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime();
  }

  private untilNextMonth(): number {
    const now = new Date(this.clock.now());
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - now.getTime();
  }
}

export function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
