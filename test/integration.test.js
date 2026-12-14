import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { loadConfig } from '../src/config.js';
import { MemoryStore } from '../src/stores/memoryStore.js';
import { createGatewayApp } from '../src/app.js';

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('end-to-end reverse proxy rate limiting, tenant isolation, metrics, and circuit breaker', async (t) => {
  let failUpstream = false;

  const upstreamApp = express();
  upstreamApp.use(express.json());
  upstreamApp.all('/api/*rest', (req, res) => {
    if (failUpstream) {
      return res.status(503).json({ error: 'upstream crashed' });
    }
    return res.json({
      method: req.method,
      path: req.originalUrl,
      forwardedFor: req.get('x-forwarded-for'),
      body: req.body,
    });
  });

  const upstream = await listen(upstreamApp);

  let fakeNow = 10_000_000;
  const store = new MemoryStore();
  const config = loadConfig({
    upstreamUrl: upstream.url,
    circuitFailureThreshold: 2,
    circuitResetTimeoutMs: 5000,
    rules: [
      {
        id: 'strict-write',
        pathPrefix: '/api/orders',
        methods: ['POST'],
        algorithm: 'sliding-window',
        limit: 2,
        windowMs: 10_000,
      },
      {
        id: 'general-read',
        pathPrefix: '/api',
        algorithm: 'token-bucket',
        capacity: 5,
        limit: 5,
        refillRatePerSec: 1,
      },
    ],
  });

  const { app } = createGatewayApp({
    config,
    store,
    nowFn: () => fakeNow,
  });
  const gateway = await listen(app);

  t.after(async () => {
    await closeServer(gateway.server);
    await closeServer(upstream.server);
    await store.close();
  });

  // 1. Proxies POST /api/orders up to sliding-window limit of 2 for tenant-1
  for (let i = 1; i <= 2; i += 1) {
    const res = await fetch(`${gateway.url}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'tenant-1',
      },
      body: JSON.stringify({ item: `sku-${i}` }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-ratelimit-algorithm'), 'sliding-window');
    assert.equal(res.headers.get('ratelimit-remaining'), String(2 - i));
    const json = await res.json();
    assert.equal(json.body.item, `sku-${i}`);
  }

  // 3rd request for tenant-1 is rate-limited (429)
  const blocked = await fetch(`${gateway.url}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'tenant-1' },
    body: JSON.stringify({ item: 'sku-3' }),
  });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);

  // Tenant-2 has an isolated quota and succeeds
  const tenant2Res = await fetch(`${gateway.url}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'tenant-2' },
    body: JSON.stringify({ item: 'sku-t2' }),
  });
  assert.equal(tenant2Res.status, 200);

  // 2. Upstream fails twice -> trips circuit breaker OPEN -> 3rd fails fast with 503 Circuit Open
  failUpstream = true;
  const err1 = await fetch(`${gateway.url}/api/items`, { headers: { 'X-API-Key': 'tenant-1' } });
  assert.equal(err1.status, 503);
  const err2 = await fetch(`${gateway.url}/api/items`, { headers: { 'X-API-Key': 'tenant-1' } });
  assert.equal(err2.status, 503);

  const openRes = await fetch(`${gateway.url}/api/items`, { headers: { 'X-API-Key': 'tenant-1' } });
  assert.equal(openRes.status, 503);
  const openBody = await openRes.json();
  assert.equal(openBody.error, 'Service Unavailable (Circuit Open)');

  // 3. Recover upstream & advance clock past resetTimeoutMs -> HALF_OPEN probe closes circuit
  failUpstream = false;
  fakeNow += 6000;
  const recovered = await fetch(`${gateway.url}/api/items`, { headers: { 'X-API-Key': 'tenant-1' } });
  assert.equal(recovered.status, 200);

  // 4. Control-plane metrics reflect allowed, blocked, and circuit rejections
  const metricsRes = await fetch(`${gateway.url}/_admin/metrics`);
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json();
  assert.equal(metrics.requests.blocked, 1);
  assert.equal(metrics.upstream.circuitOpenRejections, 1);
  assert.equal(metrics.circuit.state, 'CLOSED');
});
