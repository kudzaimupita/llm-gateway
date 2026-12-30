import { describe, expect, it } from 'vitest';

import { CircuitBreaker } from '../src/breaker.ts';
import { ResponseCache, cacheKey } from '../src/cache.ts';
import { ManualClock } from '../src/clock.ts';
import { Budget, RateLimiter, costUsd, estimateInputTokens } from '../src/limits.ts';
import { Registry } from '../src/metrics.ts';

const completion = {
  content: 'x',
  stop_reason: 'stop' as const,
  usage: { input_tokens: 1, output_tokens: 1 },
  provider: 'a',
  provider_model: 'm',
};

describe('ManualClock', () => {
  it('fires timers in order while sleeping and lets them cut a sleep short', async () => {
    const clock = new ManualClock();
    const fired: number[] = [];
    clock.timer(300, () => fired.push(clock.now()));
    clock.timer(100, () => fired.push(clock.now()));
    const cancelled = clock.timer(200, () => fired.push(-1));
    cancelled();
    await clock.sleep(250);
    expect(fired).toEqual([100]);
    const controller = new AbortController();
    clock.timer(100, () => {
      controller.abort(new Error('stop'));
    });
    await expect(clock.sleep(10_000, controller.signal)).rejects.toThrow('stop');
    expect(clock.now()).toBe(350);
    expect(fired).toEqual([100, 300]);
  });

  it('gives the same jitter for the same seed', () => {
    const a = new ManualClock(0, 42);
    const b = new ManualClock(0, 42);
    expect([a.random(), a.random()]).toEqual([b.random(), b.random()]);
  });
});

describe('CircuitBreaker', () => {
  const config = { failures: 3, window_ms: 1000, cooldown_ms: 500 };

  it('only counts failures inside the window', () => {
    const clock = new ManualClock();
    const breaker = new CircuitBreaker(config, clock);
    breaker.failure();
    breaker.failure();
    clock.advance(1001);
    breaker.failure();
    expect(breaker.state).toBe('closed');
    breaker.failure();
    breaker.failure();
    expect(breaker.state).toBe('open');
    expect(breaker.allow()).toBe(false);
  });

  it('lets exactly one probe through when half-open, and reopens if it fails', () => {
    const clock = new ManualClock();
    const breaker = new CircuitBreaker(config, clock);
    for (let i = 0; i < 3; i++) breaker.failure();
    clock.advance(500);
    expect(breaker.allow()).toBe(true);
    expect(breaker.allow()).toBe(false);
    breaker.failure();
    expect(breaker.state).toBe('open');
    clock.advance(500);
    expect(breaker.allow()).toBe(true);
    breaker.success();
    expect(breaker.state).toBe('closed');
    expect(breaker.allow()).toBe(true);
  });

  it('frees the probe if the call ends without a verdict', () => {
    const clock = new ManualClock();
    const breaker = new CircuitBreaker(config, clock);
    for (let i = 0; i < 3; i++) breaker.failure();
    clock.advance(500);
    expect(breaker.allow()).toBe(true);
    breaker.release();
    expect(breaker.allow()).toBe(true);
  });
});

describe('RateLimiter', () => {
  it('allows a burst, then refills at the per-minute rate', () => {
    const clock = new ManualClock();
    const limiter = new RateLimiter(60, clock);
    for (let i = 0; i < 60; i++) expect(limiter.take().ok).toBe(true);
    const refused = limiter.take();
    expect(refused).toEqual({ ok: false, retryAfterMs: 1000 });
    clock.advance(1000);
    expect(limiter.take().ok).toBe(true);
  });
});

describe('Budget', () => {
  it('reserves the worst case, then settles to what was used', () => {
    const clock = new ManualClock(Date.parse('2026-12-31T12:00:00Z'));
    const budget = new Budget({ daily_tokens: 1000 }, clock);
    const first = budget.reserve(600, 0);
    expect(first.ok).toBe(true);
    // A second request in flight at the same time cannot overshoot.
    expect(budget.reserve(600, 0)).toMatchObject({ ok: false, reason: 'daily token budget' });
    if (first.ok) budget.settle(first.reservation, { input_tokens: 50, output_tokens: 50 }, 0);
    expect(budget.reserve(600, 0).ok).toBe(true);
    expect(budget.report()).toMatchObject({ tokens_today: 100, reserved_tokens: 600 });
  });

  it('resets tokens at UTC midnight and dollars at the start of the month', () => {
    const clock = new ManualClock(Date.parse('2026-12-31T23:59:00Z'));
    const budget = new Budget({ daily_tokens: 100, monthly_usd: 1 }, clock);
    const r = budget.reserve(100, 1);
    if (r.ok) budget.settle(r.reservation, { input_tokens: 60, output_tokens: 40 }, 1);
    const refused = budget.reserve(1, 0);
    expect(refused).toMatchObject({ ok: false, retryAfterMs: 60_000 });
    clock.advance(60_000);
    expect(budget.report()).toMatchObject({
      day: '2027-01-01',
      tokens_today: 0,
      usd_this_month: 0,
    });
  });

  it('refuses on the monthly dollar limit with the time to the next month', () => {
    const clock = new ManualClock(Date.parse('2026-02-27T00:00:00Z'));
    const budget = new Budget({ monthly_usd: 0.5 }, clock);
    expect(budget.reserve(10, 0.6)).toMatchObject({
      ok: false,
      reason: 'monthly spend budget',
      retryAfterMs: 2 * 24 * 3600 * 1000,
    });
  });
});

describe('costUsd', () => {
  const price = {
    input: 0.1,
    output: 0.5,
    long_context: { above_input_tokens: 100_000, input: 0.5, output: 2.5 },
  };

  it('prices per million tokens', () => {
    expect(costUsd({ input_tokens: 50_000, output_tokens: 10_000 }, price)).toBeCloseTo(0.01, 9);
  });

  it('switches the whole request to the long-context tier past the threshold', () => {
    expect(costUsd({ input_tokens: 200_000, output_tokens: 1000 }, price)).toBeCloseTo(0.1025);
  });

  it('is zero when no price is configured', () => {
    expect(costUsd({ input_tokens: 5, output_tokens: 5 }, undefined)).toBe(0);
  });

  it('estimates about four characters per token plus overhead', () => {
    expect(estimateInputTokens(['abcdefgh', ''])).toBe(2 + 4 + 0 + 4);
  });
});

describe('ResponseCache', () => {
  it('expires entries and evicts the least recently used', () => {
    const clock = new ManualClock();
    const cache = new ResponseCache(2, clock);
    cache.set('a', completion, 10);
    cache.set('b', completion, 10);
    expect(cache.get('a')).toBeDefined();
    cache.set('c', completion, 10);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    clock.advance(10_000);
    expect(cache.get('a')).toBeUndefined();
  });

  it('keys on team, route and the whole request', () => {
    const req = { messages: [{ role: 'user' as const, content: 'hi' }], max_tokens: 10 };
    const base = cacheKey('team-a', 'fast', req);
    expect(cacheKey('team-a', 'fast', { ...req })).toBe(base);
    expect(cacheKey('team-b', 'fast', req)).not.toBe(base);
    expect(cacheKey('team-a', 'smart', req)).not.toBe(base);
    expect(cacheKey('team-a', 'fast', { ...req, max_tokens: 11 })).not.toBe(base);
    expect(cacheKey('team-a', 'fast', { ...req, system: 'x' })).not.toBe(base);
  });
});

describe('metrics', () => {
  it('renders Prometheus text with escaped labels and cumulative buckets', () => {
    const registry = new Registry();
    const c = registry.counter('c_total', 'help');
    c.inc({ a: 'x"y' }, 2);
    const h = registry.histogram('h_seconds', 'help', [1, 0.5]);
    h.observe({}, 0.2);
    h.observe({}, 0.7);
    const text = registry.render();
    expect(text).toContain('c_total{a="x\\"y"} 2');
    expect(text).toContain('h_seconds_bucket{le="0.5"} 1');
    expect(text).toContain('h_seconds_bucket{le="1"} 2');
    expect(text).toContain('h_seconds_bucket{le="+Inf"} 2');
    expect(text).toContain('h_seconds_sum 0.9');
  });
});
