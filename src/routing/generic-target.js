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
 * Generic `/{scheme}/{host}/{path}` target routing for the EdgeOne build.
 *
 * Any request whose path starts with `/http://` or `/https://` is treated as a
 * proxy request for the URL that follows the leading slash. Known platform
 * prefixes (`/gh/`, `/npm/`, `/hf/`, ...) are matched first by
 * `resolveTarget()`; this module only runs as the fallback for everything else.
 *
 * The target is always extracted from the raw `request.url` string so that the
 * upstream query string survives byte-for-byte. `URL.searchParams` is never
 * used to rebuild it.
 *
 * EdgeOne runs this code in the Edge Functions (V8 isolate) runtime, which has
 * no DNS resolver, so host validation can only inspect the literal host: IP
 * literals are checked against the reserved ranges, hostnames are checked
 * against the local/internal name patterns. Redirect hops are validated with
 * exactly the same rules because a public host may redirect into a private one.
 */

import { createErrorResponse } from '../utils/security.js'

/**
 * Platform key used for generic target requests in cache policy lookups.
 */
export const GENERIC_TARGET_PLATFORM = 'generic'

/**
 * Maximum number of redirect hops followed for a generic target.
 */
export const MAX_GENERIC_REDIRECTS = 3

/**
 * Internal marker set on redirect rejections so that the response is returned
 * as-is instead of being re-wrapped as an upstream error.
 */
export const GENERIC_REJECTION_HEADER = 'X-Xget-Generic-Rejection'

// 任何 `<scheme>://` 形态都当作通用路由候选，再由 validateGenericTargetUrl 拒绝
// 非 http(s) 的协议并返回 403。只匹配 https? 会把 /ftp://... 当成普通未知路径
// 返回 404，与另外两个分支（明确 403）行为不一致。
const GENERIC_PATH_PREFIX_PATTERN = /^\/[a-z][a-z0-9+.-]*:\/\//i
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const BLOCKED_HOSTNAMES = new Set(['localhost'])
const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal']

/**
 * Parses a dotted-quad IPv4 literal.
 * @param {string} hostname Hostname taken from a parsed URL.
 * @returns {number[] | null} Four octets, or null when the value is not an IPv4 literal.
 */
function parseIpv4Address(hostname) {
  const parts = hostname.split('.')
  if (parts.length !== 4) {
    return null
  }

  const octets = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null
    }

    const value = Number(part)
    if (value > 255) {
      return null
    }

    octets.push(value)
  }

  return octets
}

/**
 * Matches an IPv4 literal against the reserved ranges that must never be proxied.
 * @param {number[]} octets Four IPv4 octets.
 * @returns {string | null} Blocked CIDR block, or null when the address is public.
 */
function getBlockedIpv4Range(octets) {
  const [first, second] = octets

  if (first === 0) {
    return '0.0.0.0/8'
  }

  if (first === 10) {
    return '10.0.0.0/8'
  }

  if (first === 127) {
    return '127.0.0.0/8'
  }

  if (first === 169 && second === 254) {
    return '169.254.0.0/16'
  }

  if (first === 172 && second >= 16 && second <= 31) {
    return '172.16.0.0/12'
  }

  if (first === 192 && second === 168) {
    return '192.168.0.0/16'
  }

  if (first === 100 && second >= 64 && second <= 127) {
    return '100.64.0.0/10'
  }

  return null
}

/**
 * Matches an IPv6 literal against the reserved ranges that must never be proxied.
 * @param {string} address IPv6 literal without surrounding brackets.
 * @returns {string | null} Blocked CIDR block, or null when the address is public.
 */
function getBlockedIpv6Range(address) {
  const normalized = address.toLowerCase()

  if (normalized === '::' || normalized === '::1') {
    return '::1/128'
  }

  // `::ffff:127.0.0.1` (dotted) and `::ffff:7f00:1` (hex, the form URL
  // normalization produces) are both IPv4-mapped addresses.
  const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized)
  if (mappedDotted) {
    const octets = parseIpv4Address(mappedDotted[1])
    return octets ? getBlockedIpv4Range(octets) : null
  }

  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized)
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1], 16)
    const low = Number.parseInt(mappedHex[2], 16)
    return getBlockedIpv4Range([high >> 8, high & 0xff, low >> 8, low & 0xff])
  }

  const firstGroup = normalized.split(':', 1)[0]

  // fc00::/7 -> fc00 .. fdff
  if (/^f[cd][0-9a-f]{2}$/.test(firstGroup)) {
    return 'fc00::/7'
  }

  // fe80::/10 -> fe80 .. febf
  if (/^fe[89ab][0-9a-f]$/.test(firstGroup)) {
    return 'fe80::/10'
  }

  return null
}

/**
 * Checks whether a target hostname resolves into a private or reserved space.
 * @param {string} hostname Hostname as reported by `URL#hostname` (IPv6 keeps its brackets).
 * @returns {{ blocked: boolean, reason?: string }} Blocking decision and the reason to report.
 */
function checkHostname(hostname) {
  const normalized = hostname.toLowerCase()
  if (!normalized) {
    return { blocked: true, reason: 'target URL has no host' }
  }

  const isBracketed = normalized.startsWith('[') && normalized.endsWith(']')
  const bareHostname = isBracketed ? normalized.slice(1, -1) : normalized

  if (bareHostname.includes(':')) {
    const blockedRange = getBlockedIpv6Range(bareHostname)
    return blockedRange
      ? { blocked: true, reason: `target host ${hostname} is in reserved range ${blockedRange}` }
      : { blocked: false }
  }

  if (
    BLOCKED_HOSTNAMES.has(bareHostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some(suffix => bareHostname.endsWith(suffix))
  ) {
    return { blocked: true, reason: `target host ${hostname} is a local hostname` }
  }

  const octets = parseIpv4Address(bareHostname)
  if (octets) {
    const blockedRange = getBlockedIpv4Range(octets)
    return blockedRange
      ? { blocked: true, reason: `target host ${hostname} is in reserved range ${blockedRange}` }
      : { blocked: false }
  }

  return { blocked: false }
}

/**
 * Validates a generic target URL before it is proxied.
 * @param {string} value Absolute target URL.
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }} Validation result.
 */
export function validateGenericTargetUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, reason: 'target URL is empty' }
  }

  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, reason: 'target URL is not a valid absolute URL' }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `protocol ${parsed.protocol} is not allowed` }
  }

  const hostCheck = checkHostname(parsed.hostname)
  if (hostCheck.blocked) {
    return { ok: false, reason: hostCheck.reason || 'target host is not allowed' }
  }

  return { ok: true, url: parsed }
}

/**
 * Extracts the generic target URL from a raw request URL.
 *
 * Only string operations are used: `request.url` is sliced after the first path
 * separator, and the leading `/` of `/https://...` is dropped. The remainder
 * (including its query string) is handed to the upstream untouched.
 * @param {string} requestUrl Raw `request.url` value.
 * @returns {string | null} Target URL, or null when the path is not a generic target.
 */
export function extractGenericTargetUrl(requestUrl) {
  if (typeof requestUrl !== 'string') {
    return null
  }

  const schemeEnd = requestUrl.indexOf('://')
  if (schemeEnd === -1) {
    return null
  }

  const pathStart = requestUrl.indexOf('/', schemeEnd + 3)
  if (pathStart === -1) {
    return null
  }

  const pathAndQuery = requestUrl.slice(pathStart)
  if (!GENERIC_PATH_PREFIX_PATTERN.test(pathAndQuery)) {
    return null
  }

  return pathAndQuery.slice(1)
}

/**
 * Builds the JSON 403 response used when a generic target (or a redirect hop) is rejected.
 * @param {string} reason Human readable rejection reason.
 * @returns {Response} 403 response with a JSON body describing the reason.
 */
export function createGenericRejectionResponse(reason) {
  return createErrorResponse(`Generic target rejected: ${reason}`, 403, true)
}

/**
 * Builds a rejection response for a redirect hop that failed validation.
 * @param {string} reason Human readable rejection reason.
 * @returns {Response} 403 response tagged with {@link GENERIC_REJECTION_HEADER}.
 */
function createRedirectRejectionResponse(reason) {
  const response = createGenericRejectionResponse(reason)
  const headers = new Headers(response.headers)
  headers.set(GENERIC_REJECTION_HEADER, '1')

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

/**
 * Resolves a generic target request, falling back to the response produced by
 * platform routing when the request is not a generic one.
 * @param {string} requestUrl Raw `request.url` value.
 * @param {Response} fallbackResponse Response to use when the request is not generic.
 * @returns {{
 *   cacheTargetUrl: string,
 *   platform: string,
 *   targetPath: string,
 *   targetUrl: string
 * } | { response: Response }} Target metadata or the response to return instead.
 */
export function resolveGenericFallback(requestUrl, fallbackResponse) {
  const targetUrl = extractGenericTargetUrl(requestUrl)
  if (targetUrl === null) {
    return { response: fallbackResponse }
  }

  const validation = validateGenericTargetUrl(targetUrl)
  if (!validation.ok) {
    return { response: createGenericRejectionResponse(validation.reason) }
  }

  return {
    // The raw target string is kept verbatim: no URL reconstruction happens here.
    cacheTargetUrl: targetUrl,
    platform: GENERIC_TARGET_PLATFORM,
    targetPath: validation.url.pathname,
    targetUrl
  }
}

/**
 * Follows upstream redirects for a generic target, validating every hop.
 *
 * EdgeOne performs the initial `fetch` with `redirect: 'manual'` for generic
 * targets so that a public host cannot bounce the proxy into a private one.
 * Credentials are dropped whenever a hop leaves the current origin, and a
 * redirect chain longer than {@link MAX_GENERIC_REDIRECTS} is refused instead of
 * being handed to the client unvalidated.
 * @param {{
 *   fetchOptions: RequestInit,
 *   response: Response,
 *   targetUrl: string
 * }} options Initial response and the fetch options used to obtain it.
 * @returns {Promise<Response>} Final response, or a 403 rejection response.
 */
export async function followGenericRedirects({ fetchOptions, response, targetUrl }) {
  let currentResponse = response
  let currentUrl = targetUrl
  let hops = 0

  while (REDIRECT_STATUSES.has(currentResponse.status) && hops < MAX_GENERIC_REDIRECTS) {
    const location = currentResponse.headers.get('Location')
    if (!location) {
      return currentResponse
    }

    let nextUrl
    try {
      nextUrl = new URL(location, currentUrl).href
    } catch {
      return createRedirectRejectionResponse('redirect target is not a valid URL')
    }

    const validation = validateGenericTargetUrl(nextUrl)
    if (!validation.ok) {
      return createRedirectRejectionResponse(
        `redirect hop ${hops + 1} blocked: ${validation.reason}`
      )
    }

    const method = (fetchOptions.method || 'GET').toUpperCase()
    const preservesMethod = currentResponse.status === 307 || currentResponse.status === 308

    if (preservesMethod && fetchOptions.body != null) {
      // A streamed request body cannot be replayed, so the redirect is returned as is.
      return currentResponse
    }

    const headers = new Headers(fetchOptions.headers)
    if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
      headers.delete('Authorization')
      headers.delete('Cookie')
      headers.delete('Proxy-Authorization')
    }

    /** @type {RequestInit} */
    const nextOptions = {
      ...fetchOptions,
      body: undefined,
      headers,
      method: preservesMethod ? method : 'GET',
      redirect: 'manual'
    }

    if (!preservesMethod && method !== 'GET' && method !== 'HEAD') {
      headers.delete('Content-Type')
      headers.delete('Content-Length')
    }

    hops += 1
    currentResponse = await fetch(nextUrl, nextOptions)
    currentUrl = nextUrl
  }

  if (REDIRECT_STATUSES.has(currentResponse.status)) {
    return createRedirectRejectionResponse(
      `too many redirects (limit ${MAX_GENERIC_REDIRECTS} hops)`
    )
  }

  return currentResponse
}
