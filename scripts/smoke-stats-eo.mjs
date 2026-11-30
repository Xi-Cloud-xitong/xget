#!/usr/bin/env node
/**
 * Xget - High-performance acceleration engine for developer resources
 * Copyright (C) Xi Xu
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Node-stubbed smoke test for the EdgeOne statistics implementation
 * (stats spec v1, section 8) plus the "no KV binding" degradation scenario.
 * Zero dependencies: KV and upstream fetch are stubbed.
 */

import assert from 'node:assert/strict';

import { handleRequest } from '../src/app/handle-request.js';
import { buildRateLimitKey, toKvKey } from '../src/utils/ratelimit.js';
import {
  STATS_AGGREGATE_KEY,
  getStatsSnapshot,
  getStatsWindows,
  recordRequestStats,
  resetMemoryStats
} from '../src/utils/stats.js';

/**
 * Fake KV namespace with call accounting.
 */
class FakeKv {
  constructor() {
    this.data = new Map();
    this.getCalls = 0;
    this.putCalls = 0;
    this.deleteCalls = 0;
  }

  async get(key) {
    this.getCalls += 1;
    return this.data.has(key) ? /** @type {string} */ (this.data.get(key)) : null;
  }

  async put(key, value) {
    this.putCalls += 1;
    this.data.set(key, value);
  }

  async delete(key) {
    this.deleteCalls += 1;
    this.data.delete(key);
  }
}

/**
 * Execution context stub that keeps waitUntil promises awaitable.
 * @returns {{ promises: Promise<unknown>[], waitUntil: (p: Promise<unknown>) => void }} Context.
 */
function makeCtx() {
  const promises = [];
  return {
    promises,
    waitUntil(promise) {
      promises.push(promise);
    }
  };
}

/**
 * Flushes all background tasks of one or more contexts.
 * @param {...{ promises: Promise<unknown>[] }} contexts Contexts to flush.
 */
async function flushBackground(...contexts) {
  for (const context of contexts) {
    await Promise.allSettled(context.promises.splice(0));
  }
  await new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

const ENV = { SOURCE_URL: 'https://example.test/tree/abc', SITE_NAME: 'Xget' };
const IP_HEADERS = { 'EO-Connecting-IP': '198.51.100.7' };

let fetchCounter = 0;
/**
 * Stubs upstream fetch with a body of the requested size.
 * @param {number} size Body size in bytes.
 * @param {boolean} withContentLength Whether to send Content-Length.
 */
function stubFetch(size, withContentLength = true) {
  const body = 'x'.repeat(size);
  globalThis.fetch = async () =>
    new Response(body, {
      headers: withContentLength ? { 'Content-Length': String(size) } : {}
    });
  void fetchCounter;
}

/**
 * Proxies a fake upstream resource through the full handler.
 * @param {{
 *   bytes?: number,
 *   env?: Record<string, unknown>,
 *   method?: string,
 *   withContentLength?: boolean
 * }} options
 * @returns {Promise<{ response: Response, ctx: ReturnType<typeof makeCtx> }>} Response and its context.
 */
async function proxyRequest({ bytes = 100, env = ENV, method = 'GET', withContentLength = true } = {}) {
  stubFetch(bytes, withContentLength);
  const proxied = new Request('https://xget.test/gh/user/repo/archive/main.zip', {
    method,
    headers: IP_HEADERS
  });
  const ctx = makeCtx();
  const response = await handleRequest(proxied, env, ctx);
  await response.text();
  return { ctx, response };
}

/**
 * Fetches /stats through the full handler.
 * @param {Record<string, unknown>} env Environment.
 * @returns {Promise<{ body: any, ctx: ReturnType<typeof makeCtx> }>} Parsed stats payload.
 */
async function fetchStats(env) {
  const ctx = makeCtx();
  const response = await handleRequest(new Request('https://xget.test/stats'), env, ctx);
  assert.equal(response.status, 200);
  const body = JSON.parse(await response.text());
  return { body, ctx };
}

let failures = 0;
const results = [];
/**
 * Runs one named check.
 * @param {string} name Check name.
 * @param {() => Promise<void> | void} body Check body.
 */
async function check(name, body) {
  try {
    await body();
    results.push(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    results.push(`FAIL ${name}: ${error.message}`);
  }
}

// ---------------------------------------------------------------- 1. shape
await check('1. /stats output shape matches spec exactly', async () => {
  resetMemoryStats();
  const { body } = await fetchStats({});
  assert.equal(body.persistent, false);
  assert.equal(body.store, 'memory');
  assert.deepEqual(Object.keys(body).sort(), ['bandwidth', 'peak', 'persistent', 'requests', 'store', 'windows']);
  assert.deepEqual(Object.keys(body.requests).sort(), ['month', 'today', 'total']);
  assert.deepEqual(Object.keys(body.bandwidth).sort(), [
    'avg_today_bytes', 'month_bytes', 'peak_bytes', 'peak_date', 'today_bytes', 'total_bytes'
  ]);
  assert.deepEqual(Object.keys(body.peak).sort(), ['bytes', 'date', 'month_bytes']);
  assert.deepEqual(body.windows, { day: body.windows.day, month: body.windows.month, timezone: 'UTC' });
  assert.equal(body.windows.timezone, 'UTC');
  // Fresh store: unknown values are null, not fabricated 0.
  assert.equal(body.requests.today, null);
  assert.equal(body.bandwidth.today_bytes, null);
  assert.equal(body.bandwidth.avg_today_bytes, null);
});

// ------------------------------------------------- 2. accumulation + bytes
await check('2. proxy requests accumulate; byte accounting (CL / no-CL / HEAD)', async () => {
  resetMemoryStats();
  const kv = new FakeKv();
  const env = { ...ENV, RATE_LIMIT_KV: kv };

  // With Content-Length.
  const first = await proxyRequest({ env, bytes: 100 });
  // Without Content-Length: streamed count.
  const second = await proxyRequest({ env, bytes: 100, withContentLength: false });
  // HEAD: request counted, bytes not.
  const head = await proxyRequest({ env, bytes: 100, method: 'HEAD' });
  await flushBackground(first.ctx, second.ctx, head.ctx);

  const { body } = await fetchStats(env);
  await flushBackground(head.ctx);
  assert.equal(body.requests.today, 3);
  assert.equal(body.bandwidth.today_bytes, 200); // CL 100 + streamed 100; HEAD adds 0 bytes
  assert.ok(body.bandwidth.avg_today_bytes > 0);
  assert.equal(body.persistent, true);
  assert.equal(body.store, 'kv');

  const aggregate = JSON.parse(/** @type {string} */ (kv.data.get(toKvKey(STATS_AGGREGATE_KEY))));
  assert.equal(aggregate.day.r, 3);
  assert.equal(aggregate.day.b, 200);
  assert.equal(aggregate.total.r, 3);
});

// ------------------------------------------------------------ 3. day rollover
await check('3. UTC day rollover: today resets, total keeps accumulating', async () => {
  resetMemoryStats();
  const env = { ...ENV }; // memory store; window rotation is store-independent

  recordRequestStats({ bytes: 10, env });
  const dayOne = getStatsWindows().day;
  const dayOneSnapshot = await getStatsSnapshot({ env });
  assert.equal(dayOneSnapshot.requests.today, 1);

  // Next UTC day: today resets, total accumulates.
  const tomorrow = new Date(Date.now() + 86400000);
  const dayTwo = getStatsWindows(tomorrow).day;
  assert.notEqual(dayOne, dayTwo);

  recordRequestStats({ bytes: 20, env, now: tomorrow });
  const dayTwoSnapshot = await getStatsSnapshot({ env, now: tomorrow });
  assert.equal(dayTwoSnapshot.requests.today, 1);
  assert.equal(dayTwoSnapshot.bandwidth.today_bytes, 20);
  assert.equal(dayTwoSnapshot.requests.total, 2);
  assert.equal(dayTwoSnapshot.bandwidth.total_bytes, 30);
  assert.equal(dayTwoSnapshot.windows.day, dayTwo);

  // handleRequest-level check: totals keep counting across windows.
  const first = await proxyRequest({ env, bytes: 5 });
  await flushBackground(first.ctx);
  const { body } = await fetchStats(env);
  assert.equal(body.requests.total >= 3, true);
  assert.equal(body.requests.today, 1); // only today's window counted
});

// ------------------------------------------------------------- 4. peak monotonic
await check('4. peak only grows; peak_date updated', async () => {
  resetMemoryStats();
  const kv = new FakeKv();
  const env = { ...ENV, RATE_LIMIT_KV: kv };

  const a = await proxyRequest({ env, bytes: 10 });
  const b = await proxyRequest({ env, bytes: 500 });
  const c = await proxyRequest({ env, bytes: 50 });
  await flushBackground(a.ctx, b.ctx, c.ctx);

  const { body } = await fetchStats(env);
  assert.equal(body.bandwidth.peak_bytes, 500);
  assert.equal(body.bandwidth.peak_date, getStatsWindows().day);
  assert.equal(body.peak.bytes, 500);
  assert.equal(body.peak.month_bytes, 500);
});

// ------------------------------------------------------------- 5. average bytes
await check('5. avg bandwidth = today_bytes / today; 0 requests -> null', async () => {
  resetMemoryStats();
  const empty = await fetchStats({});
  assert.equal(empty.body.bandwidth.avg_today_bytes, null);

  const kv = new FakeKv();
  const env = { ...ENV, RATE_LIMIT_KV: kv };
  const one = await proxyRequest({ env, bytes: 300 });
  await flushBackground(one.ctx);
  const { body } = await fetchStats(env);
  assert.equal(body.bandwidth.avg_today_bytes, 300);
});

// ------------------------------------------- 6. /stats not counted nor limited
await check('6. /stats itself not counted and not rate limited', async () => {
  resetMemoryStats();
  const kv = new FakeKv();
  const env = { ...ENV, RATE_LIMIT_KV: kv, RATE_LIMIT_MAX: 2 };

  for (let i = 0; i < 5; i += 1) {
    const { body } = await fetchStats(env);
    assert.equal(body.requests.today, null); // /stats never recorded
  }

  // Rate limiter untouched: a proxied request still succeeds after 5 /stats.
  const proxied = await proxyRequest({ env, bytes: 2 });
  assert.equal(proxied.response.status, 200);
  assert.equal(proxied.response.headers.get('X-RateLimit-Remaining'), '1');

  // Reserved reset: 405.
  const resetResponse = await handleRequest(
    new Request('https://xget.test/stats?reset=1'),
    env,
    makeCtx()
  );
  assert.equal(resetResponse.status, 405);
  await flushBackground(proxied.ctx);
});

// ----------------------------------------------------------------- 7. budget
await check('7. KV budget: counted request <= 3 total; /stats <= 4 reads', async () => {
  resetMemoryStats();
  const kv = new FakeKv();
  const env = { ...ENV, RATE_LIMIT_KV: kv };

  // Warm the isolate (first request hydrates once).
  const warmup = await proxyRequest({ env, bytes: 10 });
  await flushBackground(warmup.ctx);
  const baseline = { get: kv.getCalls, put: kv.putCalls };

  const counted = await proxyRequest({ env, bytes: 64 });
  await flushBackground(counted.ctx);

  const totalCalls = kv.getCalls - baseline.get + (kv.putCalls - baseline.put);
  assert.ok(totalCalls <= 3, `counted request total KV calls ${totalCalls} <= 3`);
  // Response path itself: exactly the limiter's 1 get + 1 put.
  assert.ok(kv.getCalls - baseline.get >= 1);
  assert.ok(kv.putCalls - baseline.put >= 1);

  const statsBaseline = { get: kv.getCalls, put: kv.putCalls };
  await fetchStats(env);
  const statsCalls = kv.getCalls - statsBaseline.get + (kv.putCalls - statsBaseline.put);
  assert.ok(statsCalls >= 1 && statsCalls <= 4, `/stats KV calls ${statsCalls} within budget`);
});

// ---------------------------------------------------------- 8. memory degrade
await check('8. EO without KV: persistent=false, store=memory, values still usable', async () => {
  resetMemoryStats();
  const env = { ...ENV }; // no RATE_LIMIT_KV binding

  const proxied = await proxyRequest({ env, bytes: 42 });
  const { body } = await fetchStats(env);
  assert.equal(body.persistent, false);
  assert.equal(body.store, 'memory');
  assert.equal(body.requests.today, 1);
  assert.equal(body.requests.total, 1);
  assert.equal(body.bandwidth.today_bytes, 42);
  assert.equal(body.bandwidth.peak_bytes, 42);
  await flushBackground(proxied.ctx);
});

// ---------------------------------------- extra: landing page + memory window
await check('extra. landing page counts request, no bytes; shows today overview', async () => {
  resetMemoryStats();
  const env = { ...ENV };

  const proxied = await proxyRequest({ env, bytes: 42 });
  const landingCtx = makeCtx();
  const landing = await handleRequest(new Request('https://xget.test/'), env, landingCtx);
  const html = await landing.text();
  assert.ok(html.includes('<h2>Today</h2>'));
  assert.ok(html.includes('2 requests')); // proxy + landing page, landing bytes ignored

  const { body } = await fetchStats(env);
  assert.equal(body.requests.today, 2);
  assert.equal(body.bandwidth.today_bytes, 42);
  assert.equal(body.bandwidth.avg_today_bytes, 21);
  await flushBackground(proxied.ctx, landingCtx);
});

await check('extra. rate limit key sanitization still applies to stats keys', () => {
  assert.equal(toKvKey(STATS_AGGREGATE_KEY), 'stat_agg');
  assert.equal(toKvKey('stat_day_2026-11-30'), 'stat_day_2026_11_30');
  assert.equal(toKvKey(buildRateLimitKey('1.2.3.4', 123)), 'rl_1_2_3_4_123');
});

console.log(results.join('\n'));
console.log(failures === 0 ? `\nALL PASS (${results.length} checks)` : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
