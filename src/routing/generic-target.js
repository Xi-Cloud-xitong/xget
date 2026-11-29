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
 * Aliyun ESA generic pass-through routing: `/{scheme}/{host}/{path}`.
 *
 * This module is the ESA-only fallback that runs after every known platform
 * prefix (`/gh/`, `/npm/`, `/hf/`, ...) failed to match. The whole remainder of
 * the request URL, minus its leading slash, is treated as the target URL:
 *
 *   https://xget.example.com/https://github.com/a/b.zip?x=1
 *   -> https://github.com/a/b.zip?x=1
 *
 * The target is extracted from the raw `request.url` string on purpose: parsing
 * it with `URL.searchParams` and re-assembling the query would split the target
 * URL's own query string apart.
 */

import { createErrorResponse } from '../utils/security.js';

/**
 * Platform key used for generic pass-through requests.
 *
 * It intentionally does not exist in `PLATFORM_CATALOG`, so cache policy falls
 * back to its default branch and no platform path rewriting is applied.
 */
export const GENERIC_PLATFORM = 'generic';

/**
 * Private and reserved IPv4 ranges that must never be proxied.
 * @type {{ bits: number, network: string }[]}
 */
const BLOCKED_IPV4_RANGES = [
  { bits: 8, network: '0.0.0.0' },
  { bits: 8, network: '10.0.0.0' },
  { bits: 10, network: '100.64.0.0' },
  { bits: 8, network: '127.0.0.0' },
  { bits: 16, network: '169.254.0.0' },
  { bits: 12, network: '172.16.0.0' },
  { bits: 16, network: '192.168.0.0' }
];

/**
 * Hostnames that always resolve to the local node or an internal network.
 * @type {string[]}
 */
const BLOCKED_HOSTNAMES = ['localhost', 'localhost.localdomain', 'ip6-localhost', 'metadata'];

/**
 * Hostname suffixes that are reserved for local or internal name resolution.
 * @type {string[]}
 */
const BLOCKED_HOST_SUFFIXES = ['.local', '.localdomain', '.internal', '.localhost'];

/**
 * Converts a dotted IPv4 address into its unsigned 32-bit integer form.
 * @param {string} address Dotted IPv4 address.
 * @returns {number | null} Integer value, or null when the address is malformed.
 */
function ipv4ToInteger(address) {
  const parts = address.split('.');
  if (parts.length !== 4) {
    return null;
  }

  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }

    const octet = Number(part);
    if (octet > 255) {
      return null;
    }

    value = value * 256 + octet;
  }

  return value;
}

/**
 * Builds the network mask for a CIDR prefix length.
 * @param {number} bits Prefix length in bits.
 * @returns {number} Unsigned 32-bit mask.
 */
function prefixToMask(bits) {
  return bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
}

/**
 * Checks whether an IPv4 address falls into one of the blocked ranges.
 * @param {string} address Dotted IPv4 address.
 * @returns {boolean} True when the address is private or reserved.
 */
function isBlockedIpv4(address) {
  const addressInteger = ipv4ToInteger(address);
  if (addressInteger === null) {
    return false;
  }

  return BLOCKED_IPV4_RANGES.some(range => {
    const mask = prefixToMask(range.bits);
    const networkInteger = ipv4ToInteger(range.network);
    if (networkInteger === null) {
      return false;
    }

    return ((addressInteger & mask) >>> 0) === ((networkInteger & mask) >>> 0);
  });
}

/**
 * Checks whether an IPv6 address is loopback, unspecified, unique-local, or link-local.
 * @param {string} address IPv6 address without brackets.
 * @returns {boolean} True when the address is private or reserved.
 */
function isBlockedIpv6(address) {
  const normalized = address.toLowerCase();

  if (normalized === '::' || normalized === '::1') {
    return true;
  }

  // IPv4-mapped form, e.g. ::ffff:127.0.0.1 — validate the embedded IPv4 address.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized);
  if (mapped) {
    return isBlockedIpv4(mapped[1]);
  }

  // Hex IPv4-mapped form (::ffff:7f00:1) — rejected wholesale, only IPv4 uses it.
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(normalized)) {
    return true;
  }

  // fc00::/7 unique-local
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) {
    return true;
  }

  // fe80::/10 link-local
  return /^fe[89ab][0-9a-f]:/.test(normalized);
}

/**
 * Checks whether a hostname is a loopback, private, or reserved name.
 *
 * Note: a V8 isolate cannot resolve DNS (`dns` is a Node built-in and ESA does
 * not provide it), so a public hostname that resolves to a private address
 * cannot be detected here. Only literal addresses and reserved names are
 * rejected — the ESA edge network's own egress filtering remains the second line
 * of defence.
 * @param {string} hostname Hostname from a parsed URL.
 * @returns {string | null} Rejection reason, or null when the hostname is acceptable.
 */
function checkHostname(hostname) {
  const normalized = hostname.toLowerCase();

  if (!normalized) {
    return 'target host is empty';
  }

  if (BLOCKED_HOSTNAMES.includes(normalized)) {
    return `target host "${normalized}" is a loopback name`;
  }

  if (BLOCKED_HOST_SUFFIXES.some(suffix => normalized.endsWith(suffix))) {
    return `target host "${normalized}" uses a reserved internal suffix`;
  }

  // `URL.hostname` may or may not keep the brackets around an IPv6 literal.
  if (normalized.includes(':')) {
    const address = normalized.replace(/^\[|\]$/g, '');
    return isBlockedIpv6(address)
      ? `target host "${normalized}" is a private IPv6 address`
      : null;
  }

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalized)) {
    return isBlockedIpv4(normalized)
      ? `target host "${normalized}" is a private or reserved IPv4 address`
      : null;
  }

  return null;
}

/**
 * Validates a candidate target URL for generic routing.
 * @param {string} value Absolute target URL.
 * @returns {{ ok: true, url: URL } | { ok: false, reason: string }} Validation result.
 */
export function validateTargetUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'target is not a valid absolute URL' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: `protocol "${url.protocol}" is not allowed (http/https only)` };
  }

  if (url.username || url.password) {
    return { ok: false, reason: 'credentials in the target URL are not allowed' };
  }

  const hostnameReason = checkHostname(url.hostname);
  if (hostnameReason) {
    return { ok: false, reason: hostnameReason };
  }

  return { ok: true, url };
}

/**
 * Extracts the raw target URL from a generic `/{scheme}/{host}/{path}` request URL.
 *
 * The extraction works on the raw `request.url` string so that the target's own
 * query string survives untouched.
 * @param {string} requestUrl Full incoming request URL.
 * @returns {string | null} Target URL string, or null when the path is not a generic route.
 */
export function matchGenericTarget(requestUrl) {
  const raw = String(requestUrl || '');
  const schemeIndex = raw.indexOf('://');
  if (schemeIndex === -1) {
    return null;
  }

  const pathStart = raw.indexOf('/', schemeIndex + 3);
  if (pathStart === -1) {
    return null;
  }

  // Keep everything after the origin verbatim, including the target's query string.
  // Any `/<scheme>://` shape is treated as a generic route; schemes other than
  // http/https are then rejected with an explicit 403 instead of a bare 404.
  const rawPath = raw.slice(pathStart);
  if (!/^\/[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) {
    return null;
  }

  return rawPath.slice(1);
}

/**
 * Resolves a generic pass-through request into an upstream target.
 * @param {string} requestUrl Full incoming request URL.
 * @returns {{ cacheTargetUrl: string, platform: string, targetUrl: string }
 *   | { response: Response }
 *   | { unmatched: true }} Target metadata, a 403 response, or an unmatched marker.
 */
export function resolveGenericTarget(requestUrl) {
  const targetUrl = matchGenericTarget(requestUrl);
  if (!targetUrl) {
    return { unmatched: true };
  }

  const validation = validateTargetUrl(targetUrl);
  if (!validation.ok) {
    return {
      response: createErrorResponse(`Generic route rejected: ${validation.reason}`, 403, true)
    };
  }

  const normalizedTargetUrl = validation.url.href;
  return {
    cacheTargetUrl: normalizedTargetUrl,
    platform: GENERIC_PLATFORM,
    targetUrl: normalizedTargetUrl
  };
}

/**
 * Resolves a redirect `Location` value against the URL it was returned for and
 * validates the hop target.
 * @param {string} location `Location` header value.
 * @param {string} baseUrl URL the redirect was returned for.
 * @returns {{ ok: true, url: string } | { ok: false, reason: string }} Validation result.
 */
export function resolveRedirectTarget(location, baseUrl) {
  let resolved;
  try {
    resolved = new URL(location, baseUrl);
  } catch {
    return { ok: false, reason: 'redirect location is not a valid URL' };
  }

  const validation = validateTargetUrl(resolved.href);
  if (!validation.ok) {
    return { ok: false, reason: validation.reason };
  }

  return { ok: true, url: validation.url.href };
}
