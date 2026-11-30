/**
 * Stats API smoke test (spec section 8, items 1-8, CF branch).
 * Node stubbed — no wrangler, no deps, no network (global fetch is mocked).
 */
import assert from 'node:assert/strict';
import { handleRequest } from '../src/app/handle-request.js';
import {
  createStatsRecorder,
  handleStatsRequest,
  readTodayOverview,
  recordResponseStats,
  __statsInternals
} from '../src/utils/stats.js';

const { memoryStore, shiftUtcDay } = __statsInternals;

/** Mock KV with call counting. */
function mockKv() {
  const map = new Map();
  const calls = { get: 0, put: 0, del: 0, putsByKey: {} };
  return {
    calls,
    map,
    binding: {
      get: async k => (calls.get++, map.has(k) ? map.get(k) : null),
      put: async (k, v) => {
        calls.put++;
        calls.putsByKey[k] = (calls.putsByKey[k] || 0) + 1;
        map.set(k, v);
      },
      delete: async k => (calls.del++, map.delete(k))
    }
  };
}

function makeCtx() {
  const waits = [];
  return { waits, waitUntil(p) { waits.push(Promise.resolve(p).catch(() => {})); } };
}

async function drain(ctx) { await Promise.all(ctx.waits); }

function req(path, opts = {}) {
  return new Request(`https://x.test${path}`, {
    headers: { 'CF-Connecting-IP': '1.2.3.4', ...(opts.headers || {}) },
    method: opts.method || 'GET'
  });
}

// ---- Stub upstream: no network in this environment ----
const FAKE_CL_BODY = 'x'.repeat(2048); // 2048 bytes, with Content-Length
const realFetch = globalThis.fetch;
globalThis.fetch = async url => {
  const u = String(url);
  if (u.includes('big.zip')) {
    return new Response(FAKE_CL_BODY, {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(FAKE_CL_BODY.length) }
    });
  }
  if (u.includes('nolen.zip')) {
    return new Response(FAKE_CL_BODY, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
  }
  return new Response('up', { status: 200, headers: { 'Content-Type': 'text/plain', 'Content-Length': '2' } });
};

async function getStats(kvB) {
  const res = await handleStatsRequest({ RATE_LIMIT_KV: kvB }, req('/stats'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  return res.json();
}

let passed = 0;
const results = [];
async function check(name, fn) {
  try { await fn(); passed++; results.push(`PASS  ${name}`); }
  catch (e) { results.push(`FAIL  ${name}: ${e.message}`); }
}

function resetMem() { memoryStore.clear(); }

await check('1: /stats JSON structure matches spec exactly (kv mode, empty data → nulls)', async () => {
  const kv = mockKv();
  const body = await getStats(kv.binding);
  assert.deepEqual(Object.keys(body).sort(), ['bandwidth', 'peak', 'persistent', 'requests', 'store', 'windows']);
  assert.deepEqual(body.requests, { today: null, month: null, total: null });
  assert.deepEqual(body.bandwidth, {
    today_bytes: null, month_bytes: null, total_bytes: null,
    avg_today_bytes: null, peak_bytes: null, peak_date: null
  });
  assert.deepEqual(body.peak, { bytes: null, date: null, month_bytes: null });
  assert.deepEqual(body.windows, { day: body.windows.day, month: body.windows.month, timezone: 'UTC' });
  assert.equal(body.persistent, true);
  assert.equal(body.store, 'kv');
  const res405 = await handleStatsRequest({ RATE_LIMIT_KV: kv.binding }, req('/stats?reset=1'));
  assert.equal(res405.status, 405);
});

await check('2: proxy requests accumulate; CL / no-CL(stream) / HEAD byte rules', async () => {
  resetMem();
  const kv = mockKv();
  const E = { RATE_LIMIT_KV: kv.binding };
  // (a) upstream with Content-Length
  let ctx = makeCtx();
  let res = await handleRequest(req('/gh/user/repo/releases/download/v1/big.zip'), E, ctx);
  assert.equal(res.status, 200, `proxy req (a) status ${res.status}`);
  const body = await res.text();
  assert.equal(body.length, FAKE_CL_BODY.length);
  await drain(ctx);
  assert.equal(kv.map.get('stat:req:total'), '1');
  assert.equal(kv.map.get('stat:bw:total'), String(FAKE_CL_BODY.length), 'CL bytes counted');
  // (b) no Content-Length: stream-counted through the response pipeline
  ctx = makeCtx();
  res = await handleRequest(req('/gh/user/repo/releases/download/v1/nolen.zip'), E, ctx);
  const text = await res.text();
  assert.equal(text.length, FAKE_CL_BODY.length);
  await drain(ctx);
  assert.equal(kv.map.get('stat:bw:total'), String(FAKE_CL_BODY.length * 2), 'streamed bytes counted');
  // (c) HEAD: requests only, no bytes
  const before = Number(kv.map.get('stat:bw:total'));
  ctx = makeCtx();
  res = await handleRequest(req('/gh/user/repo/releases/download/v1/big.zip', { method: 'HEAD' }), E, ctx);
  await res.text();
  await drain(ctx);
  assert.equal(Number(kv.map.get('stat:bw:total')), before, 'HEAD must not add bytes');
  assert.ok(kv.map.get('stat:req:total') === '3', 'HEAD counted as request');
  // day/month keys written
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(kv.map.get(`stat:req:${day}`), '3');
  assert.equal(kv.map.get(`stat:req:${day.slice(0, 7)}`), '3');
});

await check('3: day rollover — new day key, old key retained, lazy cleanup after retention', async () => {
  resetMem();
  const kv = mockKv();
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = shiftUtcDay(today, -1);
  const ancient = shiftUtcDay(today, -36); // cleanup removes exactly day-(RETENTION+1) on first write of a new day
  kv.map.set(`stat:req:${yesterday}`, '7');
  kv.map.set('stat:req:total', '100');
  kv.map.set(`stat:req:${ancient}`, '999');
  const ctx = makeCtx();
  const rec = createStatsRecorder({ ctx, env: { RATE_LIMIT_KV: kv.binding } });
  rec.record({ bytes: 10, isLanding: false });
  await drain(ctx);
  assert.equal(kv.map.get(`stat:req:${today}`), '1', 'new day key starts fresh');
  assert.equal(kv.map.get(`stat:req:${yesterday}`), '7', 'yesterday retained');
  assert.equal(kv.map.get('stat:req:total'), '101');
  assert.ok(!kv.map.has(`stat:req:${ancient}`), 'ancient key lazily deleted');
  // memory path rollover
  resetMem();
  const recM = createStatsRecorder({ ctx: makeCtx(), env: {} });
  recM.record({ bytes: 1, isLanding: false });
  recM.record({ bytes: 1, isLanding: false });
  assert.equal(memoryStore.get(`stat:req:${today}`), 2);
});

await check('4: peak only grows; peak_date set; month peak tracked', async () => {
  resetMem();
  const kv = mockKv();
  const E = { RATE_LIMIT_KV: kv.binding };
  let ctx = makeCtx();
  await handleRequest(req('/gh/u/r/releases/download/v1/big.zip'), E, ctx);
  await drain(ctx);
  const peak1 = JSON.parse(kv.map.get('stat:peak'));
  assert.equal(peak1.value, FAKE_CL_BODY.length);
  assert.equal(peak1.date, new Date().toISOString().slice(0, 10));
  const month = new Date().toISOString().slice(0, 7);
  assert.equal(kv.map.get(`stat:peak:${month}`), String(FAKE_CL_BODY.length));
  // smaller second response must NOT overwrite
  ctx = makeCtx();
  await handleRequest(req('/gh/u/r/releases/download/v1/nolen.zip'), E, ctx);
  await drain(ctx);
  const peak2 = JSON.parse(kv.map.get('stat:peak'));
  assert.deepEqual(peak2, peak1, 'peak must be monotonic');
  assert.equal(kv.map.get(`stat:peak:${month}`), String(FAKE_CL_BODY.length));
  // /stats exposes peak + peak_date + peak.month_bytes
  const body = await getStats(kv.binding);
  assert.equal(body.bandwidth.peak_bytes, FAKE_CL_BODY.length);
  assert.equal(body.bandwidth.peak_date, peak1.date);
  assert.equal(body.peak.month_bytes, FAKE_CL_BODY.length);
});

await check('5: avg = today_bytes / today; 0 requests → null', async () => {
  resetMem();
  const kv = mockKv();
  const day = new Date().toISOString().slice(0, 10);
  kv.map.set(`stat:req:${day}`, '4');
  kv.map.set(`stat:bw:${day}`, '400');
  kv.map.set('stat:req:total', '4');
  const body = await getStats(kv.binding);
  assert.equal(body.bandwidth.avg_today_bytes, 100);
  const kv2 = mockKv();
  kv2.map.set(`stat:bw:${day}`, '500'); // bytes but requests key missing → no avg
  const body2 = await getStats(kv2.binding);
  assert.equal(body2.bandwidth.avg_today_bytes, null);
  resetMem();
  const body3 = await getStats(undefined);
  assert.equal(body3.persistent, false);
  assert.equal(body3.store, 'memory');
  assert.equal(body3.bandwidth.avg_today_bytes, null);
});

await check('6: /stats itself not counted, no KV writes; landing page counted (bytes ignored)', async () => {
  resetMem();
  const kv = mockKv();
  const E = { RATE_LIMIT_KV: kv.binding };
  const ctx = makeCtx();
  const res = await handleRequest(req('/stats'), E, ctx);
  assert.equal(res.status, 200);
  await drain(ctx);
  assert.equal(kv.calls.put, 0, '/stats must not trigger any KV write');
  assert.equal(kv.map.size, 0, '/stats must not create any stat keys');
  // landing page counted as request, bytes ignored
  const ctx2 = makeCtx();
  const lp = await handleRequest(req('/'), E, ctx2);
  assert.equal(lp.status, 200);
  const html = await lp.text();
  assert.ok(html.includes('Requests today'), 'landing page has today overview section');
  await drain(ctx2);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(kv.map.get(`stat:req:${today}`), '1');
  assert.equal(kv.map.get('stat:bw:total'), '0', 'landing page adds no bytes');
  const overview = await readTodayOverview({ RATE_LIMIT_KV: kv.binding });
  assert.deepEqual(overview, { requests: 1, bytes: 0 });
});

await check('7: proxy writes go through waitUntil; /stats read budget', async () => {
  resetMem();
  const kv = mockKv();
  const E = { RATE_LIMIT_KV: kv.binding };
  const ctx = makeCtx();
  const res = await handleRequest(req('/gh/u/r/releases/download/v1/big.zip'), E, ctx);
  assert.equal(res.status, 200);
  assert.ok(ctx.waits.length > 0, 'stats writes are scheduled via ctx.waitUntil');
  const statPutsBefore = Object.keys(kv.calls.putsByKey).filter(k => k.startsWith('stat:')).length;
  assert.equal(statPutsBefore, 0, 'no stat: KV put settled before background tasks drained (waitUntil)');
  await drain(ctx);
  const totalWrites = kv.calls.put - (kv.calls.putsByKey['rl:1.2.3.4:0'] ? 1 : 0); // exclude rate-limit key
  assert.ok(totalWrites >= 6 && totalWrites <= 9, `writes per request = ${totalWrites} (6 windows + up to 2 peak + up to 1 lazily deleted stale day key on first write)`);
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(kv.calls.putsByKey[`stat:req:${day}`], 1, 'day key written once per request');
  assert.equal(kv.calls.putsByKey['stat:req:total'], 1);
  // /stats read path budget: 8 gets for full snapshot (4 core + month-peak keys), no writes
  kv.calls.get = 0;
  await getStats(kv.binding);
  assert.ok(kv.calls.get <= 8, `/stats get count = ${kv.calls.get} should be ≤ 8`);
  assert.equal(kv.calls.put - (kv.calls.putsByKey['rl:1.2.3.4:0'] ? 1 : 0), totalWrites, '/stats must not write');
});

await check('8: no KV binding → persistent=false, store=memory, values usable', async () => {
  resetMem();
  const ctx = makeCtx();
  const rec = createStatsRecorder({ ctx, env: {} });
  assert.equal(rec.persistent, false);
  assert.equal(rec.store, 'memory');
  rec.record({ bytes: 123, isLanding: false });
  rec.record({ bytes: null, isLanding: true }); // landing: request only
  await drain(ctx);
  const body = await getStats(undefined);
  assert.equal(body.persistent, false);
  assert.equal(body.store, 'memory');
  assert.equal(body.requests.total, 2);
  assert.equal(body.bandwidth.total_bytes, 123);
  assert.equal(body.bandwidth.peak_bytes, 123);
  assert.ok(typeof body.requests.today === 'number');
  // handleRequest end-to-end in memory mode too
  resetMem();
  const res = await handleRequest(req('/gh/u/r/releases/download/v1/big.zip'), {}, makeCtx());
  assert.equal(res.status, 200);
  await res.text();
  const body2 = await getStats(undefined);
  assert.equal(body2.requests.total, 1);
  assert.equal(body2.bandwidth.total_bytes, FAKE_CL_BODY.length);
});

globalThis.fetch = realFetch;
console.log(results.join('\n'));
console.log(`\n${passed}/8 checks passed`);
process.exit(passed === 8 ? 0 : 1);
