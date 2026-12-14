import crypto from 'node:crypto';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

function filterRequestHeaders(headers, req) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase()) && value !== undefined) {
      out[key] = value;
    }
  }
  const existingForward = headers['x-forwarded-for'];
  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  out['x-forwarded-for'] = existingForward ? `${existingForward}, ${clientIp}` : clientIp;
  out['x-request-id'] = headers['x-request-id'] || crypto.randomUUID();
  return out;
}

export function createReverseProxy({
  upstreamUrl,
  circuitBreaker,
  metrics = null,
  timeoutMs = 5000,
  fetchFn = fetch,
}) {
  const normalizedBase = upstreamUrl.replace(/\/+$/, '');

  return async function proxyHandler(req, res) {
    const gate = circuitBreaker.canRequest();
    if (!gate.allowed) {
      metrics?.recordCircuitOpen();
      return res.status(503).json({
        error: 'Service Unavailable (Circuit Open)',
        circuit: circuitBreaker.status(),
      });
    }

    const targetUrl = `${normalizedBase}${req.originalUrl}`;
    const headers = filterRequestHeaders(req.headers, req);
    const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());

    let body;
    if (hasBody && req.body !== undefined) {
      if (Buffer.isBuffer(req.body) || typeof req.body === 'string') {
        body = req.body;
      } else if (Object.keys(req.body).length > 0) {
        body = JSON.stringify(req.body);
        headers['content-type'] = headers['content-type'] || 'application/json';
      }
    }

    const startNs = process.hrtime.bigint();

    try {
      const upstreamResponse = await fetchFn(targetUrl, {
        method: req.method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      metrics?.recordUpstreamLatency(elapsedMs);

      if (upstreamResponse.status >= 500) {
        circuitBreaker.recordFailure();
        metrics?.recordUpstreamError();
      } else {
        circuitBreaker.recordSuccess();
      }

      res.status(upstreamResponse.status);
      upstreamResponse.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
          res.setHeader(key, value);
        }
      });
      res.setHeader('X-Proxy-Upstream-Latency-Ms', elapsedMs.toFixed(2));

      const responseBuffer = Buffer.from(await upstreamResponse.arrayBuffer());
      return res.send(responseBuffer);
    } catch (err) {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      metrics?.recordUpstreamLatency(elapsedMs);
      metrics?.recordUpstreamError();
      circuitBreaker.recordFailure();

      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return res.status(isTimeout ? 504 : 502).json({
        error: isTimeout ? 'Gateway Timeout' : 'Bad Gateway',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
