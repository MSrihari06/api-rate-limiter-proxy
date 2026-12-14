import { Router } from 'express';

const VALID_ALGORITHMS = new Set(['token-bucket', 'sliding-window']);

export function createAdminRouter({ rateLimiter, circuitBreaker, metrics, store, storeType }) {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'api-rate-limiter-proxy',
      store: storeType,
      circuit: circuitBreaker.status(),
    });
  });

  router.get('/metrics', (_req, res) => {
    res.json({
      ...metrics.snapshot(),
      circuit: circuitBreaker.status(),
      store: storeType,
    });
  });

  router.get('/rules', (_req, res) => {
    res.json({ rules: rateLimiter.getRules() });
  });

  router.put('/rules', (req, res) => {
    const { rules } = req.body ?? {};
    if (!Array.isArray(rules) || rules.length === 0) {
      return res.status(400).json({ error: '"rules" must be a non-empty array.' });
    }

    for (const rule of rules) {
      if (!rule.id || !rule.pathPrefix || !VALID_ALGORITHMS.has(rule.algorithm)) {
        return res.status(400).json({
          error: 'Each rule requires "id", "pathPrefix", and "algorithm" ("token-bucket" | "sliding-window").',
        });
      }
      if (!Number.isFinite(rule.limit) || rule.limit <= 0) {
        return res.status(400).json({ error: `Rule "${rule.id}" requires a positive numeric "limit".` });
      }
    }

    rateLimiter.setRules(rules);
    return res.json({ rules: rateLimiter.getRules() });
  });

  router.post('/reset/:key', async (req, res) => {
    const removed = await store.resetKey(req.params.key);
    res.json({ key: req.params.key, removed });
  });

  return router;
}
