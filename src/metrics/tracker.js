export function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sortedValues.length) - 1;
  return sortedValues[Math.max(0, Math.min(sortedValues.length - 1, idx))];
}

export function createMetricsTracker({ maxSamples = 2000 } = {}) {
  const startedAt = Date.now();
  let totalRequests = 0;
  let allowedRequests = 0;
  let blockedRequests = 0;
  let upstreamErrors = 0;
  let circuitOpenRejections = 0;
  let storeErrors = 0;
  const latencies = [];
  const tenants = new Map();

  function touchTenant(key) {
    let entry = tenants.get(key);
    if (!entry) {
      entry = { allowed: 0, blocked: 0, lastSeenAt: Date.now() };
      tenants.set(key, entry);
    }
    entry.lastSeenAt = Date.now();
    return entry;
  }

  return {
    recordAllowed(tenantKey) {
      totalRequests += 1;
      allowedRequests += 1;
      touchTenant(tenantKey).allowed += 1;
    },

    recordBlocked(tenantKey) {
      totalRequests += 1;
      blockedRequests += 1;
      touchTenant(tenantKey).blocked += 1;
    },

    recordUpstreamLatency(ms) {
      latencies.push(ms);
      if (latencies.length > maxSamples) {
        latencies.shift();
      }
    },

    recordUpstreamError() {
      upstreamErrors += 1;
    },

    recordCircuitOpen() {
      circuitOpenRejections += 1;
    },

    recordStoreError() {
      storeErrors += 1;
    },

    snapshot() {
      const sorted = [...latencies].sort((a, b) => a - b);
      const topTenants = Array.from(tenants.entries())
        .map(([key, stats]) => ({ key, ...stats }))
        .sort((a, b) => b.allowed + b.blocked - (a.allowed + a.blocked))
        .slice(0, 20);

      return {
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        requests: {
          total: totalRequests,
          allowed: allowedRequests,
          blocked: blockedRequests,
          blockRate: totalRequests > 0 ? Number((blockedRequests / totalRequests).toFixed(4)) : 0,
        },
        upstream: {
          errors: upstreamErrors,
          circuitOpenRejections,
          storeErrors,
        },
        latencyMs: {
          samples: sorted.length,
          p50: Number(percentile(sorted, 50).toFixed(2)),
          p95: Number(percentile(sorted, 95).toFixed(2)),
          p99: Number(percentile(sorted, 99).toFixed(2)),
        },
        topTenants,
      };
    },
  };
}
