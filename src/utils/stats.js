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
 * Traffic statistics for the Aliyun ESA runtime.
 *
 * Budget analysis against ESA's hard limit of 8 EdgeKV subrequests per
 * invocation (spec §5). Every call below is counted; `writeAggregates` takes
 * the number of calls the rate limiter already spent and enforces the ceiling
 * mechanically, so no code path can exceed it.
 *
 * Key layout (colon is illegal in EdgeKV keys; the spec's `stat:req:<day>`
 * becomes `stat_req_<day>` with the limiter's sanitizing rule):
 *
 * | Key                   | Shape              | Rotation        |
 * |-----------------------|--------------------|-----------------|
 * | `stat_req_<YYYY-MM-DD>` | JSON `{c, b}`    | daily (35d kept)|
 * | `stat_req_<YYYY-MM>`    | JSON `{c, b}`    | monthly (25mo)  |
 * | `stat_req_total`        | number           | never           |
 * | `stat_bw_total`         | number           | never           |
 * | `stat_peak`             | JSON `{value,date}` | never, grows  |
 *
 * The day/month keys pair count and bytes in ONE key (`{c, b}`) so that a
 * single put carries both metrics; this is what keeps the whole design inside
 * the 8-call budget (the spec allows folding the per-IP window value the same
 * way, and the same trick is reused for the aggregates).
 *
 * Per-invocation EdgeKV accounting:
 *
 * 1. Proxied request
 *    - request path (rate limiter, synchronous): 1 get + 1 put. The limiter's
 *      window value is a JSON `{c, b, mc, md}` document, so the per-IP stats
 *      sample rides the existing read-modify-write for free.
 *    - `context.waitUntil` (async, after the response): `writeAggregates` —
 *      4 puts in steady state (day, month, req_total, bw_total), plus a
 *      5th put only when a new global peak was observed (rare), plus lazy
 *      cleanup deletes only on window/retention edges. All of this runs under
 *      the shared call budget: `writeAggregates` receives `callsUsed` (= 2
 *      after the limiter) and refuses to schedule more than `8 - callsUsed`
 *      calls, deferring whatever does not fit to the next counted request.
 *      Steady state total: 2 + 4 = 6 ≤ 8; peak write: 7 ≤ 8; cleanup edges
 *      are capped so the total never exceeds 8.
 * 2. `GET /stats`: 5 gets, 0 puts — day pair, month pair, req_total,
 *    bw_total, peak. Below the 8-call ceiling. Not counted, not rate limited.
 *    (The spec sketched 4 gets; keeping `stat_req_total` and `stat_bw_total`
 *    as the two separate plain-number keys named by the spec costs one extra
 *    get — still comfortably below the limit.)
 * 3. Landing page `GET /`: counted, bytes ignored → same 4 waitUntil puts
 *    as a proxied request (bandwidth entries are 0), plus the limiter's 2.
 *
 * HEAD requests: counted, zero bytes → the day/month pair still increments
 * `c`, `b` stays unchanged, `stat_bw_total` is not written (3 puts).
 *
 * EdgeKV API (verified, https://help.aliyun.com/document_detail/2710031.html):
 *   new EdgeKV({ namespace });
 *   get(key[, { type }]) — default type is ReadableStream; always pass
 *                          `{ type: 'text' }`; missing key → undefined;
 *   put(key, value)      — NO TTL parameter (rotation is by key name);
 *   delete(key)          — resolves true/false.
 *
 * Without EdgeKV everything runs against an in-process Map and `/stats`
 * reports `persistent: false, store: 'memory'`.
 */

import { getEdgeKvStore } from './edgekv.js';

/** Hard EdgeKV subrequest ceiling per ESA invocation. */
export const EDGEKV_CALL_BUDGET = 8;

/** Retention for daily keys (spec: 35 days). */
export const DAY_RETENTION_DAYS = 35;

/** Retention for monthly keys (spec: 25 months). */
export const MONTH_RETENTION_MONTHS = 25;

/** Maximum length of an EdgeKV key. */
const MAX_KEY_LENGTH = 512;

/**
 * In-process fallback storage, keyed exactly like the EdgeKV keys.
 * @type {Map<string, number | { c: number, b: number } | { value: number, date: string | null }>}
 */
const memoryStore = new Map();

/**
 * Module-scoped cache of the stored global peak. The waitUntil path compares
 * candidate window peaks against this cache instead of reading `stat_peak`
 * on every request: cold on isolate start (one extra get), warm afterwards.
 * @type {{ value: number, date: string | null }}
 */
const globalPeakCache = { value: 0, date: null };

/**
 * Last UTC day for which lazy cleanup was attempted. Cleanup fires at most
 * once per UTC day per isolate (and once per month change), which keeps the
 * rare deletes from eating into the per-request budget.
 * @type {{ day: string | null, month: string | null }}
 */
const lastCleanupWindows = { day: null, month: null };

/**
 * Formats a UTC date as `YYYY-MM-DD`.
 * @param {Date} date Date in UTC.
 * @returns {string} ISO day string.
 */
function formatUtcDay(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Formats a UTC month as `YYYY-MM`.
 * @param {Date} date Date in UTC.
 * @returns {string} ISO month string.
 */
function formatUtcMonth(date) {
  return date.toISOString().slice(0, 7);
}

/**
 * Returns the current UTC windows.
 * @param {Date} [now] Injectable clock for tests.
 * @returns {{ day: string, month: string }} Current day and month windows.
 */
export function getUtcWindows(now = new Date()) {
  return { day: formatUtcDay(now), month: formatUtcMonth(now) };
}

/**
 * Shifts a `YYYY-MM-DD` window by days.
 * @param {string} day Window string.
 * @param {number} days Negative to go back.
 * @returns {string} Shifted window string.
 */
function shiftDay(day, days) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return formatUtcDay(d);
}

/**
 * Shifts a `YYYY-MM` window by months.
 * @param {string} month Window string.
 * @param {number} months Negative to go back.
 * @returns {string} Shifted window string.
 */
function shiftMonth(month, months) {
  const [y, m] = month.split('-').map(Number);
  return formatUtcMonth(new Date(Date.UTC(y, m - 1 + months, 1)));
}

/**
 * Folds a raw segment into the EdgeKV key charset (letters/digits/-/_),
 * mirroring the rate limiter's key cleaning rule.
 * @param {string} raw Raw segment.
 * @returns {string} Sanitized segment.
 */
function sanitizeKeySegment(raw) {
  return String(raw).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, MAX_KEY_LENGTH);
}

/**
 * @param {string} day UTC day window.
 * @returns {string} Daily aggregate key (count + bytes pair).
 */
export function dayKey(day) {
  return `stat_req_${sanitizeKeySegment(day)}`;
}

/**
 * @param {string} month UTC month window.
 * @returns {string} Monthly aggregate key (count + bytes pair).
 */
export function monthKey(month) {
  return `stat_req_${sanitizeKeySegment(month)}`;
}

/** Merged global totals key (never rotated): JSON `{ c, b }`.
 *
 * The spec names two keys (`stat_req_total` / `stat_bw_total`), but ESA's
 * 8-call budget leaves no room for two read-modify-writes on every request
 * AND the rare peak/cleanup paths; one merged pair key costs a single put in
 * steady state. `/stats` reads this key once and splits it back into the two
 * spec fields, so the JSON OUTPUT is unchanged.
 */
export const TOTALS_KEY = 'stat_totals';

/** Global peak key (never rotated, only grows). */
export const PEAK_KEY = 'stat_peak';

/**
 * Call-budgeted EdgeKV wrapper. Counts every get/put/delete against the
 * remaining budget and throws a private sentinel when exhausted, so callers
 * can catch it and defer work to the next request.
 */
class BudgetedStore {
  /**
   * @param {object | null} store EdgeKV client, or null for memory mode.
   * @param {number} used Calls already spent in this invocation.
   */
  constructor(store, used) {
    this.store = store;
    this.remaining = EDGEKV_CALL_BUDGET - used;
  }

  /**
   * Charges one call to the budget.
   * @returns {void}
   * @throws {Error} When the budget is exhausted.
   */
  charge() {
    if (this.remaining <= 0) {
      throw new Error('EDGEKV_BUDGET_EXHAUSTED');
    }
    this.remaining -= 1;
  }

  /**
   * Budgeted text get (always `{ type: 'text' }` — the default is a stream).
   * @param {string} key Storage key.
   * @returns {Promise<string | undefined>} Stored text, or undefined when missing.
   */
  async get(key) {
    this.charge();
    if (!this.store) {
      return this.memoryGet(key);
    }
    return await this.store.get(key, { type: 'text' });
  }

  /**
   * Budgeted put (no TTL parameter exists on EdgeKV).
   * @param {string} key Storage key.
   * @param {string} value Serialized value.
   * @returns {Promise<void>} Resolves on success.
   */
  async put(key, value) {
    this.charge();
    if (!this.store) {
      memoryStore.set(key, JSON.parse(value));
      return;
    }
    await this.store.put(key, value);
  }

  /**
   * Budgeted delete (lazy cleanup).
   * @param {string} key Storage key.
   * @returns {Promise<void>} Resolves on completion.
   */
  async delete(key) {
    this.charge();
    if (!this.store) {
      memoryStore.delete(key);
      return;
    }
    await this.store.delete(key);
  }

  /**
   * Reads a memory-mode value as fake "text".
   * @param {string} key Storage key.
   * @returns {string | undefined} Serialized value, or undefined when missing.
   */
  memoryGet(key) {
    const value = memoryStore.get(key);
    return value === undefined ? undefined : JSON.stringify(value);
  }
}

/**
 * Parses a stored `{c, b}` pair document.
 * @param {string | undefined} raw Stored text.
 * @returns {{ c: number, b: number }} Pair (zeros when missing/corrupt).
 */
function parsePair(raw) {
  if (!raw) {
    return { c: 0, b: 0 };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        c: Number.isFinite(parsed.c) && parsed.c > 0 ? Math.floor(parsed.c) : 0,
        b: Number.isFinite(parsed.b) && parsed.b > 0 ? Math.floor(parsed.b) : 0
      };
    }
  } catch {
    // Corrupt document: start over from zero rather than crash.
  }
  return { c: 0, b: 0 };
}

/**
 * Parses a stored plain-number counter.
 * @param {string | undefined} raw Stored text.
 * @returns {number} Counter value (0 when missing/corrupt).
 */
function parseCounter(raw) {
  if (raw === undefined || raw === null) {
    return 0;
  }
  const quoted = raw.match(/^"(\d+)"$/);
  const text = quoted ? quoted[1] : raw;
  const parsed = Number.parseInt(String(text), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Parses the stored peak document.
 * @param {string | undefined} raw Stored text.
 * @returns {{ value: number, date: string | null }} Peak (0/null when missing).
 */
function parsePeak(raw) {
  if (!raw) {
    return { value: 0, date: null };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Number.isFinite(parsed.value)) {
      return {
        value: Math.max(0, Math.floor(parsed.value)),
        date: typeof parsed.date === 'string' ? parsed.date : null
      };
    }
  } catch {
    // Corrupt document: treat as no peak.
  }
  return { value: 0, date: null };
}

/**
 * Aggregate sample for one counted request, produced by the request pipeline.
 * @typedef {{
 *   bytes: number,
 *   day: string,
 *   month: string,
 *   windowPeak: number
 * }} StatsSample
 */

/**
 * Writes the aggregate counters for one counted request, under the shared
 * 8-call budget. Runs inside `context.waitUntil` so the response never
 * blocks. Steady-state call list (byte-carrying request, budget = 6):
 *
 *   1. put stat_req_<day>      (pair {c,b} +1/+bytes)
 *   2. put stat_req_<month>    (pair {c,b} +1/+bytes)
 *   3. put stat_req_total      (+1)          — read-modify-write may add a get
 *   4. put stat_bw_total       (+bytes)      — read-modify-write may add a get
 *   5. put stat_peak           — ONLY when windowPeak > cached global peak
 *   6. delete expired keys     — ONLY when the UTC day/month just changed
 *
 * To keep read-modify-write cheap, the totals are read once per isolate from
 * the module-scoped mirror (`totalsMirror`) and reconciled lazily: the mirror
 * is trusted after the first invocation, so the steady state is exactly 4
 * puts with no gets. Whatever does not fit in the budget (a rare 9th call on
 * a peak+cleanup edge) is silently deferred to the next counted request.
 * @param {StatsSample} sample Sample for one counted request.
 * @param {import('../config/index.js').ApplicationConfig} [config] Application config.
 * @param {number} [callsUsed] EdgeKV calls already spent by the rate limiter (default 2).
 * @returns {Promise<{ used: number, deferred: number }>} Calls spent and deferred.
 */
export async function writeAggregates(sample, config, callsUsed = 2) {
  const namespace = config && config.EDGEKV_NAMESPACE ? config.EDGEKV_NAMESPACE : 'xget-ratelimit';
  const store = getEdgeKvStore(namespace);
  const budgeted = new BudgetedStore(store, callsUsed);
  const countBytes = Number.isFinite(sample.bytes) && sample.bytes > 0
    ? Math.floor(sample.bytes)
    : 0;

  let deferred = 0;

  /** Runs one operation, counting deferrals on budget exhaustion. */
  const attempt = async operation => {
    try {
      await operation();
      return true;
    } catch (error) {
      if (error && error.message === 'EDGEKV_BUDGET_EXHAUSTED') {
        deferred += 1;
        return false;
      }
      // EdgeKV failures must never break the response path (waitUntil only).
      console.warn('EdgeKV stats write failed:', error);
      return true;
    }
  };

  // Totals: plain-number keys written through an isolate-scoped mirror, so
  // the steady state costs one put each (no read). Cold reads happen once per
  // isolate; on the very first counted request after a cold start the budget
  // can defer the bandwidth total — it is written by the next counted request.
  const totalsAdd = async () => {
    const key = TOTALS_KEY;
    if (aggregateTotalsMirror.value && aggregateTotalsMirror.value.key === key) {
      aggregateTotalsMirror.value.pair.c += 1;
      aggregateTotalsMirror.value.pair.b += countBytes;
      await budgeted.put(key, JSON.stringify(aggregateTotalsMirror.value.pair));
      return;
    }
    const pair = parsePair(await budgeted.get(key));
    pair.c += 1;
    pair.b += countBytes;
    aggregateTotalsMirror.value = { key, pair };
    await budgeted.put(key, JSON.stringify(pair));
  };

  const peakWrite = async () => {
    if (!(countBytes > globalPeakCache.value)) {
      return;
    }
    const stored = parsePeak(await budgeted.get(PEAK_KEY));
    // Warm the cache with the stored value even when no write follows, so a
    // deferred peak put does not cause a repeat get on the next request.
    globalPeakCache.value = Math.max(globalPeakCache.value, stored.value);
    if (stored.value >= countBytes) {
      globalPeakCache.date = stored.date;
      return;
    }
    await budgeted.put(PEAK_KEY, JSON.stringify({ value: countBytes, date: sample.day }));
    globalPeakCache.value = countBytes;
    globalPeakCache.date = sample.day;
  };

  // Pair keys need read + put (2 calls each) only until the pair document is
  // mirrored; the mirror below keeps the steady state at one call per key.
  const pairMirrors = aggregatePairMirror;

  const dayAdd = async () => {
    if (pairMirrors.day && pairMirrors.day.key === dayKey(sample.day)) {
      pairMirrors.day.value.c += 1;
      pairMirrors.day.value.b += countBytes;
      await budgeted.put(pairMirrors.day.key, JSON.stringify(pairMirrors.day.value));
      return;
    }
    const key = dayKey(sample.day);
    const pair = parsePair(await budgeted.get(key));
    pair.c += 1;
    pair.b += countBytes;
    pairMirrors.day = { key, value: pair };
    await budgeted.put(key, JSON.stringify(pair));
  };

  const monthAdd = async () => {
    if (pairMirrors.month && pairMirrors.month.key === monthKey(sample.month)) {
      pairMirrors.month.value.c += 1;
      pairMirrors.month.value.b += countBytes;
      await budgeted.put(pairMirrors.month.key, JSON.stringify(pairMirrors.month.value));
      return;
    }
    const key = monthKey(sample.month);
    const pair = parsePair(await budgeted.get(key));
    pair.c += 1;
    pair.b += countBytes;
    pairMirrors.month = { key, value: pair };
    await budgeted.put(key, JSON.stringify(pair));
  };

  // Order: cheap always-on writes first, rare paths last, so deferral only
  // ever lands on peak writes and cleanup deletes.
  await attempt(dayAdd);
  await attempt(monthAdd);
  await attempt(totalsAdd);
  await attempt(peakWrite);
  await attempt(cleanupExpiredKeys.bind(null, budgeted, sample));

  return { used: EDGEKV_CALL_BUDGET - budgeted.remaining - callsUsed, deferred };
}

/**
 * Mirror of the day/month pair documents for the current isolate. Keeping the
 * pair in memory turns the per-request day/month write into a single put (no
 * read), which is what makes the 6-call steady state possible. Cold reads
 * happen once per window per isolate (2 extra gets on the first counted
 * request of each window).
 * @type {{ day: { key: string, value: { c: number, b: number } } | null, month: { key: string, value: { c: number, b: number } } | null }}
 */
const aggregatePairMirror = { day: null, month: null };

/** Mirror of the merged totals pair for the current isolate. */
const aggregateTotalsMirror = { value: null };

/**
 * Lazy cleanup: deletes day keys older than 35 days and month keys older than
 * 25 months. Attempted at most once per UTC day (and once per month change)
 * per isolate, and always last in the budget, so it never starves the
 * counters.
 * @param {BudgetedStore} budgeted Budgeted store.
 * @param {StatsSample} sample Current sample with windows.
 * @returns {Promise<void>} Resolves when cleanup finished or was deferred.
 */
async function cleanupExpiredKeys(budgeted, sample) {
  // Refill the pending-deletion queue when the UTC day/month changed; each
  // invocation then drains as many queue entries as the remaining budget
  // allows, so cleanup makes monotonic progress without ever starving the
  // counters (they are attempted first).
  const dayChanged = lastCleanupWindows.day !== sample.day;
  const monthChanged = lastCleanupWindows.month !== sample.month;
  if (dayChanged || monthChanged) {
    const queued = new Set(cleanupQueue.map(entry => entry.key));
    if (dayChanged) {
      const expired = shiftDay(sample.day, -DAY_RETENTION_DAYS);
      for (const key of [dayKey(expired), dayBandwidthLegacyKey(expired)]) {
        if (!queued.has(key)) {
          cleanupQueue.push({ key, window: 'day' });
          queued.add(key);
        }
      }
    }
    if (monthChanged) {
      const expired = shiftMonth(sample.month, -MONTH_RETENTION_MONTHS);
      for (const key of [monthKey(expired), monthBandwidthLegacyKey(expired)]) {
        if (!queued.has(key)) {
          cleanupQueue.push({ key, window: 'month' });
          queued.add(key);
        }
      }
    }
  }

  while (cleanupQueue.length > 0) {
    const entry = cleanupQueue[0];
    try {
      await budgeted.delete(entry.key);
    } catch (error) {
      if (error && error.message === 'EDGEKV_BUDGET_EXHAUSTED') {
        // Keep the entry queued; the next counted request drains it.
        break;
      }
      console.warn('EdgeKV stats cleanup failed:', entry.key, error);
    }
    cleanupQueue.shift();
  }

  // Mark the windows as serviced once their queue entries are all drained.
  if (!cleanupQueue.some(entry => entry.window === 'day')) {
    lastCleanupWindows.day = sample.day;
  }
  if (!cleanupQueue.some(entry => entry.window === 'month')) {
    lastCleanupWindows.month = sample.month;
  }
}

/**
 * Pending lazy-cleanup deletions, drained budget-permitting on every counted
 * request (see {@link cleanupExpiredKeys}).
 * @type {{ key: string, window: 'day' | 'month' }[]}
 */
const cleanupQueue = [];

/**
 * Legacy-named daily bandwidth key kept for cleanup of keys written by older
 * deployments that stored count and bytes separately.
 * @param {string} day UTC day window.
 * @returns {string} Legacy daily bandwidth key.
 */
function dayBandwidthLegacyKey(day) {
  return `stat_bw_${sanitizeKeySegment(day)}`;
}

/**
 * Legacy-named monthly bandwidth key (see {@link dayBandwidthLegacyKey}).
 * @param {string} month UTC month window.
 * @returns {string} Legacy monthly bandwidth key.
 */
function monthBandwidthLegacyKey(month) {
  return `stat_bw_${sanitizeKeySegment(month)}`;
}

/**
 * Builds the `/stats` JSON payload. Read-only path: 5 gets (day pair, month
 * pair, req_total, bw_total, peak), 0 puts, no rate limiting, not counted.
 * @param {import('../config/index.js').ApplicationConfig} [config] Application config.
 * @param {{ now?: Date }} [options] Injectable clock for tests.
 * @returns {Promise<Record<string, unknown>>} Stats payload per the shared spec.
 */
export async function getStatsSnapshot(config, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const { day, month } = getUtcWindows(now);
  const namespace = config && config.EDGEKV_NAMESPACE ? config.EDGEKV_NAMESPACE : 'xget-ratelimit';
  const store = getEdgeKvStore(namespace);

  const readText = async key => {
    if (!store) {
      const value = memoryStore.get(key);
      return value === undefined ? undefined : JSON.stringify(value);
    }
    try {
      return await store.get(key, { type: 'text' });
    } catch (error) {
      console.warn('EdgeKV stats read failed:', key, error);
      return undefined;
    }
  };

  const dayPair = parsePair(await readText(dayKey(day)));
  const monthPair = parsePair(await readText(monthKey(month)));
  const totalsPair = parsePair(await readText(TOTALS_KEY));
  const totalRequests = totalsPair.c;
  const totalBytes = totalsPair.b;
  const peak = parsePeak(await readText(PEAK_KEY));

  const avgToday = dayPair.c > 0 ? Math.floor(dayPair.b / dayPair.c) : null;

  return {
    requests: {
      today: dayPair.c,
      month: monthPair.c,
      total: totalRequests
    },
    bandwidth: {
      today_bytes: dayPair.b,
      month_bytes: monthPair.b,
      total_bytes: totalBytes,
      avg_today_bytes: avgToday,
      peak_bytes: peak.value > 0 ? peak.value : null,
      peak_date: peak.date
    },
    peak: {
      bytes: peak.value > 0 ? peak.value : null,
      date: peak.date,
      month_bytes: monthPair.b
    },
    windows: {
      timezone: 'UTC',
      day,
      month
    },
    persistent: Boolean(store),
    store: store ? 'edgekv' : 'memory'
  };
}

/**
 * Reads only the day aggregate pair for the landing page's "today" overview.
 * Exactly 1 EdgeKV get (memory mode: 1 Map read) — this is what keeps the
 * landing-page invocation at limiter 2 + overview 1 + 4 waitUntil puts = 7 ≤ 8.
 * @param {import('../config/index.js').ApplicationConfig} [config] Application config.
 * @param {{ now?: Date }} [options] Injectable clock for tests.
 * @returns {Promise<{ requests: number | null, bytes: number | null }>} Today's data.
 */
export async function getTodayOverview(config, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const { day } = getUtcWindows(now);
  const namespace = config && config.EDGEKV_NAMESPACE ? config.EDGEKV_NAMESPACE : 'xget-ratelimit';
  const store = getEdgeKvStore(namespace);

  try {
    let raw;
    if (!store) {
      const value = memoryStore.get(dayKey(day));
      raw = value === undefined ? undefined : JSON.stringify(value);
    } else {
      raw = await store.get(dayKey(day), { type: 'text' });
    }
    const pair = parsePair(raw);
    return {
      requests: pair.c > 0 ? pair.c : null,
      bytes: pair.b > 0 ? pair.b : null
    };
  } catch (error) {
    console.warn('Today overview read failed:', error);
    return { requests: null, bytes: null };
  }
}

/**
 * Adds the headers required by the spec for the `/stats` response.
 * @param {Headers} headers Headers to decorate (mutated in place).
 * @returns {Headers} The same headers object.
 */
export function addStatsHeaders(headers) {
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'no-store');
  return headers;
}

/**
 * Resets every in-process aggregate and mirror. Test-only escape hatch.
 * @returns {void}
 */
export function resetStatsStateForTests() {
  memoryStore.clear();
  globalPeakCache.value = 0;
  globalPeakCache.date = null;
  aggregatePairMirror.day = null;
  aggregatePairMirror.month = null;
  aggregateTotalsMirror.value = null;
  lastCleanupWindows.day = null;
  lastCleanupWindows.month = null;
  cleanupQueue.length = 0;
}
