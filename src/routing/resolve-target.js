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

import { SORTED_PLATFORMS } from './platform-index.js';
import { transformPath } from './platform-transformers.js';
import { normalizeRegistryApiPath } from '../protocols/docker.js';
import { shouldVaryCacheByOrigin } from '../upstream/cache-policy.js';
import { renderTodayOverview } from '../utils/stats.js';
import { addSecurityHeaders, createErrorResponse } from '../utils/security.js';

export const HOME_PAGE_URL = 'https://github.com/xixu-me/Xget';

/**
 * Upstream project this build is derived from.
 */
export const ORIGINAL_PROJECT_URL = HOME_PAGE_URL;

/**
 * Default `SOURCE_URL` of this EdgeOne build; deployments should point it at the
 * exact commit that is running.
 */
export const DEFAULT_SOURCE_URL = 'https://github.com/Xi-Cloud-xitong/xget/tree/405fa6bf1bdc9fa9f0797b5167fbae4cf52577ab';

/**
 * Default service name shown on the landing page.
 */
export const DEFAULT_SITE_NAME = 'Xget';

/**
 * Example upstream URL used in the landing page usage sample.
 */
export const HOMEPAGE_EXAMPLE_TARGET = 'https://github.com/user/repo/archive/main.zip';

/**
 * Escapes a value for embedding in HTML text and attribute values.
 * @param {string} value Raw value.
 * @returns {string} HTML-escaped value.
 */
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Reads a trimmed string from the environment.
 * @param {unknown} value Environment value.
 * @returns {string | null} Trimmed value, or null when empty or not a string.
 */
function readEnvString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * Creates the `GET /` landing page.
 *
 * EdgeOne serves this page instead of redirecting to GitHub. The page is fully
 * self-contained (inline CSS only, no external fonts, scripts or images) and
 * states the AGPL-3.0 license together with the links the license requires.
 * The "today" overview is passed in by the caller (`today`): the homepage
 * renderer itself never touches KV or any storage.
 * @param {Record<string, unknown>} [env] EdgeOne environment variables.
 * @param {URL} [url] Request URL used to render the usage example.
 * @param {{ bytes: number | null, persistent: boolean, requests: number | null } | null} [today] Pre-fetched today overview.
 * @returns {Response} HTML landing page response.
 */
export function createHomepage(env = {}, url, today = null) {
  const configuredSourceUrl = readEnvString(env.SOURCE_URL);
  const siteName = readEnvString(env.SITE_NAME) || DEFAULT_SITE_NAME;
  const sourceUrl = configuredSourceUrl || DEFAULT_SOURCE_URL;
  const sourceHint = configuredSourceUrl
    ? ''
    : '\n      <span class="tag">(set SOURCE_URL to the commit of this build)</span>';
  const host = url && url.host ? url.host : 'your-domain.example';
  const usageExample = `https://${host}/${HOMEPAGE_EXAMPLE_TARGET}`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(siteName)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 2.5rem 1.25rem; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; line-height: 1.6; }
  main { max-width: 46rem; margin: 0 auto; }
  h1 { font-size: 2rem; margin: 0 0 0.25rem; }
  h2 { font-size: 1.1rem; margin: 2rem 0 0.5rem; }
  p, li { margin: 0.4rem 0; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9rem; }
  pre { padding: 0.75rem 1rem; overflow-x: auto; border: 1px solid #8884; border-radius: 8px; }
  a { word-break: break-all; }
  .tag { font-size: 0.85rem; opacity: 0.75; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(siteName)}</h1>
  <p class="tag">Developer resource acceleration engine &mdash; reverse proxy for
  code repositories, package registries and release assets.</p>

  <h2>Usage</h2>
  <p>Prepend this domain to the upstream URL:</p>
  <pre><code>${escapeHtml(usageExample)}</code></pre>
  <p>Known platform prefixes such as <code>/gh/</code>, <code>/npm/</code> and
  <code>/hf/</code> are accelerated with platform-specific rules; any other
  absolute URL can be proxied through the generic
  <code>/{scheme}/{host}/{path}</code> form.</p>
  ${renderTodayOverview(today)}

  <h2>Source code</h2>
  <ul>
    <li>This instance (modified build):
      <a href="/source" rel="noopener noreferrer">此实例（修改版）源码</a> <code>${escapeHtml(sourceUrl)}</code>${sourceHint}
    </li>
    <li>Original project:
      <a href="/upstream" rel="noopener noreferrer">原始项目（Xget by Xi Xu）</a> <code>${escapeHtml(ORIGINAL_PROJECT_URL)}</code>
    </li>
  </ul>

  <h2>License</h2>
  <p>Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0).
  The complete corresponding source code of this running instance is available
  through the links above.</p>
</main>
</body>
</html>`;

  const headers = new Headers({
    'Cache-Control': 'public, max-age=600',
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  });
  addSecurityHeaders(headers);
  // The shared security headers deny every resource; the landing page needs its
  // inline stylesheet, and still loads nothing from the network.
  headers.set(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'"
  );

  return new Response(html, { status: 200, headers });
}

/**
 * Normalizes request paths before platform routing.
 * @param {URL} url
 * @param {boolean} isDocker
 * @returns {{ effectivePath: string } | { response: Response }} Normalized path or an early error response.
 */
export function normalizeEffectivePath(url, isDocker) {
  let effectivePath = url.pathname;

  if (!isDocker) {
    return { effectivePath };
  }

  if (
    !url.pathname.startsWith('/cr/') &&
    !url.pathname.startsWith('/v2/cr/') &&
    url.pathname !== '/v2/auth'
  ) {
    return {
      response: createErrorResponse('container registry requests must use /cr/ prefix', 400)
    };
  }

  effectivePath = url.pathname.replace(/^\/v2/, '');

  if (url.pathname.startsWith('/v2/cr/')) {
    effectivePath = effectivePath.replace(/^\/cr\/([^/]+)\//, '/cr/$1/v2/');
  }

  return { effectivePath };
}

/**
 * Resolves an effective request path to an upstream target URL.
 * @param {URL} url
 * @param {string} effectivePath
 * @param {{ [key: string]: string }} platforms
 * @returns {{
 *   cacheTargetUrl: string,
 *   platform: string,
 *   shouldVaryCacheByOrigin: boolean,
 *   targetPath: string,
 *   targetUrl: string
 * } | { response: Response }} Target metadata or an early redirect response.
 */
export function resolveTarget(url, effectivePath, platforms) {
  const platform =
    SORTED_PLATFORMS.find(key => {
      const expectedPrefix = `/${key.replace('-', '/')}/`;
      return effectivePath.startsWith(expectedPrefix);
    }) || effectivePath.split('/')[1];

  if (!platform || !platforms[platform]) {
    // 不再 302 到上游仓库：一是非 http(s) 协议应明确 403，二是把 AGPL 的
    // 「对应源码」指到原项目而非本改版是错的。未知路径统一交回调用方，
    // 由通用路由接管，接管不了再 404。
    return { unmatched: true };
  }

  const platformPath = `/${platform.replace(/-/g, '/')}`;
  if (effectivePath === platformPath || effectivePath === `${platformPath}/`) {
    return { unmatched: true };
  }

  const transformedPath = transformPath(effectivePath, platform);
  const targetPath = platform.startsWith('cr-')
    ? normalizeRegistryApiPath(platform, transformedPath)
    : transformedPath;
  const targetUrl = `${platforms[platform]}${targetPath}${url.search}`;
  const varyCacheByOrigin = shouldVaryCacheByOrigin(platform, effectivePath);
  const cacheTargetUrl = varyCacheByOrigin
    ? `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}__xget_origin=${encodeURIComponent(url.origin)}`
    : targetUrl;

  return {
    cacheTargetUrl,
    platform,
    shouldVaryCacheByOrigin: varyCacheByOrigin,
    targetPath,
    targetUrl
  };
}
