type WindowState = {
  count: number;
  resetAt: number;
};

export type RateLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export class FixedWindowRateLimiter {
  #limit: number;
  #windowMs: number;
  #windows = new Map<string, WindowState>();
  #nextPruneAt = 0;

  constructor(limit: number, windowMs: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("rate limit must be a positive integer");
    }
    if (!Number.isFinite(windowMs) || windowMs < 1) {
      throw new Error("rate limit window must be positive");
    }

    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  consume(key: string, now = Date.now()): RateLimitDecision {
    this.#prune(now);

    const state = this.#windows.get(key);
    if (!state || state.resetAt <= now) {
      this.#windows.set(key, {
        count: 1,
        resetAt: now + this.#windowMs,
      });
      return { allowed: true };
    }

    if (state.count >= this.#limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((state.resetAt - now) / 1000),
        ),
      };
    }

    state.count += 1;
    return { allowed: true };
  }

  reset(key: string): void {
    this.#windows.delete(key);
  }

  #prune(now: number): void {
    if (now < this.#nextPruneAt) {
      return;
    }

    this.#nextPruneAt = now + Math.min(this.#windowMs, 60_000);

    for (const [key, state] of this.#windows) {
      if (state.resetAt <= now) {
        this.#windows.delete(key);
      }
    }
  }
}
