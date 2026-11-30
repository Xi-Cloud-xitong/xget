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
 * Thin EdgeKV accessor shared by the rate limiter and the statistics module.
 *
 * `EdgeKV` is a global injected by the ESA runtime. The official API surface
 * (verified against https://help.aliyun.com/document_detail/2710031.html):
 *   new EdgeKV({ namespace })
 *   get(key[, { type: 'stream' | 'text' | 'json' | 'arrayBuffer' }])
 *     — the default type is `stream`, so callers that want a string MUST pass
 *       `{ type: 'text' }` (a missing key resolves to `undefined`);
 *   put(key, value) — value up to 1.8 MB; **there is no TTL parameter**;
 *   delete(key) — resolves `true` on success, `false` otherwise.
 * Keys may only contain letters, digits, `-` and `_` (max 512 bytes).
 *
 * The client instance is cached per isolate and per namespace: creating it is
 * cheap, but recreating it on every request would be wasteful, and caching it
 * lets `getEdgeKvStore()` also serve as the "is EdgeKV available?" check for
 * the memory-fallback decision in the stats module.
 */

/** Cached EdgeKV client for the current isolate. */
let cachedEdgeKvStore = null;

/** Namespace the cached EdgeKV client was created for. */
let cachedEdgeKvNamespace = null;

/**
 * Returns (and caches) an EdgeKV client for the configured namespace.
 *
 * When `EdgeKV` is absent — local testing, or a deployment without an EdgeKV
 * namespace — this returns null and the caller falls back to in-process
 * storage (rate limiter: memory counter; stats: `persistent: false`).
 * @param {string} namespace EdgeKV namespace name.
 * @returns {object | null} EdgeKV client, or null when unavailable.
 */
export function getEdgeKvStore(namespace) {
  if (typeof globalThis.EdgeKV !== 'function') {
    return null;
  }

  if (cachedEdgeKvStore && cachedEdgeKvNamespace === namespace) {
    return cachedEdgeKvStore;
  }

  try {
    cachedEdgeKvStore = new globalThis.EdgeKV({ namespace });
    cachedEdgeKvNamespace = namespace;
    return cachedEdgeKvStore;
  } catch (error) {
    console.warn('EdgeKV client creation failed:', error);
    return null;
  }
}

/**
 * Drops the cached EdgeKV client. Test-only escape hatch.
 * @returns {void}
 */
export function resetEdgeKvStoreForTests() {
  cachedEdgeKvStore = null;
  cachedEdgeKvNamespace = null;
}
