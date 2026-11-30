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
 * 首页落地页（HTML）。
 *
 * 约束：
 * - 页面完全自包含：没有外链 CSS / JS / 字体，样式全部内联在 `<style>` 里；
 * - 因为内联样式，落地页需要一个允许 `style-src 'unsafe-inline'` 的 CSP，
 *   该值由 `LANDING_PAGE_CONTENT_SECURITY_POLICY` 导出并在响应收尾时使用。
 */

import { CONFIG } from '../config/index.js';

/** 原项目地址（上游 xixu-me/Xget）。 */
export const UPSTREAM_PROJECT_URL = 'https://github.com/xixu-me/Xget';

/** 落地页专用的 CSP：只放开内联样式，其余一律禁止。 */
export const LANDING_PAGE_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * 字节数转人读格式（落地页"今日概览"用）。
 * @param {number} bytes 字节数。
 * @returns {string} 形如 `1.2 GB` 的字符串。
 */
function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;

  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }

  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/**
 * 转义 HTML 特殊字符，避免 env 注入的内容破坏页面结构。
 * @param {unknown} value 待转义的值。
 * @returns {string} 转义后的字符串。
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 渲染落地页 HTML。
 * @param {{
 *   config?: import('../config/index.js').ApplicationConfig,
 *   origin?: string,
 *   overview?: { bytes?: number | null, requests?: number | null }
 * }} [options]
 * @returns {string} 完整的 HTML 文档。
 */
export function renderLandingPage({ config, origin = '', overview } = {}) {
  const site = config && config.SITE ? config.SITE : CONFIG.SITE;
  const siteName = escapeHtml(site.NAME);
  const sourceUrl = escapeHtml(site.SOURCE_URL);
  const upstreamUrl = escapeHtml(UPSTREAM_PROJECT_URL);
  const baseUrl = escapeHtml(origin || 'https://your-domain.example');
  const genericExample = `${baseUrl}/https://github.com/user/repo/archive/main.zip`;
  const prefixExample = `${baseUrl}/gh/user/repo/archive/main.zip`;
  const todayRequests =
    overview && typeof overview.requests === 'number'
      ? overview.requests.toLocaleString('en-US')
      : '—';
  const todayBytes =
    overview && typeof overview.bytes === 'number' && overview.bytes > 0
      ? formatBytes(overview.bytes)
      : '—';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${siteName}</title>
<style>
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 2.5rem 1.25rem 3.5rem;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial,
    "Noto Sans", "PingFang SC", "Microsoft YaHei", sans-serif;
  line-height: 1.65;
  color: #1f2328;
  background: #f6f8fa;
}
main { max-width: 44rem; margin: 0 auto; }
h1 { margin: 0 0 0.35rem; font-size: 2rem; letter-spacing: -0.02em; }
h2 { margin: 2rem 0 0.6rem; font-size: 1.1rem; text-transform: uppercase; letter-spacing: 0.06em; color: #57606a; }
p, li { margin: 0.4rem 0; }
.tagline { margin: 0 0 1.5rem; color: #57606a; }
.card {
  background: #ffffff;
  border: 1px solid #d0d7de;
  border-radius: 10px;
  padding: 1.1rem 1.25rem;
}
code, pre {
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 0.9rem;
}
pre {
  margin: 0.5rem 0 0;
  padding: 0.75rem 0.9rem;
  overflow-x: auto;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 8px;
}
code { background: #f6f8fa; border-radius: 4px; padding: 0.1rem 0.3rem; }
pre code { background: none; padding: 0; }
ul { padding-left: 1.15rem; }
a { color: #0969da; }
footer { margin-top: 2.5rem; color: #57606a; font-size: 0.85rem; }
@media (prefers-color-scheme: dark) {
  body { color: #e6edf3; background: #0d1117; }
  h2, .tagline, footer { color: #9198a1; }
  .card { background: #161b22; border-color: #30363d; }
  pre, code { background: #161b22; border-color: #30363d; }
  a { color: #4493f8; }
}
</style>
</head>
<body>
<main>
  <h1>${siteName}</h1>
  <p class="tagline">Developer resource acceleration engine — a reverse proxy for package
    registries, code repositories and release artifacts.</p>

  <div class="card">
    <h2 style="margin-top:0">Usage</h2>
    <p>Prefix any download URL with this domain:</p>
    <pre><code>${genericExample}</code></pre>
    <p>Known platform prefixes are shorter and keep protocol-specific behaviour:</p>
    <pre><code>${prefixExample}</code></pre>
    <ul>
      <li>Generic route: <code>/{scheme}/{host}/{path}</code>, e.g.
        <code>/https://github.com/user/repo/archive/main.zip</code></li>
      <li>Platform route: <code>/gh/</code>, <code>/npm/</code>, <code>/hf/</code>,
        <code>/ip/</code>, <code>/cr/</code>, <code>/v2/</code> and more</li>
    </ul>
  </div>

  <h2>Source code</h2>
  <div class="card">
    <ul>
      <li>This instance (modified build):
        <a href="/source" rel="noopener noreferrer nofollow">此实例（修改版）源码</a> <code>${sourceUrl}</code></li>
      <li>Original project:
        <a href="/upstream" rel="noopener noreferrer nofollow">原始项目（Xget by Xi Xu）</a> <code>${upstreamUrl}</code></li>
    </ul>
  </div>

  <h2>Today</h2>
  <div class="card">
    <ul>
      <li>Requests today: <strong>${escapeHtml(todayRequests)}</strong></li>
      <li>Bandwidth today: <strong>${escapeHtml(todayBytes)}</strong></li>
      <li>Full metrics: <a href="/stats"><code>/stats</code></a> (JSON, excludes this page's
        own traffic)</li>
    </ul>
  </div>

  <h2>License</h2>
  <div class="card">
    <p>${siteName} is licensed under the <strong>GNU Affero General Public License v3.0</strong>
      (AGPL-3.0).</p>
    <p>The complete corresponding source code of this running service can be obtained from the
      links above. If you interact with this service over a network, you are entitled to receive
      that source code, including any modifications made for this deployment.</p>
  </div>

  <footer>
    <p>AGPL-3.0 · source available at the links above · no external resources are loaded by this
      page.</p>
  </footer>
</main>
</body>
</html>`;
}

/**
 * 构造落地页响应。
 * @param {{
 *   config?: import('../config/index.js').ApplicationConfig,
 *   overview?: { bytes?: number | null, requests?: number | null },
 *   request?: Request
 * }} [options]
 * @returns {Response} HTML landing page response.
 */
export function createLandingPageResponse({ config, overview, request } = {}) {
  const origin = request ? new URL(request.url).origin : '';

  const headers = new Headers({
    'Cache-Control': 'public, max-age=60',
    'Content-Security-Policy': LANDING_PAGE_CONTENT_SECURITY_POLICY,
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  });

  return new Response(renderLandingPage({ config, origin, overview }), { status: 200, headers });
}
