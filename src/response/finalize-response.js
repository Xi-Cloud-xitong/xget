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
 * Final response shaping for the ESA runtime.
 *
 * ESA has no Cache API, so this module no longer writes responses into an edge
 * cache; it only rewrites bodies, sets cache-control hints for the ESA CDN, and
 * applies the forced-download headers.
 */

import {
  isFlatpakReferenceFilePath,
  rewriteTextResponse,
  shouldRewriteTextResponse
} from '../utils/rewrite.js';
import { applyForceDownload } from '../utils/force-download.js';
import { resolveCachePolicy, resolveResponseCachePolicy } from '../upstream/cache-policy.js';
import { addSecurityHeaders, createErrorResponse } from '../utils/security.js';

/**
 * Wraps an unsuccessful upstream response into the user-facing error contract.
 * @param {{
 *   effectivePath: string,
 *   platform: string,
 *   request: Request,
 *   requestContext: {
 *     isAI: boolean,
 *     isDocker: boolean,
 *     isGit: boolean,
 *     isGitLFS: boolean,
 *     isHF: boolean
 *   },
 *   response: Response,
 *   responseGeneratedLocally: boolean,
 *   url: URL
 * }} options
 * @returns {Promise<Response>} Final error response.
 */
async function finalizeErrorResponse({ requestContext, response, responseGeneratedLocally }) {
  if (responseGeneratedLocally || response.ok || response.status === 206) {
    return response;
  }

  if (requestContext.isDocker && response.status === 401) {
    if (!response.headers.has('WWW-Authenticate')) {
      const isCustomError =
        response.headers.get('content-type') === 'application/json' &&
        (await response.clone().text()).includes('UNAUTHORIZED');

      if (!isCustomError) {
        const errorText = await response.text().catch(() => '');
        return createErrorResponse(
          `Authentication required for this container registry resource. This may be a private repository. Original error: ${errorText}`,
          401,
          true
        );
      }
    }

    return response;
  }

  if (
    requestContext.isAI ||
    requestContext.isHF ||
    requestContext.isGit ||
    requestContext.isGitLFS
  ) {
    return response;
  }

  const errorText = await response.text().catch(() => 'Unknown error');
  return createErrorResponse(
    `Upstream server error (${response.status}): ${errorText}`,
    response.status,
    true
  );
}

/**
 * Finalizes a successful upstream response, including rewriting, cache headers,
 * and forced-download headers.
 * @param {{
 *   canUseCache: boolean,
 *   config: import('../config/index.js').ApplicationConfig,
 *   effectivePath: string,
 *   hasSensitiveHeaders: boolean,
 *   platform: string,
 *   request: Request,
 *   requestContext: {
 *     isAI: boolean,
 *     isDocker: boolean,
 *     isGit: boolean,
 *     isGitLFS: boolean,
 *     isHF: boolean
 *   },
 *   response: Response,
 *   targetUrl: string,
 *   url: URL
 * }} options
 * @returns {Promise<Response>} Final proxied response.
 */
async function finalizeSuccessfulResponse({
  canUseCache,
  config,
  effectivePath,
  hasSensitiveHeaders,
  platform,
  request,
  requestContext,
  response,
  targetUrl,
  url
}) {
  const { isAI, isDocker, isGit, isGitLFS, isHF } = requestContext;

  /** @type {string | ReadableStream<Uint8Array> | null} */
  let responseBody = response.body;
  let rewrittenContentLength = null;
  let hasOriginBoundRewrite = false;

  if (
    shouldRewriteTextResponse(platform, effectivePath, response.headers.get('content-type') || '')
  ) {
    const originalText =
      platform === 'flathub' && isFlatpakReferenceFilePath(effectivePath)
        ? new TextDecoder().decode(await response.arrayBuffer())
        : await response.text();
    const rewrittenText = rewriteTextResponse(platform, effectivePath, originalText, url.origin);
    responseBody = rewrittenText;
    rewrittenContentLength = new TextEncoder().encode(rewrittenText).byteLength;
    hasOriginBoundRewrite = platform === 'pypi';
  }

  const headers = new Headers(response.headers);

  if (rewrittenContentLength !== null) {
    headers.set('Content-Length', String(rewrittenContentLength));
  }

  const requestCachePolicy = resolveCachePolicy({
    canUseCache,
    config,
    effectivePath,
    hasOriginBoundRewrite,
    hasSensitiveHeaders,
    platform,
    request,
    requestContext,
    targetUrl
  });
  const cachePolicy = resolveResponseCachePolicy({
    basePolicy: requestCachePolicy,
    response
  });

  if (!isGit && !isGitLFS && !isDocker && !isAI && !isHF) {
    headers.set('Cache-Control', cachePolicy.cacheControl);

    if (cachePolicy.mode === 'private') {
      const existingVary = headers.get('Vary');
      headers.set(
        'Vary',
        existingVary ? `${existingVary}, Authorization, Cookie` : 'Authorization, Cookie'
      );
    }

    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Accept-Ranges', 'bytes');

    if (!headers.has('Content-Length') && response.status === 200) {
      try {
        const contentLength = response.headers.get('Content-Length');
        if (contentLength) {
          headers.set('Content-Length', contentLength);
        }
      } catch (error) {
        console.warn('Could not set Content-Length header:', error);
      }
    }

    addSecurityHeaders(headers);
  }

  // Forced download: the content type inspected here belongs to the final hop,
  // because redirects are followed (at most one hop) inside fetch-upstream.js.
  if (response.ok || response.status === 206) {
    applyForceDownload(headers, { mode: config.FORCE_DOWNLOAD, targetUrl });
  }

  return new Response(responseBody, {
    status: response.status,
    headers
  });
}

/**
 * Finalizes the upstream response after the fetch execution.
 * @param {{
 *   canUseCache: boolean,
 *   config: import('../config/index.js').ApplicationConfig,
 *   effectivePath: string,
 *   hasSensitiveHeaders: boolean,
 *   platform: string,
 *   request: Request,
 *   requestContext: {
 *     isAI: boolean,
 *     isDocker: boolean,
 *     isGit: boolean,
 *     isGitLFS: boolean,
 *     isHF: boolean
 *   },
 *   response: Response,
 *   responseGeneratedLocally: boolean,
 *   targetUrl: string,
 *   url: URL
 * }} options
 * @returns {Promise<Response>} Final response returned to the client.
 */
export async function finalizeResponse({
  canUseCache,
  config,
  effectivePath,
  hasSensitiveHeaders,
  platform,
  request,
  requestContext,
  response,
  responseGeneratedLocally,
  targetUrl,
  url
}) {
  const errorResponse = await finalizeErrorResponse({
    effectivePath,
    platform,
    request,
    requestContext,
    response,
    responseGeneratedLocally,
    url
  });

  if (errorResponse !== response || !errorResponse.ok) {
    return errorResponse;
  }

  return await finalizeSuccessfulResponse({
    canUseCache,
    config,
    effectivePath,
    hasSensitiveHeaders,
    platform,
    request,
    requestContext,
    response: errorResponse,
    targetUrl,
    url
  });
}
