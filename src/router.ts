import type { CircuitBreaker } from './breaker.ts';
import type { Clock } from './clock.ts';
import { ProviderError, type Provider, type ProviderRequest } from './providers/provider.ts';
import type { Attempt, AttemptOutcome, Completion, ProviderEvent } from './types.ts';

export interface Target {
  /** "provider/model", as written in the config. */
  id: string;
  provider: Provider;
  model: string;
  breaker: CircuitBreaker;
}

export interface RoutePolicy {
  name: string;
  targets: string[];
  /** Extra attempts on the same target after a retryable error, before falling back. */
  retries: number;
  /** Per attempt; for streams this is the time to the first token and between tokens. */
  attempt_timeout_ms: number;
  /** For the whole request, across every attempt and wait. */
  deadline_ms: number;
}

export interface RetryPolicy {
  base_ms: number;
  max_ms: number;
  /** A Retry-After longer than this sends the request to the next target instead of waiting. */
  max_retry_after_ms: number;
}

/** An error the gateway returns to its caller, with the HTTP status to use. */
export class GatewayError extends Error {
  readonly status: number;
  readonly type: string;
  readonly attempts: Attempt[];
  readonly retryAfterMs: number | undefined;

  constructor(
    status: number,
    type: string,
    message: string,
    options: { attempts?: Attempt[]; retryAfterMs?: number | undefined } = {},
  ) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.type = type;
    this.attempts = options.attempts ?? [];
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface Routed<T> {
  value: T;
  target: Target;
  attempts: Attempt[];
}

export interface RoutedStream {
  target: Target;
  attempts: Attempt[];
  events: AsyncIterable<ProviderEvent>;
}

const OUTCOME: Record<ProviderError['kind'], AttemptOutcome> = {
  retryable: 'retryable_error',
  target: 'target_error',
  request: 'request_error',
  timeout: 'timeout',
};

export class Router {
  private readonly targets: Map<string, Target>;
  private readonly retry: RetryPolicy;
  private readonly clock: Clock;
  private readonly onAttempt: ((attempt: Attempt) => void) | undefined;

  constructor(
    targets: Map<string, Target>,
    retry: RetryPolicy,
    clock: Clock,
    onAttempt?: (attempt: Attempt) => void,
  ) {
    this.targets = targets;
    this.retry = retry;
    this.clock = clock;
    this.onAttempt = onAttempt;
  }

  target(id: string): Target | undefined {
    return this.targets.get(id);
  }

  async complete(
    route: RoutePolicy,
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<Routed<Completion>> {
    const routed = await this.run(route, signal, (target, attemptSignal) =>
      target.provider.complete(target.model, request, attemptSignal),
    );
    routed.release();
    return { value: routed.value, target: routed.target, attempts: routed.attempts };
  }

  /**
   * Open a stream on the first target that produces a first event. Falling back is only
   * possible until then: once text has gone to the client, a failure ends the stream.
   */
  async stream(
    route: RoutePolicy,
    request: ProviderRequest,
    signal: AbortSignal,
  ): Promise<RoutedStream> {
    const routed = await this.run(route, signal, async (target, attemptSignal) => {
      const iterable = target.provider.stream(target.model, request, attemptSignal);
      const iterator = iterable[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done) {
        throw new ProviderError('retryable', `${target.id}: stream closed before any event`);
      }
      return { iterator, first: first.value };
    });
    const { target } = routed;
    const { iterator, first } = routed.value;
    const idleMs = route.attempt_timeout_ms;
    const clock = this.clock;

    async function* events(): AsyncIterable<ProviderEvent> {
      let finished = false;
      try {
        yield first;
        for (;;) {
          const next = await withTimeout(
            () => iterator.next(),
            idleMs,
            clock,
            routed.abort,
            target.id,
          );
          if (next.done) break;
          yield next.value;
        }
        finished = true;
      } catch (err) {
        if (!signal.aborted) target.breaker.failure();
        throw toProviderError(err);
      } finally {
        if (!finished) routed.abort(new Error('stream closed'));
        routed.release();
        await iterator.return?.();
      }
    }

    return { target, attempts: routed.attempts, events: events() };
  }

  private async run<T>(
    route: RoutePolicy,
    signal: AbortSignal,
    call: (target: Target, signal: AbortSignal) => Promise<T>,
  ): Promise<Routed<T> & { release: () => void; abort: (reason: unknown) => void }> {
    const deadline = this.clock.now() + route.deadline_ms;
    const attempts: Attempt[] = [];
    const record = (attempt: Attempt): void => {
      attempts.push(attempt);
      this.onAttempt?.(attempt);
    };
    let lastError: ProviderError | undefined;
    let sawBreakerOpen = false;
    let outOfTime = false;

    for (const id of route.targets) {
      const target = this.targets.get(id);
      if (!target) throw new Error(`route ${route.name} names unknown target ${id}`);
      for (let attempt = 0; attempt <= route.retries; attempt++) {
        throwIfAborted(signal);
        const remaining = deadline - this.clock.now();
        if (remaining <= 0) {
          throw new GatewayError(
            504,
            'deadline_exceeded',
            `no answer within ${String(route.deadline_ms)} ms`,
            {
              attempts,
            },
          );
        }
        if (!target.breaker.allow()) {
          sawBreakerOpen = true;
          record({ target: id, outcome: 'breaker_open', ms: 0 });
          break;
        }
        const started = this.clock.now();
        const link = linkedController(signal);
        try {
          const value = await withTimeout(
            () => call(target, link.signal),
            Math.min(route.attempt_timeout_ms, remaining),
            this.clock,
            link.abort,
            id,
          );
          target.breaker.success();
          record({ target: id, outcome: 'ok', ms: this.clock.now() - started });
          return { value, target, attempts, release: link.release, abort: link.abort };
        } catch (err) {
          link.abort(err);
          link.release();
          if (signal.aborted) {
            target.breaker.release();
            throw err;
          }
          const error = toProviderError(err);
          record({
            target: id,
            outcome: OUTCOME[error.kind],
            ...(error.status ? { status: error.status } : {}),
            ms: this.clock.now() - started,
          });
          if (error.kind === 'request') {
            // The target answered; the request is at fault, so the target is healthy.
            target.breaker.success();
            throw new GatewayError(error.status ?? 400, 'invalid_request', error.message, {
              attempts,
            });
          }
          target.breaker.failure();
          lastError = error;
          if (error.kind === 'target' || attempt === route.retries) break;
          const wait = this.backoff(attempt, error.retryAfterMs);
          if (wait !== null && this.clock.now() + wait >= deadline) outOfTime = true;
          if (wait === null || outOfTime) break;
          await this.clock.sleep(wait, signal);
        }
      }
    }

    if (outOfTime || this.clock.now() >= deadline) {
      throw new GatewayError(
        504,
        'deadline_exceeded',
        `no answer within ${String(route.deadline_ms)} ms`,
        { attempts },
      );
    }
    if (!lastError && sawBreakerOpen) {
      throw new GatewayError(503, 'no_healthy_target', `every target of ${route.name} is open`, {
        attempts,
      });
    }
    throw new GatewayError(502, 'upstream_failed', lastError?.message ?? 'no target answered', {
      attempts,
    });
  }

  /** Full-jitter exponential backoff, or the provider's Retry-After if it is short enough. */
  private backoff(attempt: number, retryAfterMs: number | undefined): number | null {
    const cap = Math.min(this.retry.max_ms, this.retry.base_ms * 2 ** attempt);
    const jittered = this.clock.random() * cap;
    if (retryAfterMs === undefined) return jittered;
    if (retryAfterMs > this.retry.max_retry_after_ms) return null;
    return Math.max(retryAfterMs, jittered);
  }
}

export function toProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ProviderError('retryable', message, { cause: err });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    throw reason instanceof Error ? reason : new Error('aborted');
  }
}

/** A child controller that follows ``parent`` until released. */
function linkedController(parent: AbortSignal): {
  signal: AbortSignal;
  abort: (reason: unknown) => void;
  release: () => void;
} {
  const controller = new AbortController();
  const follow = (): void => {
    controller.abort(parent.reason);
  };
  if (parent.aborted) follow();
  else parent.addEventListener('abort', follow, { once: true });
  return {
    signal: controller.signal,
    abort: (reason) => {
      controller.abort(reason);
    },
    release: () => {
      parent.removeEventListener('abort', follow);
    },
  };
}

/**
 * Start ``work`` and wait for it for at most ``ms``. On timeout, abort the attempt (so the
 * provider stops too) and reject with a timeout error, even if the provider ignores its
 * signal. The timer is armed before the work starts.
 */
async function withTimeout<T>(
  start: () => Promise<T>,
  ms: number,
  clock: Clock,
  abort: (reason: unknown) => void,
  label: string,
): Promise<T> {
  let cancel = (): void => undefined;
  const timeout = new Promise<never>((_, reject) => {
    cancel = clock.timer(ms, () => {
      const error = new ProviderError(
        'timeout',
        `${label}: no answer within ${String(Math.round(ms))} ms`,
      );
      abort(error);
      reject(error);
    });
  });
  const work = start();
  // The losing promise may still reject later; it has nobody to report to.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeout]);
  } finally {
    cancel();
  }
}
