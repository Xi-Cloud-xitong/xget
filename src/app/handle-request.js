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
import { addSecurityHeaders, addCorsHeaders, createErrorResponse } from '../utils/security.js';
import {
  addStatsHeaders,
  getStatsSnapshot,
  getTodayOverview,
  getUtcWindows,
  writeAggregates
} from '../utils/stats.js';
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
 * @returns {Promise<{ response: Response, bytes: number | null, isHead: boolean }>}
 *   Final response with its byte accounting hint (null bytes = no
 *   Content-Length; count the stream instead).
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

  const { response: upstreamResponse } = await fetchUpstreamResponse({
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

  const response = await finalizeResponse({
    canUseCache,
    config,
    effectivePath,
    hasSensitiveHeaders,
    platform,
    request,
    requestContext,
    response: upstreamResponse,
    responseGeneratedLocally: false,
    targetUrl,
    url
  });

  // Byte accounting (spec §3): Content-Length wins when present; otherwise
  // the streamed body is counted in the background via `countResponseBytes`.
  const contentLength = Number.parseInt(response.headers.get('Content-Length') || '', 10);

  return {
    response,
    bytes: Number.isInteger(contentLength) && contentLength >= 0 ? contentLength : null,
    isHead: request.method === 'HEAD'
  };
}

/**
 * Drains a counter branch of a tee'd response body in the background and
 * reports the measured byte total. Used when the upstream sent no
 * `Content-Length` (chunked responses): the client branch is untouched, only
 * the counter branch is drained here.
 * @param {ReadableStream<Uint8Array>} counterBranch Tee'd branch to drain.
 * @param {ExecutionContext | null} ctx Execution context for waitUntil.
 * @param {(bytes: number) => void} onBytes Callback receiving the counted total.
 * @returns {void}
 */
function countResponseBytes(counterBranch, ctx, onBytes) {
  try {
    const counted = (async () => {
      let total = 0;
      const reader = counterBranch.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value && value.byteLength > 0) {
          total += value.byteLength;
        }
      }
      return total;
    })();

    const settled = counted
      .then(onBytes)
      .catch(error => console.warn('Response byte counting failed:', error));

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(settled);
    }
  } catch (error) {
    console.warn('Response tee unavailable:', error);
  }
}

/**
 * Schedules the aggregate statistics write for a counted request.
 *
 * Called once the response exists (never before), so the waitUntil puts run
 * strictly in the background and never delay the client. The rate limiter
 * already spent 2 EdgeKV calls (1 get + 1 put); `writeAggregates` enforces
 * the remaining budget of 6 itself.
 * @param {ExecutionContext | null} ctx Execution context (waitUntil may be a no-op).
 * @param {import('../config/index.js').ApplicationConfig} config Application config.
 * @param {{ bytes: number, windowPeak: number, day: string } | null} windowSample
 *   Sample captured by the rate limiter, or null when the limiter was skipped.
 * @param {number} bytes Bytes to fold into the aggregates (0 for landing page/HEAD).
 * @returns {void}
 */
function scheduleStatsWrite(ctx, config, windowSample, bytes, callsUsed = 2) {
  if (!windowSample) {
    // Limiter skipped (no IP, store 'none', or 429 path): nothing counted.
    return;
  }

  const { day, month } = getUtcWindows();
  const sample = {
    bytes: bytes > 0 ? bytes : 0,
    day,
    month,
    // The global peak candidate is THIS request's byte total (a new global
    // peak can only come from a single response).
    windowPeak: bytes > 0 ? bytes : 0
  };

  try {
    const promise = writeAggregates(sample, config, callsUsed).catch(error => {
      console.warn('Stats aggregate write failed:', error);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise);
    }
  } catch (error) {
    console.warn('Stats scheduling failed:', error);
  }
}

/**
 * Builds the `/stats` JSON response. Read-only path: 5 EdgeKV gets, 0 puts,
 * no rate limiting, not counted.
 * @param {import('../config/index.js').ApplicationConfig} config Application config.
 * @returns {Promise<Response>} JSON response with `Cache-Control: no-store`.
 */
async function createStatsResponse(config) {
  const payload = await getStatsSnapshot(config);
  const headers = addStatsHeaders(new Headers());
  addSecurityHeaders(headers);
  return new Response(JSON.stringify(payload), { status: 200, headers });
}

/**
 * Main request handler for the ESA edge function.
 * @param {Request} request - The incoming HTTP request
 * @param {Record<string, unknown>} env - ESA function environment variables
 * @param {ExecutionContext | null} [ctx] - Execution context. `waitUntil` may be
 *   undefined on ESA; the adapter normalizes it to a safe no-op. Statistics
 *   aggregate writes run through it in the background after the response.
 * @returns {Promise<Response>} The HTTP response with appropriate headers and body
 */
export async function handleRequest(request, env, ctx = null) {
  let response;
  let rateLimit = null;
  let landingPage = false;
  let countedBytes = 0;
  /** Response whose body must be streamed-counted (no Content-Length). */
  let streamedBytesResponse = null;
  const monitor = new PerformanceMonitor();
  const requestContext = createRequestContext(request, env);
  const { config, isCorsPreflight, isDocker, url } = requestContext;

  try {
    // /stats is a read-only observability endpoint: it must not consume the
    // caller's rate limit budget and must not be counted, so it short-circuits
    // before the limiter runs (0 EdgeKV calls from the limiter, 5 gets total).
    // 落地页链接的隐式 302：不把 GitHub URL 直接写进页面 HTML。
    // /source → 本实例源码（AGPL 对应源码），/upstream → 原项目。
    if (url.pathname === '/source' || url.pathname === '/upstream') {
      // 注意：不能直接 String(env.SOURCE_URL) —— 未配置时它变成 "undefined" 字符串
      // （真值），后续 /^https:/ 校验落到仓库根兜底，AGPL 链接就不指向具体 commit 了。
      // 走 config 的解析结果（含 DEFAULT_SOURCE_URL 兜底）。
      const target =
        url.pathname === '/source'
          ? (config && config.SOURCE_URL) || 'https://github.com/Xi-Cloud-xitong/xget'
          : 'https://github.com/xixu-me/Xget';
      const location = /^https:\/\//.test(target) ? target : 'https://github.com/Xi-Cloud-xitong/xget';
      const headers = new Headers({ Location: location });
      addSecurityHeaders(headers);
      return finalize(request, config, new Response(null, { status: 302, headers }), monitor, requestContext, false);
    }

    if (url.pathname === '/stats' || url.pathname === '/stats/') {
      if (url.searchParams.get('reset') === '1') {
        response = createErrorResponse('Method not allowed', 405);
      } else {
        response = await createStatsResponse(config);
      }
      return await finalize(request, config, response, monitor, requestContext, false);
    }

    // Rate limiting runs first so that a throttled caller never reaches the
    // upstream fetch (ESA only allows 4 fetch subrequests per invocation).
    // The landing page is counted (bytes ignored); proxied requests carry
    // their byte sample only into the aggregate write after the response.
    const landingPageRequest = isLandingPageRequest(url, request);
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
    else if (landingPageRequest) {
      landingPage = true;
      // Landing page counts one request; bytes are ignored per the spec.
      // The "today" overview costs exactly 1 EdgeKV get (`getTodayOverview`);
      // with the limiter's 2 and the 4 waitUntil puts the invocation peaks at
      // 7 ≤ 8.
      const today = await getTodayOverview(config);
      response = createHomepageResponse(config, url.origin, today);
      countedBytes = 0;
    } else {
      const proxied = await handleProxiedRequest({ config, monitor, request, requestContext });
      // Early-exit paths inside handleProxiedRequest (validation failure, SSRF
      // 403, 404 no-route) return a bare Response, while the normal path returns
      // { response, bytes, isHead }. Normalise so the statistics/byte-accounting
      // code below can always read .response without blowing up.
      const proxiedIsEnvelope =
        proxied && typeof proxied === 'object' && 'response' in proxied;
      response = proxiedIsEnvelope ? proxied.response : proxied;
      if (proxiedIsEnvelope) {
        // HEAD counts the request but not the bytes (spec §3).
        countedBytes =
          proxied.isHead || proxied.bytes === null || proxied.bytes < 0 ? 0 : proxied.bytes;
        streamedBytesResponse =
          proxied.isHead || proxied.bytes !== null ? null : proxied.response;
      } else {
        // Rejection/404: request is counted, bytes are not (spec §3).
        countedBytes = 0;
      }
    }
  } catch (error) {
    console.error('Error handling request:', error);
    response = createErrorResponse('Internal Server Error', 500);
  }

  return await finalize(
    request,
    config,
    response,
    monitor,
    requestContext,
    landingPage,
    rateLimit,
    ctx,
    countedBytes,
    streamedBytesResponse
  );
}

/**
 * Applies CORS/performance/security headers and schedules the statistics
 * aggregate write.
 * @param {Request} request Incoming request.
 * @param {import('../config/index.js').ApplicationConfig} config Application config.
 * @param {Response} response Response produced by the pipeline.
 * @param {import('../utils/performance.js').PerformanceMonitor} monitor Monitor.
 * @param {ReturnType<typeof createRequestContext>} requestContext Request context.
 * @param {boolean} landingPage True when serving the landing page.
 * @param {Awaited<ReturnType<typeof applyRateLimit>> | null} [rateLimit] Verdict.
 * @param {ExecutionContext | null} [ctx] Execution context for waitUntil.
 * @param {number} [countedBytes] Bytes counted for this request.
 * @param {Response | null} [streamedBytesResponse] Response to stream-count when
 *   the upstream sent no Content-Length (tee + background drain).
 * @returns {Promise<Response>} Final response.
 */
async function finalize(
  request,
  config,
  response,
  monitor,
  requestContext,
  landingPage,
  rateLimit = null,
  ctx = null,
  countedBytes = 0,
  streamedBytesResponse = null
) {
  monitor.mark('complete');

  // Statistics: schedule the aggregate write in the background. A 429 short
  // circuit, a 403 SSRF rejection and OPTIONS preflights are not counted.
  const isCounted =
    !rateLimit?.limited &&
    request.method !== 'OPTIONS' &&
    response.status !== 403 &&
    response.status !== 429;

  // Byte accounting resolution: with a Content-Length (or HEAD / landing
  // page) the total is already known; without one, tee the body and count the
  // drained branch, folding the measured bytes into the aggregates. The tee
  // happens on the *upstream* response the pipeline built; the client branch
  // is re-wrapped below, so the original body must not be reused directly.
  let finalCountedBytes = countedBytes;
  // Landing pages spent 1 extra EdgeKV get on the today overview, so their
  // aggregate write budget starts at 3 instead of 2.
  const aggregateCallsUsed = landingPage ? 3 : 2;
  if (isCounted && streamedBytesResponse && streamedBytesResponse.body) {
    const [clientBranch, counterBranch] = streamedBytesResponse.body.tee();
    response = new Response(clientBranch, {
      status: streamedBytesResponse.status,
      statusText: streamedBytesResponse.statusText,
      headers: streamedBytesResponse.headers
    });
    countResponseBytes(counterBranch, ctx, measured => {
      scheduleStatsWrite(ctx, config, rateLimit ? rateLimit.windowSample : null, measured, aggregateCallsUsed);
    });
  } else if (isCounted) {
    scheduleStatsWrite(ctx, config, rateLimit ? rateLimit.windowSample : null, finalCountedBytes, aggregateCallsUsed);
  }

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
