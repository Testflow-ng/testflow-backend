#!/usr/bin/env node
/**
 * Small load test with plain fetch: fixed concurrency, fixed request count,
 * latency percentiles and error rate. No dependency, safe defaults.
 *
 *   node scripts/load-test.mjs --base http://127.0.0.1:5001 --requests 200 --concurrency 10
 *   node scripts/load-test.mjs --base http://127.0.0.1:5001 --paths /health,/health/deep,/api/public/stats
 *
 * Refuses non-local hosts unless --allow-production is passed explicitly:
 * load testing production is a decision, not a default.
 */
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};

const base = (arg('base', 'http://127.0.0.1:5001') || '').replace(/\/$/, '');
const requests = Math.min(5000, Math.max(1, Number(arg('requests', '200')) || 200));
const concurrency = Math.min(100, Math.max(1, Number(arg('concurrency', '10')) || 10));
const paths = (arg('paths', '/health,/health/deep,/api/public/stats') || '').split(',').map((p) => p.trim()).filter(Boolean);

const host = new URL(base).hostname;
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !argv.includes('--allow-production')) {
  console.error(`Refusing non-local host ${host}. Pass --allow-production only with Daniel's explicit go-ahead.`);
  process.exit(2);
}

const latencies = [];
let errors = 0;
let next = 0;
const started = Date.now();

const worker = async () => {
  while (next < requests) {
    const index = next;
    next += 1;
    const path = paths[index % paths.length];
    const t0 = Date.now();
    try {
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(10000) });
      await res.arrayBuffer();
      if (res.status >= 500) errors += 1;
    } catch {
      errors += 1;
    }
    latencies.push(Date.now() - t0);
  }
};

await Promise.all(Array.from({ length: concurrency }, worker));
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
const elapsedMs = Date.now() - started;
console.log(JSON.stringify({
  base,
  paths,
  requests,
  concurrency,
  errors,
  errorRate: Number((errors / requests).toFixed(4)),
  elapsedMs,
  rps: Number((requests / (elapsedMs / 1000)).toFixed(1)),
  p50Ms: pct(50),
  p95Ms: pct(95),
  p99Ms: pct(99),
  maxMs: latencies[latencies.length - 1],
}, null, 2));
if (errors > 0) process.exitCode = 1;
