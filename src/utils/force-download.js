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
 * Forced-download response headers for the EdgeOne build.
 *
 * Proxied resources are delivered as file downloads instead of being rendered
 * by the browser. Two modes are supported through the `FORCE_DOWNLOAD`
 * environment variable:
 *
 * - `strict` (default): every proxied response becomes `attachment`.
 * - `html`: only `text/html` and `application/xhtml+xml` responses are forced,
 *   everything else keeps the upstream disposition.
 *
 * Content type is judged on the final upstream response, i.e. after Xget has
 * followed the redirect chain itself, so a 302 into a login or consent page is
 * classified by the document that is actually delivered.
 */

/**
 * Accepted values of the `FORCE_DOWNLOAD` environment variable.
 */
export const FORCE_DOWNLOAD_MODES = ['strict', 'html']

const DEFAULT_FORCE_DOWNLOAD_MODE = 'strict'
const HTML_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml'])

/**
 * Normalizes the `FORCE_DOWNLOAD` environment value.
 * @param {unknown} value Raw environment value.
 * @returns {'strict' | 'html'} Normalized mode, defaulting to `strict`.
 */
export function normalizeForceDownloadMode(value) {
  if (typeof value !== 'string') {
    return DEFAULT_FORCE_DOWNLOAD_MODE
  }

  const normalized = value.trim().toLowerCase()
  return FORCE_DOWNLOAD_MODES.includes(normalized)
    ? /** @type {'strict' | 'html'} */ (normalized)
    : DEFAULT_FORCE_DOWNLOAD_MODE
}

/**
 * Checks whether a response content type is an HTML document.
 * @param {string} contentType Raw `Content-Type` header value.
 * @returns {boolean} True for `text/html` and `application/xhtml+xml` (parameters ignored).
 */
export function isHtmlContentType(contentType) {
  if (typeof contentType !== 'string' || contentType === '') {
    return false
  }

  return HTML_CONTENT_TYPES.has(contentType.split(';', 1)[0].trim().toLowerCase())
}

/**
 * Derives a download filename from a target URL.
 *
 * The last non-empty path segment is used, and the host is used when the URL
 * has no path segments at all (for example a site root). Control characters,
 * quotes and path separators are replaced so the value can be embedded in a
 * `Content-Disposition` header safely.
 * @param {string} targetUrl Upstream target URL.
 * @returns {string} Safe download filename.
 */
export function buildDownloadFilename(targetUrl) {
  let lastSegment = ''
  let fallback = 'download'

  try {
    const parsed = new URL(targetUrl)
    fallback = parsed.hostname || fallback

    const segments = parsed.pathname.split('/').filter(Boolean)
    lastSegment = segments.length ? segments[segments.length - 1] : ''
  } catch {
    const segments = String(targetUrl || '').split(/[?#]/, 1)[0].split('/').filter(Boolean)
    lastSegment = segments.length ? segments[segments.length - 1] : ''
  }

  let decoded = lastSegment
  try {
    decoded = decodeURIComponent(lastSegment)
  } catch {
    decoded = lastSegment
  }

  const sanitized = decoded
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/["\\/]/g, '_')
    .trim()

  return sanitized || fallback
}

/**
 * Builds a `Content-Disposition` value for a filename.
 *
 * An ASCII-only fallback is always emitted, and `filename*` carries the exact
 * UTF-8 name when the filename contains non-ASCII characters.
 * @param {string} filename Download filename.
 * @returns {string} `Content-Disposition` header value.
 */
export function buildContentDisposition(filename) {
  const asciiFallback = filename.replace(/[^\u0020-\u007e]/g, '_').replace(/["\\]/g, '_')
  const disposition = `attachment; filename="${asciiFallback}"`

  if (/[^\u0020-\u007e]/.test(filename)) {
    return `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`
  }

  return disposition
}

/**
 * Applies forced-download headers to a response header set.
 *
 * `nosniff` is always set. HTML documents are downgraded to
 * `application/octet-stream` and lose `Content-Encoding`, so a browser that
 * decompresses the body still cannot render it as a document.
 * @param {Headers} headers Response headers to mutate.
 * @param {string} targetUrl Upstream target URL used to derive the filename.
 * @param {unknown} [mode] `FORCE_DOWNLOAD` mode (`strict` or `html`).
 * @returns {Headers} The same headers object.
 */
export function applyForceDownload(headers, targetUrl, mode) {
  headers.set('X-Content-Type-Options', 'nosniff')

  const normalizedMode = normalizeForceDownloadMode(mode)
  const htmlResponse = isHtmlContentType(headers.get('Content-Type') || '')

  if (normalizedMode === 'html' && !htmlResponse) {
    return headers
  }

  headers.set('Content-Disposition', buildContentDisposition(buildDownloadFilename(targetUrl)))

  if (htmlResponse) {
    headers.set('Content-Type', 'application/octet-stream')
    headers.delete('Content-Encoding')
  }

  return headers
}
