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

async function main() {
  const totalRequests = Number.parseInt(process.env.BENCH_REQUESTS ?? '400', 10);
  const concurrency = Number.parseInt(process.env.BENCH_CONCURRENCY ?? '25', 10);

  const upstreamApp = express();
  upstreamApp.get('/ping', (_req, res) => res.json({ ok: true }));
  const upstream = await listen(upstreamApp);

  const store = new MemoryStore();
  const config = loadConfig({
    upstreamUrl: upstream.url,
    rules: [
      {
        id: 'bench-rule',
        pathPrefix: '/',
        algorithm: 'token-bucket',
        capacity: 250,
        limit: 250,
        refillRatePerSec: 10,
      },
    ],
  });

  const { app, metrics } = createGatewayApp({ config, store });
  const gateway = await listen(app);

  let nextIdx = 0;
  let status200 = 0;
  let status429 = 0;
  let errors = 0;

  const startMs = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= totalRequests) break;
        try {
          const res = await fetch(`${gateway.url}/ping`, {
            headers: { 'X-API-Key': 'bench-client' },
          });
          if (res.status === 200) status200 += 1;
          else if (res.status === 429) status429 += 1;
          else errors += 1;
          await res.arrayBuffer();
        } catch {
          errors += 1;
        }
      }
    })
  );

  const durationSec = (performance.now() - startMs) / 1000;
  const snap = metrics.snapshot();

  console.log('=== API Rate Limiter Proxy Benchmark ===');
  console.log(`Requests:    ${totalRequests} (concurrency=${concurrency})`);
  console.log(`Duration:    ${durationSec.toFixed(3)}s`);
  console.log(`Throughput:  ${(totalRequests / durationSec).toFixed(1)} req/s`);
  console.log(`200 Allowed: ${status200}`);
  console.log(`429 Blocked: ${status429}`);
  console.log(`Errors:      ${errors}`);
  console.log(
    `Proxy Latency (ms): p50=${snap.latencyMs.p50} | p95=${snap.latencyMs.p95} | p99=${snap.latencyMs.p99}`
  );

  await closeServer(gateway.server);
  await closeServer(upstream.server);
  await store.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
