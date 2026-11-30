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
import { UPSTREAM_PROJECT_URL, createLandingPageResponse } from '../response/homepage.js';
import { shouldVaryCacheByOrigin } from '../upstream/cache-policy.js';
import { createErrorResponse } from '../utils/security.js';

/**
 * 原项目地址；保留该导出名以兼容既有引用（真正的定义在 `response/homepage.js`）。
 */
export const HOME_PAGE_URL = UPSTREAM_PROJECT_URL;

/**
 * 首页落地页响应。
 *
 * 早期实现是 302 跳转到 GitHub 仓库，现在改为直接返回自包含的 HTML 落地页
 * （服务名、本实例源码、原项目、AGPL-3.0 声明、用法示例）。
 * @param {{
 *   config?: import('../config/index.js').ApplicationConfig,
 *   overview?: { bytes?: number | null, requests?: number | null },
 *   request?: Request
 * }} [options]
 * @returns {Response} HTML landing page response.
 */
export function createHomepageResponse(options = {}) {
  return createLandingPageResponse(options);
}

/**
 * 兼容旧导出名：行为已从 302 跳转改为返回 HTML 落地页。
 * @deprecated 使用 {@link createHomepageResponse}。
 */
export const createHomepageRedirect = createHomepageResponse;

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
 * } | { homepage: true }} Target metadata, or a marker telling the caller to render the
 *   HTML landing page (unknown platform / bare platform path).
 */
export function resolveTarget(url, effectivePath, platforms) {
  const platform =
    SORTED_PLATFORMS.find(key => {
      const expectedPrefix = `/${key.replace('-', '/')}/`;
      return effectivePath.startsWith(expectedPrefix);
    }) || effectivePath.split('/')[1];

  if (!platform || !platforms[platform]) {
    // 未知平台：交给调用方先尝试通用路由，再回落到落地页。
    return { homepage: true };
  }

  const platformPath = `/${platform.replace(/-/g, '/')}`;
  if (effectivePath === platformPath || effectivePath === `${platformPath}/`) {
    return { homepage: true };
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
