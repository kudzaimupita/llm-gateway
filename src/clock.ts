/**
 * Time and randomness behind one small interface, so tests can run retries, breakers and
 * budget windows without real waiting and with repeatable jitter.
 */
export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  random(): number;
  /** Run ``fn`` after ``ms``; returns a function that cancels it. */
  timer(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  random: () => Math.random(),
  timer: (ms, fn) => {
    const handle = setTimeout(fn, ms);
    handle.unref();
    return () => {
      clearTimeout(handle);
    };
  },
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortReason(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new Error('aborted');
}

/**
 * A clock that only moves when told to. Sleeping advances it instantly and fires any timers
 * that fall due on the way, in time order, so timeouts behave as they would in real time.
 */
export class ManualClock implements Clock {
  private time: number;
  private seed: number;
  private timers: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;

  constructor(time = 0, seed = 1) {
    this.time = time;
    this.seed = seed;
  }

  now(): number {
    return this.time;
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.time = Math.max(this.time, next.at);
      next.fn();
    }
    this.time = target;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const wake = this.time + ms;
    // Advance in steps so a timer that aborts this sleep cuts it short.
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers[0];
      if (!next || next.at > wake) break;
      this.timers.shift();
      this.time = Math.max(this.time, next.at);
      next.fn();
      if (signal?.aborted) return Promise.reject(abortReason(signal));
    }
    this.time = wake;
    return Promise.resolve();
  }

  timer(ms: number, fn: () => void): () => void {
    const entry = { at: this.time + ms, seq: this.seq++, fn };
    this.timers.push(entry);
    return () => {
      this.timers = this.timers.filter((t) => t !== entry);
    };
  }

  /** Mulberry32: a tiny seeded generator, good enough for jitter. */
  random(): number {
    this.seed = (this.seed + 0x6d2b79f5) | 0;
    let t = this.seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
}
