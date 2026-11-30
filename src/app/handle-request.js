/**
 * Xget - High-performance acceleration engine for developer resources
 * Copyright (C) Xi Xu
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import { handleDockerAuth } from '../protocols/docker.js';
import { finalizeResponse } from '../response/finalize-response.js';
import {
  GENERIC_TARGET_PLATFORM,
  resolveGenericFallback
} from '../routing/generic-target.js';
import {
  createHomepage,
  DEFAULT_SOURCE_URL,
  normalizeEffectivePath,
  resolveTarget
} from '../routing/resolve-target.js';
import { getDefaultCache, tryReadCachedResponse } from '../upstream/cache.js';
import { resolveCachePolicy } from '../upstream/cache-policy.js';
import { fetchUpstreamResponse } from '../upstream/fetch-upstream.js';
import { PerformanceMonitor, addPerformanceHeaders } from '../utils/performance.js';
import { applyRateLimitHeaders, checkRateLimit } from '../utils/ratelimit.js';
import {
  addStreamedBytes,
  buildTodayOverview,
  handleStatsRequest,
  recordRequestStats
} from '../utils/stats.js';
import { addCorsHeaders, addSecurityHeaders, createErrorResponse } from '../utils/security.js';
import { getAllowedMethods, isProtocolRequest, validateRequest } from '../utils/validation.js';
import { createRequestContext } from './request-context.js';

/**
 * Main request handler with comprehensive caching, retry logic, and security measures.
 * @param {Request} request - The incoming HTTP request
 * @param {Record<string, unknown>} env - Cloudflare Workers environment variables for runtime config overrides
 * @param {ExecutionContext} ctx - Cloudflare Workers execution context for background tasks
 * @returns {Promise<Response>} The HTTP response with appropriate headers and body
 */
export async function handleRequest(request, env, ctx) {
  let response;
  const monitor = new PerformanceMonitor();
  const requestContext = createRequestContext(request, env);
  const { config, isCorsPreflight, isDocker, url } = requestContext;

  // `/stats` is a read-only observability endpoint: it must not be counted in
  // the statistics and must not consume rate limit quota (looking at the
  // stats must not burn the budget), so it is answered before the limiter
  // runs. `?reset=1` is reserved and answers 405.
  // 落地页链接的隐式 302：不把 GitHub URL 直接写进页面 HTML。
  // /source → 本实例源码（AGPL 对应源码），/upstream → 原项目。
  const landingPath = new URL(request.url).pathname;
  if (landingPath === '/source' || landingPath === '/upstream') {
    const target =
      landingPath === '/source'
        ? (requestContext.config && requestContext.config.SOURCE_URL) ||
          DEFAULT_SOURCE_URL ||
          'https://github.com/Xi-Cloud-xitong/xget'
        : 'https://github.com/xixu-me/Xget';
    const location = /^https:\/\//.test(target) ? target : 'https://github.com/Xi-Cloud-xitong/xget';
    const headers = new Headers({ Location: location });
    addSecurityHeaders(headers);
    return new Response(null, { status: 302, headers });
  }

  const statsResponse = await handleStatsRequest({ env: requestContext.env, request });
  if (statsResponse) {
    return statsResponse;
  }

  // EdgeOne counts requests per client IP before any upstream work is done.
  // `checkRateLimit` never throws: a missing or broken KV binding degrades to
  // the in-process store and reports the store used in the response headers.
  const rateLimit = await checkRateLimit({
    config,
    ctx,
    env: requestContext.env,
    request
  });

  try {
    if (rateLimit.exceeded) {
      response = createErrorResponse(
        `Too many requests, retry after ${rateLimit.retryAfter} seconds`,
        429,
        true
      );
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
    // Serve the landing page for the root path. The landing page request
    // counts in statistics (request only, bytes ignored, spec §3) and is
    // included in the rendered "today" overview, which reads the in-process
    // mirror after the synchronous record - zero KV reads.
    else if (url.pathname === '/' || url.pathname === '') {
      recordRequestStats({ bytes: null, ctx, env: requestContext.env });
      response = createHomepage(requestContext.env, url, buildTodayOverview(requestContext.env));
    } else {
      const validation = validateRequest(request, url, config, requestContext);
      if (!validation.valid) {
        response = createErrorResponse(
          validation.error || 'Validation failed',
          validation.status || 400
        );
      } else {
        const normalizedPath = normalizeEffectivePath(url, isDocker);
        let effectivePath = url.pathname;

        if ('response' in normalizedPath) {
          const { response: normalizedResponse } = normalizedPath;
          response = normalizedResponse;
        } else {
          const { effectivePath: normalizedEffectivePath } = normalizedPath;
          effectivePath = normalizedEffectivePath;
        }

        if (!response) {
          // Handle Docker authentication explicitly
          if (
            isDocker &&
            (url.pathname === '/v2/auth' || /^\/cr\/[^/]+\/v2\/auth\/?$/.test(url.pathname))
          ) {
            response = await handleDockerAuth(request, url, config);
          } else {
            const resolvedTarget = resolveTarget(url, effectivePath, config.PLATFORMS);
            // Known platform prefixes win; everything else falls back to the
            // generic `/{scheme}/{host}/{path}` form on EdgeOne.
            // resolveTarget 对「未知前缀」返回 { unmatched: true }（不再 302 到上游），
            // 这里先试通用路由，兜不住就是 404。
            const target = 'unmatched' in resolvedTarget
              ? resolveGenericFallback(request.url, createErrorResponse('Unknown path', 404))
              : 'response' in resolvedTarget
                ? resolveGenericFallback(request.url, resolvedTarget.response)
                : resolvedTarget;

            if ('response' in target) {
              const { response: targetResponse } = target;
              response = targetResponse;
            } else {
              const { cacheTargetUrl, platform, targetUrl } = target;
              const authorization = request.headers.get('Authorization');
              const hasSensitiveHeaders = Boolean(
                authorization ||
                request.headers.get('Cookie') ||
                request.headers.get('Proxy-Authorization')
              );
              const canUseCache = request.method === 'GET' || request.method === 'HEAD';
              const shouldPassthroughRequest = isProtocolRequest(requestContext) || !canUseCache;
              const cachePolicy = resolveCachePolicy({
                canUseCache,
                config,
                effectivePath,
                hasSensitiveHeaders,
                platform,
                request,
                requestContext,
                targetUrl
              });
              const cache = getDefaultCache();

              response = await tryReadCachedResponse({
                cache,
                cacheTargetUrl,
                cachePolicy,
                canUseCache,
                hasSensitiveHeaders,
                monitor,
                request,
                requestContext
              });

              if (!response) {
                const {
                  response: upstreamResponse,
                  responseGeneratedLocally: upstreamResponseGeneratedLocally
                } = await fetchUpstreamResponse({
                  authorization,
                  cachePolicy,
                  canUseCache,
                  config,
                  effectivePath,
                  isGenericTarget: platform === GENERIC_TARGET_PLATFORM,
                  monitor,
                  platform,
                  request,
                  requestContext,
                  shouldPassthroughRequest,
                  targetUrl
                });
                response = await finalizeResponse({
                  cache,
                  cacheTargetUrl,
                  canUseCache,
                  config,
                  ctx,
                  effectivePath,
                  hasSensitiveHeaders,
                  monitor,
                  platform,
                  request,
                  requestContext,
                  response: upstreamResponse,
                  responseGeneratedLocally: upstreamResponseGeneratedLocally,
                  targetUrl,
                  url
                });
              }
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('Error handling request:', error);
    response = createErrorResponse('Internal Server Error', 500);
  }

  // Ensure performance headers are added to the final response
  monitor.mark('complete');

  const responseWithCors = (() => {
    const headers = addCorsHeaders(new Headers(response.headers), request, config);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  })();

  // The landing page owns its own headers (it needs a CSP that allows its inline
  // stylesheet), so the shared performance/security header pass is skipped.
  const isLandingPage = url.pathname === '/' || url.pathname === '';

  // Statistics cover proxy traffic only: landing page hits count as requests
  // (bytes ignored, spec §3), 404/403 short-circuits outside the landing page
  // (SSRF interception, rate limit 429) and OPTIONS preflights are not counted.
  // The writes never block the response (waitUntil) and stay within the
  // per-request KV budget (see `src/utils/stats.js`).
  const isCountedProxyRequest =
    !isCorsPreflight && !isLandingPage && response.status < 400;
  /** @type {Response | null} */
  let countedBodyResponse = null;
  if (isLandingPage) {
    // Landing page already counted at the routing branch (with the current
    // request included in the rendered overview).
  } else if (isCountedProxyRequest) {
    // Counted proxy requests use Content-Length when present; otherwise the
    // streamed byte count is attached once the body finished streaming, and
    // HEAD requests count requests only.
    const bytes =
      request.method === 'HEAD' ? null : resolveCountedBytes(responseWithCors);
    recordRequestStats({ bytes, ctx, env: requestContext.env });

    if (bytes === null && responseWithCors.body && request.method !== 'HEAD') {
      countedBodyResponse = attachStreamedByteCounting(responseWithCors, ctx, requestContext.env);
    }
  }

  const finalResponse =
    isProtocolRequest(requestContext) || isLandingPage
      ? countedBodyResponse || responseWithCors
      : addPerformanceHeaders(countedBodyResponse || responseWithCors, monitor);

  return applyRateLimitHeaders(finalResponse, rateLimit);
}

/**
 * Counts the bytes of a streaming response body and records the total for
 * statistics once the stream completes. Errors degrade silently: statistics
 * must never break proxying.
 * @param {Response} response Final response.
 * @param {{ waitUntil?: (promise: Promise<unknown>) => void }} ctx Execution context.
 * @param {Record<string, unknown>} env Environment variables.
 * @returns {Response | null} Rewrapped response with the counted body, or null when counting is unavailable.
 */
function attachStreamedByteCounting(response, ctx, env) {
  let counted = 0;
  /** @type {TransformStream<Uint8Array, Uint8Array>} */
  let counter;

  try {
    counter = new TransformStream({
      transform(chunk, controller) {
        counted += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        addStreamedBytes({ bytes: counted, ctx, env });
      }
    });
  } catch (error) {
    console.warn('Stream byte counting unavailable:', error);
    return null;
  }

  return new Response(response.body.pipeThrough(counter), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

/**
 * Resolves the byte count attributed to a proxied response (spec §3).
 *
 * `Content-Length` wins when present; `null` means the streamed byte count
 * will be attached once the body finishes streaming.
 * @param {Response} response Final response.
 * @returns {number | null} Byte count, or null when unknown until streamed.
 */
function resolveCountedBytes(response) {
  const contentLength = response.headers.get('Content-Length');
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }

  return null;
}

