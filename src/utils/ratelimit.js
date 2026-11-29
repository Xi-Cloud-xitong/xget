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
 * 基于客户端 IP 的限流（Cloudflare Workers 版）。
 *
 * 客户端 IP 取 Workers 注入的 `CF-Connecting-IP`（Cloudflare 会覆盖客户端伪造值）。
 *
 * 存储按优先级三级降级，响应头 `X-RateLimit-Store` 会如实标明用的是哪一级：
 *
 * 1. `native` —— Cloudflare 原生 Rate Limiting binding（`env.RATE_LIMIT`）。
 *    wrangler.toml 里的 `[[ratelimits]]` 定义阈值，运行时调用
 *    `env.RATE_LIMIT.limit({ key })` 得到 `{ success }`。计数由 Cloudflare 在**每个 colo**
 *    本地维护、后台同步，不依赖任何自建存储，也没有 KV 的读写延迟问题 —— 这是 CF 上的首选。
 * 2. `kv` —— 旧的 `RATE_LIMIT_KV` 计数器（`rl:<ip>:<floor(now/60)>` 读-改-写）。
 *    **实测不可靠**：KV 最终一致，`get` 读不到刚 `put` 的值，每次读都是空 → 每次都从 0 加 1，
 *    计数永远停在 1，限流实际不生效。仅在没配原生 binding 且 KV 恰好可用时作为兜底，
 *    不能当作真正的限流。
 * 3. `memory` —— 进程内 `Map`（每个 isolate 一份）。最后兜底，跨 isolate/colo 不共享。
 *
 * 已知局限：
 * - 原生 binding 的计数**按 Cloudflare location 分别统计**，全球流量不会汇总成一个限额；
 *   官方文档明确说明它是"近似限流"，突发流量可能超过阈值。
 * - 原生 binding 的 `limit()` 只返回 `success`，**不返回剩余次数**，所以 `native` 模式下
 *   一律不发 `X-RateLimit-Remaining`（放行和 429 都不发，避免报一个编出来的数字）；
 *   `X-RateLimit-Limit` 仍然给出，取自配置，需与 wrangler.toml 的 `simple.limit` 一致。
 * - 原生 binding 不暴露窗口边界，429 的 `Retry-After` 按配置的窗口长度给保守值。
 * - 要跨 colo 的严格限额只能用 Durable Object；本模块按平台最优做法使用原生 binding。
 */

import { addSecurityHeaders } from './security.js'

/** 原生 Rate Limiting binding 名称（与 wrangler.toml 的 `name` 一致）。 */
const NATIVE_BINDING_NAME = 'RATE_LIMIT'

/** KV binding 名称（降级路径）。 */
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
 * 读取原生 Rate Limiting binding。
 * @param {Record<string, unknown>} env Workers 环境变量。
 * @returns {{ limit: Function } | null} 原生 binding 或 null。
 */
function getNativeLimiter(env) {
  const limiter = env && typeof env === 'object' ? env[NATIVE_BINDING_NAME] : null

  if (limiter && typeof /** @type {{ limit?: unknown }} */ (limiter).limit === 'function') {
    return /** @type {{ limit: Function }} */ (limiter)
  }

  return null
}

/**
 * 读取 KV binding（降级路径）。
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
 *
 * 注意：`native` 模式下真正的阈值由 wrangler.toml 的 `[[ratelimits]] simple` 决定，
 * 这里的值只用于 `X-RateLimit-Limit` 头与降级路径的计数窗口，两者必须保持一致。
 * @param {import('../config/index.js').ApplicationConfig} [config]
 * @returns {{ limit: number, windowSeconds: number }} Rate limit settings.
 */
function getRateLimitSettings(config) {
  const rateLimit = config && config.RATE_LIMIT ? config.RATE_LIMIT : {}
  const limit =
    Number.isInteger(rateLimit.MAX_REQUESTS) && rateLimit.MAX_REQUESTS > 0
      ? rateLimit.MAX_REQUESTS
      : DEFAULT_LIMIT
  const windowSeconds =
    Number.isInteger(rateLimit.WINDOW_SECONDS) && rateLimit.WINDOW_SECONDS > 0
      ? rateLimit.WINDOW_SECONDS
      : DEFAULT_WINDOW_SECONDS

  return { limit, windowSeconds }
}

/**
 * 计算降级路径（KV / 进程内）的固定窗口计数键。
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
 * 用 KV 自增计数器（读-改-写；KV 最终一致，计数只可能偏低，见文件头说明）。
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
 * 用进程内 Map 自增计数器（最后兜底）。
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
 * @param {{
 *   limit: number,
 *   retryAfter: number,
 *   store: string,
 *   windowSeconds: number
 * }} state 限流状态。
 * @returns {Response} 429 response.
 */
function createRateLimitResponse(state) {
  const body = JSON.stringify({
    error: 'Too Many Requests',
    limit: state.limit,
    retryAfter: state.retryAfter,
    store: state.store,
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
 *
 * `native` 模式拿不到剩余次数（binding 只返回 `success`），因此不发
 * `X-RateLimit-Remaining`；其余模式（kv / memory）会给出准确值。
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

  if (typeof state.remaining === 'number') {
    headers.set('X-RateLimit-Remaining', String(state.remaining))
  }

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

  // 一级：Cloudflare 原生 Rate Limiting binding（按 colo 计数，无存储依赖）。
  const nativeLimiter = getNativeLimiter(env)

  if (nativeLimiter) {
    try {
      const result = await nativeLimiter.limit({ key: ip })
      const allowed = !result || result.success !== false

      if (!allowed) {
        // 不给 remaining：binding 只返回 success，这里没有可信的剩余次数可报。
        const state = {
          limit,
          retryAfter: windowSeconds,
          store: 'native',
          windowSeconds
        }

        return { response: createRateLimitResponse(state), state }
      }

      return { response: null, state: { limit, store: 'native', windowSeconds } }
    } catch (error) {
      // binding 调用异常（例如本地 dev 未模拟）：继续降级。
      console.warn('Native rate limit binding failed, falling back:', error)
    }
  }

  // 二级：KV 计数器（最终一致，实测读不到刚写入的值，只能算兜底）。
  const key = buildRateLimitKey(ip, now, windowSeconds)
  const kv = getKvBinding(env)
  let count

  if (kv) {
    try {
      count = await incrementWithKv(kv, key, windowSeconds)
    } catch (error) {
      console.warn('Rate limit KV unavailable, falling back to in-memory counters:', error)
    }
  }

  let store = 'kv'

  // 三级：进程内 Map。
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
