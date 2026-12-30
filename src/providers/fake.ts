import type { Clock } from '../clock.ts';
import type { Completion, ProviderEvent } from '../types.ts';
import { ProviderError, kindForStatus, type Provider, type ProviderRequest } from './provider.ts';

/** What one call to the fake does. A number fails with that HTTP status. */
export type FakeBehaviour = 'ok' | 'hang' | 'fail_mid_stream' | number;

export interface FakeOptions {
  clock: Clock;
  /** Latency range in milliseconds for a successful call. */
  latencyMs?: [number, number];
  /** Share of calls that fail with ``failureStatus``. */
  failureRate?: number;
  failureStatus?: number;
  /** Time windows [start, end) in clock milliseconds during which every call hangs. */
  outages?: [number, number][];
  /** Overrides everything above: decide per call (0-based call number). */
  plan?: (call: number) => FakeBehaviour;
  seed?: number;
}

/**
 * A deterministic stand-in for a model API: it echoes the last user message, reports usage
 * at about four characters per token, and fails, stalls or slows down on a seeded schedule.
 */
export class FakeProvider implements Provider {
  readonly name: string;
  calls = 0;
  private readonly options: FakeOptions;
  private seed: number;

  constructor(name: string, options: FakeOptions) {
    this.name = name;
    this.options = options;
    this.seed = options.seed ?? 1;
  }

  private rand(): number {
    this.seed = (this.seed + 0x6d2b79f5) | 0;
    let t = this.seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private decide(): { behaviour: FakeBehaviour; latency: number } {
    const call = this.calls++;
    const [lo, hi] = this.options.latencyMs ?? [20, 80];
    const latency = lo + (hi - lo) * this.rand();
    const failRoll = this.rand();
    if (this.options.plan) return { behaviour: this.options.plan(call), latency };
    const now = this.options.clock.now();
    if (this.options.outages?.some(([start, end]) => now >= start && now < end)) {
      return { behaviour: 'hang', latency };
    }
    if (failRoll < (this.options.failureRate ?? 0)) {
      return { behaviour: this.options.failureStatus ?? 529, latency: latency / 4 };
    }
    return { behaviour: 'ok', latency };
  }

  private reply(model: string, request: ProviderRequest): Completion {
    const last = [...request.messages].reverse().find((m) => m.role === 'user');
    const full = `[${this.name}/${model}] ${last?.content ?? ''}`;
    const limit = request.max_tokens * 4;
    const content = full.slice(0, limit);
    const inputChars =
      (request.system?.length ?? 0) + request.messages.reduce((n, m) => n + m.content.length, 0);
    return {
      content,
      stop_reason: full.length > limit ? 'length' : 'stop',
      usage: {
        input_tokens: Math.ceil(inputChars / 4),
        output_tokens: Math.ceil(content.length / 4),
      },
    };
  }

  private async act(behaviour: FakeBehaviour, latency: number, signal: AbortSignal): Promise<void> {
    if (behaviour === 'hang') {
      await this.options.clock.sleep(24 * 3600 * 1000, signal);
      throw new Error('unreachable: a hanging call is only ended by its abort signal');
    }
    await this.options.clock.sleep(latency, signal);
    if (typeof behaviour === 'number') {
      throw new ProviderError(kindForStatus(behaviour), `${this.name}: ${String(behaviour)}`, {
        status: behaviour,
      });
    }
  }

  async complete(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<Completion> {
    const { behaviour, latency } = this.decide();
    await this.act(behaviour === 'fail_mid_stream' ? 'ok' : behaviour, latency, signal);
    return this.reply(model, request);
  }

  async *stream(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent> {
    const { behaviour, latency } = this.decide();
    const result = this.reply(model, request);
    const words = result.content.split(/(?<= )/);
    await this.act(behaviour === 'fail_mid_stream' ? 'ok' : behaviour, latency / 2, signal);
    for (const [i, word] of words.entries()) {
      if (behaviour === 'fail_mid_stream' && i === Math.floor(words.length / 2)) {
        throw new ProviderError('retryable', `${this.name}: connection reset mid-stream`);
      }
      yield { type: 'delta', text: word };
      await this.options.clock.sleep(latency / 2 / words.length, signal);
    }
    yield { type: 'end', stop_reason: result.stop_reason, usage: result.usage };
  }
}
