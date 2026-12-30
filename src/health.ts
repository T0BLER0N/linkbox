export const HEALTH_CHECK_TIMEOUT_MS = 2_000;
export const HEALTH_CACHE_TTL_MS = 5_000;

export type HealthCheck = () => Promise<void>;

export type HealthCheckLike = {
  check(): Promise<boolean>;
};

export function createDbHealthCheck(
  query: (sql: string) => Promise<unknown>,
  timeoutMs = HEALTH_CHECK_TIMEOUT_MS,
): HealthCheck {
  return async () => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        query("SELECT 1"),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error("database health check timed out")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  };
}

export class CachedHealthCheck implements HealthCheckLike {
  #check: HealthCheck;
  #ttlMs: number;
  #cached: { ok: boolean; expiresAt: number } | null = null;
  #inFlight: Promise<boolean> | null = null;

  constructor(check: HealthCheck, ttlMs = HEALTH_CACHE_TTL_MS) {
    if (!Number.isFinite(ttlMs) || ttlMs < 1) {
      throw new Error("health cache TTL must be positive");
    }

    this.#check = check;
    this.#ttlMs = ttlMs;
  }

  async check(): Promise<boolean> {
    if (this.#cached && Date.now() < this.#cached.expiresAt) {
      return this.#cached.ok;
    }

    if (this.#inFlight) {
      return this.#inFlight;
    }

    const run = (async () => {
      let ok = true;
      try {
        await this.#check();
      } catch {
        ok = false;
      }

      this.#cached = {
        ok,
        expiresAt: Date.now() + this.#ttlMs,
      };
      return ok;
    })();

    this.#inFlight = run;
    try {
      return await run;
    } finally {
      if (this.#inFlight === run) {
        this.#inFlight = null;
      }
    }
  }
}
