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
 * Aliyun ESA (Edge Security Acceleration) edge function entry point.
 *
 * ESA uses a different argument order than Cloudflare Workers:
 *
 *   export default { async fetch(request, context, env) }
 *                                      ^^^^^^^ ^^^
 *                                      context is 2nd, env is 3rd
 *
 * `handleRequest` expects the Workers order `(request, env, ctx)`, so the
 * adapter re-orders them. `context` is a plain object whose `waitUntil` may or
 * may not exist; when it is missing a no-op implementation is supplied so the
 * pipeline never has to branch on it.
 */

import { handleRequest } from '../../src/app/handle-request.js';

/**
 * @typedef {{
 *   waitUntil?: (promise: Promise<unknown>) => void
 * }} EsaContext
 */

/**
 * Normalizes the ESA `context` object into the `ExecutionContext` shape the
 * shared request pipeline expects.
 * @param {EsaContext | undefined} context ESA function context.
 * @returns {{ passThroughOnException: () => void, waitUntil: (promise: Promise<unknown>) => void }}
 *   Execution-context compatible object.
 */
function createExecutionContext(context) {
  const waitUntil =
    context && typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;

  return {
    /**
     * Runs a background promise, or swallows it when ESA gives us no
     * `waitUntil` (the pipeline currently has no background work on ESA).
     * @param {Promise<unknown>} promise Background work.
     * @returns {void}
     */
    waitUntil: promise => {
      if (!waitUntil) {
        if (promise && typeof promise.catch === 'function') {
          promise.catch(error => console.warn('Background task failed:', error));
        }
        return;
      }

      waitUntil(promise);
    },
    passThroughOnException: () => {
      console.warn('passThroughOnException is not supported on ESA');
    }
  };
}

export default {
  /**
   * ESA edge function handler.
   * @param {Request} request Incoming request.
   * @param {EsaContext | undefined} context ESA function context.
   * @param {Record<string, unknown> | undefined} env Function environment variables.
   * @returns {Promise<Response>} Response for the client.
   */
  async fetch(request, context, env) {
    const runtimeEnv = env && typeof env === 'object' ? env : {};
    return await handleRequest(request, runtimeEnv, createExecutionContext(context));
  }
};

export { handleRequest };
