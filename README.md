# Distributed API Rate Limiter & Reverse Proxy

A high-throughput API gateway and reverse proxy built with **Node.js (ESM)** and **Express**, implementing **Token Bucket** and **Sliding Window Log** rate limiting, atomic **Redis Lua** enforcement with automatic **in-memory fallback**, an upstream **Circuit Breaker**, and real-time latency percentiles (`p50`/`p95`/`p99`).

## Architecture & Key Features

- **Dual Rate-Limiting Algorithms**:
  - **Token Bucket** (`token-bucket`): Smooth refill rate with controlled burst capacity.
  - **Sliding Window Log** (`sliding-window`): Exact rolling-window request tracking that eliminates fixed-window boundary bursts.
- **Distributed Redis Store + Resilient Fallback (`src/stores/`)**: Executes atomic Redis Lua scripts (`TOKEN_BUCKET_LUA`, `SLIDING_WINDOW_LUA`) when `REDIS_URL` is configured, and falls back to `MemoryStore` automatically if Redis becomes unreachable.
- **Per-Tenant & Route Rules (`src/limiters/rateLimiter.js`)**: Extracts client identity from `X-API-Key`, `Authorization` (SHA-256 hashed), or `X-Forwarded-For`/IP, matches the most specific route/method rule, and emits standard `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, and `Retry-After` headers.
- **Upstream Reverse Proxy & Circuit Breaker (`src/proxy/`)**: Forwards raw request bodies and headers with timeout protection (`AbortSignal.timeout`), strips hop-by-hop headers, and trips a `CLOSED -> OPEN -> HALF_OPEN` circuit breaker on consecutive `5xx`/network failures to fail fast with `503`.
- **Live Control Plane (`/_admin/`)**:
  - `GET /_admin/health` — Store mode and circuit breaker state.
  - `GET /_admin/metrics` — Allowed/blocked counts, top tenants, and `p50`/`p95`/`p99` upstream latency.
  - `GET /_admin/rules` & `PUT /_admin/rules` — Inspect or hot-update rate-limit rules at runtime.
  - `POST /_admin/reset/:key` — Clear quota counters for a tenant key.

## Project Structure

```text
api-rate-limiter-proxy/
├── src/
│   ├── app.js                    # Express gateway + control plane wiring
│   ├── config.js                 # Environment & rule configuration
│   ├── server.js                 # Startup, Redis/Memory selection & shutdown
│   ├── limiters/rateLimiter.js   # Rule matcher, key extractor & middleware
│   ├── metrics/tracker.js        # Request counters & latency percentiles
│   ├── proxy/
│   │   ├── circuitBreaker.js     # CLOSED / OPEN / HALF_OPEN state machine
│   │   └── reverseProxy.js       # HTTP forwarding & timeout handling
│   ├── routes/admin.js           # /_admin control-plane endpoints
│   └── stores/
│       ├── memoryStore.js        # In-memory store with TTL pruning
│       └── redisStore.js         # Atomic Redis Lua scripts
├── scripts/benchmark.js          # Load-test benchmark script
└── test/
    ├── algorithms.test.js        # Token Bucket, Sliding Window & Circuit Breaker tests
    ├── stores.test.js            # Redis Lua & MemoryStore fallback tests
    └── integration.test.js       # Full gateway proxy, 429 & circuit-breaker tests
```

## Quick Start

```bash
npm install
UPSTREAM_URL=http://localhost:5000 npm start
```

Run tests:

```bash
npm test
```

Run the built-in load-test benchmark:

```bash
npm run benchmark
```

Sample benchmark output (400 requests @ concurrency 25):
- **Throughput:** ~1,250 req/s
- **Allowed / Blocked:** 252 `200 OK` / 148 `429 Too Many Requests` (0 errors)
- **Latency:** `p50=7.95ms`, `p95=40.63ms`, `p99=42.8ms`
