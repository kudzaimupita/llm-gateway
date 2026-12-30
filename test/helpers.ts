import { createHash } from 'node:crypto';

import { CircuitBreaker } from '../src/breaker.ts';
import type { Clock } from '../src/clock.ts';
import { parseConfig, type GatewayConfig } from '../src/config.ts';
import { Gateway, type RequestLog } from '../src/gateway.ts';
import { FakeProvider, type FakeBehaviour } from '../src/providers/fake.ts';
import type { Provider } from '../src/providers/provider.ts';
import { Router, type RoutePolicy, type Target } from '../src/router.ts';

export const sha = (key: string): string => createHash('sha256').update(key).digest('hex');

export const KEYS = { search: 'key-search', support: 'key-support' };

/** A two-provider config: "a" and "b" are fakes; tests replace them with planned fakes. */
export function baseConfig(overrides: Record<string, unknown> = {}): GatewayConfig {
  return parseConfig({
    retry: { base_ms: 100, max_ms: 1000, max_retry_after_ms: 2000 },
    breaker: { failures: 3, window_ms: 10_000, cooldown_ms: 5_000 },
    providers: { a: { type: 'fake' }, b: { type: 'fake' } },
    routes: {
      fast: {
        targets: ['a/m1', 'b/m2'],
        retries: 1,
        attempt_timeout_ms: 1000,
        deadline_ms: 10_000,
      },
      cached: { targets: ['a/m1'], cache_ttl_s: 60 },
      solo: { targets: ['a/m1'], retries: 0 },
    },
    pricing: {
      'a/m1': { input: 1, output: 5 },
      'b/m2': { input: 2, output: 10 },
    },
    teams: [
      { id: 'search', key_sha256: sha(KEYS.search) },
      { id: 'support', key_sha256: sha(KEYS.support), routes: ['fast'] },
    ],
    ...overrides,
  });
}

export function planned(
  name: string,
  clock: Clock,
  plan: FakeBehaviour[],
  latency = 50,
): FakeProvider {
  return new FakeProvider(name, {
    clock,
    latencyMs: [latency, latency],
    plan: (call) => plan[call] ?? 'ok',
  });
}

export function makeGateway(
  config: GatewayConfig,
  clock: Clock,
  providers: Record<string, Provider>,
): { gateway: Gateway; logs: RequestLog[] } {
  const logs: RequestLog[] = [];
  const gateway = new Gateway(config, {
    clock,
    providers: new Map(Object.entries(providers)),
    log: (entry) => logs.push(entry),
  });
  return { gateway, logs };
}

export function makeRouter(
  clock: Clock,
  providers: Record<string, Provider>,
  breaker = { failures: 3, window_ms: 10_000, cooldown_ms: 5_000 },
): Router {
  const targets = new Map<string, Target>();
  for (const [name, provider] of Object.entries(providers)) {
    const id = `${name}/m`;
    targets.set(id, { id, provider, model: 'm', breaker: new CircuitBreaker(breaker, clock) });
  }
  return new Router(targets, { base_ms: 100, max_ms: 1000, max_retry_after_ms: 2000 }, clock);
}

export function route(targets: string[], extra: Partial<RoutePolicy> = {}): RoutePolicy {
  return {
    name: 'test',
    targets,
    retries: 1,
    attempt_timeout_ms: 1000,
    deadline_ms: 10_000,
    ...extra,
  };
}

export const hello = {
  messages: [{ role: 'user' as const, content: 'hello there' }],
  max_tokens: 50,
};

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}
