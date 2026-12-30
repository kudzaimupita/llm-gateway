import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

import { CircuitBreaker, type BreakerState } from './breaker.ts';
import { ResponseCache, cacheKey, type CachedCompletion } from './cache.ts';
import type { Clock } from './clock.ts';
import type { GatewayConfig, RouteConfig, TeamConfig } from './config.ts';
import {
  Budget,
  RateLimiter,
  costUsd,
  estimateInputTokens,
  round6,
  type Reservation,
} from './limits.ts';
import { Registry } from './metrics.ts';
import type { Provider } from './providers/provider.ts';
import { GatewayError, Router, toProviderError, type RoutedStream, type Target } from './router.ts';
import type { Attempt, ChatRequest, ChatResponse, StopReason, Usage } from './types.ts';

export interface Team {
  config: TeamConfig;
  budget: Budget;
  limiter: RateLimiter | undefined;
}

export interface RequestLog {
  ts: string;
  request_id: string;
  team: string;
  route: string;
  stream: boolean;
  status: number;
  error?: string;
  cached: boolean;
  target?: string;
  attempts: Attempt[];
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  ms: number;
}

export type StreamEvent =
  | {
      event: 'start';
      data: {
        id: string;
        model: string;
        provider: string;
        provider_model: string;
        cached: boolean;
      };
    }
  | { event: 'delta'; data: { text: string } }
  | {
      event: 'end';
      data: { stop_reason: StopReason; usage: Usage; cost_usd: number; attempts: Attempt[] };
    }
  | { event: 'error'; data: { error: { type: string; message: string } } };

/** The reason the server gives when it aborts a request because the client disconnected. */
export class ClientClosedError extends Error {
  constructor() {
    super('client closed the connection');
    this.name = 'ClientClosedError';
  }
}

export interface GatewayDeps {
  clock: Clock;
  /** Provider instances by config name. */
  providers: Map<string, Provider>;
  log?: (entry: RequestLog) => void;
}

const BREAKER_VALUE: Record<BreakerState, number> = { closed: 0, half_open: 1, open: 2 };

export class Gateway {
  readonly config: GatewayConfig;
  readonly registry = new Registry();
  private readonly clock: Clock;
  private readonly router: Router;
  private readonly targets = new Map<string, Target>();
  private readonly teams = new Map<string, Team>();
  private readonly cache: ResponseCache;
  private readonly log: (entry: RequestLog) => void;

  private readonly requests = this.registry.counter(
    'gateway_requests_total',
    'Requests by route, team and HTTP status.',
  );
  private readonly attemptsTotal = this.registry.counter(
    'gateway_attempts_total',
    'Provider attempts by target and outcome.',
  );
  private readonly tokens = this.registry.counter(
    'gateway_tokens_total',
    'Tokens reported by providers.',
  );
  private readonly cost = this.registry.counter(
    'gateway_cost_usd_total',
    'Estimated provider spend in US dollars.',
  );
  private readonly cacheLookups = this.registry.counter(
    'gateway_cache_lookups_total',
    'Cache lookups by result.',
  );
  private readonly breakerState = this.registry.gauge(
    'gateway_breaker_state',
    'Circuit state per target: 0 closed, 1 half-open, 2 open.',
  );
  private readonly latency = this.registry.histogram(
    'gateway_request_duration_seconds',
    'Time from request to final byte, by route.',
    [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  );

  constructor(config: GatewayConfig, deps: GatewayDeps) {
    this.config = config;
    this.clock = deps.clock;
    this.log = deps.log ?? (() => undefined);
    this.cache = new ResponseCache(config.cache.max_entries, deps.clock);
    for (const route of Object.values(config.routes)) {
      for (const id of route.targets) {
        if (this.targets.has(id)) continue;
        const slash = id.indexOf('/');
        const providerName = id.slice(0, slash);
        const provider = deps.providers.get(providerName);
        if (!provider) throw new Error(`no provider instance for "${providerName}"`);
        this.targets.set(id, {
          id,
          provider,
          model: id.slice(slash + 1),
          breaker: new CircuitBreaker(config.breaker, deps.clock),
        });
      }
    }
    this.router = new Router(this.targets, config.retry, deps.clock, (attempt) => {
      this.attemptsTotal.inc({ target: attempt.target, outcome: attempt.outcome });
    });
    for (const team of config.teams) {
      this.teams.set(team.key_sha256, {
        config: team,
        budget: new Budget(team.budget, deps.clock),
        limiter: team.rate_limit_rpm ? new RateLimiter(team.rate_limit_rpm, deps.clock) : undefined,
      });
    }
  }

  /** Find the team for a bearer token. Compares hashes in constant time. */
  authenticate(header: string | undefined): Team {
    const match = /^Bearer (.+)$/.exec(header ?? '');
    if (!match?.[1]) throw new GatewayError(401, 'unauthorized', 'missing bearer token');
    const digest = createHash('sha256').update(match[1]).digest();
    for (const [hash, team] of this.teams) {
      if (timingSafeEqual(Buffer.from(hash, 'hex'), digest)) return team;
    }
    throw new GatewayError(401, 'unauthorized', 'unknown key');
  }

  async chat(team: Team, request: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    const started = this.clock.now();
    const id = `gw_${randomUUID()}`;
    const entry = this.newLog(id, team, request, false);
    try {
      const { route, key } = this.admit(team, request);
      const hit = key ? this.cache.get(key) : undefined;
      if (key) this.cacheLookups.inc({ result: hit ? 'hit' : 'miss' });
      if (hit) {
        const response = { ...this.respond(id, request, hit, 0, []), cached: true };
        this.finish(entry, started, 200, {
          cached: true,
          target: `${hit.provider}/${hit.provider_model}`,
        });
        return response;
      }
      const reservation = this.reserve(team, route, request);
      let usage: Usage = { input_tokens: 0, output_tokens: 0 };
      let usd = 0;
      try {
        const routed = await this.router.complete(route, request, signal);
        usage = routed.value.usage;
        usd = this.charge(routed.target.id, usage, team);
        const cached: CachedCompletion = {
          ...routed.value,
          provider: routed.target.provider.name,
          provider_model: routed.target.model,
        };
        if (key) this.cache.set(key, cached, route.cache_ttl_s);
        this.finish(entry, started, 200, {
          target: routed.target.id,
          attempts: routed.attempts,
          usage,
          usd,
        });
        return this.respond(id, request, cached, usd, routed.attempts);
      } finally {
        team.budget.settle(reservation, usage, usd);
      }
    } catch (err) {
      this.fail(entry, started, err);
      throw err;
    }
  }

  /**
   * Streaming version of ``chat``. Admission, budget and routing happen before this returns,
   * so the caller can still answer with a normal HTTP error; after that, problems arrive as
   * an ``error`` event.
   */
  async chatStream(
    team: Team,
    request: ChatRequest,
    signal: AbortSignal,
  ): Promise<AsyncIterable<StreamEvent>> {
    const started = this.clock.now();
    const id = `gw_${randomUUID()}`;
    const entry = this.newLog(id, team, request, true);
    let admitted: { route: RouteConfig; key: string | undefined };
    let reservation: Reservation;
    try {
      admitted = this.admit(team, request);
      const hit = admitted.key ? this.cache.get(admitted.key) : undefined;
      if (admitted.key) this.cacheLookups.inc({ result: hit ? 'hit' : 'miss' });
      if (hit) {
        this.finish(entry, started, 200, {
          cached: true,
          target: `${hit.provider}/${hit.provider_model}`,
        });
        return replay(id, request.model, hit);
      }
      reservation = this.reserve(team, admitted.route, request);
    } catch (err) {
      this.fail(entry, started, err);
      throw err;
    }

    let routed: RoutedStream;
    try {
      routed = await this.router.stream(admitted.route, request, signal);
    } catch (err) {
      team.budget.settle(reservation, { input_tokens: 0, output_tokens: 0 }, 0);
      this.fail(entry, started, err);
      throw err;
    }

    const { route, key } = admitted;
    const target = routed.target;
    const finish = this.finish.bind(this);
    const charge = this.charge.bind(this);
    const fail = this.fail.bind(this);
    const cache = this.cache;
    const promptTexts = [request.system ?? '', ...request.messages.map((m) => m.content)];

    async function* events(): AsyncIterable<StreamEvent> {
      let text = '';
      let usage: Usage = { input_tokens: 0, output_tokens: 0 };
      let usd = 0;
      yield {
        event: 'start',
        data: {
          id,
          model: request.model,
          provider: target.provider.name,
          provider_model: target.model,
          cached: false,
        },
      };
      try {
        for await (const event of routed.events) {
          if (event.type === 'delta') {
            text += event.text;
            yield { event: 'delta', data: { text: event.text } };
          } else {
            usage = event.usage;
            usd = charge(target.id, usage, team);
            if (key) {
              cache.set(
                key,
                {
                  content: text,
                  stop_reason: event.stop_reason,
                  usage,
                  provider: target.provider.name,
                  provider_model: target.model,
                },
                route.cache_ttl_s,
              );
            }
            finish(entry, started, 200, {
              target: target.id,
              attempts: routed.attempts,
              usage,
              usd,
            });
            yield {
              event: 'end',
              data: {
                stop_reason: event.stop_reason,
                usage,
                cost_usd: round6(usd),
                attempts: routed.attempts,
              },
            };
          }
        }
      } catch (err) {
        // The provider stopped mid-answer and sent no usage: charge what was visibly used.
        usage = {
          input_tokens: estimateInputTokens(promptTexts),
          output_tokens: Math.ceil(text.length / 4),
        };
        usd = charge(target.id, usage, team);
        if (signal.aborted) {
          fail(entry, started, new ClientClosedError());
        } else {
          const error = toProviderError(err);
          fail(
            entry,
            started,
            new GatewayError(502, 'stream_interrupted', error.message, {
              attempts: routed.attempts,
            }),
          );
          yield {
            event: 'error',
            data: { error: { type: 'stream_interrupted', message: error.message } },
          };
        }
      } finally {
        team.budget.settle(reservation, usage, usd);
      }
    }

    return events();
  }

  usage(team: Team): { team: string } & ReturnType<Budget['report']> {
    return { team: team.config.id, ...team.budget.report() };
  }

  metrics(): string {
    for (const target of this.targets.values()) {
      this.breakerState.set({ target: target.id }, BREAKER_VALUE[target.breaker.state]);
    }
    return this.registry.render();
  }

  breakers(): Record<string, BreakerState> {
    return Object.fromEntries([...this.targets.values()].map((t) => [t.id, t.breaker.state]));
  }

  // -----------------------------------------------------------------------------------

  /** Route lookup, permissions, size limit and rate limit. Returns the cache key, if any. */
  private admit(team: Team, request: ChatRequest): { route: RouteConfig; key: string | undefined } {
    const route = this.config.routes[request.model];
    if (!route) throw new GatewayError(404, 'unknown_model', `no route named "${request.model}"`);
    if (team.config.routes && !team.config.routes.includes(route.name)) {
      throw new GatewayError(
        403,
        'route_not_allowed',
        `team ${team.config.id} may not use "${route.name}"`,
      );
    }
    if (request.max_tokens > route.max_tokens_limit) {
      throw new GatewayError(
        400,
        'invalid_request',
        `max_tokens ${String(request.max_tokens)} is above this route's limit of ${String(route.max_tokens_limit)}`,
      );
    }
    if (team.limiter) {
      const taken = team.limiter.take();
      if (!taken.ok) {
        throw new GatewayError(429, 'rate_limited', 'request rate limit reached', {
          retryAfterMs: taken.retryAfterMs,
        });
      }
    }
    const wantsCache = request.cache ?? route.cache_ttl_s > 0;
    const key =
      wantsCache && route.cache_ttl_s > 0
        ? cacheKey(
            this.config.cache.shared_across_teams ? '*' : team.config.id,
            route.name,
            request,
          )
        : undefined;
    return { route, key };
  }

  /** Reserve the worst case: estimated prompt plus max_tokens at the dearest target. */
  private reserve(team: Team, route: RouteConfig, request: ChatRequest): Reservation {
    const estimate: Usage = {
      input_tokens: estimateInputTokens([
        request.system ?? '',
        ...request.messages.map((m) => m.content),
      ]),
      output_tokens: request.max_tokens,
    };
    const worstUsd = Math.max(
      ...route.targets.map((t) => costUsd(estimate, this.config.pricing[t])),
    );
    const result = team.budget.reserve(estimate.input_tokens + estimate.output_tokens, worstUsd);
    if (!result.ok) {
      throw new GatewayError(
        429,
        'budget_exceeded',
        `team ${team.config.id} has used its ${result.reason}`,
        {
          retryAfterMs: result.retryAfterMs,
        },
      );
    }
    return result.reservation;
  }

  private charge(targetId: string, usage: Usage, team: Team): number {
    const usd = costUsd(usage, this.config.pricing[targetId]);
    this.tokens.inc({ target: targetId, kind: 'input' }, usage.input_tokens);
    this.tokens.inc({ target: targetId, kind: 'output' }, usage.output_tokens);
    this.cost.inc({ team: team.config.id }, usd);
    return usd;
  }

  private respond(
    id: string,
    request: ChatRequest,
    completion: CachedCompletion,
    usd: number,
    attempts: Attempt[],
  ): ChatResponse {
    return {
      id,
      model: request.model,
      provider: completion.provider,
      provider_model: completion.provider_model,
      content: completion.content,
      stop_reason: completion.stop_reason,
      usage: completion.usage,
      cost_usd: round6(usd),
      cached: false,
      attempts,
    };
  }

  private newLog(id: string, team: Team, request: ChatRequest, stream: boolean): RequestLog {
    return {
      ts: new Date(this.clock.now()).toISOString(),
      request_id: id,
      team: team.config.id,
      route: request.model,
      stream,
      status: 0,
      cached: false,
      attempts: [],
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
      ms: 0,
    };
  }

  private finish(
    entry: RequestLog,
    started: number,
    status: number,
    extra: { cached?: boolean; target?: string; attempts?: Attempt[]; usage?: Usage; usd?: number },
  ): void {
    entry.status = status;
    entry.cached = extra.cached ?? false;
    if (extra.target) entry.target = extra.target;
    entry.attempts = extra.attempts ?? [];
    entry.input_tokens = extra.usage?.input_tokens ?? 0;
    entry.output_tokens = extra.usage?.output_tokens ?? 0;
    entry.cost_usd = round6(extra.usd ?? 0);
    entry.ms = this.clock.now() - started;
    this.record(entry);
  }

  private fail(entry: RequestLog, started: number, err: unknown): void {
    const error =
      err instanceof GatewayError
        ? err
        : err instanceof ClientClosedError
          ? new GatewayError(499, 'client_closed', err.message)
          : new GatewayError(
              500,
              'internal_error',
              err instanceof Error ? err.message : String(err),
            );
    entry.status = error.status;
    entry.error = error.type;
    entry.attempts = error.attempts;
    entry.ms = this.clock.now() - started;
    this.record(entry);
  }

  private record(entry: RequestLog): void {
    this.requests.inc({ route: entry.route, team: entry.team, status: String(entry.status) });
    if (this.config.routes[entry.route]) {
      this.latency.observe({ route: entry.route }, entry.ms / 1000);
    }
    this.log(entry);
  }
}

/** A cached answer replayed as a stream: start, the whole text as one delta, end. */
function replay(id: string, model: string, hit: CachedCompletion): AsyncIterable<StreamEvent> {
  const events: StreamEvent[] = [
    {
      event: 'start',
      data: { id, model, provider: hit.provider, provider_model: hit.provider_model, cached: true },
    },
    { event: 'delta', data: { text: hit.content } },
    {
      event: 'end',
      data: { stop_reason: hit.stop_reason, usage: hit.usage, cost_usd: 0, attempts: [] },
    },
  ];
  return fromArray(events);
}

async function* fromArray<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield await Promise.resolve(item);
}
