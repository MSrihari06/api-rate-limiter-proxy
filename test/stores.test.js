import test from 'node:test';
import assert from 'node:assert/strict';
import { RedisStore, TOKEN_BUCKET_LUA, SLIDING_WINDOW_LUA } from '../src/stores/redisStore.js';
import { createRateLimiter } from '../src/limiters/rateLimiter.js';
import { MemoryStore } from '../src/stores/memoryStore.js';

test('RedisStore delegates Token Bucket and Sliding Window atomically via Lua eval', async () => {
  const evalCalls = [];
  const fakeRedis = {
    async eval(script, numKeys, key, ...args) {
      evalCalls.push({ script, numKeys, key, args });
      if (script === TOKEN_BUCKET_LUA) {
        return [1, 4000];
      }
      if (script === SLIDING_WINDOW_LUA) {
        return [0, 5, 1_700_000_000];
      }
      throw new Error('Unexpected script');
    },
    async keys() {
      return ['ratelimit:tb:user1:rule1'];
    },
    async del(...keys) {
      return keys.length;
    },
  };

  const store = new RedisStore(fakeRedis);

  const tb = await store.consumeTokenBucket('user1', {
    capacity: 5,
    refillRatePerSec: 1,
    cost: 1,
    nowMs: 1_700_000_000,
  });
  assert.equal(tb.allowed, true);
  assert.equal(tb.remaining, 4);
  assert.equal(evalCalls[0].key, 'ratelimit:tb:user1');

  const sw = await store.consumeSlidingWindow('user1', {
    limit: 5,
    windowMs: 10_000,
    nowMs: 1_700_005_000,
  });
  assert.equal(sw.allowed, false);
  assert.equal(sw.remaining, 0);
  assert.equal(sw.retryAfterSec, 5);
  assert.equal(evalCalls[1].key, 'ratelimit:sw:user1');

  const deleted = await store.resetKey('user1');
  assert.equal(deleted, 2);
});

test('RateLimiter falls back to MemoryStore seamlessly if primary Redis store throws', async (t) => {
  const failingRedisStore = {
    async consumeTokenBucket() {
      throw new Error('ECONNREFUSED');
    },
    async consumeSlidingWindow() {
      throw new Error('ECONNREFUSED');
    },
  };
  const fallbackStore = new MemoryStore();
  t.after(() => fallbackStore.close());

  const limiter = createRateLimiter({
    store: failingRedisStore,
    fallbackStore,
    rules: [
      {
        id: 'api-rule',
        pathPrefix: '/api',
        algorithm: 'token-bucket',
        capacity: 1,
        limit: 1,
        refillRatePerSec: 0.1,
      },
    ],
  });

  const makeReq = () => ({
    path: '/api/orders',
    method: 'GET',
    ip: '127.0.0.1',
    get: (h) => (h === 'X-API-Key' ? 'tenant-a' : undefined),
  });
  const makeRes = () => {
    const headers = {};
    return {
      headers,
      statusCode: 200,
      body: null,
      setHeader(k, v) {
        headers[k] = v;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
  };

  let nextCalled = false;
  const res1 = makeRes();
  await limiter.middleware(makeReq(), res1, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(res1.headers['X-RateLimit-Policy'], 'api-rule;fallback=memory');

  const res2 = makeRes();
  await limiter.middleware(makeReq(), res2, () => {});
  assert.equal(res2.statusCode, 429);
  assert.equal(res2.body.error, 'Too Many Requests');
});
