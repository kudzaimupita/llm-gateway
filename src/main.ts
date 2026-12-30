#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

import { systemClock, type Clock } from './clock.ts';
import { ConfigError, loadConfig, type GatewayConfig } from './config.ts';
import { Gateway } from './gateway.ts';
import { AnthropicProvider } from './providers/anthropic.ts';
import { FakeProvider } from './providers/fake.ts';
import { OpenAICompatibleProvider } from './providers/openai-compatible.ts';
import type { Provider } from './providers/provider.ts';
import { createGatewayServer } from './server.ts';

const USAGE = `usage:
  llm-gateway serve --config gateway.yml     start the gateway
  llm-gateway check --config gateway.yml     validate a config and exit
  llm-gateway new-key                         print a new team key and its sha256 for the config`;

/** Build provider clients from the config. Keys come from the environment, never the file. */
export function buildProviders(
  config: GatewayConfig,
  env: NodeJS.ProcessEnv,
  clock: Clock,
): Map<string, Provider> {
  const providers = new Map<string, Provider>();
  const missing: string[] = [];
  for (const [name, p] of Object.entries(config.providers)) {
    if (p.type === 'anthropic') {
      const apiKey = env[p.api_key_env];
      if (!apiKey) missing.push(`${name}: set ${p.api_key_env}`);
      providers.set(
        name,
        new AnthropicProvider(name, { apiKey: apiKey ?? '', baseURL: p.base_url }),
      );
    } else if (p.type === 'openai_compatible') {
      const apiKey = p.api_key_env ? env[p.api_key_env] : undefined;
      if (p.api_key_env && !apiKey) missing.push(`${name}: set ${p.api_key_env}`);
      providers.set(
        name,
        new OpenAICompatibleProvider(name, {
          baseURL: p.base_url,
          apiKey,
          maxTokensField: p.max_tokens_field,
        }),
      );
    } else {
      providers.set(
        name,
        new FakeProvider(name, {
          clock,
          latencyMs: p.latency_ms,
          failureRate: p.failure_rate,
          failureStatus: p.failure_status,
          outages: p.outages,
          seed: p.seed,
        }),
      );
    }
  }
  if (missing.length) throw new ConfigError(missing.map((m) => `missing API key for ${m}`));
  return providers;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: { config: { type: 'string', short: 'c' }, port: { type: 'string' } },
  });

  if (command === 'new-key') {
    const key = `gw_${randomBytes(24).toString('base64url')}`;
    console.log(`key:        ${key}`);
    console.log(`key_sha256: ${createHash('sha256').update(key).digest('hex')}`);
    console.log('Give the key to the team; put only key_sha256 in the config.');
    return 0;
  }
  if ((command !== 'serve' && command !== 'check') || !values.config) {
    console.error(USAGE);
    return 2;
  }

  let config: GatewayConfig;
  try {
    config = loadConfig(values.config);
    if (values.port !== undefined) config.listen.port = Number(values.port);
    if (command === 'check') {
      const routes = Object.values(config.routes);
      console.log(
        `ok: ${String(Object.keys(config.providers).length)} providers, ${String(routes.length)} routes, ` +
          `${String(config.teams.length)} teams`,
      );
      for (const route of routes) console.log(`  ${route.name}: ${route.targets.join(' -> ')}`);
      return 0;
    }
    const gateway = new Gateway(config, {
      clock: systemClock,
      providers: buildProviders(config, process.env, systemClock),
      log: (entry) => {
        process.stdout.write(`${JSON.stringify(entry)}\n`);
      },
    });
    const server = createGatewayServer(gateway);
    await new Promise<void>((resolve) =>
      server.listen(config.listen.port, config.listen.host, resolve),
    );
    console.error(
      `llm-gateway listening on http://${config.listen.host}:${String(config.listen.port)}`,
    );
    const stop = (): void => {
      console.error('shutting down');
      server.close();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    await new Promise((resolve) => server.once('close', resolve));
    return 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
