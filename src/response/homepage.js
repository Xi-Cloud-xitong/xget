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
 * Landing page served for `GET /`.
 *
 * ESA's version answers with HTML instead of a 302 to GitHub: the redirect made
 * every bare visit to the domain look like an error, and a static page costs no
 * subrequest at all. The page is fully self-contained — no external CSS, JS,
 * font, or image — so it renders offline and inside the strict CSP below.
 */

/** Default service name. */
export const DEFAULT_SITE_NAME = 'Xget';

/** Upstream project this fork is based on. */
export const PROJECT_HOMEPAGE_URL = 'https://github.com/xixu-me/Xget';

/** Repository of this (modified) instance. */
export const SOURCE_REPOSITORY_URL = 'https://github.com/Xi-Cloud-xitong/xget';

/**
 * Commit used in the default `SOURCE_URL`.
 *
 * TODO(maintainer): point this at the deployed commit (or set the `SOURCE_URL`
 * environment variable) so the AGPL-3.0 "corresponding source" link is exact.
 */
export const DEFAULT_SOURCE_COMMIT = 'd380fe3675f7f2103e50cebe987e0bd3f1054640';

/** Default source URL advertised on the page. */
export const DEFAULT_SOURCE_URL = `${SOURCE_REPOSITORY_URL}/tree/${DEFAULT_SOURCE_COMMIT}`;

/** License advertised on the page. */
export const LICENSE_NAME = 'AGPL-3.0';

/**
 * CSP for the landing page.
 *
 * It must allow the inline stylesheet. `addSecurityHeaders()` uses a stricter
 * `default-src 'none'` policy that would leave the page unstyled, so the
 * pipeline restores this value for the landing page.
 */
export const HOMEPAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Escapes a value for safe interpolation into HTML text or attribute values.
 * @param {unknown} value Raw value.
 * @returns {string} HTML-escaped string.
 */
function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value).replace(
    /[&<>"']/g,
    character =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[character] || character
  );
}

/**
 * Formats a byte count for human readers (KiB/MiB/GiB/TiB).
 * @param {number} bytes Byte count.
 * @returns {string} Formatted size.
 */
function formatBytes(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(2)} ${units[unit]}`;
}

/**
 * Builds the landing page HTML.
 * @param {{ origin: string, siteName: string, sourceUrl: string, today?: { requests: number | null, bytes: number | null } }} options Page data.
 * @returns {string} Complete HTML document.
 */
export function buildHomepageHtml({ origin, siteName, sourceUrl, today }) {
  const safeSiteName = escapeHtml(siteName);
  const safeSourceUrl = escapeHtml(sourceUrl);
  const safeOrigin = escapeHtml(origin);
  const genericExample = `${safeOrigin}/https://github.com/user/repo/archive/main.zip`;
  const prefixExample = `${safeOrigin}/gh/user/repo/archive/main.zip`;

  // Today's overview: data comes from the caller (handle-request passes the
  // in-window sample through); no KV read happens inside this module.
  const todayRequests = today && typeof today.requests === 'number' ? today.requests : null;
  const todayBytes = today && typeof today.bytes === 'number' ? today.bytes : null;
  const overviewSection = `
  <h2>今日概览</h2>
  <ul>
    <li>当日调用次数：<strong>${todayRequests === null ? '暂无数据' : escapeHtml(todayRequests.toLocaleString('en-US'))}</strong></li>
    <li>当日流量：<strong>${todayBytes === null ? '暂无数据' : escapeHtml(formatBytes(todayBytes))}</strong></li>
  </ul>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${safeSiteName}</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 2.5rem 1.25rem 3rem;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Helvetica Neue", Arial, sans-serif;
    line-height: 1.65;
    color: #1f2328;
    background: #ffffff;
  }
  main { max-width: 46rem; margin: 0 auto; }
  h1 { font-size: 1.9rem; margin: 0 0 .35rem; letter-spacing: -.02em; }
  h2 { font-size: 1.05rem; margin: 2rem 0 .6rem; }
  p { margin: .6rem 0; }
  .tagline { color: #57606a; margin-bottom: 1.5rem; }
  code, pre {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: .875rem;
  }
  pre {
    margin: .5rem 0;
    padding: .85rem 1rem;
    overflow-x: auto;
    background: #f6f8fa;
    border: 1px solid #d0d7de;
    border-radius: 8px;
    white-space: pre-wrap;
    word-break: break-all;
  }
  ul { margin: .4rem 0; padding-left: 1.2rem; }
  li { margin: .25rem 0; }
  footer {
    margin-top: 2.5rem;
    padding-top: 1.25rem;
    border-top: 1px solid #d0d7de;
    color: #57606a;
    font-size: .875rem;
  }
  a { color: #0969da; }
  @media (prefers-color-scheme: dark) {
    body { color: #e6edf3; background: #0d1117; }
    .tagline, footer { color: #8b949e; }
    pre { background: #161b22; border-color: #30363d; }
    footer { border-color: #30363d; }
    a { color: #4493f8; }
  }
</style>
</head>
<body>
<main>
  <h1>${safeSiteName}</h1>
  <p class="tagline">开发者资源加速引擎 · 边缘反向代理（阿里云 ESA 版）</p>

  <p>把上游地址拼在本域名之后即可通过边缘节点加速下载：</p>
  <pre>${genericExample}</pre>
  <p>等价的平台前缀写法（已知平台走专用协议逻辑）：</p>
  <pre>${prefixExample}</pre>

  <h2>用法</h2>
  <ul>
    <li><code>/{scheme}/{host}/{path}</code> —— 通用模式，例如 <code>/https://github.com/user/repo/archive/main.zip</code></li>
    <li><code>/gh/</code>、<code>/npm/</code>、<code>/hf/</code>、<code>/pypi/</code>、<code>/cr/docker/</code> 等已知前缀优先匹配</li>
    <li>响应一律以附件形式下载（HTML 会被改写为二进制流，避免把登录页当成文件保存）</li>
    <li>每 IP 默认 120 请求 / 60 秒，超限返回 <code>429</code></li>
  </ul>

  ${overviewSection}

  <h2>源码与许可</h2>
  <p>本实例为 <strong>${LICENSE_NAME}</strong> 许可的修改版本，源码可通过以下链接获取：</p>
  <ul>
    <li>此实例（修改版）：<a href="/source" rel="noopener noreferrer nofollow">源码</a> <code>${safeSourceUrl}</code></li>
    <li>原始项目：<a href="/upstream" rel="noopener noreferrer nofollow">Xget by Xi Xu</a> <code>${escapeHtml(PROJECT_HOMEPAGE_URL)}</code></li>
  </ul>
  <p>依据 ${LICENSE_NAME} 第 13 条，通过网络使用本服务的使用者有权获取对应的完整源码，获取方式即上述链接。</p>

  <footer>
    <p>${safeSiteName} · ${LICENSE_NAME} · 运行于阿里云边缘安全加速（ESA）边缘函数</p>
  </footer>
</main>
</body>
</html>
`;
}

/**
 * Creates the landing page response for `GET /`.
 * @param {{ SITE_NAME?: string, SOURCE_URL?: string } | null} config Application config.
 * @param {string} origin Request origin, used for the usage examples.
 * @param {{ requests?: number | null, bytes?: number | null }} [today] Today's
 *   overview data, supplied by the request pipeline (no KV reads here).
 * @returns {Response} HTML response.
 */
export function createHomepageResponse(config, origin, today = {}) {
  const siteName = (config && config.SITE_NAME) || DEFAULT_SITE_NAME;
  const sourceUrl = (config && config.SOURCE_URL) || DEFAULT_SOURCE_URL;
  const html = buildHomepageHtml({
    origin,
    siteName,
    sourceUrl,
    today: {
      requests: typeof today.requests === 'number' ? today.requests : null,
      bytes: typeof today.bytes === 'number' ? today.bytes : null
    }
  });

  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': HOMEPAGE_CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  });

  return new Response(html, { status: 200, headers });
}
