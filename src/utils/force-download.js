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
 * Forced-download response headers.
 *
 * Every proxied resource is served as an attachment so that a browser saves it
 * instead of rendering it. HTML is rewritten to `application/octet-stream`
 * because the most common failure mode is an upstream that answers with a login
 * or consent page: without the rewrite the browser would still render it.
 *
 * The content type inspected here is always the one of the *final* hop, because
 * ESA redirect following happens in `src/upstream/fetch-upstream.js` before the
 * response reaches this module.
 */

/** Supported `FORCE_DOWNLOAD` modes. */
export const FORCE_DOWNLOAD_MODES = ['strict', 'html'];

/** Mode used when `FORCE_DOWNLOAD` is missing or invalid. */
export const DEFAULT_FORCE_DOWNLOAD_MODE = 'strict';

/** Content types that are treated as "rendered by a browser". */
const HTML_CONTENT_TYPE_PATTERN = /^(?:text\/html|application\/xhtml\+xml)\b/i;

/** Maximum filename length kept in `Content-Disposition`. */
const MAX_FILENAME_LENGTH = 150;

/**
 * Normalizes the configured forced-download mode.
 * @param {unknown} value Raw `FORCE_DOWNLOAD` value.
 * @returns {'strict' | 'html'} Normalized mode (`strict` when unknown).
 */
export function resolveForceDownloadMode(value) {
  if (typeof value !== 'string') {
    return DEFAULT_FORCE_DOWNLOAD_MODE;
  }

  const normalized = value.trim().toLowerCase();
  return FORCE_DOWNLOAD_MODES.includes(normalized) ? normalized : DEFAULT_FORCE_DOWNLOAD_MODE;
}

/**
 * Checks whether a content type is an HTML document.
 * @param {string} contentType Upstream `Content-Type` header value.
 * @returns {boolean} True when the value is HTML or XHTML.
 */
export function isHtmlContentType(contentType) {
  return HTML_CONTENT_TYPE_PATTERN.test(String(contentType || '').trim());
}

/**
 * Removes characters that would break or confuse `Content-Disposition`.
 * @param {string} value Candidate filename.
 * @returns {string} Sanitized filename.
 */
function sanitizeFilename(value) {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned) {
    return 'download';
  }

  return cleaned.length > MAX_FILENAME_LENGTH ? cleaned.slice(0, MAX_FILENAME_LENGTH) : cleaned;
}

/**
 * Decodes a percent-encoded path segment, falling back to the raw segment.
 * @param {string} segment Raw path segment.
 * @returns {string} Decoded segment.
 */
function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Derives the download filename from the target URL.
 *
 * The last path segment is used; when the target has no usable segment (bare
 * host, trailing slash on the root) the hostname is used instead.
 * @param {string} targetUrl Upstream target URL.
 * @returns {string} Filename for `Content-Disposition`.
 */
export function getDownloadFilename(targetUrl) {
  const raw = String(targetUrl || '');
  let pathname = '';
  let hostname = '';

  try {
    const parsed = new URL(raw);
    pathname = parsed.pathname;
    hostname = parsed.hostname;
  } catch {
    pathname = raw.split('#')[0].split('?')[0];
  }

  const segment = pathname.split('/').filter(Boolean).pop() || '';
  const candidate = segment ? decodeSegment(segment) : hostname;

  return sanitizeFilename(candidate || 'download');
}

/**
 * Builds the `Content-Disposition` value for a filename.
 *
 * A plain quoted `filename` is always emitted. When the name is not pure ASCII
 * an RFC 5987 `filename*` parameter is appended so the original name survives.
 * @param {string} filename Download filename.
 * @returns {string} `Content-Disposition` header value.
 */
export function buildContentDisposition(filename) {
  const asciiName = filename.replace(/[^\x20-\x7e]/g, '_');
  const base = `attachment; filename="${asciiName}"`;

  if (asciiName === filename) {
    return base;
  }

  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );

  return `${base}; filename*=UTF-8''${encoded}`;
}

/**
 * Applies forced-download headers to a response header set.
 *
 * In `strict` mode every response becomes an attachment. In `html` mode only
 * HTML responses do, which keeps JSON/archive content types untouched.
 * @param {Headers} headers Response headers (mutated in place).
 * @param {{ mode?: unknown, targetUrl: string }} options Forced-download options.
 * @returns {Headers} The same headers object.
 */
export function applyForceDownload(headers, { mode, targetUrl }) {
  const resolvedMode = resolveForceDownloadMode(mode);
  const isHtml = isHtmlContentType(headers.get('Content-Type') || '');

  if (resolvedMode === 'html' && !isHtml) {
    return headers;
  }

  headers.set('Content-Disposition', buildContentDisposition(getDownloadFilename(targetUrl)));

  if (isHtml) {
    // The body is still the HTML the upstream sent, but the browser must treat
    // it as an opaque blob: otherwise a 302 -> login page chain renders as a
    // web page even though it was "downloaded".
    headers.set('Content-Type', 'application/octet-stream');
    headers.delete('Content-Encoding');
  }

  headers.set('X-Content-Type-Options', 'nosniff');

  return headers;
}
