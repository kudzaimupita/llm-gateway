/**
 * Deterministic resilience comparison on simulated time.
 *
 * One client sends 2,000 requests, one every 500 ms of simulated time (or as soon as the
 * previous answer arrives, if that is later). The primary provider fails 5% of calls with
 * 529 and is fully down (every call hangs) between 200 s and 500 s. The secondary is slower
 * and fails 2% of calls. The same seeds drive every run, so only the routing policy differs.
 *
 *   node scripts/chaos.ts
 */
import { createHash } from 'node:crypto';

import { ManualClock } from '../src/clock.ts';
import { parseConfig } from '../src/config.ts';
import { Gateway } from '../src/gateway.ts';
import { FakeProvider } from '../src/providers/fake.ts';
import { GatewayError } from '../src/router.ts';

const REQUESTS = 2000;
const INTERVAL_MS = 500;
const OUTAGE: [number, number] = [200_000, 500_000];
const KEY = 'bench-key';
const KEY_SHA = createHash('sha256').update(KEY).digest('hex');

interface Scenario {
  name: string;
  targets: string[];
  retries: number;
  breaker: boolean;
}

const scenarios: Scenario[] = [
  { name: 'primary only, no retries', targets: ['primary/m'], retries: 0, breaker: false },
  { name: 'primary only, 2 retries', targets: ['primary/m'], retries: 2, breaker: false },
  {
    name: 'fallback, no breaker',
    targets: ['primary/m', 'secondary/m'],
    retries: 1,
    breaker: false,
  },
  { name: 'fallback + breaker', targets: ['primary/m', 'secondary/m'], retries: 1, breaker: true },
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

async function run(scenario: Scenario): Promise<Record<string, string>> {
  const clock = new ManualClock(0, 7);
  const primary = new FakeProvider('primary', {
    clock,
    latencyMs: [300, 900],
    failureRate: 0.05,
    failureStatus: 529,
    outages: [OUTAGE],
    seed: 11,
  });
  const secondary = new FakeProvider('secondary', {
    clock,
    latencyMs: [400, 1200],
    failureRate: 0.02,
    failureStatus: 503,
    seed: 23,
  });
  const config = parseConfig({
    retry: { base_ms: 250, max_ms: 4000, max_retry_after_ms: 5000 },
    breaker: scenario.breaker
      ? { failures: 5, window_ms: 30_000, cooldown_ms: 15_000 }
      : { failures: 1_000_000, window_ms: 1, cooldown_ms: 1 },
    providers: { primary: { type: 'fake' }, secondary: { type: 'fake' } },
    routes: {
      r: {
        targets: scenario.targets,
        retries: scenario.retries,
        attempt_timeout_ms: 5000,
        deadline_ms: 20_000,
      },
    },
    teams: [{ id: 'bench', key_sha256: KEY_SHA }],
  });
  const gateway = new Gateway(config, {
    clock,
    providers: new Map([
      ['primary', primary],
      ['secondary', secondary],
    ]),
  });
  const team = gateway.authenticate(`Bearer ${KEY}`);

  const latencies: number[] = [];
  const outageLatencies: number[] = [];
  const failures = new Map<string, number>();
  let ok = 0;
  let primaryCallsInOutage = 0;
  for (let i = 0; i < REQUESTS; i++) {
    const arrival = i * INTERVAL_MS;
    if (clock.now() < arrival) clock.advance(arrival - clock.now());
    const started = clock.now();
    const before = primary.calls;
    try {
      await gateway.chat(
        team,
        {
          model: 'r',
          messages: [{ role: 'user', content: `request ${String(i)}` }],
          max_tokens: 64,
        },
        new AbortController().signal,
      );
      ok++;
    } catch (err) {
      const type = err instanceof GatewayError ? `${String(err.status)} ${err.type}` : 'other';
      failures.set(type, (failures.get(type) ?? 0) + 1);
    }
    const latency = clock.now() - started;
    if (started >= OUTAGE[0] && started < OUTAGE[1]) {
      primaryCallsInOutage += primary.calls - before;
      outageLatencies.push(latency);
    }
    latencies.push(latency);
  }
  latencies.sort((a, b) => a - b);
  outageLatencies.sort((a, b) => a - b);
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;
  return {
    policy: scenario.name,
    answered: `${((100 * ok) / REQUESTS).toFixed(1)}%`,
    'p50 latency': seconds(percentile(latencies, 50)),
    'p99 latency': seconds(percentile(latencies, 99)),
    'requests sent during outage': String(outageLatencies.length),
    'their median latency': seconds(percentile(outageLatencies, 50)),
    'calls to the dead primary': String(primaryCallsInOutage),
    'provider calls per request': ((primary.calls + secondary.calls) / REQUESTS).toFixed(2),
    errors: [...failures].map(([k, v]) => `${String(v)} × ${k}`).join(', ') || 'none',
  };
}

const rows = [];
for (const scenario of scenarios) rows.push(await run(scenario));
const headers = Object.keys(rows[0] ?? {});
console.log(`| ${headers.join(' | ')} |`);
console.log(`|${headers.map(() => '---').join('|')}|`);
for (const row of rows) console.log(`| ${headers.map((h) => row[h] ?? '').join(' | ')} |`);
