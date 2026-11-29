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
import { addSecurityHeaders } from './security.js';

/** Length of the fixed window in seconds. */
export const RATE_LIMIT_WINDOW_SECONDS = 60;

/** Fallback limit when configuration is missing. */
const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;

/** How often expired in-process windows are swept. */
const MEMORY_SWEEP_INTERVAL_MS = 60 * 1000;

/** EdgeKV TTL: two windows, so the previous window is still readable briefly. */

/** Longest accepted client IP string (IPv6 with brackets is 45 characters). */
const MAX_IP_LENGTH = 45;

/**
 * In-process fallback counters, keyed by `rl:<ip>:<window>`.
 * @type {Map<string, { count: number, windowStart: number }>}
 */
const memoryWindows = new Map();

/** Timestamp of the last in-process sweep. */
let lastMemorySweep = 0;

/** Cached EdgeKV client for the current isolate. */
let cachedEdgeKvStore = null;

/** Namespace the cached EdgeKV client was created for. */
let cachedEdgeKvNamespace = null;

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
 * Returns (and caches) an EdgeKV client for the configured namespace.
 *
 * `EdgeKV` is a global injected by the ESA runtime. When it is absent — local
 * testing, or a deployment without an EdgeKV namespace — this returns null and
 * the caller falls back to the in-process counter.
 * @param {string} namespace EdgeKV namespace name.
 * @returns {object | null} EdgeKV client, or null when unavailable.
 */
function getEdgeKvStore(namespace) {
  if (typeof globalThis.EdgeKV !== 'function') {
    return null;
  }

  if (cachedEdgeKvStore && cachedEdgeKvNamespace === namespace) {
    return cachedEdgeKvStore;
  }

  try {
    cachedEdgeKvStore = new globalThis.EdgeKV({ namespace });
    cachedEdgeKvNamespace = namespace;
    return cachedEdgeKvStore;
  } catch (error) {
    console.warn('EdgeKV client creation failed:', error);
    return null;
  }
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
 * Increments the counter for a window using exactly one EdgeKV `get` and one
 * EdgeKV `put`.
 * @param {object} store EdgeKV client.
 * @param {string} key Counter key.
 * @returns {Promise<number | null>} New counter value, or null when EdgeKV failed.
 */
async function incrementWithEdgeKv(store, key) {
  try {
    // ESA 的 EdgeKV 签名是 get(key[, { type }]) / put(key, value)，**没有 TTL 参数**。
    // get 不传 type 时默认返回 ReadableStream，直接 Number() 会得到 NaN，
    // 所以必须显式要 text。窗口号编进 key 里，旧窗口的键不会再被读写。
    const stored = await store.get(key, { type: 'text' });
    const next = readCounterValue(stored) + 1;

    await store.put(key, String(next));

    return next;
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
 * @returns {number} New counter value.
 */
function incrementInMemory(key, windowStart) {
  const now = Date.now();
  sweepMemoryWindows(now);

  const entry = memoryWindows.get(key);
  if (!entry || entry.windowStart !== windowStart) {
    memoryWindows.set(key, { count: 1, windowStart });
    return 1;
  }

  entry.count += 1;
  return entry.count;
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
 *   store: 'edgekv' | 'memory' | 'none'
 * }>} Rate limit verdict for this request.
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
    return { ip, limit, limited: false, remaining: limit, resetAt, store: 'none' };
  }

  const key = buildCounterKey(ip, windowStart);
  const namespace = config && config.EDGEKV_NAMESPACE ? config.EDGEKV_NAMESPACE : 'xget-ratelimit';
  const edgeKvStore = getEdgeKvStore(namespace);

  let store = 'edgekv';
  let count = edgeKvStore ? await incrementWithEdgeKv(edgeKvStore, key) : null;

  if (count === null) {
    store = 'memory';
    count = incrementInMemory(key, windowStart);
  }

  return {
    ip,
    limit,
    limited: count > limit,
    remaining: Math.max(0, limit - count),
    resetAt,
    store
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
