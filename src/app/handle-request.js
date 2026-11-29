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
 * Request pipeline for the Aliyun ESA edge function.
 *
 * Differences from the Workers pipeline (this branch is ESA-only):
 * - no Cache API: ESA has no `caches.default`, so nothing is read from or
 *   written to an edge cache here; ESA's own CDN cache handles that;
 * - per-IP rate limiting runs first and is backed by EdgeKV;
 * - `GET /` renders an HTML landing page instead of a 302;
 * - unknown paths fall back to the generic `/{scheme}/{host}/{path}` route.
 */

import { handleDockerAuth } from '../protocols/docker.js';
import { finalizeResponse } from '../response/finalize-response.js';
import { HOMEPAGE_CSP, createHomepageResponse } from '../response/homepage.js';
import { resolveGenericTarget } from '../routing/generic-target.js';
import { normalizeEffectivePath, resolveTarget } from '../routing/resolve-target.js';
import { fetchUpstreamResponse } from '../upstream/fetch-upstream.js';
import { PerformanceMonitor, addPerformanceHeaders } from '../utils/performance.js';
import {
  addRateLimitHeaders,
  applyRateLimit,
  createRateLimitResponse
} from '../utils/ratelimit.js';
import { addCorsHeaders, addSecurityHeaders, createErrorResponse } from '../utils/security.js';
import { getAllowedMethods, isProtocolRequest, validateRequest } from '../utils/validation.js';
import { createRequestContext } from './request-context.js';

/**
 * Checks whether the request asks for the landing page.
 * @param {URL} url Parsed request URL.
 * @param {Request} request Incoming request.
 * @returns {boolean} True for `GET /` and `HEAD /`.
 */
function isLandingPageRequest(url, request) {
  if (url.pathname !== '/' && url.pathname !== '') {
    return false;
  }

  return request.method === 'GET' || request.method === 'HEAD';
}

/**
 * Resolves the upstream target for a request.
 *
 * Known platform prefixes win; the generic `/{scheme}/{host}/{path}` route is
 * only used when no platform matched.
 * @param {{
 *   config: import('../config/index.js').ApplicationConfig,
 *   effectivePath: string,
 *   request: Request,
 *   url: URL
 * }} options Resolution inputs.
 * @returns {{ cacheTargetUrl: string, platform: string, targetUrl: string }
 *   | { response: Response }
 *   | { unmatched: true }} Resolved target, an early error response, or no match.
 */
function resolveRequestTarget({ config, effectivePath, request, url }) {
  const resolved = resolveTarget(url, effectivePath, config.PLATFORMS);
  if (!('unmatched' in resolved)) {
    return resolved;
  }

  // ESA-only fallback: /https://github.com/a/b.zip -> https://github.com/a/b.zip
  return resolveGenericTarget(request.url);
}

/**
 * Proxies a request to its resolved upstream target.
 * @param {{
 *   config: import('../config/index.js').ApplicationConfig,
 *   monitor: import('../utils/performance.js').PerformanceMonitor,
 *   request: Request,
 *   requestContext: ReturnType<typeof createRequestContext>
 * }} options Proxy inputs.
 * @returns {Promise<Response>} Response for the client.
 */
async function handleProxiedRequest({ config, monitor, request, requestContext }) {
  const { isDocker, url } = requestContext;

  const validation = validateRequest(request, url, config, requestContext);
  if (!validation.valid) {
    return createErrorResponse(validation.error || 'Validation failed', validation.status || 400);
  }

  const normalizedPath = normalizeEffectivePath(url, isDocker);
  if ('response' in normalizedPath) {
    return normalizedPath.response;
  }

  const { effectivePath } = normalizedPath;

  // Handle Docker authentication explicitly
  if (
    isDocker &&
    (url.pathname === '/v2/auth' || /^\/cr\/[^/]+\/v2\/auth\/?$/.test(url.pathname))
  ) {
    return await handleDockerAuth(request, url, config);
  }

  const target = resolveRequestTarget({ config, effectivePath, request, url });

  if ('response' in target) {
    return target.response;
  }

  if ('unmatched' in target) {
    return createErrorResponse('No route matches this path', 404, true);
  }

  const { platform, targetUrl } = target;
  const authorization = request.headers.get('Authorization');
  const hasSensitiveHeaders = Boolean(
    authorization || request.headers.get('Cookie') || request.headers.get('Proxy-Authorization')
  );
  const canUseCache = request.method === 'GET' || request.method === 'HEAD';
  const shouldPassthroughRequest = isProtocolRequest(requestContext) || !canUseCache;

  const { response: upstreamResponse, responseGeneratedLocally } = await fetchUpstreamResponse({
    authorization,
    canUseCache,
    config,
    effectivePath,
    monitor,
    platform,
    request,
    requestContext,
    shouldPassthroughRequest,
    targetUrl
  });

  return await finalizeResponse({
    canUseCache,
    config,
    effectivePath,
    hasSensitiveHeaders,
    platform,
    request,
    requestContext,
    response: upstreamResponse,
    responseGeneratedLocally,
    targetUrl,
    url
  });
}

/**
 * Main request handler for the ESA edge function.
 * @param {Request} request - The incoming HTTP request
 * @param {Record<string, unknown>} env - ESA function environment variables
 * @param {ExecutionContext} _ctx - Execution context. Accepted for the adapter contract
 *   (`handleRequest(request, env, ctx)`); the ESA pipeline has no background work to schedule,
 *   so it is intentionally unused.
 * @returns {Promise<Response>} The HTTP response with appropriate headers and body
 */
export async function handleRequest(request, env, _ctx) {
  let response;
  let rateLimit = null;
  let landingPage = false;
  const monitor = new PerformanceMonitor();
  const requestContext = createRequestContext(request, env);
  const { config, isCorsPreflight, isDocker, url } = requestContext;

  try {
    // Rate limiting runs first so that a throttled caller never reaches the
    // upstream fetch (ESA only allows 4 fetch subrequests per invocation).
    rateLimit = await applyRateLimit(request, config);

    if (rateLimit.limited) {
      response = createRateLimitResponse(rateLimit);
    } else if (isCorsPreflight) {
      const requestedMethod = request.headers.get('Access-Control-Request-Method') || '';
      const allowedMethods = getAllowedMethods(
        new Request(request.url, { method: requestedMethod || 'GET' }),
        url,
        config
      );

      if (!allowedMethods.includes(requestedMethod)) {
        response = createErrorResponse('Method not allowed', 405);
      } else {
        const headers = addCorsHeaders(new Headers(), request, config);
        if (!headers.has('Access-Control-Allow-Origin')) {
          response = createErrorResponse('Origin not allowed', 403);
        } else {
          headers.set('Access-Control-Allow-Methods', allowedMethods.join(', '));
          headers.set('Access-Control-Max-Age', '86400');
          addSecurityHeaders(headers);
          response = new Response(null, { status: 204, headers });
        }
      }
    }

    // Handle Docker API version check
    else if (isDocker && (url.pathname === '/v2/' || url.pathname === '/v2')) {
      const headers = new Headers({
        'Docker-Distribution-Api-Version': 'registry/2.0',
        'Content-Type': 'application/json'
      });
      addSecurityHeaders(headers);
      response = new Response('{}', { status: 200, headers });
    }
    // ESA: GET / serves an HTML landing page instead of redirecting to GitHub
    else if (isLandingPageRequest(url, request)) {
      landingPage = true;
      response = createHomepageResponse(config, url.origin);
    } else {
      response = await handleProxiedRequest({ config, monitor, request, requestContext });
    }
  } catch (error) {
    console.error('Error handling request:', error);
    response = createErrorResponse('Internal Server Error', 500);
  }

  // Ensure performance headers are added to the final response
  monitor.mark('complete');

  const responseWithCors = (() => {
    const headers = addCorsHeaders(new Headers(response.headers), request, config);
    addRateLimitHeaders(headers, rateLimit);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  })();

  const finalResponse = isProtocolRequest(requestContext)
    ? responseWithCors
    : addPerformanceHeaders(responseWithCors, monitor);

  if (landingPage && !(rateLimit && rateLimit.limited)) {
    // `addPerformanceHeaders()` applies the strict `addSecurityHeaders()` CSP,
    // which would block the landing page's inline stylesheet.
    const headers = new Headers(finalResponse.headers);
    headers.set('Content-Security-Policy', HOMEPAGE_CSP);
    return new Response(finalResponse.body, {
      status: finalResponse.status,
      statusText: finalResponse.statusText,
      headers
    });
  }

  return finalResponse;
}
