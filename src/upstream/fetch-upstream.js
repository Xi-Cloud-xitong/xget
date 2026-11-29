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
 * Upstream fetching for the Aliyun ESA runtime.
 *
 * ESA allows **4 `fetch` subrequests per invocation**, which drives three
 * deliberate ESA-only decisions in this module:
 *
 * 1. Redirects are followed manually and at most **one hop** (the shared spec
 *    allows three). A Workers-style `redirect: 'follow'` would let the runtime
 *    spend an unknown number of subrequests behind our back, so `redirect` is
 *    pinned to `'manual'` and every hop is validated against the private-range
 *    guard before it is fetched.
 * 2. The retry loop is gone: `config.MAX_RETRIES` is clamped to
 *    `ESA_MAX_FETCH_ATTEMPTS` (1) in `src/config/index.js`, so a single request
 *    never burns the budget on retries. A failed upstream fails fast.
 * 3. No `cf: { cacheEverything, ... }` object: that is a Cloudflare-only fetch
 *    extension. On ESA the CDN caches according to the `Cache-Control` headers
 *    that `finalize-response.js` sets.
 *
 * Worst case for a container-registry request is therefore 4 subrequests:
 * manifest (1) -> token (2) -> authenticated retry (3) -> one redirect hop (4).
 */

import { configureAIHeaders } from '../protocols/ai.js';
import {
  fetchToken,
  getScopeFromUrl,
  parseAuthenticate,
  readRegistryTokenResponse,
  responseUnauthorized
} from '../protocols/docker.js';
import { configureGitHeaders } from '../protocols/git.js';
import { configureHuggingFaceHeaders } from '../protocols/huggingface.js';
import { resolveRedirectTarget } from '../routing/generic-target.js';
import { createErrorResponse } from '../utils/security.js';

const MEDIA_FILE_PATTERN =
  /\.(mp4|avi|mkv|mov|wmv|flv|webm|mp3|wav|flac|aac|ogg|jpg|jpeg|png|gif|bmp|svg|pdf|zip|rar|7z|tar|gz|bz2|xz)$/i;

/** HTTP statuses that carry a `Location` header worth following. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Maximum redirect hops followed per request.
 *
 * One hop, not the three the shared spec allows: with a 4-subrequest budget the
 * third hop alone could exhaust the invocation.
 */
export const ESA_MAX_REDIRECT_HOPS = 1;

/**
 * Creates upstream fetch options for the current request.
 *
 * No `cf` fetch extension here: ESA has no Cloudflare cache options, and the
 * CDN caches according to the response `Cache-Control` headers instead.
 * @param {{
 *   authorization: string | null,
 *   canUseCache: boolean,
 *   request: Request,
 *   requestContext: {
 *     isAI: boolean,
 *     isDocker: boolean,
 *     isGit: boolean,
 *     isGitLFS: boolean,
 *     isHF: boolean,
 *     url: URL
 *   },
 *   shouldPassthroughRequest: boolean,
 *   targetUrl: string
 * }} options
 * @returns {{ fetchOptions: RequestInit, requestHeaders: Headers }} Fetch options and mutable headers.
 */
function createFetchOptions({
  authorization,
  canUseCache,
  request,
  requestContext,
  shouldPassthroughRequest,
  targetUrl
}) {
  const { isAI, isGit, isGitLFS, isHF, url } = requestContext;

  /** @type {RequestInit} */
  const fetchOptions = {
    method: request.method,
    headers: new Headers(),
    // ESA: hops are followed by hand (see followBoundedRedirect), never by the runtime.
    redirect: 'manual'
  };

  if (request.body !== null && !canUseCache) {
    fetchOptions.body = request.body;
  }

  const requestHeaders = /** @type {Headers} */ (fetchOptions.headers);

  if (shouldPassthroughRequest) {
    for (const [key, value] of request.headers.entries()) {
      if (!['host', 'connection', 'upgrade', 'proxy-connection'].includes(key.toLowerCase())) {
        requestHeaders.set(key, value);
      }
    }

    if (isGit || isGitLFS) {
      configureGitHeaders(requestHeaders, request, url, isGitLFS);
    }

    if (isAI) {
      configureAIHeaders(requestHeaders, request);
    }

    if (isHF) {
      configureHuggingFaceHeaders(requestHeaders, request);
    }

    return { fetchOptions, requestHeaders };
  }

  requestHeaders.set('Accept-Encoding', 'gzip, deflate, br');
  requestHeaders.set('Connection', 'keep-alive');
  requestHeaders.set('User-Agent', 'Wget/1.21.3');

  // Registries such as ghcr.io reject manifest requests without content-type
  // negotiation, so the client's Accept header must reach the upstream.
  const acceptHeader = request.headers.get('Accept');
  if (acceptHeader) {
    requestHeaders.set('Accept', acceptHeader);
  }

  const origin = request.headers.get('Origin');
  if (origin) {
    requestHeaders.set('Origin', origin);
  }

  if (authorization) {
    requestHeaders.set('Authorization', authorization);
  }

  const rangeHeader = request.headers.get('Range');
  if (MEDIA_FILE_PATTERN.test(targetUrl) || rangeHeader) {
    requestHeaders.set('Accept-Encoding', 'identity');
  }

  if (rangeHeader) {
    requestHeaders.set('Range', rangeHeader);
  }

  return { fetchOptions, requestHeaders };
}

/**
 * Follows at most one redirect hop, validating the hop target first.
 *
 * Credentials are stripped before the hop: a redirected request must not carry
 * the client's `Authorization`/`Cookie` to a host we did not choose.
 * @param {{
 *   fetchOptions: RequestInit,
 *   request: Request,
 *   requestHeaders: Headers,
 *   response: Response,
 *   targetUrl: string
 * }} options Redirect inputs.
 * @returns {Promise<{ blocked: boolean, response: Response }>} Final response and whether
 *   the hop chain was rejected by the target guard.
 */
async function followBoundedRedirect({
  fetchOptions,
  request,
  requestHeaders,
  response,
  targetUrl
}) {
  // A request body is a one-shot stream, so only bodyless methods are replayed.
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return { blocked: false, response };
  }

  let current = response;
  let currentUrl = targetUrl;
  let hops = 0;

  while (hops < ESA_MAX_REDIRECT_HOPS && REDIRECT_STATUSES.has(current.status)) {
    const location = current.headers.get('Location');
    if (!location) {
      break;
    }

    const hop = resolveRedirectTarget(location, currentUrl);
    if (!hop.ok) {
      return {
        blocked: true,
        response: createErrorResponse(`Redirect blocked: ${hop.reason}`, 403, true)
      };
    }

    const hopHeaders = new Headers(requestHeaders);
    hopHeaders.delete('Authorization');
    hopHeaders.delete('Cookie');

    current = await fetch(hop.url, { ...fetchOptions, headers: hopHeaders, redirect: 'manual' });
    currentUrl = hop.url;
    hops += 1;
  }

  return { blocked: false, response: current };
}

/**
 * Executes the upstream fetch, including the HEAD content-length probe.
 * @param {{
 *   fetchOptions: RequestInit,
 *   request: Request,
 *   requestHeaders: Headers,
 *   targetUrl: string
 * }} options
 * @returns {Promise<{ blocked: boolean, response: Response }>} Upstream response.
 */
async function executeFetch({ fetchOptions, request, requestHeaders, targetUrl }) {
  const finalFetchOptions = /** @type {RequestInit} */ ({
    ...fetchOptions,
    redirect: 'manual',
    signal: /** @type {AbortSignal} */ (fetchOptions.signal)
  });

  let response;
  if (request.method === 'HEAD') {
    response = await fetch(targetUrl, finalFetchOptions);

    // HEAD without Content-Length needs a second (ranged) GET: 2 of 4 subrequests.
    if (response.ok && !response.headers.get('Content-Length')) {
      const rangeHeaders = new Headers(requestHeaders);
      rangeHeaders.set('Range', 'bytes=0-0');

      const rangeResponse = await fetch(targetUrl, {
        ...finalFetchOptions,
        method: 'GET',
        headers: rangeHeaders
      });

      let contentLength = null;

      if (rangeResponse.status === 206) {
        const contentRange = rangeResponse.headers.get('Content-Range');
        if (contentRange) {
          const match = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/);
          if (match) {
            [, contentLength] = match;
          }
        }
      } else if (rangeResponse.ok) {
        contentLength = rangeResponse.headers.get('Content-Length');
      }

      if (contentLength) {
        const headHeaders = new Headers(response.headers);
        headHeaders.set('Content-Length', contentLength);
        response = new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: headHeaders
        });
      }
    }
  } else {
    response = await fetch(targetUrl, finalFetchOptions);
  }

  return await followBoundedRedirect({
    fetchOptions: finalFetchOptions,
    request,
    requestHeaders,
    response,
    targetUrl
  });
}

/**
 * Retries a Docker request with an anonymous bearer token when the registry challenges first.
 * @param {{
 *   effectivePath: string,
 *   finalFetchOptions: RequestInit,
 *   platform: string,
 *   request: Request,
 *   requestContext: {
 *     isDocker: boolean,
 *     url: URL
 *   },
 *   requestHeaders: Headers,
 *   response: Response,
 *   targetUrl: string
 * }} options
 * @returns {Promise<Response>} Successful retried response, or a synthesized auth challenge response.
 */
async function retryDockerWithAnonymousToken({
  effectivePath,
  finalFetchOptions,
  platform,
  request,
  requestContext,
  requestHeaders,
  response,
  targetUrl
}) {
  const authenticateStr = response.headers.get('WWW-Authenticate');
  const scope = getScopeFromUrl(requestContext.url, effectivePath, platform);

  if (authenticateStr) {
    try {
      const wwwAuthenticate = parseAuthenticate(authenticateStr);
      const tokenResponse = await fetchToken(wwwAuthenticate, scope || '', '');

      if (tokenResponse.ok) {
        const token = await readRegistryTokenResponse(tokenResponse);
        if (token) {
          const retryHeaders = new Headers(requestHeaders);
          retryHeaders.set('Authorization', `Bearer ${token}`);

          const retryOptions = /** @type {RequestInit} */ ({
            ...finalFetchOptions,
            headers: retryHeaders,
            redirect: 'manual'
          });

          const retryResponse = await fetch(targetUrl, retryOptions);
          const followed = await followBoundedRedirect({
            fetchOptions: retryOptions,
            request,
            requestHeaders: retryHeaders,
            response: retryResponse,
            targetUrl
          });

          if (followed.response.ok) {
            return followed.response;
          }
        }
      }
    } catch (error) {
      console.warn('Token fetch failed:', error);
    }
  }

  return responseUnauthorized(requestContext.url, platform);
}

/**
 * Fetches an upstream resource with protocol-specific handling.
 *
 * ESA runs exactly one attempt (no retry loop): see the module header.
 * @param {{
 *   authorization: string | null,
 *   canUseCache: boolean,
 *   config: import('../config/index.js').ApplicationConfig,
 *   effectivePath: string,
 *   monitor: import('../utils/performance.js').PerformanceMonitor,
 *   platform: string,
 *   request: Request,
 *   requestContext: {
 *     isAI: boolean,
 *     isDocker: boolean,
 *     isGit: boolean,
 *     isGitLFS: boolean,
 *     isHF: boolean,
 *     url: URL
 *   },
 *   shouldPassthroughRequest: boolean,
 *   targetUrl: string
 * }} options
 * @returns {Promise<{ response: Response, responseGeneratedLocally: boolean }>} Upstream or synthesized response.
 */
export async function fetchUpstreamResponse({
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
}) {
  let response;
  let responseGeneratedLocally = false;
  const { fetchOptions, requestHeaders } = createFetchOptions({
    authorization,
    canUseCache,
    request,
    requestContext,
    shouldPassthroughRequest,
    targetUrl
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.TIMEOUT_SECONDS * 1000);

  try {
    monitor.mark('attempt_0');
    fetchOptions.signal = controller.signal;

    const executed = await executeFetch({
      fetchOptions,
      request,
      requestHeaders,
      targetUrl
    });

    response = executed.response;
    if (executed.blocked) {
      responseGeneratedLocally = true;
    } else if (response.ok || response.status === 206) {
      monitor.mark('success');
    } else if (requestContext.isDocker && response.status === 401) {
      monitor.mark('docker_auth_challenge');
      response = await retryDockerWithAnonymousToken({
        effectivePath,
        finalFetchOptions: fetchOptions,
        platform,
        request,
        requestContext,
        requestHeaders,
        response,
        targetUrl
      });

      if (response.ok) {
        monitor.mark('success');
      }
    } else if (response.status >= 400 && response.status < 500) {
      monitor.mark('client_error');
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      response = createErrorResponse('Request timeout', 408);
      responseGeneratedLocally = true;
    } else {
      console.warn('Upstream request failed:', error);
      response = createErrorResponse('Upstream request failed', 502);
      responseGeneratedLocally = true;
    }
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response) {
    response = createErrorResponse('No response received from upstream', 500);
    responseGeneratedLocally = true;
  }

  return { response, responseGeneratedLocally };
}
