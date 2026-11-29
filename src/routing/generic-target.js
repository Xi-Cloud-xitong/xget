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
 * 通用路由：`/{scheme}/{host}/{path}` → 把首个 `/` 之后的整段当作目标 URL 转发。
 *
 * Cloudflare Workers 专属实现要点：
 * - Workers 单次执行没有"子请求"硬性上限（免费版 50 / 付费版 10000），
 *   所以重定向不用依赖 `redirect: 'follow'` 的隐式跟随，而是手动逐跳跟随并逐跳校验，
 *   最多 3 跳；
 * - 目标 URL 一律从 `request.url` 的原始字符串上剥前缀，**不**用 `URL.searchParams` 重组，
 *   否则目标 URL 自带的 query 会被拆坏。
 *
 * 已知限制：Workers 运行时没有 DNS 解析 API，因此只能拦字面量形式的私网地址；
 * 域名解析到私网（DNS rebinding）无法在这一层识别，需要靠 Cloudflare 侧的网络策略兜底。
 */

import { createErrorResponse } from '../utils/security.js'

/** 通用路由的匹配前缀：请求路径以 `/http://` 或 `/https://` 开头。 */
const GENERIC_TARGET_PATTERN = /^\/https?:\/\//i

/** 形如 `/{scheme}://...` 的路径：命中它但没命中上面的前缀，说明用了不支持的协议。 */
const SCHEME_LIKE_PATTERN = /^\/[a-z][a-z0-9+.-]*:\/\//i

/** 通用路由使用的平台标识，用于缓存策略与日志区分。 */
export const GENERIC_PLATFORM = 'generic'

/** 手动跟随重定向的最大跳数。 */
const MAX_REDIRECT_HOPS = 3

/** 需要跟随的重定向状态码。 */
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

/** 一律拒绝的主机名。 */
const BLOCKED_HOSTNAMES = new Set(['localhost'])

/** 一律拒绝的主机名后缀。 */
const BLOCKED_HOSTNAME_SUFFIXES = ['.local', '.internal', '.localhost']

/**
 * 私网/保留 IPv4 网段，元素为 [网络地址八位组, 前缀长度]。
 * @type {Array<[number[], number]>}
 */
const BLOCKED_IPV4_RANGES = [
  [[127, 0, 0, 0], 8],
  [[10, 0, 0, 0], 8],
  [[172, 16, 0, 0], 12],
  [[192, 168, 0, 0], 16],
  [[169, 254, 0, 0], 16],
  [[100, 64, 0, 0], 10],
  [[0, 0, 0, 0], 8]
]

/**
 * 取 `request.url` 中未经归一化的原始路径部分（含 query）。
 * @param {Request} request
 * @returns {string} 原始路径，例如 `/https://github.com/a/b.zip?x=1`。
 */
function getRawPath(request) {
  const rawUrl = typeof request?.url === 'string' ? request.url : ''
  const schemeIndex = rawUrl.indexOf('://')

  if (schemeIndex === -1) {
    return ''
  }

  const pathStart = rawUrl.indexOf('/', schemeIndex + 3)
  return pathStart === -1 ? '/' : rawUrl.slice(pathStart)
}

/**
 * 判断请求是否命中通用路由前缀。
 * @param {Request} request
 * @returns {boolean} True when the request path starts with `/http://` or `/https://`.
 */
export function isGenericTargetRequest(request) {
  return GENERIC_TARGET_PATTERN.test(getRawPath(request))
}

/**
 * 判断 IPv4 字面量是否落在私网/保留网段内。
 * @param {string} hostname 点分十进制主机名。
 * @returns {boolean} True when the address is blocked.
 */
function isBlockedIpv4(hostname) {
  const parts = hostname.split('.')

  if (parts.length !== 4) {
    return false
  }

  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))

  if (octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false
  }

  const value = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0

  return BLOCKED_IPV4_RANGES.some(([network, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    const networkValue = ((network[0] << 24) | (network[1] << 16) | (network[2] << 8) | network[3]) >>> 0
    return (value & mask) === (networkValue & mask)
  })
}

/**
 * 把 IPv6 字面量展开成 8 个 16 位分组。
 * @param {string} hostname 可能带方括号的 IPv6 主机名。
 * @returns {number[] | null} 8 个分组，无法解析时返回 null。
 */
function parseIpv6Groups(hostname) {
  let address = hostname

  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1)
  }

  if (!address.includes(':')) {
    return null
  }

  // 兼容内嵌 IPv4 的写法，例如 ::ffff:127.0.0.1
  const lastColon = address.lastIndexOf(':')
  const tail = address.slice(lastColon + 1)

  if (tail.includes('.')) {
    const embedded = tail.split('.').map(Number)

    if (embedded.length !== 4 || embedded.some(octet => !Number.isInteger(octet) || octet > 255)) {
      return null
    }

    const high = ((embedded[0] << 8) | embedded[1]).toString(16)
    const low = ((embedded[2] << 8) | embedded[3]).toString(16)
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`
  }

  const [head, tailPart] = address.split('::')
  const headGroups = head ? head.split(':').filter(Boolean) : []
  const tailGroups = tailPart ? tailPart.split(':').filter(Boolean) : []

  let groups

  if (tailPart === undefined) {
    groups = headGroups
  } else {
    const fill = 8 - headGroups.length - tailGroups.length

    if (fill < 0) {
      return null
    }

    groups = [...headGroups, ...new Array(fill).fill('0'), ...tailGroups]
  }

  if (groups.length !== 8) {
    return null
  }

  const parsed = groups.map(group => (/^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN))

  return parsed.some(group => Number.isNaN(group)) ? null : parsed
}

/**
 * 判断 IPv6 字面量是否属于回环、未指定、唯一本地或链路本地地址。
 * @param {string} hostname IPv6 主机名。
 * @returns {boolean} True when the address is blocked (unparseable literals are blocked too).
 */
function isBlockedIpv6(hostname) {
  const groups = parseIpv6Groups(hostname)

  // 解析不了就按可疑处理，避免绕过校验。
  if (!groups) {
    return true
  }

  const [first] = groups
  const isUnspecifiedOrLoopback =
    groups.slice(0, 7).every(group => group === 0) && (groups[7] === 0 || groups[7] === 1)

  if (isUnspecifiedOrLoopback) {
    return true
  }

  // fc00::/7 唯一本地地址
  if ((first & 0xfe00) === 0xfc00) {
    return true
  }

  // fe80::/10 链路本地地址
  if ((first & 0xffc0) === 0xfe80) {
    return true
  }

  // ::ffff:0:0/96 IPv4 映射地址，按内嵌的 IPv4 判定
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    const mapped = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]
    return isBlockedIpv4(mapped.join('.'))
  }

  return false
}

/**
 * 判断主机名是否指向私网/保留地址。
 * @param {string} rawHostname `URL.hostname` 的原始值。
 * @returns {boolean} True when the hostname must be rejected.
 */
function isBlockedHostname(rawHostname) {
  // 末尾的点等价于同一主机名（`localhost.` 与 `localhost` 相同），先去掉再判定。
  const hostname = String(rawHostname || '')
    .toLowerCase()
    .replace(/\.$/, '')

  if (!hostname) {
    return true
  }

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    return true
  }

  if (BLOCKED_HOSTNAME_SUFFIXES.some(suffix => hostname.endsWith(suffix))) {
    return true
  }

  if (hostname.startsWith('[') || hostname.includes(':')) {
    return isBlockedIpv6(hostname)
  }

  return isBlockedIpv4(hostname)
}

/**
 * 校验一个通用路由目标 URL（首跳与每一跳重定向都走这里）。
 * @param {string} rawTarget 待校验的目标 URL。
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }} Validation result.
 */
export function validateGenericTargetUrl(rawTarget) {
  let target

  try {
    target = new URL(rawTarget)
  } catch {
    return { ok: false, reason: 'Target is not a valid absolute URL' }
  }

  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { ok: false, reason: `Protocol "${target.protocol}" is not allowed (http/https only)` }
  }

  if (isBlockedHostname(target.hostname)) {
    return {
      ok: false,
      reason: `Target host "${target.hostname}" is a private, loopback or reserved address`
    }
  }

  return { ok: true, url: target }
}

/**
 * 构造拒绝响应的 403 JSON 体。
 * @param {string} reason 拒绝原因。
 * @returns {Response} 403 JSON response.
 */
export function createBlockedTargetResponse(reason) {
  return createErrorResponse(reason, 403, true)
}

/**
 * 解析通用路由目标；未命中前缀时返回 null，交给调用方继续走原有逻辑。
 * @param {Request} request
 * @returns {{
 *   cacheTargetUrl: string,
 *   platform: string,
 *   targetPath: string,
 *   targetUrl: string
 * } | { response: Response } | null} Generic target metadata, a rejection response, or null.
 */
export function resolveGenericTarget(request) {
  const rawPath = getRawPath(request)

  if (!GENERIC_TARGET_PATTERN.test(rawPath)) {
    // 只有 http/https 前缀才算通用路由；其它协议形态直接给出明确原因，而不是回落到落地页。
    if (SCHEME_LIKE_PATTERN.test(rawPath)) {
      const scheme = rawPath.slice(1).split('://', 1)[0]
      return {
        response: createBlockedTargetResponse(
          `Protocol "${scheme}:" is not allowed (http/https only)`
        )
      }
    }

    return null
  }

  // 去掉首个 `/` 后的整段即目标 URL（含目标自带的 query）。
  const validation = validateGenericTargetUrl(rawPath.slice(1))

  if (!validation.ok) {
    return { response: createBlockedTargetResponse(validation.reason) }
  }

  const { url: target } = validation

  // 片段（`#...`）本来就不会发给上游，去掉以免同一资源出现多个缓存键。
  if (target.hash) {
    target.hash = ''
  }

  const targetUrl = target.href

  return {
    cacheTargetUrl: targetUrl,
    platform: GENERIC_PLATFORM,
    targetPath: target.pathname,
    targetUrl
  }
}

/**
 * 构造下一跳的请求头；跨主机时丢掉凭据，避免把 Authorization/Cookie 送给第三方。
 * @param {Headers | Record<string, string> | undefined} headers 当前请求头。
 * @param {string} fromUrl 当前地址。
 * @param {string} toUrl 下一跳地址。
 * @returns {Headers} Headers for the redirect request.
 */
function buildRedirectHeaders(headers, fromUrl, toUrl) {
  const nextHeaders = new Headers(headers || undefined)

  if (new URL(fromUrl).origin !== new URL(toUrl).origin) {
    nextHeaders.delete('Authorization')
    nextHeaders.delete('Cookie')
    nextHeaders.delete('Proxy-Authorization')
  }

  return nextHeaders
}

/**
 * 手动跟随通用路由的重定向，每一跳都重新做私网校验，最多 3 跳。
 *
 * 仅用于 GET/HEAD：其它方法可能带请求体，而请求体流在第一次 fetch 后已被消费，
 * 无法安全重放，调用方应直接把 3xx 返回给客户端。
 * @param {{
 *   fetchOptions: RequestInit,
 *   response: Response,
 *   targetUrl: string
 * }} options
 * @returns {Promise<{ blocked: string | null, response: Response }>} Final response, or a 403 when a hop is rejected.
 */
export async function followGenericRedirects({ fetchOptions, response, targetUrl }) {
  let currentResponse = response
  let currentUrl = targetUrl

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    if (!REDIRECT_STATUS_CODES.has(currentResponse.status)) {
      break
    }

    const location = currentResponse.headers.get('Location')

    if (!location) {
      break
    }

    let nextUrl

    try {
      nextUrl = new URL(location, currentUrl).href
    } catch {
      break
    }

    const validation = validateGenericTargetUrl(nextUrl)

    if (!validation.ok) {
      return {
        blocked: validation.reason,
        response: createBlockedTargetResponse(`Redirect blocked: ${validation.reason}`)
      }
    }

    currentResponse = await fetch(validation.url.href, {
      ...fetchOptions,
      headers: buildRedirectHeaders(fetchOptions.headers, currentUrl, validation.url.href),
      redirect: 'manual'
    })
    currentUrl = validation.url.href
  }

  // 跳满 3 次仍在重定向：直接报错，既不把上游 3xx 透出去（客户端会绕过本服务），
  // 也不触发上层重试风暴。
  if (REDIRECT_STATUS_CODES.has(currentResponse.status) && currentResponse.headers.get('Location')) {
    return {
      blocked: `More than ${MAX_REDIRECT_HOPS} redirects`,
      response: createErrorResponse(`Too many redirects (max ${MAX_REDIRECT_HOPS})`, 502, true)
    }
  }

  return { blocked: null, response: currentResponse }
}
