import crypto from 'node:crypto';

export function extractClientKey(req) {
  const apiKey = req.get('X-API-Key');
  if (apiKey && apiKey.trim()) {
    return `apikey:${apiKey.trim()}`;
  }

  const auth = req.get('Authorization');
  if (auth && auth.trim()) {
    const hash = crypto.createHash('sha256').update(auth.trim()).digest('hex').slice(0, 16);
    return `auth:${hash}`;
  }

  const forwarded = req.get('X-Forwarded-For');
  if (forwarded) {
    const firstIp = forwarded.split(',')[0].trim();
    if (firstIp) return `ip:${firstIp}`;
  }

  return `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
}

export function matchRule(rules, req) {
  const reqPath = req.path || '/';
  const reqMethod = (req.method || 'GET').toUpperCase();

  let bestRule = null;
  let bestPrefixLen = -1;

  for (const rule of rules) {
    const prefix = rule.pathPrefix || '/';
    const matchesPath = reqPath === prefix || reqPath.startsWith(prefix);
    const matchesMethod =
      !rule.methods || rule.methods.length === 0 || rule.methods.includes(reqMethod);

    if (matchesPath && matchesMethod && prefix.length > bestPrefixLen) {
      bestRule = rule;
      bestPrefixLen = prefix.length;
    }
  }

  return bestRule;
}

export function createRateLimiter({
  store,
  fallbackStore = null,
  rules = [],
  metrics = null,
  keyExtractor = extractClientKey,
  nowFn = Date.now,
}) {
  let activeRules = [...rules];

  async function evaluateRule(targetStore, key, rule, nowMs) {
    if (rule.algorithm === 'sliding-window') {
      return targetStore.consumeSlidingWindow(key, {
        limit: rule.limit,
        windowMs: rule.windowMs,
        nowMs,
      });
    }

    const capacity = rule.capacity ?? rule.limit;
    const refillRatePerSec =
      rule.refillRatePerSec ?? capacity / Math.max(1, (rule.windowMs ?? 60_000) / 1000);

    return targetStore.consumeTokenBucket(key, {
      capacity,
      refillRatePerSec,
      cost: rule.cost ?? 1,
      nowMs,
    });
  }

  async function middleware(req, res, next) {
    const rule = matchRule(activeRules, req);
    if (!rule) return next();

    const tenantKey = keyExtractor(req);
    const bucketKey = `${tenantKey}:${rule.id}`;
    const nowMs = nowFn();

    let decision;
    let usedFallback = false;

    try {
      decision = await evaluateRule(store, bucketKey, rule, nowMs);
    } catch (err) {
      if (fallbackStore) {
        usedFallback = true;
        decision = await evaluateRule(fallbackStore, bucketKey, rule, nowMs);
      } else {
        metrics?.recordStoreError();
        res.setHeader('X-RateLimit-Bypass', 'store-error');
        return next();
      }
    }

    res.setHeader('RateLimit-Limit', String(decision.limit));
    res.setHeader('RateLimit-Remaining', String(decision.remaining));
    res.setHeader('RateLimit-Reset', String(decision.resetSec));
    res.setHeader('X-RateLimit-Algorithm', rule.algorithm);
    res.setHeader('X-RateLimit-Policy', `${rule.id}${usedFallback ? ';fallback=memory' : ''}`);

    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSec));
      metrics?.recordBlocked(tenantKey, rule.id);
      return res.status(429).json({
        error: 'Too Many Requests',
        rule: rule.id,
        algorithm: rule.algorithm,
        retryAfterSeconds: decision.retryAfterSec,
      });
    }

    metrics?.recordAllowed(tenantKey, rule.id);
    return next();
  }

  return {
    middleware,
    getRules() {
      return [...activeRules];
    },
    setRules(nextRules) {
      activeRules = [...nextRules];
    },
  };
}
