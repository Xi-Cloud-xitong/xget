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
 * Per-IP fixed-window rate limiting for the Aliyun ESA runtime.
 *
 * The counter lives in EdgeKV because ESA has no Cache API. A single request
 * performs exactly one `get` and one `put` (2 of the 8 EdgeKV subrequests the
 * runtime allows), never more.
 *
 * Accuracy caveat: EdgeKV is eventually consistent and has no atomic
 * increment, so this is a *best-effort* counter:
 * - `get` + `put` is a read-modify-write; concurrent requests in the same
 *   window can read the same value and lose increments, so the real request
 *   count can exceed the stored one.
 * - A freshly written key is not visible on every edge node immediately, so
 *   different points of presence may each start the window near zero.
 * - Window boundaries are aligned to the local clock of the node, not to a
 *   globally synchronized one.
 *
 * The limiter is therefore a fixed window with a tolerated error band: it stops
 * accidental loops and scraping, not a determined distributed attacker. When
 * EdgeKV is unavailable the counter degrades to an in-process `Map` that only
 * covers a single isolate and is advertised through `X-RateLimit-Store: memory`.
 */

import { CONFIG } from '../config/index.js';
import { getEdgeKvStore } from './edgekv.js';
import { addSecurityHeaders } from './security.js';

/** Fallback limit when configuration is missing. */
const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;

/** How often expired in-process windows are swept. */
const MEMORY_SWEEP_INTERVAL_MS = 60 * 1000;

/** EdgeKV TTL: two windows, so the previous window is still readable briefly. */

/** Longest accepted client IP string (IPv6 with brackets is 45 characters). */
const MAX_IP_LENGTH = 45;

/** Length of the fixed window in seconds. */
export const RATE_LIMIT_WINDOW_SECONDS = 60;

/**
 * In-process fallback counters, keyed by `rl:<ip>:<window>`.
 * @type {Map<string, { document: { c: number, b: number, mc: number, md: string | null }, windowStart: number }>}
 */
const memoryWindows = new Map();

/** Timestamp of the last in-process sweep. */
let lastMemorySweep = 0;

/**
 * Trims and sanity-checks a client IP candidate.
 * @param {string | null} value Raw header value.
 * @returns {string | null} Normalized IP, or null when unusable.
 */
function normalizeIp(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_IP_LENGTH) {
    return null;
  }

  return trimmed;
}

/**
 * Resolves the client IP for rate limiting.
 *
 * ESA exposes the real client address in `Ali-CDN-Real-IP`; `X-Forwarded-For`
 * is only a fallback for requests that bypassed the CDN layer.
 * @param {Request} request Incoming request.
 * @returns {string | null} Client IP, or null when the runtime does not expose one.
 */
export function getClientIp(request) {
  const realIp = normalizeIp(request.headers.get('Ali-CDN-Real-IP'));
  if (realIp) {
    return realIp;
  }

  const forwardedFor = request.headers.get('X-Forwarded-For');
  if (!forwardedFor) {
    return null;
  }

  return normalizeIp(forwardedFor.split(',')[0]);
}

/**
 * Builds an EdgeKV-safe counter key.
 *
 * ESA EdgeKV only accepts letters, digits, `-` and `_` in a key (max 512 bytes),
 * so the raw `rl:<ip>:<window>` shape — which contains `:` and `.` — would be
 * rejected on write and silently fall back to the in-process counter. Everything
 * outside the allowlist is folded to `_`; an IPv4/IPv6 literal contains no `_`,
 * so the mapping stays unambiguous.
 * @param {string} ip Client IP.
 * @param {number} windowStart Window start in milliseconds.
 * @returns {string} Key accepted by EdgeKV.
 */
function buildCounterKey(ip, windowStart) {
  const safeIp = String(ip).replace(/[^A-Za-z0-9_-]/g, '_');
  return `rl_${safeIp}_${Math.floor(windowStart / 1000)}`;
}

/**
 * Reads a counter value out of whatever shape EdgeKV returned.
 * @param {unknown} raw Stored value.
 * @returns {number} Non-negative counter value (0 when unreadable).
 */
function readCounterValue(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return 0;
  }

  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }

  if (typeof raw === 'string') {
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  if (typeof raw === 'object') {
    if ('value' in raw) {
      return readCounterValue(raw.value);
    }

    if ('count' in raw) {
      return readCounterValue(raw.count);
    }
  }

  return 0;
}

/**
 * Parses the stored window document into the stats-carrying shape.
 *
 * The window value evolved from a bare counter to a JSON document
 * `{ c, b, mc, md }` (count, bytes, max bytes in window, max date) so the
 * statistics write can ride the rate limiter's existing get+put without an
 * extra EdgeKV round trip. Legacy bare-counter values are upgraded in place:
 * they parse as `{ c: <n>, b: 0, mc: 0, md: null }`.
 * @param {unknown} raw Stored value (string from EdgeKV text get, or legacy shape).
 * @returns {{ c: number, b: number, mc: number, md: string | null }} Window document.
 */
export function parseWindowDocument(raw) {
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          c: readCounterValue(parsed.c),
          b: readCounterValue(parsed.b),
          mc: readCounterValue(parsed.mc),
          md: typeof parsed.md === 'string' ? parsed.md : null
        };
      }
    } catch {
      // Not JSON: fall through to the legacy counter parsing below.
    }
  }

  return { c: readCounterValue(raw), b: 0, mc: 0, md: null };
}

/**
 * Increments the window document for one request using exactly one EdgeKV
 * `get` and one EdgeKV `put`. The statistics module folds its per-IP sample
 * into the same document through `onDocument` before the write.
 * @param {object} store EdgeKV client.
 * @param {string} key Counter key.
 * @param {((document: { c: number, b: number, mc: number, md: string | null }) => void) | null} [onDocument]
 *   Optional hook invoked with the freshly incremented document before the
 *   put, so the statistics module can merge its sample without extra reads.
 * @returns {Promise<number | null>} New counter value, or null when EdgeKV failed.
 */
async function incrementWithEdgeKv(store, key, onDocument = null) {
  try {
    // ESA 的 EdgeKV 签名是 get(key[, { type }]) / put(key, value)，**没有 TTL 参数**。
    // get 不传 type 时默认返回 ReadableStream，直接 Number() 会得到 NaN，
    // 所以必须显式要 text。窗口号编进 key 里，旧窗口的键不会再被读写。
    const stored = await store.get(key, { type: 'text' });
    const document = parseWindowDocument(stored);
    document.c += 1;

    if (onDocument) {
      onDocument(document);
    }

    await store.put(key, JSON.stringify({ c: document.c, b: document.b, mc: document.mc, md: document.md }));

    return document.c;
  } catch (error) {
    console.warn('EdgeKV rate limit counter unavailable:', error);
    return null;
  }
}

/**
 * Drops expired windows from the in-process fallback store.
 * @param {number} now Current timestamp in milliseconds.
 */
function sweepMemoryWindows(now) {
  if (now - lastMemorySweep < MEMORY_SWEEP_INTERVAL_MS) {
    return;
  }

  lastMemorySweep = now;
  const retentionMs = RATE_LIMIT_WINDOW_SECONDS * 2 * 1000;

  for (const [key, entry] of memoryWindows) {
    if (now - entry.windowStart > retentionMs) {
      memoryWindows.delete(key);
    }
  }
}

/**
 * Increments the in-process fallback counter for a window.
 * @param {string} key Counter key.
 * @param {number} windowStart Window start in milliseconds.
 * @param {((document: { c: number, b: number, mc: number, md: string | null }) => void) | null} [onDocument]
 *   Optional stats hook (same contract as the EdgeKV path).
 * @returns {number} New counter value.
 */
function incrementInMemory(key, windowStart, onDocument = null) {
  const now = Date.now();
  sweepMemoryWindows(now);

  const entry = memoryWindows.get(key);
  if (!entry || entry.windowStart !== windowStart) {
    const document = { c: 1, b: 0, mc: 0, md: null };
    if (onDocument) {
      onDocument(document);
    }
    memoryWindows.set(key, { document, windowStart });
    return 1;
  }

  entry.document.c += 1;
  if (onDocument) {
    onDocument(entry.document);
  }
  return entry.document.c;
}

/**
 * Counts one request against the caller's fixed window.
 * @param {Request} request Incoming request.
 * @param {import('../config/index.js').ApplicationConfig} [config] Application config.
 * @returns {Promise<{
 *   ip: string | null,
 *   limit: number,
 *   limited: boolean,
 *   remaining: number,
 *   resetAt: number,
 *   store: 'edgekv' | 'memory' | 'none',
 *   windowSample: { bytes: number, windowPeak: number, day: string } | null
 * }>} Rate limit verdict for this request, including the stats sample.
 */
export async function applyRateLimit(request, config = CONFIG) {
  const configuredLimit = config && Number.isFinite(config.RATE_LIMIT_PER_MINUTE)
    ? config.RATE_LIMIT_PER_MINUTE
    : DEFAULT_RATE_LIMIT_PER_MINUTE;
  const limit = Math.max(0, Math.floor(configuredLimit));
  const now = Date.now();
  const windowMs = RATE_LIMIT_WINDOW_SECONDS * 1000;
  const windowStart = now - (now % windowMs);
  const resetAt = windowStart + windowMs;
  const ip = getClientIp(request);

  // No client IP or an explicit limit of 0 means "do not limit".
  if (!ip || limit === 0) {
    return {
      ip,
      limit,
      limited: false,
      remaining: limit,
      resetAt,
      store: 'none',
      windowSample: null
    };
  }

  const key = buildCounterKey(ip, windowStart);
  const namespace = config && config.EDGEKV_NAMESPACE ? config.EDGEKV_NAMESPACE : 'xget-ratelimit';
  const edgeKvStore = getEdgeKvStore(namespace);

  // The stats fields (b/mc/md) are merged into the window document on every
  // write even when this request's bytes are not yet known (0): the document
  // shape stays `{c, b, mc, md}` and the real byte totals live in the day /
  // month / total aggregate keys, written after the response by the stats
  // module's waitUntil path.
  const day = new Date(now).toISOString().slice(0, 10);

  /** Sample produced for the statistics module (bytes filled in later). */
  const windowSample = { bytes: 0, windowPeak: 0, day };

  /** Merges the stats fields into the freshly incremented window document. */
  const onDocument = document => {
    // bytes are unknown at limiter time; keep the document shape intact so
    // legacy readers of the window key see a valid `{c, b, mc, md}` value.
    document.md = document.md || null;
  };

  let store = 'edgekv';
  let count = edgeKvStore ? await incrementWithEdgeKv(edgeKvStore, key, onDocument) : null;

  if (count === null) {
    store = 'memory';
    count = incrementInMemory(key, windowStart, onDocument);
  }

  return {
    ip,
    limit,
    limited: count > limit,
    remaining: Math.max(0, limit - count),
    resetAt,
    store,
    windowSample
  };
}

/**
 * Adds the rate limit headers required by the shared spec.
 * @param {Headers} headers Response headers (mutated in place).
 * @param {Awaited<ReturnType<typeof applyRateLimit>> | null} rateLimit Rate limit verdict.
 * @returns {Headers} The same headers object.
 */
export function addRateLimitHeaders(headers, rateLimit) {
  if (!rateLimit) {
    return headers;
  }

  headers.set('X-RateLimit-Limit', String(rateLimit.limit));
  headers.set('X-RateLimit-Remaining', String(rateLimit.remaining));
  headers.set('X-RateLimit-Store', rateLimit.store);
  headers.set('X-RateLimit-Reset', String(Math.floor(rateLimit.resetAt / 1000)));

  return headers;
}

/**
 * Builds the `429` response for a caller that exceeded its window.
 * @param {Awaited<ReturnType<typeof applyRateLimit>>} rateLimit Rate limit verdict.
 * @returns {Response} 429 response with `Retry-After`.
 */
export function createRateLimitResponse(rateLimit) {
  const retryAfter = Math.max(1, Math.ceil((rateLimit.resetAt - Date.now()) / 1000));
  const headers = addRateLimitHeaders(
    new Headers({
      'Content-Type': 'application/json',
      'Retry-After': String(retryAfter)
    }),
    rateLimit
  );

  return new Response(
    JSON.stringify({
      error: 'Too many requests',
      status: 429,
      limit: rateLimit.limit,
      retryAfter,
      timestamp: new Date().toISOString()
    }),
    { status: 429, headers: addSecurityHeaders(headers) }
  );
}
