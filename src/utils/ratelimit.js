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
 * 基于客户端 IP 的固定窗口限流（Cloudflare Workers 版）。
 *
 * 实现方式：
 * - 客户端 IP 取 Workers 注入的 `CF-Connecting-IP`（客户端无法伪造，Cloudflare 会覆盖它）；
 * - 计数器存 Cloudflare KV（binding 名 `RATE_LIMIT_KV`），键为 `rl:<ip>:<floor(now/60)>`；
 * - KV 未绑定或读写失败时，退化为进程内 `Map`（每个 isolate 一份），
 *   响应头 `X-RateLimit-Store: memory` 标明；
 * - 拿不到 IP 时不做限流，响应头 `X-RateLimit-Store: none`。
 *
 * **KV 最终一致性的局限（重要）**：
 * KV 是"读多写少"的最终一致存储，写入在一个数据中心提交后要几十秒才扩散到全网，
 * 而且同一个 key 的写入在边缘会被合并、跨 colo 的并发自增会互相覆盖。
 * 因此 KV 计数只能得到**近似值**：突发流量下实际放行数会超过阈值，
 * 不同 colo 各自看到的计数也不一致。要精确限流需要用 Durable Object 或
 * Cloudflare 的 Rate Limiting binding；这里按规格使用 KV，故如实标注为近似限流。
 * 另外 KV 每个 key 每秒只允许 1 次写入，高频场景的写操作可能被丢弃或限流，
 * 这种情况下本模块会回退到进程内计数（`X-RateLimit-Store: memory`）。
 */

import { addSecurityHeaders } from './security.js'

/** KV binding 名称。 */
const KV_BINDING_NAME = 'RATE_LIMIT_KV'

/** 默认窗口内允许的请求数。 */
const DEFAULT_LIMIT = 120

/** 默认窗口长度（秒）。 */
const DEFAULT_WINDOW_SECONDS = 60

/** 每写入多少次做一次过期清理。 */
const MEMORY_SWEEP_INTERVAL = 512

/** 进程内计数器的键数上限，超过直接清空，避免 isolate 内存膨胀。 */
const MAX_MEMORY_KEYS = 10000

/**
 * 进程内兜底计数器：key → { count, expiresAt }。
 * @type {Map<string, { count: number, expiresAt: number }>}
 */
const memoryCounters = new Map()

/** 距离上次过期清理的写入次数。 */
let memoryWrites = 0

/**
 * 读取客户端 IP。
 * @param {Request} request
 * @returns {string | null} 客户端 IP，取不到时返回 null。
 */
export function getClientIp(request) {
  const connectingIp = request?.headers?.get('CF-Connecting-IP')
  const trimmed = typeof connectingIp === 'string' ? connectingIp.trim() : ''

  return trimmed || null
}

/**
 * 读取 KV binding。
 * @param {Record<string, unknown>} env Workers 环境变量。
 * @returns {{ get: Function, put: Function } | null} KV binding 或 null。
 */
function getKvBinding(env) {
  const kv = env && typeof env === 'object' ? env[KV_BINDING_NAME] : null

  if (
    kv &&
    typeof /** @type {{ get?: unknown }} */ (kv).get === 'function' &&
    typeof /** @type {{ put?: unknown }} */ (kv).put === 'function'
  ) {
    return /** @type {{ get: Function, put: Function }} */ (kv)
  }

  return null
}

/**
 * 读取限流配置。
 * @param {import('../config/index.js').ApplicationConfig} [config]
 * @returns {{ limit: number, windowSeconds: number }} Rate limit settings.
 */
function getRateLimitSettings(config) {
  const rateLimit = config && config.RATE_LIMIT ? config.RATE_LIMIT : {}
  const limit = Number.isInteger(rateLimit.MAX_REQUESTS) && rateLimit.MAX_REQUESTS > 0
    ? rateLimit.MAX_REQUESTS
    : DEFAULT_LIMIT
  const windowSeconds =
    Number.isInteger(rateLimit.WINDOW_SECONDS) && rateLimit.WINDOW_SECONDS > 0
      ? rateLimit.WINDOW_SECONDS
      : DEFAULT_WINDOW_SECONDS

  return { limit, windowSeconds }
}

/**
 * 计算当前固定窗口的计数键。
 * @param {string} ip 客户端 IP。
 * @param {number} now 当前时间戳（毫秒）。
 * @param {number} windowSeconds 窗口长度（秒）。
 * @returns {string} 计数键，默认窗口下形如 `rl:1.2.3.4:29123456`。
 */
export function buildRateLimitKey(ip, now, windowSeconds = DEFAULT_WINDOW_SECONDS) {
  return `rl:${ip}:${Math.floor(now / 1000 / windowSeconds)}`
}

/**
 * 计算窗口结束前还剩多少秒，用于 `Retry-After`。
 * @param {number} now 当前时间戳（毫秒）。
 * @param {number} windowSeconds 窗口长度（秒）。
 * @returns {number} 剩余秒数（至少 1）。
 */
function getRetryAfterSeconds(now, windowSeconds) {
  const windowMs = windowSeconds * 1000
  const windowEnd = (Math.floor(now / windowMs) + 1) * windowMs
  return Math.max(1, Math.ceil((windowEnd - now) / 1000))
}

/**
 * 用 KV 自增计数器（读-改-写，最终一致）。
 * @param {{ get: Function, put: Function }} kv KV binding。
 * @param {string} key 计数键。
 * @param {number} windowSeconds 窗口长度（秒）。
 * @returns {Promise<number>} 自增后的计数。
 */
async function incrementWithKv(kv, key, windowSeconds) {
  const raw = await kv.get(key)
  const parsed = Number.parseInt(typeof raw === 'string' ? raw : '0', 10)
  const next = (Number.isFinite(parsed) && parsed > 0 ? parsed : 0) + 1

  // KV 的 expirationTtl 最小 60 秒，留两倍窗口保证跨窗口时旧键自动消失。
  await kv.put(key, String(next), { expirationTtl: Math.max(windowSeconds * 2, 60) })

  return next
}

/**
 * 清理过期的进程内计数。
 * @param {number} now 当前时间戳（毫秒）。
 */
function sweepMemoryCounters(now) {
  for (const [key, entry] of memoryCounters) {
    if (entry.expiresAt <= now) {
      memoryCounters.delete(key)
    }
  }

  if (memoryCounters.size > MAX_MEMORY_KEYS) {
    memoryCounters.clear()
  }
}

/**
 * 用进程内 Map 自增计数器（KV 不可用时的兜底）。
 * @param {string} key 计数键。
 * @param {number} now 当前时间戳（毫秒）。
 * @param {number} windowSeconds 窗口长度（秒）。
 * @returns {number} 自增后的计数。
 */
function incrementInMemory(key, now, windowSeconds) {
  const entry = memoryCounters.get(key)
  const count = entry && entry.expiresAt > now ? entry.count + 1 : 1

  memoryCounters.set(key, { count, expiresAt: now + windowSeconds * 1000 })

  memoryWrites += 1

  if (memoryWrites >= MEMORY_SWEEP_INTERVAL) {
    memoryWrites = 0
    sweepMemoryCounters(now)
  }

  return count
}

/**
 * 构造 429 响应。
 * @param {{ limit: number, retryAfter: number, store: string, windowSeconds: number }} state 限流状态。
 * @returns {Response} 429 response.
 */
function createRateLimitResponse(state) {
  const body = JSON.stringify({
    error: 'Too Many Requests',
    limit: state.limit,
    retryAfter: state.retryAfter,
    windowSeconds: state.windowSeconds
  })
  const headers = addSecurityHeaders(
    new Headers({
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json'
    })
  )

  applyRateLimitHeaders(headers, state)
  // Retry-After 只在真正被拒（429）时给出。
  headers.set('Retry-After', String(state.retryAfter))

  return new Response(body, { status: 429, headers })
}

/**
 * 把限流结果写进响应头。
 * @param {Headers} headers 响应头。
 * @param {{
 *   limit?: number,
 *   remaining?: number,
 *   retryAfter?: number,
 *   store: string,
 *   windowSeconds?: number
 * }} state 限流状态。
 * @returns {Headers} 同一个 headers 对象（就地修改后返回）。
 */
export function applyRateLimitHeaders(headers, state) {
  headers.set('X-RateLimit-Store', state.store)

  if (state.store === 'none') {
    return headers
  }

  headers.set('X-RateLimit-Limit', String(state.limit))
  headers.set('X-RateLimit-Remaining', String(state.remaining))

  return headers
}

/**
 * 对当前请求执行 IP 限流。
 * @param {{
 *   config?: import('../config/index.js').ApplicationConfig,
 *   env?: Record<string, unknown>,
 *   request: Request
 * }} options
 * @returns {Promise<{
 *   response: Response | null,
 *   state: {
 *     limit?: number,
 *     remaining?: number,
 *     retryAfter?: number,
 *     store: string,
 *     windowSeconds?: number
 *   }
 * }>} 超限时 response 为 429，否则为 null；state 供最终响应补头。
 */
export async function enforceRateLimit({ config, env, request }) {
  const ip = getClientIp(request)

  if (!ip) {
    // 拿不到 IP 就不限流，但要如实标明原因。
    return { response: null, state: { store: 'none' } }
  }

  const { limit, windowSeconds } = getRateLimitSettings(config)
  const now = Date.now()
  const key = buildRateLimitKey(ip, now, windowSeconds)
  const kv = getKvBinding(env)

  let count
  let store = 'memory'

  if (kv) {
    try {
      count = await incrementWithKv(kv, key, windowSeconds)
      store = 'kv'
    } catch (error) {
      // KV 不可用（未绑定、配额、写入限频等）时退化到进程内计数。
      console.warn('Rate limit KV unavailable, falling back to in-memory counters:', error)
    }
  }

  if (typeof count !== 'number') {
    count = incrementInMemory(key, now, windowSeconds)
    store = 'memory'
  }

  const remaining = Math.max(limit - count, 0)
  const state = {
    limit,
    remaining,
    retryAfter: remaining === 0 ? getRetryAfterSeconds(now, windowSeconds) : 0,
    store,
    windowSeconds
  }

  return {
    response: count > limit ? createRateLimitResponse(state) : null,
    state
  }
}
