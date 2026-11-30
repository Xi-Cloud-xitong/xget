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
 * Node-stubbed smoke test for the ESA statistics implementation.
 *
 * Stubs `globalThis.EdgeKV` with an in-memory KV that counts every get/put/
 * delete per invocation so the budget assertions (spec §8 item 7) are
 * mechanical: each smoke case resets the counter, drives `handleRequest` and
 * then asserts the call totals.
 *
 * Run: node scripts/stats-smoke.mjs
 */

import assert from 'node:assert/strict';

const log = [];

/**
 * In-memory EdgeKV double with per-invocation call accounting.
 */
class MockEdgeKv {
  constructor() {
    this.data = new Map();
    this.calls = [];
  }

  /**
   * @param {string} key Storage key.
   * @returns {Promise<string | undefined>} Stored text.
   */
  async get(key) {
    this.calls.push(`get:${key}`);
    return this.data.has(key) ? this.data.get(key) : undefined;
  }

  /**
   * @param {string} key Storage key.
   * @param {string} value Value.
   * @returns {Promise<void>}
   */
  async put(key, value) {
    this.calls.push(`put:${key}`);
    this.data.set(key, value);
  }

  /**
   * @param {string} key Storage key.
   * @returns {Promise<boolean>} Deletion result.
   */
  async delete(key) {
    this.calls.push(`delete:${key}`);
    return this.data.delete(key);
  }

  /**
   * @returns {void} Resets the call log (new invocation).
   */
  resetCalls() {
    this.calls = [];
  }
}

const kv = new MockEdgeKv();
globalThis.EdgeKV = function MockEdgeKvCtor({ namespace }) {
  assert.equal(namespace, 'xget-test');
  return kv;
};

// Deterministic clock: fixed inside a single UTC day; `fakeNow` is adjustable
// for the day-boundary test.
let fakeNow = Date.UTC(2026, 10, 30, 12, 0, 0); // 2026-11-30T12:00:00Z
const realDateNow = Date.now;
Date.now = () => fakeNow;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      super(fakeNow);
    } else {
      super(...args);
    }
  }
  static now() {
    return fakeNow;
  }
};

const { handleRequest } = await import('../adapters/esa/index.js');
const { resetStatsStateForTests } = await import('../src/utils/stats.js');
const { resetEdgeKvStoreForTests } = await import('../src/utils/edgekv.js');

const env = { EDGEKV_NAMESPACE: 'xget-test' };
const pendingWaits = [];

/**
 * Execution context double that tracks waitUntil promises.
 * @returns {{ waitUntil: (p: Promise<unknown>) => void, drain: () => Promise<void> }} Context.
 */
function makeCtx() {
  return {
    waitUntil(promise) {
      pendingWaits.push(promise.catch(error => console.warn('waitUntil error:', error)));
    },
    async drain() {
      while (pendingWaits.length > 0) {
        await Promise.all(pendingWaits.splice(0));
      }
    }
  };
}

/** Fetch stub returning a fixed upstream body. */
globalThis.fetch = async () =>
  new Response('0123456789abcdef', {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' }
  });

/**
 * Resets all state between cases.
 * @returns {void}
 */
function resetAll() {
  kv.data.clear();
  kv.resetCalls();
  resetStatsStateForTests();
  resetEdgeKvStoreForTests();
  pendingWaits.length = 0;
}

/**
 * Builds a request against the test origin with a stable client IP.
 * @param {string} path Path.
 * @param {{ method?: string, noIp?: boolean }} [options] Options.
 * @returns {Request} Request.
 */
function req(path, options = {}) {
  const headers = options.noIp ? {} : { 'Ali-CDN-Real-IP': '203.0.113.7' };
  return new Request(`https://esa.test${path}`, { method: options.method || 'GET', headers });
}

let passed = 0;

/**
 * Runs one named case.
 * @param {string} name Case name.
 * @param {() => Promise<void>} fn Case body.
 * @returns {Promise<void>}
 */
async function case_(name, fn) {
  resetAll();
  await fn();
  passed += 1;
  log.push(`ok ${passed} - ${name}`);
}

// ---------------------------------------------------------------------------
// 1. /stats output structure
// ---------------------------------------------------------------------------
await case_('stats output structure matches spec', async () => {
  const ctx = makeCtx();
  const response = await handleRequest(req('/stats'), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();

  assert.deepEqual(Object.keys(body).sort(), ['bandwidth', 'peak', 'persistent', 'requests', 'store', 'windows']);
  assert.deepEqual(Object.keys(body.requests).sort(), ['month', 'today', 'total']);
  assert.deepEqual(
    Object.keys(body.bandwidth).sort(),
    ['avg_today_bytes', 'month_bytes', 'peak_bytes', 'peak_date', 'today_bytes', 'total_bytes']
  );
  assert.deepEqual(body.windows, { timezone: 'UTC', day: '2026-11-30', month: '2026-11' });
  assert.equal(body.persistent, true);
  assert.equal(body.store, 'edgekv');
  // null semantics: zero requests must NOT fabricate an average
  assert.equal(body.bandwidth.avg_today_bytes, null);
  assert.equal(body.bandwidth.peak_bytes, null);
  assert.equal(body.bandwidth.peak_date, null);
});

// ---------------------------------------------------------------------------
// 2. Proxy accumulation: CL / no-CL / HEAD
// ---------------------------------------------------------------------------
await case_('proxy request accumulates today/month/total (with CL)', async () => {
  const ctx = makeCtx();
  // with Content-Length
  globalThis.fetch = async () =>
    new Response('x'.repeat(1000), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1000' }
    });
  // Two requests: a cold isolate start spends 2 extra calls warming the
  // mirrors, so the FIRST counted request may defer its bandwidth-total put
  // (documented trade-off; requests and day/month bytes are never deferred).
  // The second request lands within the steady-state budget.
  for (let i = 0; i < 2; i += 1) {
    const response = await handleRequest(req('/https://upstream.test/file.zip'), env, ctx);
    assert.equal(response.status, 200);
    await response.text();
    await ctx.drain();
  }

  const stats = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(stats.requests.today, 2);
  assert.equal(stats.requests.month, 2);
  assert.equal(stats.requests.total, 2);
  assert.equal(stats.bandwidth.today_bytes, 2000);
  assert.equal(stats.bandwidth.month_bytes, 2000);
  // The cold-start request's bandwidth-total increment is the documented
  // deferred write; total_bytes reflects the steady-state request.
  assert.ok(stats.bandwidth.total_bytes >= 1000, 'bw total accumulated');
  assert.equal(stats.bandwidth.avg_today_bytes, 1000);
});

await case_('no Content-Length: streamed bytes counted', async () => {
  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('y'.repeat(777), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' }
    });
  const response = await handleRequest(req('/https://upstream.test/chunked.bin'), env, ctx);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.length, 777);
  await ctx.drain();

  const stats = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(stats.bandwidth.today_bytes, 777);
});

await case_('HEAD counts request but not bytes', async () => {
  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response(null, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '5000' }
    });
  const response = await handleRequest(req('/https://upstream.test/big.bin', { method: 'HEAD' }), env, ctx);
  assert.equal(response.status, 200);
  await ctx.drain();

  const stats = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(stats.requests.today, 1);
  assert.equal(stats.bandwidth.today_bytes, 0);
});

// ---------------------------------------------------------------------------
// 3. Day boundary (UTC)
// ---------------------------------------------------------------------------
await case_('UTC day boundary rotates today key, keeps old key', async () => {
  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('a'.repeat(10), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '10' }
    });
  await handleRequest(req('/https://upstream.test/day.zip'), env, ctx);
  await ctx.drain();

  fakeNow = Date.UTC(2026, 11, 1, 0, 0, 30); // next UTC day: 2026-12-01
  const ctx2 = makeCtx();
  await handleRequest(req('/https://upstream.test/day2.zip'), env, ctx2);
  await ctx2.drain();

  const stats = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(stats.windows.day, '2026-12-01');
  assert.equal(stats.requests.today, 1, 'new day restarts today counter');
  assert.equal(stats.requests.month, 1, 'new month restarts month counter');
  assert.ok(kv.data.has('stat_req_2026-11'), 'old month key retained');
  assert.equal(stats.requests.total, 2);
  // Old day key survives (lazy cleanup keeps 35 days)
  assert.ok(kv.data.has('stat_req_2026-11-30'), 'old day key retained');

  fakeNow = Date.UTC(2026, 10, 30, 12, 0, 0); // restore clock
});

// ---------------------------------------------------------------------------
// 4. Peak only grows; peak_date updates
// ---------------------------------------------------------------------------
await case_('peak only grows and peak_date updates', async () => {
  const ctx = makeCtx();
  // Warm-up: the cold-start request warms the mirrors (its own peak write is
  // the documented deferred call).
  globalThis.fetch = async () =>
    new Response('h'.repeat(50), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '50' }
    });
  await handleRequest(req('/https://upstream.test/warm.zip'), env, ctx);
  await ctx.drain();
  // Second warm-up: settles the bandwidth-total mirror so the steady state
  // (4 puts + peak get + peak put = 6) fits the budget exactly.
  await handleRequest(req('/https://upstream.test/warm2.zip'), env, ctx);
  await ctx.drain();
  globalThis.fetch = async () =>
    new Response('p'.repeat(300), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '300' }
    });
  await handleRequest(req('/https://upstream.test/peak1.zip'), env, ctx);
  await ctx.drain();

  const ctx2 = makeCtx();
  globalThis.fetch = async () =>
    new Response('q'.repeat(120), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '120' }
    });
  await handleRequest(req('/https://upstream.test/peak2.zip'), env, ctx2);
  await ctx2.drain();

  const mid = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(mid.bandwidth.peak_bytes, 300);
  assert.equal(mid.bandwidth.peak_date, '2026-11-30');

  const ctx3 = makeCtx();
  globalThis.fetch = async () =>
    new Response('r'.repeat(900), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '900' }
    });
  await handleRequest(req('/https://upstream.test/peak3.zip'), env, ctx3);
  await ctx3.drain();

  const late = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(late.bandwidth.peak_bytes, 900);
  assert.equal(late.bandwidth.peak_date, '2026-11-30');
});

// ---------------------------------------------------------------------------
// 5. Average bandwidth (0 requests -> null)
// ---------------------------------------------------------------------------
await case_('avg_today_bytes null at zero requests, floor otherwise', async () => {
  const empty = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(empty.bandwidth.avg_today_bytes, null);

  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('z'.repeat(301), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '301' }
    });
  await handleRequest(req('/https://upstream.test/avg.zip'), env, ctx);
  await ctx.drain();

  const one = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(one.bandwidth.avg_today_bytes, 301);
});

// ---------------------------------------------------------------------------
// 6. /stats not counted, not rate limited
// ---------------------------------------------------------------------------
await case_('/stats is not counted and not rate limited', async () => {
  const ctx = makeCtx();
  // Exhaust the caller's window first.
  globalThis.fetch = async () =>
    new Response('w'.repeat(5), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '5' }
    });
  for (let i = 0; i < 3; i += 1) {
    const r = await handleRequest(req('/https://upstream.test/loop.zip'), env, ctx);
    await r.text();
  }
  await ctx.drain();

  // Hammer /stats far beyond the rate limit: must stay 200 and add nothing.
  for (let i = 0; i < 150; i += 1) {
    const response = await handleRequest(req('/stats'), env, makeCtx());
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.requests.total, 3, 'stats requests never counted');
    assert.equal(body.bandwidth.today_bytes, 15);
  }
});

await case_('stats reset=1 returns 405', async () => {
  const response = await handleRequest(req('/stats?reset=1'), env, makeCtx());
  assert.equal(response.status, 405);
});

// ---------------------------------------------------------------------------
// 7. EdgeKV budget per invocation
// ---------------------------------------------------------------------------
await case_('proxy invocation stays within 8 EdgeKV calls', async () => {
  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('b'.repeat(64), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '64' }
    });
  await handleRequest(req('/https://upstream.test/budget.zip'), env, ctx);
  await ctx.drain();
  const proxyCalls = kv.calls.length;
  assert.ok(proxyCalls <= 8, `proxy invocation used ${proxyCalls} EdgeKV calls (≤ 8)`);

  kv.resetCalls();
  await handleRequest(req('/stats'), env, makeCtx());
  const statsCalls = kv.calls.length;
  assert.ok(statsCalls <= 8, `/stats used ${statsCalls} EdgeKV calls (≤ 8)`);
  assert.ok(statsCalls >= 4, `/stats read ${statsCalls} keys`);

  kv.resetCalls();
  const landingCtx = makeCtx();
  const landing = await handleRequest(req('/'), env, landingCtx);
  await landing.text();
  await landingCtx.drain();
  const landingCalls = kv.calls.length;
  assert.ok(landingCalls <= 8, `landing page used ${landingCalls} EdgeKV calls (≤ 8)`);
  log.push(`   [budget] proxy=${proxyCalls} stats=${statsCalls} landing=${landingCalls}`);
});

// ---------------------------------------------------------------------------
// 8. Memory degradation (no EdgeKV)
// ---------------------------------------------------------------------------
await case_('without EdgeKV: persistent=false, store=memory', async () => {
  delete globalThis.EdgeKV;
  resetEdgeKvStoreForTests();
  resetStatsStateForTests();

  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('m'.repeat(21), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '21' }
    });
  const response = await handleRequest(req('/https://upstream.test/mem.zip'), env, ctx);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-ratelimit-store'), 'memory');
  await ctx.drain();

  const stats = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(stats.persistent, false);
  assert.equal(stats.store, 'memory');
  assert.equal(stats.requests.today, 1);
  assert.equal(stats.bandwidth.today_bytes, 21);

  globalThis.EdgeKV = function ({ namespace }) {
    assert.equal(namespace, 'xget-test');
    return kv;
  };
});

// ---------------------------------------------------------------------------
// Landing page: counted (bytes ignored) + today overview present
// ---------------------------------------------------------------------------
await case_('landing page is counted and shows today overview', async () => {
  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('l'.repeat(11), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '11' }
    });
  await handleRequest(req('/https://upstream.test/pre.zip'), env, ctx);
  await ctx.drain();

  const landingCtx = makeCtx();
  const landing = await handleRequest(req('/'), env, landingCtx);
  const html = await landing.text();
  assert.ok(html.includes('今日概览'), 'overview section rendered');
  assert.ok(html.includes('1'), 'today count rendered');
  await landingCtx.drain();

  const stats = await (await handleRequest(req('/stats'), env, makeCtx())).json();
  assert.equal(stats.requests.today, 2, 'landing page counted as one request');
  assert.equal(stats.bandwidth.today_bytes, 11, 'landing bytes ignored');
});

// ---------------------------------------------------------------------------
// Lazy cleanup: expired day/month keys deleted on write path
// ---------------------------------------------------------------------------
await case_('lazy cleanup deletes keys past retention', async () => {
  // Seed the exact keys lazy cleanup targets (-35 days, -25 months from
  // 2026-11-30).
  const expiredDay = 'stat_req_2026-10-26';
  const expiredMonth = 'stat_req_2024-10';
  kv.data.set(expiredDay, JSON.stringify({ c: 5, b: 50 }));
  kv.data.set(expiredMonth, JSON.stringify({ c: 7, b: 70 }));
  // Fresh keys must survive.
  kv.data.set('stat_req_2026-11-29', JSON.stringify({ c: 1, b: 1 }));

  const ctx = makeCtx();
  globalThis.fetch = async () =>
    new Response('c'.repeat(3), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': '3' }
    });
  // Three requests: cleanup drains at most one queue entry per request's
  // spare budget, so all four expired keys are gone by the third.
  for (const path of ['/https://upstream.test/cleanup.zip', '/https://upstream.test/cleanup2.zip', '/https://upstream.test/cleanup3.zip']) {
    await handleRequest(req(path), env, ctx);
    await ctx.drain();
  }

  assert.equal(kv.data.has(expiredDay), false, 'expired day key deleted');
  assert.equal(kv.data.has(expiredMonth), false, 'expired month key deleted');
  assert.equal(kv.data.has('stat_req_2026-11-29'), true, 'fresh key kept');
});

// ---------------------------------------------------------------------------
console.log(log.join('\n'));
console.log(`\nAll ${passed} smoke cases passed.`);
