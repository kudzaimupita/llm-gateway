import { describe, expect, it } from 'vitest';

import { ManualClock } from '../src/clock.ts';
import { ProviderError } from '../src/providers/provider.ts';
import { GatewayError } from '../src/router.ts';
import { collect, hello, makeRouter, planned, route } from './helpers.ts';

const signal = (): AbortSignal => new AbortController().signal;

/** The GatewayError a call fails with; fails the test if the call succeeds. */
function failure(call: Promise<unknown>): Promise<GatewayError> {
  return call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (e: unknown) => e as GatewayError,
  );
}

describe('Router.complete', () => {
  it('answers from the first target when it works', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, ['ok']);
    const router = makeRouter(clock, { a, b: planned('b', clock, []) });
    const result = await router.complete(route(['a/m', 'b/m']), hello, signal());
    expect(result.target.id).toBe('a/m');
    expect(result.attempts.map((x) => x.outcome)).toEqual(['ok']);
    expect(result.value.content).toContain('hello there');
  });

  it('retries a transient failure on the same target after a backoff', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, [529, 'ok'], 0);
    const result = await makeRouter(clock, { a }).complete(route(['a/m']), hello, signal());
    expect(result.attempts.map((x) => [x.outcome, x.status])).toEqual([
      ['retryable_error', 529],
      ['ok', undefined],
    ]);
    expect(a.calls).toBe(2);
  });

  it('falls back to the next target once retries run out', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, [503, 503]);
    const b = planned('b', clock, ['ok']);
    const result = await makeRouter(clock, { a, b }).complete(
      route(['a/m', 'b/m']),
      hello,
      signal(),
    );
    expect(result.target.id).toBe('b/m');
    expect(result.attempts.map((x) => x.target)).toEqual(['a/m', 'a/m', 'b/m']);
  });

  it('skips straight to the next target on an auth or not-found error', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, [401]);
    const b = planned('b', clock, ['ok']);
    const result = await makeRouter(clock, { a, b }).complete(
      route(['a/m', 'b/m']),
      hello,
      signal(),
    );
    expect(a.calls).toBe(1);
    expect(result.attempts.map((x) => x.outcome)).toEqual(['target_error', 'ok']);
  });

  it('returns a bad request to the caller without trying anyone else', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, [400]);
    const b = planned('b', clock, ['ok']);
    const error = await failure(
      makeRouter(clock, { a, b }).complete(route(['a/m', 'b/m']), hello, signal()),
    );
    expect(error).toBeInstanceOf(GatewayError);
    expect(error.status).toBe(400);
    expect(b.calls).toBe(0);
  });

  it('times out a hanging target and falls back', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, ['hang', 'hang']);
    const b = planned('b', clock, ['ok'], 10);
    const policy = route(['a/m', 'b/m'], { attempt_timeout_ms: 500 });
    const result = await makeRouter(clock, { a, b }).complete(policy, hello, signal());
    expect(result.attempts.map((x) => [x.outcome, x.ms])).toEqual([
      ['timeout', 500],
      ['timeout', 500],
      ['ok', 10],
    ]);
  });

  it('honours a short Retry-After and skips a long one', async () => {
    const clock = new ManualClock();
    const short = {
      name: 's',
      calls: 0,
      complete: () => {
        short.calls++;
        if (short.calls === 1) {
          return Promise.reject(
            new ProviderError('retryable', 'busy', { status: 429, retryAfterMs: 1500 }),
          );
        }
        return Promise.resolve({
          content: 'ok',
          stop_reason: 'stop' as const,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
      stream: () => {
        throw new Error('unused');
      },
    };
    const router = makeRouter(clock, { s: short });
    const before = clock.now();
    await router.complete(route(['s/m']), hello, signal());
    expect(clock.now() - before).toBeGreaterThanOrEqual(1500);

    const long = planned('l', clock, []);
    const slow = {
      ...short,
      calls: 0,
      complete: () =>
        Promise.reject(
          new ProviderError('retryable', 'busy', { status: 429, retryAfterMs: 60_000 }),
        ),
    };
    const router2 = makeRouter(clock, { slow, l: long });
    const t0 = clock.now();
    const result = await router2.complete(route(['slow/m', 'l/m']), hello, signal());
    expect(result.target.id).toBe('l/m');
    // No 60 s wait and no second try: it moved on at once.
    expect(result.attempts.filter((x) => x.target === 'slow/m')).toHaveLength(1);
    expect(clock.now() - t0).toBeLessThan(1000);
  });

  it('gives up with 504 when the deadline passes', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, ['hang', 'hang', 'hang']);
    const policy = route(['a/m'], { attempt_timeout_ms: 1000, deadline_ms: 1500, retries: 5 });
    const error = await failure(makeRouter(clock, { a }).complete(policy, hello, signal()));
    expect(error.status).toBe(504);
    expect(clock.now()).toBeLessThanOrEqual(1500);
  });

  it('reports 502 with every attempt when all targets fail', async () => {
    const clock = new ManualClock();
    const router = makeRouter(clock, {
      a: planned('a', clock, [500, 500]),
      b: planned('b', clock, [500, 500]),
    });
    const error = await failure(router.complete(route(['a/m', 'b/m']), hello, signal()));
    expect(error.status).toBe(502);
    expect(error.attempts).toHaveLength(4);
  });

  it('opens the breaker after repeated failures, skips the target, then probes it', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, [500, 500, 500, 'ok']);
    const b = planned('b', clock, []);
    const router = makeRouter(clock, { a, b });
    const policy = route(['a/m', 'b/m'], { retries: 0 });
    for (let i = 0; i < 3; i++) await router.complete(policy, hello, signal());
    expect(router.target('a/m')?.breaker.state).toBe('open');

    const skipped = await router.complete(policy, hello, signal());
    expect(skipped.attempts[0]).toMatchObject({ target: 'a/m', outcome: 'breaker_open' });
    expect(a.calls).toBe(3);

    clock.advance(5_000);
    expect(router.target('a/m')?.breaker.state).toBe('half_open');
    const probe = await router.complete(policy, hello, signal());
    expect(probe.target.id).toBe('a/m');
    expect(router.target('a/m')?.breaker.state).toBe('closed');
  });

  it('answers 503 when every target is open', async () => {
    const clock = new ManualClock();
    const router = makeRouter(clock, { a: planned('a', clock, [500, 500, 500]) });
    const policy = route(['a/m'], { retries: 0 });
    for (let i = 0; i < 3; i++)
      await router.complete(policy, hello, signal()).catch(() => undefined);
    const error = await failure(router.complete(policy, hello, signal()));
    expect(error.status).toBe(503);
  });

  it('stops when the caller aborts, without blaming the target', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, ['ok']);
    const controller = new AbortController();
    controller.abort(new Error('client left'));
    const router = makeRouter(clock, { a });
    await expect(router.complete(route(['a/m']), hello, controller.signal)).rejects.toThrow(
      'client left',
    );
    expect(router.target('a/m')?.breaker.state).toBe('closed');
  });
});

describe('Router.stream', () => {
  it('falls back while nothing has been sent yet', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, [529, 529]);
    const b = planned('b', clock, ['ok']);
    const routed = await makeRouter(clock, { a, b }).stream(route(['a/m', 'b/m']), hello, signal());
    const events = await collect(routed.events);
    expect(routed.target.id).toBe('b/m');
    const text = events.map((e) => (e.type === 'delta' ? e.text : '')).join('');
    expect(text).toContain('hello there');
    expect(events.at(-1)).toMatchObject({ type: 'end', stop_reason: 'stop' });
  });

  it('cannot fall back after text has gone out: the failure surfaces', async () => {
    const clock = new ManualClock();
    const a = planned('a', clock, ['fail_mid_stream']);
    const b = planned('b', clock, ['ok']);
    const router = makeRouter(clock, { a, b });
    const routed = await router.stream(route(['a/m', 'b/m']), hello, signal());
    await expect(collect(routed.events)).rejects.toThrow('mid-stream');
    expect(b.calls).toBe(0);
  });
});
