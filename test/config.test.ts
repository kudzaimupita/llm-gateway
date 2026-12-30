import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { systemClock } from '../src/clock.ts';
import { ConfigError, loadConfig, parseConfig } from '../src/config.ts';
import { buildProviders, main } from '../src/main.ts';

describe('config', () => {
  it('accepts the example config and fills in defaults', () => {
    const config = loadConfig('gateway.example.yml');
    expect(Object.keys(config.routes)).toEqual(['fast', 'smart', 'local']);
    expect(config.routes.fast?.targets[0]).toBe('anthropic/claude-haiku-5-5');
    expect(config.breaker.failures).toBeGreaterThan(0);
    expect(config.cache.shared_across_teams).toBe(false);
  });

  it('reports every problem with its path', () => {
    let error: ConfigError | undefined;
    try {
      parseConfig({
        providers: { a: { type: 'nope' }, 'b/c': { type: 'fake' }, real: { type: 'anthropic' } },
        routes: { r: { targets: ['missing/model', 'nomodel', 'real/x'], retries: -1 } },
        teams: [{ id: 't', key_sha256: 'short', routes: ['ghost'] }],
      });
    } catch (e) {
      error = e as ConfigError;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect(error?.problems).toEqual(
      expect.arrayContaining([
        'providers.a.type: expected one of anthropic, openai_compatible, fake',
        'providers.b/c: provider names cannot contain "/"',
        'routes.r.targets[0]: unknown provider "missing"',
        'routes.r.targets[1]: expected "provider/model", got "nomodel"',
        'routes.r.retries: expected a number between 0 and 10',
        'teams[0].key_sha256: expected 64 lowercase hex characters (run "llm-gateway new-key")',
        'teams[0].routes[0]: unknown route "ghost"',
        'pricing: no price for "real/x"; add one (budgets in USD depend on it)',
      ]),
    );
  });

  it('refuses to start without the API keys the providers need', () => {
    const config = loadConfig('gateway.example.yml');
    expect(() => buildProviders(config, {}, systemClock)).toThrow(/ANTHROPIC_API_KEY/);
    expect(buildProviders(config, { ANTHROPIC_API_KEY: 'x' }, systemClock).size).toBe(2);
  });

  it('has a check command that validates without starting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gw-'));
    const bad = join(dir, 'bad.yml');
    writeFileSync(bad, 'routes: {}\n');
    expect(await main(['check', '--config', 'gateway.example.yml'])).toBe(0);
    expect(await main(['check', '--config', bad])).toBe(1);
    expect(await main(['serve'])).toBe(2);
  });
});
