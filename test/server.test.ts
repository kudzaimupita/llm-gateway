import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { systemClock } from '../src/clock.ts';
import type { GatewayConfig } from '../src/config.ts';
import type { RequestLog } from '../src/gateway.ts';
import type { Provider } from '../src/providers/provider.ts';
import { createGatewayServer } from '../src/server.ts';
import { KEYS, baseConfig, makeGateway, planned, sha } from './helpers.ts';

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
});

async function start(
  config: GatewayConfig = baseConfig(),
  providers: Record<string, Provider> = {},
): Promise<{ url: string; logs: RequestLog[] }> {
  const all = {
    a: planned('a', systemClock, [], 1),
    b: planned('b', systemClock, [], 1),
    ...providers,
  };
  const { gateway, logs } = makeGateway(config, systemClock, all);
  const server = createGatewayServer(gateway);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  open.push(
    () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, logs };
}

function chat(
  url: string,
  body: unknown,
  key = KEYS.search,
  init: RequestInit = {},
): Promise<Response> {
  return fetch(`${url}/v1/chat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...init,
  });
}

const ask = (extra: Record<string, unknown> = {}) => ({
  model: 'fast',
  messages: [{ role: 'user', content: 'hello there' }],
  max_tokens: 50,
  ...extra,
});

/** Response bodies in these tests are checked field by field, so read them loosely typed. */
async function read(res: Response): Promise<any> {
  return res.json();
}

function parseSse(text: string): { event: string; data: any }[] {
  return text
    .trim()
    .split('\n\n')
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))?.slice(7) ?? '';
      const data = JSON.parse(lines.find((l) => l.startsWith('data: '))?.slice(6) ?? 'null');
      return { event, data };
    });
}

describe('POST /v1/chat', () => {
  it('requires a known bearer key', async () => {
    const { url } = await start();
    expect((await chat(url, ask(), 'wrong')).status).toBe(401);
    const res = await fetch(`${url}/v1/chat`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect(await read(res)).toMatchObject({ error: { type: 'unauthorized' } });
  });

  it('answers, prices the call and logs it without the prompt', async () => {
    const { url, logs } = await start();
    const res = await chat(url, ask());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-gateway-target')).toBe('a/m1');
    expect(res.headers.get('x-gateway-cache')).toBe('miss');
    const body = await read(res);
    expect(body).toMatchObject({
      model: 'fast',
      provider: 'a',
      provider_model: 'm1',
      cached: false,
    });
    expect(body.id).toBe(res.headers.get('x-request-id'));
    const { input_tokens, output_tokens } = body.usage;
    expect(body.cost_usd).toBeCloseTo((input_tokens * 1 + output_tokens * 5) / 1e6, 9);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ team: 'search', route: 'fast', status: 200, target: 'a/m1' });
    expect(JSON.stringify(logs[0])).not.toContain('hello there');
  });

  it('shows the fallback in the attempts', async () => {
    const { url } = await start(baseConfig(), { a: planned('a', systemClock, [529, 529], 1) });
    const body = await read(await chat(url, ask()));
    expect(body.provider).toBe('b');
    expect(body.attempts.map((a: any) => a.outcome)).toEqual([
      'retryable_error',
      'retryable_error',
      'ok',
    ]);
  });

  it('streams server-sent events with usage and cost at the end', async () => {
    const { url } = await start();
    const res = await chat(url, ask({ stream: true }));
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSse(await res.text());
    expect(events[0]).toMatchObject({ event: 'start', data: { provider: 'a', cached: false } });
    const text = events
      .filter((e) => e.event === 'delta')
      .map((e) => e.data.text)
      .join('');
    expect(text).toBe('[a/m1] hello there');
    expect(events.at(-1)).toMatchObject({ event: 'end', data: { stop_reason: 'stop' } });
    expect(events.at(-1)?.data.cost_usd).toBeGreaterThan(0);
  });

  it('ends a stream with an error event if the provider fails mid-answer', async () => {
    const { url, logs } = await start(baseConfig(), {
      a: planned('a', systemClock, ['fail_mid_stream'], 1),
    });
    const events = parseSse(await (await chat(url, ask({ stream: true }))).text());
    expect(events.at(-1)).toMatchObject({
      event: 'error',
      data: { error: { type: 'stream_interrupted' } },
    });
    expect(logs[0]).toMatchObject({ status: 502, error: 'stream_interrupted' });
  });

  it('serves repeats from the cache, per team, at no cost', async () => {
    const a = planned('a', systemClock, [], 1);
    const { url } = await start(baseConfig(), { a });
    const first = await read(await chat(url, ask({ model: 'cached' })));
    const res = await chat(url, ask({ model: 'cached' }));
    const second = await read(res);
    expect(res.headers.get('x-gateway-cache')).toBe('hit');
    expect(second).toMatchObject({ cached: true, cost_usd: 0, content: first.content });
    expect(a.calls).toBe(1);
    const streamed = parseSse(
      await (await chat(url, ask({ model: 'cached', stream: true }))).text(),
    );
    expect(streamed[0]?.data.cached).toBe(true);
    // Opting out skips the cache.
    await chat(url, ask({ model: 'cached', cache: false }));
    expect(a.calls).toBe(2);
  });

  it('does not share cached answers between teams', async () => {
    const config = baseConfig({
      teams: [
        { id: 'search', key_sha256: sha(KEYS.search) },
        { id: 'support', key_sha256: sha(KEYS.support) },
      ],
    });
    const a = planned('a', systemClock, [], 1);
    const { url } = await start(config, { a });
    await chat(url, ask({ model: 'cached' }));
    const other = await read(await chat(url, ask({ model: 'cached' }), KEYS.support));
    expect(other.cached).toBe(false);
    expect(a.calls).toBe(2);
  });

  it('rate-limits per team with Retry-After', async () => {
    const config = baseConfig({
      teams: [{ id: 'search', key_sha256: sha(KEYS.search), rate_limit_rpm: 2 }],
    });
    const { url } = await start(config);
    expect((await chat(url, ask())).status).toBe(200);
    expect((await chat(url, ask())).status).toBe(200);
    const res = await chat(url, ask());
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await read(res)).toMatchObject({ error: { type: 'rate_limited' } });
  });

  it('refuses requests once the token budget cannot cover the worst case', async () => {
    const config = baseConfig({
      teams: [{ id: 'search', key_sha256: sha(KEYS.search), budget: { daily_tokens: 150 } }],
    });
    const { url } = await start(config);
    // Reserves about 8 + 50 tokens, then is charged what it used (well under).
    expect((await chat(url, ask())).status).toBe(200);
    const big = await chat(url, ask({ max_tokens: 140 }));
    expect(big.status).toBe(429);
    expect(await read(big)).toMatchObject({ error: { type: 'budget_exceeded' } });
    const usage = await read(
      await fetch(`${url}/v1/usage`, { headers: { authorization: `Bearer ${KEYS.search}` } }),
    );
    expect(usage).toMatchObject({ team: 'search', daily_tokens: 150, reserved_tokens: 0 });
    expect(usage.tokens_today).toBeGreaterThan(0);
  });

  it('rejects bad requests with clear errors', async () => {
    const { url } = await start();
    const cases: [unknown, number, string][] = [
      [ask({ model: 'nope' }), 404, 'unknown_model'],
      [ask({ temperature: 0.2 }), 400, 'invalid_request'],
      [ask({ messages: [] }), 400, 'invalid_request'],
      [ask({ messages: [{ role: 'assistant', content: 'hi' }] }), 400, 'invalid_request'],
      [ask({ max_tokens: 0 }), 400, 'invalid_request'],
      [ask({ max_tokens: 9000 }), 400, 'invalid_request'],
    ];
    for (const [body, status, type] of cases) {
      const res = await chat(url, body);
      expect(res.status, JSON.stringify(body)).toBe(status);
      expect((await read(res)).error.type).toBe(type);
    }
    const notJson = await chat(url, 'x', KEYS.search, { body: '{oops' });
    expect(notJson.status).toBe(400);
    const wrongType = await chat(url, ask(), KEYS.search, {
      headers: { authorization: `Bearer ${KEYS.search}`, 'content-type': 'text/plain' },
    });
    expect(wrongType.status).toBe(415);
  });

  it('keeps teams to their allowed routes', async () => {
    const { url } = await start();
    expect((await chat(url, ask({ model: 'solo' }), KEYS.support)).status).toBe(403);
    expect((await chat(url, ask({ model: 'fast' }), KEYS.support)).status).toBe(200);
  });

  it('passes a provider 400 through without falling back', async () => {
    const b = planned('b', systemClock, [], 1);
    const { url } = await start(baseConfig(), { a: planned('a', systemClock, [400], 1), b });
    expect((await chat(url, ask())).status).toBe(400);
    expect(b.calls).toBe(0);
  });

  it('aborts the provider call when the client disconnects', async () => {
    const { url, logs } = await start(baseConfig(), { a: planned('a', systemClock, ['hang'], 1) });
    const controller = new AbortController();
    const pending = chat(url, ask({ stream: true }), KEYS.search, { signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 100);
    await expect(pending).rejects.toThrow();
    for (let i = 0; i < 50 && logs.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(logs[0]).toMatchObject({ status: 499, error: 'client_closed' });
  });
});

describe('other endpoints', () => {
  it('serves health, metrics, and 404/405 for the rest', async () => {
    const { url } = await start();
    await chat(url, ask());
    const health = await read(await fetch(`${url}/healthz`));
    expect(health).toEqual({ status: 'ok', breakers: { 'a/m1': 'closed', 'b/m2': 'closed' } });
    const metrics = await (await fetch(`${url}/metrics`)).text();
    expect(metrics).toContain('gateway_requests_total{route="fast",status="200",team="search"} 1');
    expect(metrics).toContain('gateway_attempts_total{outcome="ok",target="a/m1"} 1');
    expect(metrics).toContain('gateway_breaker_state{target="a/m1"} 0');
    expect(metrics).toContain('gateway_request_duration_seconds_count{route="fast"} 1');
    expect((await fetch(`${url}/nope`)).status).toBe(404);
    expect((await fetch(`${url}/v1/chat`)).status).toBe(405);
  });
});
