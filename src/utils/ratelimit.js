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
 * Per-IP fixed-window rate limiting for the EdgeOne build.
 *
 * Counters live in an EdgeOne KV namespace bound to the project as
 * `RATE_LIMIT_KV` and read from `env.RATE_LIMIT_KV`. EdgeOne KV is eventually
 * consistent (up to 60 seconds of edge cache staleness) but a node can read its
 * own writes immediately, which is what a fixed-window counter needs: every
 * request reads the counter, increments it and writes it back. Requests served
 * by different edge nodes can therefore under-count by a small margin.
 *
 * EdgeOne KV `put()` has no TTL argument, so the window number is part of the
 * key (`rl:<ip>:<window>`) and the counter for `window - 2` is deleted
 * best-effort when a new window starts, which keeps stale keys bounded.
 *
 * Without a KV binding (for example when the deployment has not bound a
 * namespace yet) the limiter degrades to a process-local `Map` and reports
 * `X-RateLimit-Store: memory`.
 */

/**
 * KV binding name used for rate limit counters.
 */
export const RATE_LIMIT_KV_BINDING = 'RATE_LIMIT_KV'

/**
 * Header used by EdgeOne to expose the real client address.
 */
export const EDGEONE_CLIENT_IP_HEADER = 'EO-Connecting-IP'

/**
 * Subset of the EdgeOne KV namespace API used by the rate limiter.
 * @typedef {object} RateLimitKvNamespace
 * @property {(key: string) => Promise<string | null>} get
 * @property {(key: string, value: string) => Promise<void>} put
 * @property {(key: string) => Promise<void>} [delete]
 */

const MEMORY_SWEEP_INTERVAL_MS = 60000

/** @type {Map<string, { count: number, window: number }>} */
const memoryCounters = new Map()

let lastSweepAt = 0

/**
 * Resolves the client IP for rate limiting.
 *
 * EdgeOne sets `EO-Connecting-IP` on every request; `X-Forwarded-For` is the
 * documented fallback, and `context.clientIp` (provided by EdgeOne to Cloud
 * Functions) is used as a last resort.
 * @param {Request} request Incoming request.
 * @param {string} [clientIp] EdgeOne-provided client address.
 * @returns {string | null} Client IP, or null when it cannot be determined.
 */
export function getClientIp(request, clientIp) {
  const connectingIp = request.headers.get(EDGEONE_CLIENT_IP_HEADER)
  if (connectingIp && connectingIp.trim() !== '') {
    return connectingIp.trim()
  }

  const forwardedFor = request.headers.get('X-Forwarded-For')
  if (forwardedFor) {
    const [firstHop] = forwardedFor.split(',')
    if (firstHop && firstHop.trim() !== '') {
      return firstHop.trim()
    }
  }

  if (typeof clientIp === 'string' && clientIp.trim() !== '') {
    return clientIp.trim()
  }

  return null
}

/**
 * Builds the counter key for an IP and window.
 * @param {string} ip Client IP.
 * @param {number} window Fixed window number.
 * @returns {string} Counter key.
 */
export function buildRateLimitKey(ip, window) {
  return `rl:${ip}:${window}`
}

/**
 * Converts a counter key into an EdgeOne KV key.
 *
 * EdgeOne KV only accepts numbers, letters and underscores in keys, so `:` and
 * the dots of an IPv4 address are replaced. No IP literal contains `_`, which
 * keeps the mapping unambiguous.
 * @param {string} key Counter key.
 * @returns {string} KV-safe key.
 */
export function toKvKey(key) {
  return key.replace(/[^A-Za-z0-9_]/g, '_')
}

/**
 * Reads the rate limit KV binding from the EdgeOne environment.
 * @param {Record<string, unknown>} env EdgeOne environment object.
 * @returns {RateLimitKvNamespace | null} KV namespace, or null when it is not bound.
 */
function getRateLimitKv(env) {
  if (!env || typeof env !== 'object') {
    return null
  }

  const kv = /** @type {Record<string, unknown>} */ (env)[RATE_LIMIT_KV_BINDING]
  if (!kv || typeof kv !== 'object') {
    return null
  }

  const candidate = /** @type {{ get?: unknown, put?: unknown, delete?: unknown }} */ (kv)
  if (typeof candidate.get !== 'function' || typeof candidate.put !== 'function') {
    return null
  }

  return /** @type {RateLimitKvNamespace} */ (kv)
}

/**
 * Drops expired entries from the in-process counter map.
 * @param {number} currentWindow Current fixed window number.
 */
function sweepMemoryCounters(currentWindow) {
  const now = Date.now()
  if (now - lastSweepAt < MEMORY_SWEEP_INTERVAL_MS) {
    return
  }

  lastSweepAt = now
  for (const [key, entry] of memoryCounters.entries()) {
    if (entry.window < currentWindow - 1) {
      memoryCounters.delete(key)
    }
  }
}

/**
 * Increments an in-process counter.
 * @param {string} key Counter key.
 * @param {number} window Fixed window number.
 * @returns {number} Counter value after the increment.
 */
function incrementMemoryCounter(key, window) {
  sweepMemoryCounters(window)

  const entry = memoryCounters.get(key)
  const count = (entry && entry.window === window ? entry.count : 0) + 1
  memoryCounters.set(key, { count, window })

  return count
}

/**
 * Runs a promise in the background without blocking the response.
 * @param {{ waitUntil?: (promise: Promise<unknown>) => void }} ctx Execution context.
 * @param {Promise<unknown>} promise Promise to run.
 */
function runInBackground(ctx, promise) {
  const handled = promise.catch(error => {
    console.warn('Rate limit background task failed:', error)
  })

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(handled)
  }
}

/**
 * Increments a KV-backed counter.
 *
 * Read-modify-write on a single edge node is consistent with itself, which is
 * enough for a fixed-window limiter. Counters above the limit are not written
 * back, so a flood costs one read per request instead of a read plus a write.
 * @param {{
 *   ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
 *   ip: string,
 *   kv: RateLimitKvNamespace,
 *   key: string,
 *   limit: number,
 *   window: number
 * }} options Counter options.
 * @returns {Promise<number>} Counter value after the increment.
 */
async function incrementKvCounter({ ctx, ip, key, kv, limit, window }) {
  const kvKey = toKvKey(key)
  const stored = await kv.get(kvKey)
  const previous = Number.parseInt(typeof stored === 'string' ? stored : '0', 10)
  const count = (Number.isFinite(previous) && previous > 0 ? previous : 0) + 1

  if (count <= limit) {
    await kv.put(kvKey, String(count))
  }

  if (count === 1 && typeof kv.delete === 'function') {
    // EdgeOne KV has no TTL, so the counter of the window that ended more than
    // one full window ago is deleted when a new window starts.
    runInBackground(ctx, kv.delete(toKvKey(buildRateLimitKey(ip, window - 2))))
  }

  return count
}

/**
 * Checks and updates the rate limit counter for the current request.
 *
 * Never throws: a broken KV binding degrades to the in-process store.
 * @param {{
 *   config: import('../config/index.js').ApplicationConfig,
 *   ctx?: { clientIp?: string, waitUntil?: (promise: Promise<unknown>) => void },
 *   env?: Record<string, unknown>,
 *   request: Request
 * }} options Request options.
 * @returns {Promise<{
 *   allowed: boolean,
 *   exceeded: boolean,
 *   ip: string | null,
 *   limit: number,
 *   remaining: number,
 *   retryAfter: number,
 *   store: 'kv' | 'memory' | 'none'
 * }>} Rate limit decision for the request.
 */
export async function checkRateLimit({ config, ctx, env, request }) {
  const limit = Number.isFinite(config.RATE_LIMIT_MAX) ? config.RATE_LIMIT_MAX : 120
  const windowSeconds =
    Number.isFinite(config.RATE_LIMIT_WINDOW_SECONDS) && config.RATE_LIMIT_WINDOW_SECONDS > 0
      ? config.RATE_LIMIT_WINDOW_SECONDS
      : 60
  const ip = getClientIp(request, ctx && ctx.clientIp)

  if (!ip) {
    return {
      allowed: true,
      exceeded: false,
      ip: null,
      limit,
      remaining: limit,
      retryAfter: 0,
      store: 'none'
    }
  }

  const nowSeconds = Math.floor(Date.now() / 1000)
  const window = Math.floor(nowSeconds / windowSeconds)
  const retryAfter = windowSeconds - (nowSeconds % windowSeconds)
  const key = buildRateLimitKey(ip, window)
  const kv = getRateLimitKv(env || {})

  /** @type {number} */
  let count
  /** @type {'kv' | 'memory'} */
  let store = 'memory'

  if (kv) {
    try {
      count = await incrementKvCounter({ ctx, ip, key, kv, limit, window })
      store = 'kv'
    } catch (error) {
      console.warn('Rate limit KV unavailable, using memory store:', error)
      count = incrementMemoryCounter(key, window)
    }
  } else {
    count = incrementMemoryCounter(key, window)
  }

  return {
    allowed: count <= limit,
    exceeded: count > limit,
    ip,
    limit,
    remaining: Math.max(0, limit - count),
    retryAfter,
    store
  }
}

/**
 * Copies a rate limit decision into response headers.
 * @param {Response} response Response to annotate.
 * @param {Awaited<ReturnType<typeof checkRateLimit>>} rateLimit Rate limit decision.
 * @returns {Response} Response carrying the `X-RateLimit-*` headers.
 */
export function applyRateLimitHeaders(response, rateLimit) {
  const headers = new Headers(response.headers)
  headers.set('X-RateLimit-Limit', String(rateLimit.limit))
  headers.set('X-RateLimit-Remaining', String(rateLimit.remaining))
  headers.set('X-RateLimit-Store', rateLimit.store)

  if (rateLimit.exceeded) {
    headers.set('Retry-After', String(rateLimit.retryAfter))
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}
