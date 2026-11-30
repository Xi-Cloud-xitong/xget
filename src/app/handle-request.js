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
import { LANDING_PAGE_CONTENT_SECURITY_POLICY } from '../response/homepage.js';
import { resolveGenericTarget } from '../routing/generic-target.js';
import {
  createHomepageResponse,
  normalizeEffectivePath,
  resolveTarget
} from '../routing/resolve-target.js';
import { getDefaultCache, tryReadCachedResponse } from '../upstream/cache.js';
import { resolveCachePolicy } from '../upstream/cache-policy.js';
import { fetchUpstreamResponse } from '../upstream/fetch-upstream.js';
import { PerformanceMonitor, addPerformanceHeaders } from '../utils/performance.js';
import { applyRateLimitHeaders, enforceRateLimit } from '../utils/ratelimit.js';
import {
  createStatsRecorder,
  handleStatsRequest,
  readTodayOverview,
  recordResponseStats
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
  let rateLimitState = null;
  let isLandingPage = false;
  // /stats 不计入统计、不消耗限流额度（否则看一眼统计就把额度烧了），最前面短路。
  // 落地页链接的隐式 302：不把 GitHub URL 直接写进页面 HTML。
  // /source → 本实例源码（AGPL 对应源码），/upstream → 原项目。
  const landingPath = new URL(request.url).pathname;
  if (landingPath === '/source' || landingPath === '/upstream') {
    const { SOURCE_URL, SITE_URL } = env;
    const target =
      landingPath === '/source'
        ? String(SOURCE_URL || 'https://github.com/Xi-Cloud-xitong/xget')
        : 'https://github.com/xixu-me/Xget';
    // 带 base 的相对跳转（防止 target 被配置成相对路径时 302 到本站造成环）
    const location = /^https:\/\//.test(target) ? target : 'https://github.com/Xi-Cloud-xitong/xget';
    const headers = new Headers({ Location: location });
    addSecurityHeaders(headers);
    return new Response(null, { status: 302, headers });
  }

  if (new URL(request.url).pathname === '/stats') {
    return handleStatsRequest(env, request);
  }

  // 统计记录器：有 KV 时写 KV（waitUntil 异步），无 KV 时内存降级。
  const statsRecorder = createStatsRecorder({ ctx, env });
  let countStats = true;
  const monitor = new PerformanceMonitor();
  const requestContext = createRequestContext(request, env);
  const { config, isCorsPreflight, isDocker, url } = requestContext;

  try {
    // IP 限流放在最前面，连 CORS 预检和落地页一起计数，避免被当成免费通道。
    const rateLimit = await enforceRateLimit({ config, env, request });
    rateLimitState = rateLimit.state;

    if (rateLimit.response) {
      ({ response } = rateLimit);
      // 403/429 短路响应不计入统计。
      countStats = false;
    } else if (isCorsPreflight) {
      // OPTIONS 预检不计入统计。
      countStats = false;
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
    // Root path serves the HTML landing page (no redirect)
    else if (url.pathname === '/' || url.pathname === '') {
      isLandingPage = true;
      // 落地页计入请求数（字节忽略），概览数据由这里读好传给 homepage。
      const overview = await readTodayOverview(env);
      response = createHomepageResponse({ config, overview, request });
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
            let resolvedTarget = resolveTarget(url, effectivePath, config.PLATFORMS);

            if ('homepage' in resolvedTarget) {
              // 已知平台前缀优先；都没匹配上时，最后尝试通用路由 /{scheme}/{host}/{path}。
              resolvedTarget = resolveGenericTarget(request) || resolvedTarget;
            }

            if ('homepage' in resolvedTarget) {
              isLandingPage = true;
              const overview = await readTodayOverview(env);
              response = createHomepageResponse({ config, overview, request });
            } else if ('response' in resolvedTarget) {
              const { response: targetResponse } = resolvedTarget;
              response = targetResponse;
            } else {
              const { cacheTargetUrl, platform, targetUrl } = resolvedTarget;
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

  // 统计：计代理请求（含落地页请求数、字节忽略）；
  // 403/429 短路、OPTIONS 预检已在上面把 countStats 置为 false，不计入。
  // 字节口径在 recordResponseStats 内处理（有 CL 用 CL，无 CL 流式实测）。
  const statsResponse = countStats
    ? isLandingPage
      ? (statsRecorder.record({ bytes: null, isLanding: true }), response)
      : recordResponseStats(statsRecorder, response, { isHead: request.method === 'HEAD' })
    : response;
  response = statsResponse;

  const responseWithCors = (() => {
    const headers = addCorsHeaders(new Headers(response.headers), request, config);

    if (rateLimitState) {
      applyRateLimitHeaders(headers, rateLimitState);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  })();

  if (isProtocolRequest(requestContext)) {
    return responseWithCors;
  }

  // 落地页用内联样式，需要放行 style-src 'unsafe-inline' 的 CSP。
  return addPerformanceHeaders(
    responseWithCors,
    monitor,
    isLandingPage ? LANDING_PAGE_CONTENT_SECURITY_POLICY : undefined
  );
}
