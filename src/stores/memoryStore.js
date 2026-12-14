import crypto from 'node:crypto';

export class MemoryStore {
  constructor({ cleanupIntervalMs = 30_000 } = {}) {
    this.buckets = new Map();
    this.windows = new Map();
    this.cleanupTimer = setInterval(() => this.prune(), cleanupIntervalMs);
    this.cleanupTimer.unref?.();
  }

  async consumeTokenBucket(key, { capacity, refillRatePerSec, cost = 1, nowMs = Date.now() }) {
    const existing = this.buckets.get(key);
    let tokens = existing ? existing.tokens : capacity;
    const lastRefillMs = existing ? existing.lastRefillMs : nowMs;

    const elapsedSec = Math.max(0, (nowMs - lastRefillMs) / 1000);
    tokens = Math.min(capacity, tokens + elapsedSec * refillRatePerSec);

    const allowed = tokens >= cost;
    if (allowed) {
      tokens -= cost;
    }

    const ttlMs = Math.ceil((capacity / Math.max(refillRatePerSec, 0.001)) * 1000) * 2;
    this.buckets.set(key, { tokens, lastRefillMs: nowMs, expiresAt: nowMs + ttlMs });

    const missingTokens = Math.max(0, cost - tokens);
    const retryAfterSec = allowed ? 0 : Math.ceil(missingTokens / Math.max(refillRatePerSec, 0.001));
    const resetSec = Math.ceil((capacity - tokens) / Math.max(refillRatePerSec, 0.001));

    return {
      allowed,
      limit: capacity,
      remaining: Math.floor(tokens),
      resetSec,
      retryAfterSec,
    };
  }

  async consumeSlidingWindow(key, { limit, windowMs, nowMs = Date.now() }) {
    const windowStart = nowMs - windowMs;
    const entries = (this.windows.get(key) ?? []).filter((ts) => ts > windowStart);

    const allowed = entries.length < limit;
    if (allowed) {
      entries.push(nowMs);
    }

    if (entries.length > 0) {
      this.windows.set(key, entries);
    } else {
      this.windows.delete(key);
    }

    const oldestTs = entries[0] ?? nowMs;
    const msUntilReset = Math.max(0, oldestTs + windowMs - nowMs);
    const resetSec = Math.ceil(msUntilReset / 1000);

    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - entries.length),
      resetSec,
      retryAfterSec: allowed ? 0 : Math.max(1, resetSec),
      memberId: crypto.randomUUID(),
    };
  }

  async resetKey(keyPrefix) {
    let removed = 0;
    for (const k of this.buckets.keys()) {
      if (k === keyPrefix || k.startsWith(`${keyPrefix}:`)) {
        this.buckets.delete(k);
        removed += 1;
      }
    }
    for (const k of this.windows.keys()) {
      if (k === keyPrefix || k.startsWith(`${keyPrefix}:`)) {
        this.windows.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  prune(nowMs = Date.now()) {
    for (const [k, state] of this.buckets.entries()) {
      if (state.expiresAt <= nowMs) {
        this.buckets.delete(k);
      }
    }
    for (const [k, entries] of this.windows.entries()) {
      if (entries.length === 0 || entries[entries.length - 1] <= nowMs - 3_600_000) {
        this.windows.delete(k);
      }
    }
  }

  async close() {
    clearInterval(this.cleanupTimer);
    this.buckets.clear();
    this.windows.clear();
  }
}
