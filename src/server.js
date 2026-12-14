import Redis from 'ioredis';
import { loadConfig } from './config.js';
import { MemoryStore } from './stores/memoryStore.js';
import { RedisStore } from './stores/redisStore.js';
import { createGatewayApp } from './app.js';

const config = loadConfig();
const memoryStore = new MemoryStore();

let primaryStore = memoryStore;
let fallbackStore = null;
let storeType = 'memory';

if (config.redisUrl) {
  const redisClient = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: true,
  });
  redisClient.on('error', (err) => {
    console.warn('[redis] Store warning (falling back to memory if needed):', err.message);
  });
  primaryStore = new RedisStore(redisClient);
  fallbackStore = memoryStore;
  storeType = 'redis+memory-fallback';
}

const { app } = createGatewayApp({
  config,
  store: primaryStore,
  fallbackStore,
  storeType,
});

const server = app.listen(config.port, () => {
  console.log(
    `API Rate Limiter Proxy listening on http://localhost:${config.port} -> upstream ${config.upstreamUrl} (store=${storeType})`
  );
});

async function shutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down gateway...`);
  server.close(async () => {
    await primaryStore.close();
    if (fallbackStore && fallbackStore !== primaryStore) {
      await fallbackStore.close();
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
