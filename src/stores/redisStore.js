import crypto from 'node:crypto';

// Atomic Token Bucket Lua script for distributed Redis enforcement.
export const TOKEN_BUCKET_LUA = `
  local key = KEYS[1]
  local capacity = tonumber(ARGV[1])
  local refill_rate = tonumber(ARGV[2])
  local cost = tonumber(ARGV[3])
  local now_ms = tonumber(ARGV[4])

  local data = redis.call("HMGET", key, "tokens", "last_refill")
  local tokens = tonumber(data[1])
  local last_refill = tonumber(data[2])

  if tokens == nil or last_refill == nil then
    tokens = capacity
    last_refill = now_ms
  end

  local elapsed_sec = math.max(0, (now_ms - last_refill) / 1000.0)
  tokens = math.min(capacity, tokens + elapsed_sec * refill_rate)

  local allowed = 0
  if tokens >= cost then
    allowed = 1
    tokens = tokens - cost
  end

  local ttl_sec = math.max(1, math.ceil((capacity / math.max(refill_rate, 0.001)) * 2))
  redis.call("HSET", key, "tokens", tokens, "last_refill", now_ms)
  redis.call("EXPIRE", key, ttl_sec)

  return { allowed, math.floor(tokens * 1000) }
`;

// Atomic Sliding Window Log Lua script using Redis Sorted Sets.
export const SLIDING_WINDOW_LUA = `
  local key = KEYS[1]
  local window_ms = tonumber(ARGV[1])
  local limit = tonumber(ARGV[2])
  local now_ms = tonumber(ARGV[3])
  local member = ARGV[4]

  local window_start = now_ms - window_ms
  redis.call("ZREMRANGEBYSCORE", key, "-inf", window_start)
  local current = redis.call("ZCARD", key)

  local allowed = 0
  if current < limit then
    allowed = 1
    redis.call("ZADD", key, now_ms, member)
    current = current + 1
  end

  redis.call("PEXPIRE", key, window_ms)
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  local oldest_ts = oldest[2] and tonumber(oldest[2]) or now_ms

  return { allowed, current, oldest_ts }
`;

export class RedisStore {
  constructor(redisClient, { keyPrefix = 'ratelimit:' } = {}) {
    this.client = redisClient;
    this.keyPrefix = keyPrefix;
  }

  async consumeTokenBucket(key, { capacity, refillRatePerSec, cost = 1, nowMs = Date.now() }) {
    const redisKey = `${this.keyPrefix}tb:${key}`;
    const [allowedInt, tokensMilli] = await this.client.eval(
      TOKEN_BUCKET_LUA,
      1,
      redisKey,
      capacity,
      refillRatePerSec,
      cost,
      nowMs
    );

    const allowed = Number(allowedInt) === 1;
    const tokens = Number(tokensMilli) / 1000;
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
    const redisKey = `${this.keyPrefix}sw:${key}`;
    const member = `${nowMs}-${crypto.randomUUID()}`;
    const [allowedInt, currentCount, oldestTs] = await this.client.eval(
      SLIDING_WINDOW_LUA,
      1,
      redisKey,
      windowMs,
      limit,
      nowMs,
      member
    );

    const allowed = Number(allowedInt) === 1;
    const count = Number(currentCount);
    const msUntilReset = Math.max(0, Number(oldestTs) + windowMs - nowMs);
    const resetSec = Math.ceil(msUntilReset / 1000);

    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - count),
      resetSec,
      retryAfterSec: allowed ? 0 : Math.max(1, resetSec),
    };
  }

  async resetKey(keyPattern) {
    const patterns = [`${this.keyPrefix}tb:${keyPattern}*`, `${this.keyPrefix}sw:${keyPattern}*`];
    let deleted = 0;
    for (const pattern of patterns) {
      const keys = await this.client.keys(pattern);
      if (keys.length > 0) {
        deleted += await this.client.del(...keys);
      }
    }
    return deleted;
  }

  async close() {
    if (typeof this.client.quit === 'function') {
      await this.client.quit();
    }
  }
}
