import express from 'express';
import { createRateLimiter } from './limiters/rateLimiter.js';
import { createMetricsTracker } from './metrics/tracker.js';
import { CircuitBreaker } from './proxy/circuitBreaker.js';
import { createReverseProxy } from './proxy/reverseProxy.js';
import { createAdminRouter } from './routes/admin.js';

export function createGatewayApp({
  config,
  store,
  fallbackStore = null,
  storeType = 'memory',
  fetchFn = fetch,
  nowFn = Date.now,
}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  const metrics = createMetricsTracker();
  const circuitBreaker = new CircuitBreaker({
    failureThreshold: config.circuitFailureThreshold,
    resetTimeoutMs: config.circuitResetTimeoutMs,
    nowFn,
  });

  const rateLimiter = createRateLimiter({
    store,
    fallbackStore,
    rules: config.rules,
    metrics,
    nowFn,
  });

  const proxyHandler = createReverseProxy({
    upstreamUrl: config.upstreamUrl,
    circuitBreaker,
    metrics,
    timeoutMs: config.upstreamTimeoutMs,
    fetchFn,
  });

  // Control-plane endpoints bypass rate limiting so operators can always inspect/recover
  app.use(
    '/_admin',
    express.json({ limit: '256kb' }),
    createAdminRouter({ rateLimiter, circuitBreaker, metrics, store, storeType })
  );

  // Data-plane traffic: rate-limit first, then forward raw body to upstream
  app.use(rateLimiter.middleware);
  app.use(express.raw({ type: '*/*', limit: '5mb' }));
  app.use(proxyHandler);

  return { app, rateLimiter, circuitBreaker, metrics };
}
