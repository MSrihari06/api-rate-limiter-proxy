import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/stores/memoryStore.js';
import { CircuitBreaker, CIRCUIT_STATES } from '../src/proxy/circuitBreaker.js';

test('Token Bucket allows burst up to capacity and refills smoothly over time', async (t) => {
  const store = new MemoryStore();
  t.after(() => store.close());

  const opts = { capacity: 3, refillRatePerSec: 1, cost: 1 };
  const t0 = 1_000_000;

  assert.equal((await store.consumeTokenBucket('k1', { ...opts, nowMs: t0 })).allowed, true);
  assert.equal((await store.consumeTokenBucket('k1', { ...opts, nowMs: t0 })).allowed, true);
  assert.equal((await store.consumeTokenBucket('k1', { ...opts, nowMs: t0 })).allowed, true);

  const blocked = await store.consumeTokenBucket('k1', { ...opts, nowMs: t0 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSec, 1);

  // Advance 2 seconds -> refills 2 tokens
  const refilled = await store.consumeTokenBucket('k1', { ...opts, nowMs: t0 + 2000 });
  assert.equal(refilled.allowed, true);
  assert.equal(refilled.remaining, 1);
});

test('Sliding Window enforces exact rolling limit without boundary burst spikes', async (t) => {
  const store = new MemoryStore();
  t.after(() => store.close());

  const opts = { limit: 2, windowMs: 1000 };
  const t0 = 5_000_000;

  assert.equal((await store.consumeSlidingWindow('k2', { ...opts, nowMs: t0 })).allowed, true);
  assert.equal((await store.consumeSlidingWindow('k2', { ...opts, nowMs: t0 + 600 })).allowed, true);

  // At t0+900, both t0 and t0+600 are still within 1000ms window -> blocked
  const blocked = await store.consumeSlidingWindow('k2', { ...opts, nowMs: t0 + 900 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);

  // At t0+1001, t0 expired, leaving only t0+600 -> allowed
  const allowedAgain = await store.consumeSlidingWindow('k2', { ...opts, nowMs: t0 + 1001 });
  assert.equal(allowedAgain.allowed, true);
  assert.equal(allowedAgain.remaining, 0);
});

test('CircuitBreaker transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', () => {
  let now = 10_000;
  const cb = new CircuitBreaker({
    failureThreshold: 2,
    resetTimeoutMs: 5000,
    nowFn: () => now,
  });

  assert.equal(cb.state, CIRCUIT_STATES.CLOSED);
  cb.recordFailure();
  assert.equal(cb.state, CIRCUIT_STATES.CLOSED);
  cb.recordFailure();
  assert.equal(cb.state, CIRCUIT_STATES.OPEN);
  assert.equal(cb.canRequest().allowed, false);

  // After resetTimeoutMs, a single probe is allowed in HALF_OPEN
  now += 5000;
  const probe = cb.canRequest();
  assert.equal(probe.allowed, true);
  assert.equal(probe.probe, true);
  assert.equal(cb.state, CIRCUIT_STATES.HALF_OPEN);

  // Concurrent second request while probe is in flight is rejected
  assert.equal(cb.canRequest().allowed, false);

  // Probe succeeds -> CLOSED
  cb.recordSuccess();
  assert.equal(cb.state, CIRCUIT_STATES.CLOSED);
  assert.equal(cb.canRequest().allowed, true);
});
