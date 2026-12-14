function parseIntOr(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseFloatOr(value, fallback) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadConfig(overrides = {}) {
  const defaultLimit = parseIntOr(overrides.defaultLimit ?? process.env.DEFAULT_LIMIT, 60);
  const defaultWindowMs = parseIntOr(overrides.defaultWindowMs ?? process.env.DEFAULT_WINDOW_MS, 60_000);
  const defaultAlgorithm = overrides.defaultAlgorithm ?? process.env.DEFAULT_ALGORITHM ?? 'token-bucket';

  const defaultRules = overrides.rules ?? [
    {
      id: 'default-rule',
      pathPrefix: '/',
      algorithm: defaultAlgorithm,
      limit: defaultLimit,
      windowMs: defaultWindowMs,
      capacity: defaultLimit,
      refillRatePerSec: parseFloatOr(
        overrides.defaultRefillRate ?? process.env.DEFAULT_REFILL_RATE,
        defaultLimit / (defaultWindowMs / 1000)
      ),
    },
  ];

  return {
    port: parseIntOr(overrides.port ?? process.env.PORT, 4002),
    upstreamUrl: overrides.upstreamUrl ?? process.env.UPSTREAM_URL ?? 'http://127.0.0.1:5000',
    redisUrl: overrides.redisUrl ?? process.env.REDIS_URL ?? '',
    upstreamTimeoutMs: parseIntOr(overrides.upstreamTimeoutMs ?? process.env.UPSTREAM_TIMEOUT_MS, 5000),
    circuitFailureThreshold: parseIntOr(
      overrides.circuitFailureThreshold ?? process.env.CIRCUIT_FAILURE_THRESHOLD,
      5
    ),
    circuitResetTimeoutMs: parseIntOr(
      overrides.circuitResetTimeoutMs ?? process.env.CIRCUIT_RESET_TIMEOUT_MS,
      15_000
    ),
    rules: defaultRules,
  };
}
