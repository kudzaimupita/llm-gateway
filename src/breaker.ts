import type { Clock } from './clock.ts';

export interface BreakerConfig {
  /** Failures within the window that open the circuit. */
  failures: number;
  window_ms: number;
  /** How long the circuit stays open before one probe request is let through. */
  cooldown_ms: number;
}

export type BreakerState = 'closed' | 'open' | 'half_open';

/**
 * A circuit breaker per target. Closed: requests flow and failures are counted in a sliding
 * window. Open: requests are refused without calling the provider. After the cooldown it is
 * half-open: exactly one probe goes through; success closes it, failure opens it again.
 */
export class CircuitBreaker {
  private failureTimes: number[] = [];
  private openedAt = 0;
  private probeInFlight = false;
  private current: BreakerState = 'closed';
  private readonly config: BreakerConfig;
  private readonly clock: Clock;

  constructor(config: BreakerConfig, clock: Clock) {
    this.config = config;
    this.clock = clock;
  }

  get state(): BreakerState {
    if (this.current === 'open' && this.clock.now() - this.openedAt >= this.config.cooldown_ms) {
      this.current = 'half_open';
    }
    return this.current;
  }

  /** Ask before calling the target. A true answer in half-open state claims the probe. */
  allow(): boolean {
    const state = this.state;
    if (state === 'closed') return true;
    if (state === 'open' || this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  success(): void {
    this.probeInFlight = false;
    this.failureTimes = [];
    this.current = 'closed';
  }

  failure(): void {
    const now = this.clock.now();
    if (this.state === 'half_open') {
      this.trip(now);
      return;
    }
    this.failureTimes.push(now);
    this.failureTimes = this.failureTimes.filter((t) => now - t < this.config.window_ms);
    if (this.failureTimes.length >= this.config.failures) this.trip(now);
  }

  /** Release a claimed probe that ended without a verdict (for example, a cancelled call). */
  release(): void {
    this.probeInFlight = false;
  }

  private trip(now: number): void {
    this.current = 'open';
    this.openedAt = now;
    this.probeInFlight = false;
    this.failureTimes = [];
  }
}
