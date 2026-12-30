import { createHash } from 'node:crypto';

import type { Clock } from './clock.ts';
import type { ChatMessage, Completion } from './types.ts';

export interface CachedCompletion extends Completion {
  provider: string;
  provider_model: string;
}

/**
 * Exact-match response cache: least recently used eviction plus a per-entry expiry.
 * Only identical requests (same route, system prompt, messages and max_tokens) hit.
 */
export class ResponseCache {
  private readonly entries = new Map<string, { value: CachedCompletion; expires: number }>();
  private readonly maxEntries: number;
  private readonly clock: Clock;

  constructor(maxEntries: number, clock: Clock) {
    this.maxEntries = maxEntries;
    this.clock = clock;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): CachedCompletion | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.clock.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // Re-insert to mark as most recently used (Map keeps insertion order).
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: CachedCompletion, ttlSeconds: number): void {
    if (this.maxEntries <= 0 || ttlSeconds <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.clock.now() + ttlSeconds * 1000 });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/**
 * The cache key. ``scope`` is the team id unless the cache is shared on purpose, so one
 * team can never read another team's answers.
 */
export function cacheKey(
  scope: string,
  route: string,
  request: { messages: ChatMessage[]; system?: string | undefined; max_tokens: number },
): string {
  const canonical = JSON.stringify([
    scope,
    route,
    request.system ?? null,
    request.max_tokens,
    request.messages.map((m) => [m.role, m.content]),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}
