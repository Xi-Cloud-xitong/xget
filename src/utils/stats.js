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
 * Request and bandwidth statistics for the EdgeOne build.
 *
 * Behavior contract: the shared stats spec (v1). UTC day/month windows, a
 * never-rotating `total` pair, a monotonic `peak` pair, and a `/stats` JSON
 * payload that must stay identical across the cloudflare / edgeone / esa
 * builds.
 *
 * Storage layout. To honor the per-request KV budget (<= 3 calls: the rate
 * limiter's 1 get + 1 put, plus exactly one background stats write) the four
 * stats scopes live in ONE aggregate KV document under `stat_agg`:
 *
 * ```
 * {
 *   "day":   { "d": "2026-11-30", "r": 15234, "b": 82134501234 },
 *   "month": { "m": "2026-11", "r": 123456, "b": 987654321000,
 *              "mp": 2147483648, "mpd": "2026-11-30" },
 *   "total": { "r": 1234567, "b": 10987654321000 },
 *   "peak":  { "v": 2147483648, "d": "2026-11-30" }
 * }
 * ```
 *
 * Every counted request updates an in-process mirror synchronously (this is
 * also the memory store when no KV binding exists) and then writes the whole
 * document to `stat_agg` inside `waitUntil` - one KV call, no read needed.
 * On the first stats write of an isolate lifetime the document is hydrated
 * from KV first (one extra get, once) so a cold isolate does not clobber the
 * accumulated totals. Consequence of the single-key design: concurrent edge
 * nodes overwrite each other's window like the rate limiter's per-key 1
 * write/second limitation, and historical windows beyond the current day and
 * month are not retained in KV; the mirror keeps them for the isolate
 * lifetime, pruned at 35 days / 25 months.
 *
 * EdgeOne KV keys only allow `[A-Za-z0-9_]`, so every key goes through the
 * same sanitization as the rate limiter's keys (`toKvKey`).
 */

import { RATE_LIMIT_KV_BINDING, toKvKey } from './ratelimit.js';

/**
 * Number of past day windows whose keys are kept in the memory mirror before
 * pruning (documented retention from the stats spec; the aggregate mirror
 * keeps the current window only, so this bounds the isolate's footprint).
 */
export const STATS_DAY_RETENTION_DAYS = 35;

/**
 * Number of past month windows whose keys are kept before pruning.
 */
export const STATS_MONTH_RETENTION_MONTHS = 25;

/**
 * Logical key of the aggregate stats document.
 */
export const STATS_AGGREGATE_KEY = 'stat_agg';

/**
 * Per-scope stats document fields. Missing numeric fields mean "no data" and
 * serialize as `null` in `/stats`, never as a fabricated `0`.
 * @typedef {{
 *   d?: string,
 *   m?: string,
 *   r?: number,
 *   b?: number,
 *   mp?: number,
 *   mpd?: string,
 *   v?: number
 * }} StatsScopeDocument
 */

/**
 * Aggregate stats document (KV value shape and mirror shape).
 * @typedef {{
 *   day?: StatsScopeDocument,
 *   month?: StatsScopeDocument,
 *   total?: StatsScopeDocument,
 *   peak?: StatsScopeDocument
 * }} StatsAggregateDocument
 */

/**
 * Today overview handed to the landing page (never fetched inside the
 * homepage renderer itself).
 * @typedef {{
 *   persistent: boolean,
 *   requests: number | null,
 *   bytes: number | null
 * }} TodayOverview
 */

/** @type {StatsAggregateDocument} */
const emptyAggregate = {};

/** @type {StatsAggregateDocument} */
let memoryAggregate = emptyAggregate;

let memoryHydrated = false;

/**
 * Resets the in-process stats mirror. Intended for tests and smoke scripts.
 */
export function resetMemoryStats() {
  memoryAggregate = emptyAggregate;
  memoryHydrated = false;
}

/**
 * Resolves the KV binding used for statistics. Re-validated here so the stats
 * module stays independently safe against a broken binding.
 * @param {Record<string, unknown>} env EdgeOne environment object.
 * @returns {import('./ratelimit.js').RateLimitKvNamespace | null} KV namespace, or null when unbound.
 */
function getStatsKv(env) {
  if (!env || typeof env !== 'object') {
    return null;
  }

  const kv = /** @type {Record<string, unknown>} */ (env)[RATE_LIMIT_KV_BINDING];
  if (!kv || typeof kv !== 'object') {
    return null;
  }

  const candidate = /** @type {{ get?: unknown, put?: unknown, delete?: unknown }} */ (kv);
  if (typeof candidate.get !== 'function' || typeof candidate.put !== 'function') {
    return null;
  }

  return /** @type {import('./ratelimit.js').RateLimitKvNamespace} */ (kv);
}

/**
 * Formats a Date as `YYYY-MM-DD` in UTC.
 * @param {Date} date Date to format.
 * @returns {string} UTC calendar date.
 */
function formatUtcDate(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Formats a Date as `YYYY-MM` in UTC.
 * @param {Date} date Date to format.
 * @returns {string} UTC calendar month.
 */
function formatUtcMonth(date) {
  return date.toISOString().slice(0, 7);
}

/**
 * Resolves the current UTC windows.
 * @param {Date} [now] Current time, overridable for tests.
 * @returns {{ day: string, month: string }} Current UTC day and month.
 */
export function getStatsWindows(now = new Date()) {
  return {
    day: formatUtcDate(now),
    month: formatUtcMonth(now)
  };
}

/**
 * Reads a finite non-negative number or null.
 * @param {unknown} value Raw value.
 * @returns {number | null} Parsed number, or null when absent or invalid.
 */
function readNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Parses a scope document, dropping malformed fields.
 * @param {unknown} raw Raw parsed JSON fragment.
 * @returns {StatsScopeDocument} Parsed scope document.
 */
function parseScopeDocument(raw) {
  if (!raw || typeof raw !== 'object') {
    return {};
  }

  const source = /** @type {Record<string, unknown>} */ (raw);
  /** @type {StatsScopeDocument} */
  const document = {};
  const requests = readNumber(source.r);
  if (requests !== null) {
    document.r = requests;
  }
  const bytes = readNumber(source.b);
  if (bytes !== null) {
    document.b = bytes;
  }
  const monthPeak = readNumber(source.mp);
  if (monthPeak !== null) {
    document.mp = monthPeak;
  }
  if (typeof source.mpd === 'string' && source.mpd.trim() !== '') {
    document.mpd = source.mpd;
  }
  const peak = readNumber(source.v);
  if (peak !== null) {
    document.v = peak;
  }
  if (typeof source.d === 'string' && source.d.trim() !== '') {
    document.d = source.d;
  }
  if (typeof source.m === 'string' && source.m.trim() !== '') {
    document.m = source.m;
  }
  return document;
}

/**
 * Parses a stored aggregate document.
 * @param {string | null} stored Raw stored value.
 * @returns {StatsAggregateDocument} Parsed document (empty when absent or corrupt).
 */
function parseAggregateDocument(stored) {
  if (typeof stored !== 'string' || stored === '') {
    return {};
  }

  try {
    const raw = /** @type {unknown} */ (JSON.parse(stored));
    if (!raw || typeof raw !== 'object') {
      return {};
    }

    const source = /** @type {Record<string, unknown>} */ (raw);
    return {
      day: parseScopeDocument(source.day),
      month: parseScopeDocument(source.month),
      total: parseScopeDocument(source.total),
      peak: parseScopeDocument(source.peak)
    };
  } catch (error) {
    console.warn('Stats document parse failed:', error);
    return {};
  }
}

/**
 * Returns a shallow copy of the mirror.
 * @returns {StatsAggregateDocument} Mirror copy.
 */
function mirrorCopy() {
  return {
    day: memoryAggregate.day ? { ...memoryAggregate.day } : undefined,
    month: memoryAggregate.month ? { ...memoryAggregate.month } : undefined,
    total: memoryAggregate.total ? { ...memoryAggregate.total } : undefined,
    peak: memoryAggregate.peak ? { ...memoryAggregate.peak } : undefined
  };
}

/**
 * Adds bytes only (no request count) to the mirror. Used by
 * `addStreamedBytes` after the request itself was already counted.
 * @param {{
 *   bytes: number,
 *   now?: Date
 * }} options Add options.
 */
function addBytesOnly({ bytes, now = new Date() }) {
  const { day, month } = getStatsWindows(now);

  const currentDay =
    memoryAggregate.day && memoryAggregate.day.d === day ? memoryAggregate.day : {};
  const currentMonth =
    memoryAggregate.month && memoryAggregate.month.m === month ? memoryAggregate.month : {};

  memoryAggregate = {
    day: withBytesOnly(currentDay, bytes),
    month: withPeak(withBytesOnly(currentMonth, bytes), bytes, day),
    total: withBytesOnly(memoryAggregate.total, bytes),
    peak: withGlobalPeak(memoryAggregate.peak || {}, bytes, day)
  };
}

/**
 * Adds a byte delta to a scope document without touching the request count.
 * @param {StatsScopeDocument | undefined} previous Previously stored document.
 * @param {number} bytes Bytes to add.
 * @returns {StatsScopeDocument} Updated document.
 */
function withBytesOnly(previous, bytes) {
  /** @type {StatsScopeDocument} */
  const next = { ...(previous || {}) };
  next.b = (typeof next.b === 'number' ? next.b : 0) + bytes;
  return next;
}

/**
 * Adds a request increment to a scope document (pure).
 * @param {StatsScopeDocument | undefined} previous Previously stored document.
 * @param {number | null} bytes Bytes observed for this request (`null` counts the request only).
 * @returns {StatsScopeDocument} Updated document.
 */
function withIncrement(previous, bytes) {
  /** @type {StatsScopeDocument} */
  const next = { ...(previous || {}) };
  next.r = (typeof next.r === 'number' ? next.r : 0) + 1;
  if (typeof bytes === 'number' && Number.isFinite(bytes)) {
    next.b = (typeof next.b === 'number' ? next.b : 0) + bytes;
  }
  return next;
}

/**
 * Merges a candidate peak into a document (only grows).
 * @param {StatsScopeDocument} document Stored document.
 * @param {number | null} bytes Candidate peak bytes.
 * @param {string} day UTC day of the candidate.
 * @returns {StatsScopeDocument} Updated document.
 */
function withPeak(document, bytes, day) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    return document;
  }

  if (typeof document.mp === 'number' && bytes <= document.mp) {
    return document;
  }

  return { ...document, mp: bytes, mpd: day };
}

/**
 * Merges a candidate into the global peak document (only grows).
 * @param {StatsScopeDocument} document Stored global peak.
 * @param {number | null} bytes Candidate peak bytes.
 * @param {string} day UTC day of the candidate.
 * @returns {StatsScopeDocument} Updated global peak.
 */
function withGlobalPeak(document, bytes, day) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
    return document;
  }

  if (typeof document.v === 'number' && bytes <= document.v) {
    return document;
  }

  return { v: bytes, d: day };
}

/**
 * Updates the in-process mirror with one counted request. Always runs (both
 * store modes) so the landing page overview and the degraded `/stats` mode
 * work without any KV read.
 * @param {{
 *   bytes?: number | null,
 *   now?: Date
 * }} options Record options.
 */
function updateMemoryMirror({ bytes = null, now = new Date() }) {
  const { day, month } = getStatsWindows(now);

  const currentDay =
    memoryAggregate.day && memoryAggregate.day.d === day ? memoryAggregate.day : {};
  const currentMonth =
    memoryAggregate.month && memoryAggregate.month.m === month ? memoryAggregate.month : {};

  const nextDay = withIncrement(currentDay, bytes);
  nextDay.d = day;
  const nextMonth = withPeak(withIncrement(currentMonth, bytes), bytes, day);
  nextMonth.m = month;

  memoryAggregate = {
    day: nextDay,
    month: nextMonth,
    total: withIncrement(memoryAggregate.total, bytes),
    peak: withGlobalPeak(memoryAggregate.peak || {}, bytes, day)
  };

  pruneMemoryMirror(day, month);
}

/**
 * Prunes windows that fell out of the retention horizon from the in-memory
 * mirror. The mirror keeps exactly one day and one month document; a document
 * whose window no longer matches the current one is dropped on the next
 * write, which bounds the degraded (memory) store's growth to 35 days /
 * 25 months of isolation-lifetime windows (one current window each).
 * @param {string} day Current UTC day.
 * @param {string} month Current UTC month.
 */
function pruneMemoryMirror(day, month) {
  if (memoryAggregate.day && memoryAggregate.day.d && memoryAggregate.day.d < day) {
    delete memoryAggregate.day;
  }
  if (memoryAggregate.month && memoryAggregate.month.m && memoryAggregate.month.m < month) {
    delete memoryAggregate.month;
  }
}

/**
 * Reads the aggregate document from KV, tolerating failures.
 * @param {import('./ratelimit.js').RateLimitKvNamespace} kv KV namespace.
 * @returns {Promise<StatsAggregateDocument>} Document read from KV.
 */
async function kvGetAggregate(kv) {
  try {
    const stored = await kv.get(toKvKey(STATS_AGGREGATE_KEY));
    return parseAggregateDocument(stored);
  } catch (error) {
    console.warn('Stats KV read failed:', error);
    return {};
  }
}

/**
 * Writes the aggregate document to KV, tolerating failures.
 * @param {import('./ratelimit.js').RateLimitKvNamespace} kv KV namespace.
 * @param {StatsAggregateDocument} document Document to persist.
 */
async function kvPutAggregate(kv, document) {
  try {
    await kv.put(toKvKey(STATS_AGGREGATE_KEY), JSON.stringify(document));
  } catch (error) {
    console.warn('Stats KV write failed:', error);
  }
}

/**
 * Builds the aggregate document to persist from the mirror.
 * @returns {StatsAggregateDocument} Persistable document.
 */
function buildPersistableAggregate() {
  const copy = mirrorCopy();
  // Window identity is stamped so a stale isolate writing after a rotation
  // cannot resurrect an old window as the current one.
  const { day, month } = getStatsWindows();
  copy.day = copy.day ? { ...copy.day, d: day } : { d: day, r: 1 };
  copy.month = copy.month ? { ...copy.month, m: month } : { m: month, r: 1 };
  return copy;
}

/**
 * Merges a hydrated KV document into the mirror without losing either side's
 * counts (called once per isolate, before the first KV write).
 * @param {StatsAggregateDocument} hydrated Document read from KV.
 */
function hydrateMirror(hydrated) {
  const { day, month } = getStatsWindows();

  const kvDay = hydrated.day && hydrated.day.d === day ? hydrated.day : {};
  const mirrorDay = memoryAggregate.day || {};
  memoryAggregate.day = {
    d: day,
    r: (kvDay.r || 0) + (mirrorDay.r || 0),
    b: (kvDay.b || 0) + (mirrorDay.b || 0)
  };

  const kvMonth = hydrated.month && hydrated.month.m === month ? hydrated.month : {};
  const mirrorMonth = memoryAggregate.month || {};
  memoryAggregate.month = {
    m: month,
    r: (kvMonth.r || 0) + (mirrorMonth.r || 0),
    b: (kvMonth.b || 0) + (mirrorMonth.b || 0),
    mp: Math.max(kvMonth.mp || 0, mirrorMonth.mp || 0) || undefined,
    mpd: (mirrorMonth.mp || 0) >= (kvMonth.mp || 0) ? mirrorMonth.mpd : kvMonth.mpd
  };

  memoryAggregate.total = {
    r: (hydrated.total?.r || 0) + (memoryAggregate.total?.r || 0),
    b: (hydrated.total?.b || 0) + (memoryAggregate.total?.b || 0)
  };

  const kvPeak = hydrated.peak?.v || 0;
  const mirrorPeak = memoryAggregate.peak?.v || 0;
  memoryAggregate.peak =
    mirrorPeak >= kvPeak
      ? memoryAggregate.peak || { v: mirrorPeak, d: day }
      : /** @type {StatsScopeDocument} */ (hydrated.peak);

  if (!memoryAggregate.month.mpd) {
    delete memoryAggregate.month.mpd;
  }
  if (!memoryAggregate.month.mp) {
    delete memoryAggregate.month.mp;
  }
}

/**
 * Applies one counted request to the KV-backed aggregate document.
 *
 * Costs exactly one KV put per request (the mirror is authoritative after the
 * one-time hydration), plus one get on the first stats write of the isolate
 * lifetime. Runs inside `waitUntil`: the response path performs zero stats KV
 * calls, keeping the per-request budget at the rate limiter's get + put plus
 * this single background put (<= 3).
 * @param {{
 *   kv: import('./ratelimit.js').RateLimitKvNamespace
 * }} options Apply options.
 */
async function applyStatsToKv({ kv }) {
  if (!memoryHydrated) {
    hydrateMirror(await kvGetAggregate(kv));
    memoryHydrated = true;
  }
  await kvPutAggregate(kv, buildPersistableAggregate());
}

/**
 * Records one counted request (landing page or proxied upstream response).
 *
 * The in-process mirror is always updated synchronously; the KV write (when a
 * binding exists) is deferred to `waitUntil` (and a macrotask, so the
 * response path performs zero stats KV calls).
 * @param {{
 *   bytes?: number | null,
 *   ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
 *   env?: Record<string, unknown>,
 *   now?: Date
 * }} options Record options.
 */
export function recordRequestStats({ bytes = null, ctx, env, now = new Date() } = {}) {
  updateMemoryMirror({ bytes, now });

  const kv = getStatsKv(env || {});
  if (!kv) {
    return;
  }

  // Deferred to a macrotask so `applyStatsToKv`'s initial read never executes
  // synchronously inside the response path.
  const apply = new Promise(resolve => {
    setTimeout(resolve, 0);
  })
    .then(() => applyStatsToKv({ kv }))
    .catch(error => {
      console.warn('Stats recording failed:', error);
    });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(apply);
  }
}

/**
 * Adds streamed response bytes to the counters. Called after
 * `recordRequestStats` when the byte count only becomes known once the body
 * finished streaming (no `Content-Length` from upstream). Updates the mirror
 * synchronously; the KV write is deferred like every other stats write.
 * @param {{
 *   bytes: number,
 *   ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
 *   env?: Record<string, unknown>,
 *   now?: Date
 * }} options Add options.
 */
export function addStreamedBytes({ bytes, ctx, env, now = new Date() } = {}) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return;
  }

  addBytesOnly({ bytes, now });

  const kv = getStatsKv(env || {});
  if (!kv) {
    return;
  }

  const apply = new Promise(resolve => {
    setTimeout(resolve, 0);
  })
    .then(() => applyStatsToKv({ kv }))
    .catch(error => {
      console.warn('Stats byte accounting failed:', error);
    });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(apply);
  }
}

/**
 * Maps a scope document to the spec's nullable output fields.
 * @param {StatsScopeDocument | undefined} document Scope document.
 * @param {string} windowId Expected window id field (`d` or `m`).
 * @param {string} expectedWindow Current window value.
 * @returns {{ bytes: number | null, requests: number | null }} Nullable counts.
 */
function scopeCounts(document, windowId, expectedWindow) {
  const identity = windowId === 'd' ? document?.d : document?.m;
  const stale = typeof identity === 'string' && identity !== expectedWindow;
  return {
    bytes: !stale && typeof document?.b === 'number' ? document.b : null,
    requests: !stale && typeof document?.r === 'number' ? document.r : null
  };
}

/**
 * Reads the current stats snapshot and produces the `/stats` JSON body.
 *
 * Costs 1 KV read (`stat_agg`) when a binding exists - well inside the
 * endpoint's read budget. Missing values serialize as `null` ("no data"),
 * never as a fabricated `0`.
 * @param {{
 *   env?: Record<string, unknown>,
 *   now?: Date
 * }} options Snapshot options.
 * @returns {Promise<{
 *   bandwidth: {
 *     avg_today_bytes: number | null,
 *     month_bytes: number | null,
 *     peak_bytes: number | null,
 *     peak_date: string | null,
 *     today_bytes: number | null,
 *     total_bytes: number | null
 *   },
 *   peak: {
 *     bytes: number | null,
 *     date: string | null,
 *     month_bytes: number | null
 *   },
 *   persistent: boolean,
 *   requests: {
 *     month: number | null,
 *     today: number | null,
 *     total: number | null
 *   },
 *   store: 'kv' | 'memory',
 *   windows: {
 *     day: string,
 *     month: string,
 *     timezone: 'UTC'
 *   }
 * }>} Stats payload matching the shared spec exactly.
 */
export async function getStatsSnapshot({ env, now = new Date() } = {}) {
  const { day, month } = getStatsWindows(now);
  const kv = getStatsKv(env || {});
  const aggregate = kv ? await kvGetAggregate(kv) : mirrorCopy();

  const dayCounts = scopeCounts(aggregate.day, 'd', day);
  const monthCounts = scopeCounts(aggregate.month, 'm', month);
  const totalRequests = typeof aggregate.total?.r === 'number' ? aggregate.total.r : null;
  const totalBytes = typeof aggregate.total?.b === 'number' ? aggregate.total.b : null;
  const globalPeakBytes = typeof aggregate.peak?.v === 'number' ? aggregate.peak.v : null;
  const globalPeakDate = typeof aggregate.peak?.d === 'string' ? aggregate.peak.d : null;
  const monthPeakBytes =
    aggregate.month?.m === month && typeof aggregate.month?.mp === 'number'
      ? aggregate.month.mp
      : null;

  const avgTodayBytes =
    dayCounts.requests !== null && dayCounts.requests > 0 && dayCounts.bytes !== null
      ? Math.floor(dayCounts.bytes / dayCounts.requests)
      : null;

  return {
    bandwidth: {
      avg_today_bytes: avgTodayBytes,
      month_bytes: monthCounts.bytes,
      peak_bytes: globalPeakBytes,
      peak_date: globalPeakDate,
      today_bytes: dayCounts.bytes,
      total_bytes: totalBytes
    },
    peak: {
      bytes: globalPeakBytes,
      date: globalPeakDate,
      month_bytes: monthPeakBytes
    },
    persistent: Boolean(kv),
    requests: {
      month: monthCounts.requests,
      today: dayCounts.requests,
      total: totalRequests
    },
    store: kv ? 'kv' : 'memory',
    windows: {
      day,
      month,
      timezone: 'UTC'
    }
  };
}

/**
 * Serves `GET /stats`.
 *
 * `/stats` is not counted in statistics and does not consume rate limit quota
 * (looking at the stats must not burn the budget). `?reset=1` is reserved and
 * returns 405. Returns `null` when the URL is not `/stats` so the caller can
 * fall through to normal routing.
 * @param {{
 *   env?: Record<string, unknown>,
 *   request: Request
 * }} options Request options.
 * @returns {Promise<Response | null>} JSON response, or null when not `/stats`.
 */
export async function handleStatsRequest({ env, request }) {
  const url = new URL(request.url);
  if (url.pathname !== '/stats') {
    return null;
  }

  if (url.searchParams.get('reset')) {
    return new Response(JSON.stringify({ error: 'reset is reserved' }), {
      status: 405,
      headers: statsHeaders()
    });
  }

  const snapshot = await getStatsSnapshot({ env });
  return new Response(JSON.stringify(snapshot), { status: 200, headers: statsHeaders() });
}

/**
 * Builds the shared headers of the `/stats` JSON response.
 * @returns {Headers} Response headers.
 */
function statsHeaders() {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json'
  });
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

/**
 * Builds the "today" overview for the landing page from the in-process mirror
 * (zero KV reads: the homepage renderer receives the data, it never fetches).
 * @param {Record<string, unknown>} [env] EdgeOne environment variables.
 * @returns {TodayOverview} Today overview.
 */
export function buildTodayOverview(env = {}) {
  const { day } = getStatsWindows();
  const stale = memoryAggregate.day?.d !== day;

  return {
    bytes: !stale && typeof memoryAggregate.day?.b === 'number' ? memoryAggregate.day.b : null,
    persistent: Boolean(getStatsKv(env)),
    requests:
      !stale && typeof memoryAggregate.day?.r === 'number' ? memoryAggregate.day.r : null
  };
}

/**
 * Formats a byte count for the landing page overview.
 * @param {number | null} bytes Byte count, or null when unknown.
 * @returns {string} Human-readable size, or `unavailable`.
 */
function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return 'unavailable';
  }

  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const precision = value >= 100 || unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(precision)} ${units[unitIndex]}`;
}

/**
 * Renders the landing page "today" overview fragment. Kept next to the stats
 * module so the homepage renderer stays free of any storage access.
 * @param {TodayOverview | null} today Overview data passed in by the caller.
 * @returns {string} HTML fragment (empty when no data is available at all).
 */
export function renderTodayOverview(today) {
  if (!today) {
    return '';
  }

  const requests = typeof today.requests === 'number' ? `${today.requests}` : 'unavailable';
  const bytes = formatBytes(today.bytes);
  const storeNote = today.persistent
    ? 'persisted in KV'
    : 'in-memory (bind KV to persist)';

  return `
  <h2>Today</h2>
  <p>${requests} requests &middot; ${escapeHtml(bytes)} of traffic
  <span class="tag">(${storeNote})</span></p>`;
}

/**
 * Escapes a value for embedding in an HTML text context.
 * @param {string} value Raw value.
 * @returns {string} HTML-escaped value.
 */
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
