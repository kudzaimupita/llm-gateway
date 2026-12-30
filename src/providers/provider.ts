import type { ChatMessage, Completion, ProviderEvent } from '../types.ts';

export interface ProviderRequest {
  messages: ChatMessage[];
  system?: string;
  max_tokens: number;
}

export interface Provider {
  readonly name: string;
  complete(model: string, request: ProviderRequest, signal: AbortSignal): Promise<Completion>;
  stream(
    model: string,
    request: ProviderRequest,
    signal: AbortSignal,
  ): AsyncIterable<ProviderEvent>;
}

/**
 * How the router should react to a failed call.
 * - retryable: transient (overload, rate limit, 5xx, network); try again, then fall back.
 * - target: this target cannot serve anyone (bad key, unknown model); skip to the next one.
 * - request: the request itself is wrong (400, 413, 422); no other target will do better.
 * - timeout: the attempt ran out of time; treated like a retryable error.
 */
export type ErrorKind = 'retryable' | 'target' | 'request' | 'timeout';

export class ProviderError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    kind: ErrorKind,
    message: string,
    options: {
      status?: number | undefined;
      retryAfterMs?: number | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function kindForStatus(status: number): ErrorKind {
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) {
    return 'retryable';
  }
  if (status === 401 || status === 402 || status === 403 || status === 404) return 'target';
  return 'request';
}

/** Retry-After as delay-seconds or an HTTP date, converted to milliseconds from ``now``. */
export function parseRetryAfter(value: string | null | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

export function errorFromStatus(
  provider: string,
  status: number,
  message: string,
  retryAfter: string | null | undefined,
  now: number,
): ProviderError {
  return new ProviderError(kindForStatus(status), `${provider}: ${String(status)} ${message}`, {
    status,
    retryAfterMs: parseRetryAfter(retryAfter, now),
  });
}
