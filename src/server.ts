import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { ClientClosedError, type Gateway } from './gateway.ts';
import { GatewayError } from './router.ts';
import type { ChatMessage, ChatRequest } from './types.ts';

/**
 * HTTP surface:
 *   POST /v1/chat     one completion, or server-sent events with "stream": true
 *   GET  /v1/usage    the calling team's budget use
 *   GET  /healthz     liveness, plus the state of each circuit breaker
 *   GET  /metrics     Prometheus text format (keep it on an internal network)
 */
export function createGatewayServer(gateway: Gateway): Server {
  return createServer((req, res) => {
    handle(gateway, req, res).catch((err: unknown) => {
      sendError(
        res,
        err instanceof GatewayError
          ? err
          : new GatewayError(500, 'internal_error', 'unexpected error'),
      );
    });
  });
}

async function handle(gateway: Gateway, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://gateway').pathname;
  if (req.method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { status: 'ok', breakers: gateway.breakers() });
    return;
  }
  if (req.method === 'GET' && path === '/metrics') {
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    res.end(gateway.metrics());
    return;
  }
  if (path === '/v1/usage' && req.method === 'GET') {
    const team = gateway.authenticate(req.headers.authorization);
    sendJson(res, 200, gateway.usage(team));
    return;
  }
  if (path === '/v1/chat' && req.method === 'POST') {
    const team = gateway.authenticate(req.headers.authorization);
    const request = parseChatRequest(await readJson(req, gateway.config.max_body_bytes));
    const controller = new AbortController();
    // "close" on the response fires when the client disconnects before we finish.
    res.on('close', () => {
      if (!res.writableFinished) controller.abort(new ClientClosedError());
    });
    if (!request.stream) {
      const response = await gateway.chat(team, request, controller.signal);
      sendJson(res, 200, response, {
        'x-request-id': response.id,
        'x-gateway-cache': response.cached ? 'hit' : 'miss',
        'x-gateway-target': `${response.provider}/${response.provider_model}`,
      });
      return;
    }
    const events = await gateway.chatStream(team, request, controller.signal);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    for await (const event of events) {
      if (controller.signal.aborted) break;
      res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
    }
    res.end();
    return;
  }
  const known = ['/healthz', '/metrics', '/v1/usage', '/v1/chat'].includes(path);
  throw new GatewayError(
    known ? 405 : 404,
    known ? 'method_not_allowed' : 'not_found',
    `${req.method ?? ''} ${path}`,
  );
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function sendError(res: ServerResponse, error: GatewayError): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const headers: Record<string, string> = {};
  if (error.retryAfterMs !== undefined) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
  }
  sendJson(
    res,
    error.status,
    { error: { type: error.type, message: error.message }, attempts: error.attempts },
    headers,
  );
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('application/json')) {
    throw new GatewayError(415, 'unsupported_media_type', 'send application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit)
      throw new GatewayError(413, 'payload_too_large', `body over ${String(limit)} bytes`);
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new GatewayError(400, 'invalid_json', 'body is not valid JSON');
  }
}

/** Validate a chat request body; unknown fields are rejected so typos do not pass silently. */
export function parseChatRequest(body: unknown): ChatRequest {
  const bad = (message: string): GatewayError => new GatewayError(400, 'invalid_request', message);
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw bad('body must be a JSON object');
  const b = body as Record<string, unknown>;
  const allowed = new Set(['model', 'messages', 'system', 'max_tokens', 'stream', 'cache']);
  const unknown = Object.keys(b).filter((k) => !allowed.has(k));
  if (unknown.length) throw bad(`unknown field(s): ${unknown.join(', ')}`);
  if (typeof b.model !== 'string' || !b.model) throw bad('model must be a route name');
  if (!Array.isArray(b.messages) || b.messages.length === 0)
    throw bad('messages must be a non-empty list');
  const messages = (b.messages as unknown[]).map((m, i): ChatMessage => {
    const msg = m as Record<string, unknown> | null;
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
      throw bad(`messages[${String(i)}].role must be "user" or "assistant"`);
    }
    if (typeof msg.content !== 'string' || !msg.content) {
      throw bad(`messages[${String(i)}].content must be a non-empty string`);
    }
    return { role: msg.role, content: msg.content };
  });
  if (messages[0]?.role !== 'user') throw bad('the first message must come from the user');
  if (typeof b.max_tokens !== 'number' || !Number.isInteger(b.max_tokens) || b.max_tokens < 1) {
    throw bad('max_tokens must be a positive whole number');
  }
  if (b.system !== undefined && typeof b.system !== 'string') throw bad('system must be a string');
  if (b.stream !== undefined && typeof b.stream !== 'boolean')
    throw bad('stream must be true or false');
  if (b.cache !== undefined && typeof b.cache !== 'boolean')
    throw bad('cache must be true or false');
  return {
    model: b.model,
    messages,
    max_tokens: b.max_tokens,
    ...(b.system ? { system: b.system } : {}),
    ...(b.stream !== undefined ? { stream: b.stream } : {}),
    ...(b.cache !== undefined ? { cache: b.cache } : {}),
  };
}
