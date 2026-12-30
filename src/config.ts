import { readFileSync } from 'node:fs';

import { parse } from 'yaml';

import type { BreakerConfig } from './breaker.ts';
import type { BudgetLimits, Price } from './limits.ts';
import type { RetryPolicy, RoutePolicy } from './router.ts';

export interface FakeProviderConfig {
  type: 'fake';
  latency_ms: [number, number];
  failure_rate: number;
  failure_status: number;
  outages: [number, number][];
  seed: number;
}

export interface AnthropicProviderConfig {
  type: 'anthropic';
  api_key_env: string;
  base_url?: string;
}

export interface OpenAICompatibleProviderConfig {
  type: 'openai_compatible';
  base_url: string;
  api_key_env?: string;
  max_tokens_field: 'max_tokens' | 'max_completion_tokens';
}

export type ProviderConfig =
  FakeProviderConfig | AnthropicProviderConfig | OpenAICompatibleProviderConfig;

export interface RouteConfig extends RoutePolicy {
  /** 0 turns the cache off for the route. */
  cache_ttl_s: number;
  max_tokens_limit: number;
}

export interface TeamConfig {
  id: string;
  /** SHA-256 of the team's key, hex. The key itself never sits in the config. */
  key_sha256: string;
  /** Routes the team may call; all routes if absent. */
  routes?: string[];
  rate_limit_rpm?: number;
  budget: BudgetLimits;
}

export interface GatewayConfig {
  listen: { host: string; port: number };
  retry: RetryPolicy;
  breaker: BreakerConfig;
  cache: { max_entries: number; shared_across_teams: boolean };
  providers: Record<string, ProviderConfig>;
  routes: Record<string, RouteConfig>;
  pricing: Record<string, Price>;
  teams: TeamConfig[];
  max_body_bytes: number;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid config:\n  ${problems.join('\n  ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export function loadConfig(path: string): GatewayConfig {
  return parseConfig(parse(readFileSync(path, 'utf8')) as unknown);
}

/** Validate a parsed YAML/JSON document, collecting every problem rather than the first. */
export function parseConfig(doc: unknown): GatewayConfig {
  const p = new Reader();
  const root = p.object(doc, '');
  const listen = p.object(root.listen ?? {}, 'listen');
  const retry = p.object(root.retry ?? {}, 'retry');
  const breaker = p.object(root.breaker ?? {}, 'breaker');
  const cache = p.object(root.cache ?? {}, 'cache');

  const providers: Record<string, ProviderConfig> = {};
  for (const [name, raw] of Object.entries(p.object(root.providers, 'providers'))) {
    const path = `providers.${name}`;
    if (name.includes('/')) p.problem(`${path}: provider names cannot contain "/"`);
    const v = p.object(raw, path);
    const type = p.oneOf(v.type, `${path}.type`, ['anthropic', 'openai_compatible', 'fake']);
    if (type === 'anthropic') {
      providers[name] = {
        type,
        api_key_env: p.string(v.api_key_env ?? 'ANTHROPIC_API_KEY', `${path}.api_key_env`),
        ...(v.base_url !== undefined ? { base_url: p.string(v.base_url, `${path}.base_url`) } : {}),
      };
    } else if (type === 'openai_compatible') {
      providers[name] = {
        type,
        base_url: p.string(v.base_url, `${path}.base_url`),
        ...(v.api_key_env !== undefined
          ? { api_key_env: p.string(v.api_key_env, `${path}.api_key_env`) }
          : {}),
        max_tokens_field: p.oneOf(v.max_tokens_field ?? 'max_tokens', `${path}.max_tokens_field`, [
          'max_tokens',
          'max_completion_tokens',
        ]),
      };
    } else {
      const latency = p.array(v.latency_ms ?? [20, 80], `${path}.latency_ms`);
      const outages = p.array(v.outages ?? [], `${path}.outages`);
      providers[name] = {
        type,
        latency_ms: [
          p.number(latency[0], `${path}.latency_ms[0]`, 0),
          p.number(latency[1], `${path}.latency_ms[1]`, 0),
        ],
        failure_rate: p.number(v.failure_rate ?? 0, `${path}.failure_rate`, 0, 1),
        failure_status: p.integer(v.failure_status ?? 529, `${path}.failure_status`, 400, 599),
        outages: outages.map((o, i) => {
          const pair = p.array(o, `${path}.outages[${String(i)}]`);
          return [
            p.number(pair[0], `${path}.outages[${String(i)}][0]`, 0),
            p.number(pair[1], `${path}.outages[${String(i)}][1]`, 0),
          ];
        }),
        seed: p.integer(v.seed ?? 1, `${path}.seed`, 0),
      };
    }
  }

  const routes: Record<string, RouteConfig> = {};
  const usedTargets = new Set<string>();
  for (const [name, raw] of Object.entries(p.object(root.routes, 'routes'))) {
    const path = `routes.${name}`;
    const v = p.object(raw, path);
    const targets = p.array(v.targets, `${path}.targets`).map((t, i) => {
      const id = p.string(t, `${path}.targets[${String(i)}]`);
      const [provider, ...model] = id.split('/');
      if (!provider || model.length === 0 || !model.join('/')) {
        p.problem(`${path}.targets[${String(i)}]: expected "provider/model", got "${id}"`);
      } else if (!(provider in providers)) {
        p.problem(`${path}.targets[${String(i)}]: unknown provider "${provider}"`);
      }
      usedTargets.add(id);
      return id;
    });
    if (targets.length === 0) p.problem(`${path}.targets: needs at least one target`);
    routes[name] = {
      name,
      targets,
      retries: p.integer(v.retries ?? 1, `${path}.retries`, 0, 10),
      attempt_timeout_ms: p.number(v.attempt_timeout_ms ?? 30_000, `${path}.attempt_timeout_ms`, 1),
      deadline_ms: p.number(v.deadline_ms ?? 90_000, `${path}.deadline_ms`, 1),
      cache_ttl_s: p.number(v.cache_ttl_s ?? 0, `${path}.cache_ttl_s`, 0),
      max_tokens_limit: p.integer(v.max_tokens_limit ?? 8192, `${path}.max_tokens_limit`, 1),
    };
  }

  const pricing: Record<string, Price> = {};
  for (const [id, raw] of Object.entries(p.object(root.pricing ?? {}, 'pricing'))) {
    const path = `pricing.${id}`;
    const v = p.object(raw, path);
    const price: Price = {
      input: p.number(v.input, `${path}.input`, 0),
      output: p.number(v.output, `${path}.output`, 0),
    };
    if (v.long_context !== undefined) {
      const lc = p.object(v.long_context, `${path}.long_context`);
      price.long_context = {
        above_input_tokens: p.integer(
          lc.above_input_tokens,
          `${path}.long_context.above_input_tokens`,
          1,
        ),
        input: p.number(lc.input, `${path}.long_context.input`, 0),
        output: p.number(lc.output, `${path}.long_context.output`, 0),
      };
    }
    pricing[id] = price;
  }

  const teamIds = new Set<string>();
  const teams = p.array(root.teams, 'teams').map((raw, i): TeamConfig => {
    const path = `teams[${String(i)}]`;
    const v = p.object(raw, path);
    const id = p.string(v.id, `${path}.id`);
    if (teamIds.has(id)) p.problem(`${path}.id: duplicate team "${id}"`);
    teamIds.add(id);
    const key = p.string(v.key_sha256, `${path}.key_sha256`);
    if (!/^[0-9a-f]{64}$/.test(key)) {
      p.problem(
        `${path}.key_sha256: expected 64 lowercase hex characters (run "llm-gateway new-key")`,
      );
    }
    const budget = p.object(v.budget ?? {}, `${path}.budget`);
    const team: TeamConfig = {
      id,
      key_sha256: key,
      budget: {
        ...(budget.daily_tokens !== undefined
          ? { daily_tokens: p.integer(budget.daily_tokens, `${path}.budget.daily_tokens`, 1) }
          : {}),
        ...(budget.monthly_usd !== undefined
          ? { monthly_usd: p.number(budget.monthly_usd, `${path}.budget.monthly_usd`, 0) }
          : {}),
      },
    };
    if (v.routes !== undefined) {
      team.routes = p.array(v.routes, `${path}.routes`).map((r, j) => {
        const route = p.string(r, `${path}.routes[${String(j)}]`);
        if (!(route in routes)) p.problem(`${path}.routes[${String(j)}]: unknown route "${route}"`);
        return route;
      });
    }
    if (v.rate_limit_rpm !== undefined) {
      team.rate_limit_rpm = p.number(v.rate_limit_rpm, `${path}.rate_limit_rpm`, 1);
    }
    return team;
  });
  if (teams.length === 0) p.problem('teams: needs at least one team');

  for (const id of usedTargets) {
    const provider = providers[id.split('/')[0] ?? ''];
    if (provider && provider.type !== 'fake' && !(id in pricing)) {
      p.problem(`pricing: no price for "${id}"; add one (budgets in USD depend on it)`);
    }
  }

  const config: GatewayConfig = {
    listen: {
      host: p.string(listen.host ?? '127.0.0.1', 'listen.host'),
      port: p.integer(listen.port ?? 8787, 'listen.port', 0, 65535),
    },
    retry: {
      base_ms: p.number(retry.base_ms ?? 250, 'retry.base_ms', 0),
      max_ms: p.number(retry.max_ms ?? 4000, 'retry.max_ms', 0),
      max_retry_after_ms: p.number(retry.max_retry_after_ms ?? 5000, 'retry.max_retry_after_ms', 0),
    },
    breaker: {
      failures: p.integer(breaker.failures ?? 5, 'breaker.failures', 1),
      window_ms: p.number(breaker.window_ms ?? 30_000, 'breaker.window_ms', 1),
      cooldown_ms: p.number(breaker.cooldown_ms ?? 15_000, 'breaker.cooldown_ms', 1),
    },
    cache: {
      max_entries: p.integer(cache.max_entries ?? 1000, 'cache.max_entries', 0),
      shared_across_teams: p.boolean(
        cache.shared_across_teams ?? false,
        'cache.shared_across_teams',
      ),
    },
    providers,
    routes,
    pricing,
    teams,
    max_body_bytes: p.integer(root.max_body_bytes ?? 1_000_000, 'max_body_bytes', 1024),
  };
  if (p.problems.length) throw new ConfigError(p.problems);
  return config;
}

type Obj = Record<string, unknown>;

/** Type checks that record a problem and return a harmless default instead of throwing. */
class Reader {
  readonly problems: string[] = [];

  problem(message: string): void {
    this.problems.push(message);
  }

  private where(path: string): string {
    return path || '(root)';
  }

  object(value: unknown, path: string): Obj {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Obj;
    this.problem(`${this.where(path)}: expected a mapping`);
    return {};
  }

  array(value: unknown, path: string): unknown[] {
    if (Array.isArray(value)) return value as unknown[];
    this.problem(`${this.where(path)}: expected a list`);
    return [];
  }

  string(value: unknown, path: string): string {
    if (typeof value === 'string' && value.length > 0) return value;
    this.problem(`${path}: expected a non-empty string`);
    return '';
  }

  boolean(value: unknown, path: string): boolean {
    if (typeof value === 'boolean') return value;
    this.problem(`${path}: expected true or false`);
    return false;
  }

  number(value: unknown, path: string, min = -Infinity, max = Infinity): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) {
      return value;
    }
    const range =
      max === Infinity ? `>= ${String(min)}` : `between ${String(min)} and ${String(max)}`;
    this.problem(`${path}: expected a number ${range}`);
    return Math.max(min, 0);
  }

  integer(value: unknown, path: string, min = -Infinity, max = Infinity): number {
    const n = this.number(value, path, min, max);
    if (!Number.isInteger(n)) this.problem(`${path}: expected a whole number`);
    return n;
  }

  oneOf<T extends string>(value: unknown, path: string, options: readonly T[]): T {
    if (typeof value === 'string' && (options as readonly string[]).includes(value))
      return value as T;
    this.problem(`${path}: expected one of ${options.join(', ')}`);
    return options[0] as T;
  }
}
