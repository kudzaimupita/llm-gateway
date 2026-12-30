# llm-gateway

[![CI](https://github.com/kudzaimupita/llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/kudzaimupita/llm-gateway/actions/workflows/ci.yml)

A small self-hosted gateway that sits between your services and model APIs. Callers ask for
a route such as `fast` or `smart`; the gateway picks a provider and model, retries and falls
back when one misbehaves, stops calling a target that is down, caches repeated answers, and
keeps each team inside its rate limit and spend budget. Every request leaves one structured
log line and a set of Prometheus metrics.

It is one Node process with no database, written in TypeScript with two runtime
dependencies (the Anthropic SDK and a YAML parser). The aim is the reliability and cost
controls a team needs before several services share one model account, in code small
enough to read in an afternoon.

## Contents

- [Quick start](#quick-start)
- [API](#api)
- [How it works](#how-it-works)
- [Resilience comparison](#resilience-comparison)
- [Configuration](#configuration)
- [Testing](#testing)
- [Limitations](#limitations)
- [Licence](#licence)

## Quick start

Needs Node 24 or later.

```bash
npm ci
npm run check            # lint, format, types, 59 tests, build
node dist/main.js new-key
```

`new-key` prints a key for a team and its SHA-256. Copy `gateway.example.yml` to
`gateway.yml`, put the hash under `teams`, and start the gateway:

```bash
export ANTHROPIC_API_KEY=...        # provider keys come from the environment only
node dist/main.js check --config gateway.yml
node dist/main.js serve --config gateway.yml
```

```bash
curl -s localhost:8787/v1/chat \
  -H "authorization: Bearer $TEAM_KEY" -H 'content-type: application/json' \
  -d '{"model":"fast","max_tokens":200,"messages":[{"role":"user","content":"Summarise RFC 9110 in one line"}]}'
```

To try it with no API key at all, point a config at the `fake` provider type, which echoes
the prompt and fails on a seeded schedule.

## API

### `POST /v1/chat`

```json
{
  "model": "fast",
  "system": "You answer in one sentence.",
  "messages": [{ "role": "user", "content": "..." }],
  "max_tokens": 200,
  "stream": false,
  "cache": true
}
```

`model` is a route name from the config, not a provider model. `cache` overrides the
route's cache setting for one request. Unknown fields are rejected, so a typo such as
`max_token` fails loudly instead of being ignored.

The response says what actually happened:

```json
{
  "id": "gw_3f0c…",
  "model": "fast",
  "provider": "anthropic",
  "provider_model": "claude-haiku-5-5",
  "content": "…",
  "stop_reason": "stop",
  "usage": { "input_tokens": 41, "output_tokens": 18 },
  "cost_usd": 0.000013,
  "cached": false,
  "attempts": [
    {
      "target": "anthropic/claude-haiku-5-5",
      "outcome": "retryable_error",
      "status": 529,
      "ms": 212
    },
    { "target": "anthropic/claude-haiku-5-5", "outcome": "ok", "ms": 640 }
  ]
}
```

With `"stream": true` the answer comes as server-sent events: `start` (which target
answered), `delta` (text), and `end` (stop reason, usage, cost, attempts). If the provider
fails after text has been sent, the stream ends with an `error` event.

Errors are JSON, `{"error": {"type", "message"}, "attempts": [...]}`:

| Status   | Type                                          | When                                                  |
| -------- | --------------------------------------------- | ----------------------------------------------------- |
| 400      | `invalid_request`, `invalid_json`             | bad body, or the provider rejected the request itself |
| 401      | `unauthorized`                                | missing or unknown team key                           |
| 403      | `route_not_allowed`                           | the team may not use this route                       |
| 404      | `unknown_model`                               | no route with that name                               |
| 413, 415 | `payload_too_large`, `unsupported_media_type` | body over the limit, not JSON                         |
| 429      | `rate_limited`, `budget_exceeded`             | with `Retry-After`                                    |
| 502      | `upstream_failed`                             | every target failed                                   |
| 503      | `no_healthy_target`                           | every target's circuit is open                        |
| 504      | `deadline_exceeded`                           | the route's deadline passed                           |

### Other endpoints

- `GET /v1/usage`: the calling team's tokens today, dollars this month, and what is reserved.
- `GET /healthz`: liveness and the state of each circuit breaker.
- `GET /metrics`: Prometheus text. Keep it on an internal network; it is not authenticated.

## How it works

```
request ─▶ auth ─▶ route + permissions ─▶ rate limit ─▶ cache ─▶ budget reserve
                                                          │hit        │
                                                          ▼           ▼
                                                       answer      router ─▶ target 1 ─▶ target 2 …
                                                                      │
                                                     budget settle ◀──┴──▶ cache store, log, metrics
```

**Failure classes.** Every provider error is sorted into one of four kinds, and the router
treats each differently (`src/providers/provider.ts`):

| Kind      | Examples                                  | Router action                                               |
| --------- | ----------------------------------------- | ----------------------------------------------------------- |
| retryable | 408, 409, 429, 5xx, 529, connection reset | back off, retry the same target, then fall back             |
| timeout   | no answer within `attempt_timeout_ms`     | same as retryable                                           |
| target    | 401, 403, 404                             | this target cannot serve anyone: skip to the next, no retry |
| request   | 400, 413, 422                             | the request is at fault: return it, try nobody else         |

The last row matters: falling back on a 400 would send a bad request to every provider and
bill for each.

**Backoff** is exponential with full jitter (a random wait between 0 and
`base_ms × 2^attempt`, capped at `max_ms`). If the provider sends `Retry-After`, the gateway
waits at least that long, unless it exceeds `max_retry_after_ms`, in which case it falls back
at once rather than hold the caller.

**Timeouts.** Each attempt gets `attempt_timeout_ms` and the whole request gets
`deadline_ms`, which includes every retry and wait. A timed-out attempt is aborted with an
`AbortSignal`, so the provider call stops too. If the client disconnects, the in-flight
provider call is aborted and the request is logged with status 499.

**Circuit breakers** run per target (`src/breaker.ts`). After `failures` failures within
`window_ms` the circuit opens and the target is skipped without a call. After `cooldown_ms`
exactly one probe is let through; success closes the circuit, failure opens it again. A 400
from a target counts as a sign of life, not a failure.

**Streaming fallback** is only possible before the first event. The router waits for the
first token from a target, and if that target fails first, moves on as usual. Once text has
reached the client it cannot be unsent, so a later failure ends the stream with an `error`
event instead of silently splicing in another model's answer.

**Cache.** Exact match on route, system prompt, messages and `max_tokens`, with LRU eviction
and a per-route TTL. The key includes the team id unless `cache.shared_across_teams` is set,
so one team can never be served another team's answer. Cached answers cost nothing and are
not charged to the budget.

**Budgets** are per team: tokens per UTC day and dollars per UTC month
(`src/limits.ts`). Before calling a provider the gateway reserves the worst case: the
estimated prompt (about four characters per token) plus `max_tokens`, priced at the dearest
target on the route. When the call ends, the reservation is replaced by the provider's
reported usage. Reserving first is what stops ten concurrent requests from all passing a
check that only one of them should pass. Prices can have a long-context tier, for models
that charge more for the whole request past a prompt size.

**Rate limits** are a token bucket per team: `rate_limit_rpm` requests per minute, with
bursts up to the same number.

**Keys.** The config holds only SHA-256 hashes of team keys, compared in constant time.
Provider API keys are read from environment variables named in the config and never logged.

**Logs** are one JSON line per request: team, route, status, target, every attempt with its
outcome and duration, tokens, cost and latency. Prompts and answers are never logged.

### Providers

- `anthropic`: Claude through the official `@anthropic-ai/sdk`. The SDK's own retries are
  turned off (`maxRetries: 0`) because retrying is the router's job; doing it in both places
  multiplies the wait. Streaming reads `message_start`, `content_block_delta` and
  `message_delta` events; usage counts on `message_delta` are cumulative.
- `openai_compatible`: any server that speaks the Chat Completions format, which covers
  self-hosted models on vLLM, Ollama or llama.cpp. `max_tokens_field` picks between
  `max_tokens` and `max_completion_tokens`.
- `fake`: deterministic and seeded. It echoes the prompt, reports usage at about four
  characters per token, and can fail with a given status, hang, drop a stream halfway, or go
  down for a time window. Tests and the comparison below use it.

The gateway's API has no sampling parameters such as `temperature`: the Messages API in
`@anthropic-ai/sdk` 1.25 has none, so there is nothing to pass through.

## Resilience comparison

`npm run chaos` (`scripts/chaos.ts`) runs the same traffic through four routing policies on
simulated time, so it finishes in under a second and gives the same numbers on every run.
One client sends 2,000 requests, one every 500 ms (or as soon as the last answer arrives, if
that is later). The primary provider answers in 0.3 to 0.9 s, fails 5% of calls with 529,
and is completely down (every call hangs) from 200 s to 500 s. The secondary answers in 0.4
to 1.2 s and fails 2% of calls with 503. Attempts time out after 5 s; the deadline is 20 s.

| policy                   | answered | p50 latency | p99 latency | requests sent during outage | their median latency | calls to the dead primary | provider calls per request | errors                    |
| ------------------------ | -------- | ----------- | ----------- | --------------------------- | -------------------- | ------------------------- | -------------------------- | ------------------------- |
| primary only, no retries | 92.3%    | 0.59 s      | 5.00 s      | 60                          | 5.00 s               | 60                        | 1.00                       | 153 × 502 upstream_failed |
| primary only, 2 retries  | 99.0%    | 0.61 s      | 10.59 s     | 20                          | 15.41 s              | 60                        | 1.07                       | 20 × 502 upstream_failed  |
| fallback, no breaker     | 100.0%   | 0.61 s      | 10.80 s     | 28                          | 11.03 s              | 56                        | 1.08                       | none                      |
| fallback + breaker       | 100.0%   | 0.62 s      | 1.34 s      | 257                         | 0.85 s               | 18                        | 1.06                       | none                      |

What it shows:

- Retries alone mend the scattered 529s (92.3% to 99.0% answered) but cannot help during the
  outage; they only make each failure slower (15.4 s instead of 5 s).
- Fallback answers everything, but without a breaker every request during the outage first
  waits out two 5 s timeouts on the dead primary, so the median there is 11 s.
- With the breaker, the primary is skipped after five failures and probed every 15 s. During
  the outage the median latency is 0.85 s, the dead primary gets 18 calls instead of 56, and
  p99 over the whole run falls from 10.8 s to 1.3 s.
- Because the client waits for each answer, slow policies also send fewer requests while
  the primary is down (28 against 257). A real synchronous caller behaves the same way; a
  queue-fed caller would see the backlog grow instead.

## Configuration

See [`gateway.example.yml`](gateway.example.yml): it covers listen address, retry and
breaker settings, cache size, providers, routes, prices and teams. `llm-gateway check`
validates a config and lists every problem with its path, for example
`routes.fast.targets[1]: unknown provider "locl"`, rather than stopping at the first.
Prices are US dollars per million tokens and are part of the config, so they have to be
kept up to date by hand; the example's prices were taken from Anthropic's price list on
31 December 2026.

## Testing

```bash
npm test
```

59 tests, all offline:

- **Router**: retry then success, fallback after retries, skipping on auth errors, no
  fallback on a bad request, timeouts on a hanging target, short and long `Retry-After`,
  the deadline, breaker open, skip, probe and close, caller aborts, and the streaming rule
  (fallback before the first token, an error after it).
- **Providers**: both adapters against a mocked `fetch`: request shape, headers, response
  and stream mapping, error and `Retry-After` mapping, one call per attempt. The SSE parser
  is tested on events split across chunks, CRLF line ends and multi-line data.
- **Limits**: budget reservation under concurrency, UTC day and month roll-over, long-context
  prices, the token bucket, the LRU cache, the breaker's window, and Prometheus output.
- **Server**: real HTTP on a random port: auth, JSON and SSE answers, fallback, cache hits and
  per-team isolation, rate and budget limits, validation errors, route permissions, client
  disconnects, health and metrics.
- **Config**: the example config loads; a broken one reports every problem.

Retry, timeout and breaker tests run on a manual clock that jumps straight to the next timer,
so they take milliseconds and never flake on timing.

## Limitations

- **One process.** Budgets, rate limits, breakers and the cache live in memory. Running two
  replicas gives each its own counters, and a restart resets this month's spend. Sharing them
  would need Redis or a database.
- **Text only.** No tool use, images, documents or multi-block content; messages are plain
  strings.
- **Not run against live providers.** The adapters are tested against mocked HTTP responses
  in each API's documented shape, not against the real services. The Anthropic adapter was
  written against `@anthropic-ai/sdk` 1.25.
- **Reservations use an estimate.** The four-characters-per-token guess is only used to
  reserve; charges use the provider's counts. When a stream breaks halfway, the provider
  sends no usage, so the gateway charges its estimate of what was used.
- **Prices are manual.** They are config values and have to be kept up to date by hand.
  `check` refuses a config where a real provider's target has no price.
- **No admin API.** Teams, keys and limits change by editing the config and restarting.
- **The comparison is a simulation.** It shows how the policies differ under the stated
  failure model, not how any real provider behaves.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
