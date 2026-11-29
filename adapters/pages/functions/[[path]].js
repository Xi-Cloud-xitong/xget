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
 * EdgeOne entry point for Xget.
 *
 * EdgeOne Makers functions are invoked as `onRequest(context)` and receive the
 * following properties on `context`:
 *
 * - `request`: the standard `Request` object.
 * - `env`: environment variables plus every bound namespace (KV is exposed here
 *   under the variable name chosen when the namespace was bound, e.g.
 *   `env.RATE_LIMIT_KV`).
 * - `params`: dynamic route parameters (`[[path]]`).
 * - `waitUntil(promise)`: extends the function lifetime for background work.
 * - `clientIp`: client address, provided by EdgeOne Cloud Functions.
 *
 * This adapter translates that contract into the `(request, env, ctx)` shape the
 * shared Xget handler expects. Nothing is probed at runtime: EdgeOne is the only
 * target platform of this build.
 */

import { handleRequest } from '../../../src/app/handle-request.js';

/**
 * EdgeOne function context.
 * @typedef {object} EdgeOneFunctionContext
 * @property {Request} request Incoming request.
 * @property {Record<string, unknown>} [env] Environment variables and bound namespaces.
 * @property {Record<string, string>} [params] Dynamic route parameters.
 * @property {(promise: Promise<unknown>) => void} [waitUntil] Background task hook.
 * @property {string} [clientIp] Client IP reported by EdgeOne.
 * @property {string} [uuid] `EO-LOG-UUID` of the request.
 */

/**
 * EdgeOne catch-all handler.
 *
 * The `[[path]]` filename makes this single function the route for every
 * request, so all Xget routing (platform prefixes, generic targets, landing
 * page, rate limiting) happens inside `handleRequest`.
 * @param {EdgeOneFunctionContext} context EdgeOne function context.
 * @returns {Promise<Response>} Response returned to the client.
 */
export async function onRequest(context) {
  const { request, env, waitUntil } = context;

  const ctx = {
    // EdgeOne Cloud Functions expose the client address directly; the edge
    // runtime does not, and the rate limiter then falls back to `EO-Connecting-IP`.
    clientIp: typeof context.clientIp === 'string' ? context.clientIp : undefined,

    // EdgeOne has no `passThroughOnException`; responses are always produced by
    // the handler, so this stays a no-op.
    passThroughOnException() {},

    /**
     * Keeps background work alive after the response is sent.
     *
     * `waitUntil` is optional on EdgeOne, so the promise is still settled (and
     * its rejection logged) when the runtime does not provide the hook.
     * @param {Promise<unknown>} promise Background task.
     */
    waitUntil(promise) {
      if (typeof waitUntil === 'function') {
        waitUntil(promise);
        return;
      }

      Promise.resolve(promise).catch(error => {
        console.warn('Background task failed:', error);
      });
    }
  };

  return await handleRequest(request, env ?? {}, ctx);
}

export default onRequest;
