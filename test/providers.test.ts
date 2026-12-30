import { describe, expect, it } from 'vitest';

import { AnthropicProvider } from '../src/providers/anthropic.ts';
import { OpenAICompatibleProvider, sseData } from '../src/providers/openai-compatible.ts';
import { ProviderError, kindForStatus, parseRetryAfter } from '../src/providers/provider.ts';
import { collect, hello } from './helpers.ts';

interface Seen {
  url: string;
  body: Record<string, unknown>;
  headers: Headers;
}

/** A fetch that records each request and answers from a queue of responses. */
function mockFetch(responses: (() => Response)[]): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    const raw = init?.body ?? null;
    seen.push({
      url,
      headers,
      body: typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : {},
    });
    const next = responses.shift();
    if (!next) return Promise.reject(new Error('no more mocked responses'));
    return Promise.resolve(next());
  };
  return { fetch: impl, seen };
}

const json =
  (status: number, body: unknown, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

const sse = (events: [string | null, unknown][]) => () =>
  new Response(
    events
      .map(
        ([name, data]) =>
          `${name ? `event: ${name}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`,
      )
      .join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

const signal = (): AbortSignal => new AbortController().signal;

describe('AnthropicProvider', () => {
  const message = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content: [
      { type: 'text', text: 'Hi.' },
      { type: 'text', text: ' Bye.' },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 11, output_tokens: 4 },
  };

  it('maps a completion and sends the system prompt separately', async () => {
    const { fetch, seen } = mockFetch([json(200, message)]);
    const p = new AnthropicProvider('anthropic', {
      apiKey: 'test-key',
      baseURL: 'http://mock.test',
      fetch,
    });
    const out = await p.complete('claude-haiku-5-5', { ...hello, system: 'be brief' }, signal());
    expect(out).toEqual({
      content: 'Hi. Bye.',
      stop_reason: 'stop',
      usage: { input_tokens: 11, output_tokens: 4 },
    });
    expect(seen[0]?.url).toBe('http://mock.test/v1/messages');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer test-key');
    expect(seen[0]?.body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 50,
      system: 'be brief',
    });
    expect(seen[0]?.body.messages).toEqual([{ role: 'user', content: 'hello there' }]);
  });

  it('streams text deltas and takes usage from message_start and message_delta', async () => {
    const { fetch } = mockFetch([
      sse([
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              ...message,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 9, output_tokens: 1 },
            },
          },
        ],
        [
          'content_block_start',
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ],
        ['ping', { type: 'ping' }],
        [
          'content_block_delta',
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
        ],
        [
          'content_block_delta',
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens', stop_sequence: null },
            usage: { output_tokens: 7 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ]),
    ]);
    const p = new AnthropicProvider('anthropic', {
      apiKey: 'k',
      baseURL: 'http://mock.test',
      fetch,
    });
    const events = await collect(p.stream('claude-haiku-5-5', hello, signal()));
    expect(events).toEqual([
      { type: 'delta', text: 'Hel' },
      { type: 'delta', text: 'lo' },
      { type: 'end', stop_reason: 'length', usage: { input_tokens: 9, output_tokens: 7 } },
    ]);
  });

  it('turns an overload into a retryable error with Retry-After, and makes one call only', async () => {
    const { fetch, seen } = mockFetch([
      json(
        529,
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        { 'retry-after': '2' },
      ),
    ]);
    const p = new AnthropicProvider('anthropic', {
      apiKey: 'k',
      baseURL: 'http://mock.test',
      fetch,
    });
    const error = await p.complete('m', hello, signal()).catch((e: unknown) => e as ProviderError);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ kind: 'retryable', status: 529, retryAfterMs: 2000 });
    expect(seen).toHaveLength(1);
  });

  it('treats a bad key as a target error', async () => {
    const { fetch } = mockFetch([
      json(401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } }),
    ]);
    const p = new AnthropicProvider('anthropic', {
      apiKey: 'k',
      baseURL: 'http://mock.test',
      fetch,
    });
    await expect(p.complete('m', hello, signal())).rejects.toMatchObject({
      kind: 'target',
      status: 401,
    });
  });

  it('treats a network failure as retryable', async () => {
    const fetch = (() => Promise.reject(new TypeError('fetch failed'))) as typeof globalThis.fetch;
    const p = new AnthropicProvider('anthropic', {
      apiKey: 'k',
      baseURL: 'http://mock.test',
      fetch,
    });
    await expect(p.complete('m', hello, signal())).rejects.toMatchObject({ kind: 'retryable' });
  });
});

describe('OpenAICompatibleProvider', () => {
  it('puts the system prompt first and uses the configured max-tokens field', async () => {
    const { fetch, seen } = mockFetch([
      json(200, {
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      }),
    ]);
    const p = new OpenAICompatibleProvider('local', {
      baseURL: 'http://mock.test/v1/',
      apiKey: 'sk-test',
      maxTokensField: 'max_completion_tokens',
      fetch,
    });
    const out = await p.complete('llama', { ...hello, system: 'sys' }, signal());
    expect(out).toEqual({
      content: 'ok',
      stop_reason: 'stop',
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    expect(seen[0]?.url).toBe('http://mock.test/v1/chat/completions');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer sk-test');
    expect(seen[0]?.body).toMatchObject({
      model: 'llama',
      max_completion_tokens: 50,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hello there' },
      ],
    });
  });

  it('streams deltas and reads usage from the final chunk', async () => {
    const { fetch, seen } = mockFetch([
      sse([
        [null, { choices: [{ delta: { role: 'assistant' } }] }],
        [null, { choices: [{ delta: { content: 'a' } }] }],
        [null, { choices: [{ delta: { content: 'b' }, finish_reason: 'length' }] }],
        [null, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }],
        [null, '[DONE]'],
      ]),
    ]);
    const p = new OpenAICompatibleProvider('local', { baseURL: 'http://mock.test/v1', fetch });
    const events = await collect(p.stream('llama', hello, signal()));
    expect(events).toEqual([
      { type: 'delta', text: 'a' },
      { type: 'delta', text: 'b' },
      { type: 'end', stop_reason: 'length', usage: { input_tokens: 3, output_tokens: 2 } },
    ]);
    expect(seen[0]?.body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 50,
    });
  });

  it('maps HTTP errors and connection failures', async () => {
    const { fetch } = mockFetch([
      json(429, { error: 'slow down' }, { 'retry-after': '1' }),
      json(422, {}),
    ]);
    const p = new OpenAICompatibleProvider('local', { baseURL: 'http://mock.test/v1', fetch });
    await expect(p.complete('m', hello, signal())).rejects.toMatchObject({
      kind: 'retryable',
      retryAfterMs: 1000,
    });
    await expect(p.complete('m', hello, signal())).rejects.toMatchObject({
      kind: 'request',
      status: 422,
    });
    const down = new OpenAICompatibleProvider('local', {
      baseURL: 'http://mock.test/v1',
      fetch: () => Promise.reject(new TypeError('ECONNREFUSED')),
    });
    await expect(down.complete('m', hello, signal())).rejects.toMatchObject({ kind: 'retryable' });
  });
});

describe('sseData', () => {
  it('reassembles events split across chunks, CRLF line ends and multi-line data', async () => {
    const parts = [
      'data: {"a"',
      ':1}\r\n\r\ndata: x\ndata: y\n',
      '\n: comment\n\ndata: [DONE]\n\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
    expect(await collect(sseData(body))).toEqual(['{"a":1}', 'x\ny', '[DONE]']);
  });
});

describe('error classification', () => {
  it('sorts statuses into retry, fall back, or give up', () => {
    expect([408, 429, 500, 502, 503, 529].map(kindForStatus)).toEqual(Array(6).fill('retryable'));
    expect([401, 403, 404].map(kindForStatus)).toEqual(['target', 'target', 'target']);
    expect([400, 413, 422].map(kindForStatus)).toEqual(['request', 'request', 'request']);
  });

  it('parses Retry-After as seconds or as an HTTP date', () => {
    const now = Date.parse('2026-12-31T10:00:00Z');
    expect(parseRetryAfter('3', now)).toBe(3000);
    expect(parseRetryAfter('0.5', now)).toBe(500);
    expect(parseRetryAfter('Thu, 31 Dec 2026 10:00:05 GMT', now)).toBe(5000);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});
