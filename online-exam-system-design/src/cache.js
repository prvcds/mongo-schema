const DEFAULT_TTL_MS = 60_000;

/**
 * Cache-aside helper with TTL, single-flight request coalescing to prevent
 * exam-start cache stampedes, and explicit failure simulation for testing the
 * fail-open boundary.
 */
class QuestionCache {
  constructor({ ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
    this.inFlight = new Map();
    this.healthy = true;
  }

  setHealthy(healthy) {
    this.healthy = Boolean(healthy);
  }

  async get(key) {
    if (!this.healthy) {
      const error = new Error("Redis cache unavailable");
      error.code = "CACHE_UNAVAILABLE";
      throw error;
    }

    const entry = this.entries.get(key);
    if (!entry) return null;

    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key, value) {
    if (!this.healthy) {
      const error = new Error("Redis cache unavailable");
      error.code = "CACHE_UNAVAILABLE";
      throw error;
    }

    this.entries.set(key, {
      value,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  async del(key) {
    if (!this.healthy) {
      const error = new Error("Redis cache unavailable");
      error.code = "CACHE_UNAVAILABLE";
      throw error;
    }
    this.entries.delete(key);
  }

  /**
   * Coalesces concurrent cold-cache reads for the same exam key into a single
   * origin loader call so an exam-start burst does not stampede MongoDB.
   */
  coalesce(key, loader) {
    const existing = this.inFlight.get(key);
    if (existing) {
      return { promise: existing, coalesced: true };
    }

    const promise = Promise.resolve()
      .then(() => loader())
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return { promise, coalesced: false };
  }
}

function questionCacheKey(examId, version = "v1") {
  return `exam:${examId}:questions:${version}`;
}

module.exports = {
  DEFAULT_TTL_MS,
  QuestionCache,
  questionCacheKey,
};
