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

import { PLATFORMS } from './platform-catalog.js';
import { DEFAULT_SITE_NAME, DEFAULT_SOURCE_URL } from '../response/homepage.js';
import { resolveForceDownloadMode } from '../utils/force-download.js';

/**
 * Maximum number of upstream fetch attempts on ESA.
 *
 * The runtime allows 4 `fetch` subrequests per invocation and a single request
 * may need: manifest fetch (1) + auth-token fetch (2) + authenticated retry (3)
 * + one redirect hop (4). A retry loop on top of that would exceed the budget
 * and fail the whole invocation, so ESA runs exactly one attempt per hop chain:
 * `MAX_RETRIES` is clamped to this value no matter what the environment says.
 */
export const ESA_MAX_FETCH_ATTEMPTS = 1;

/**
 * Parses an environment value as an integer at or above the configured minimum.
 * @param {unknown} value Environment value.
 * @param {number} fallback Fallback used for missing or invalid values.
 * @param {number} minimum Smallest accepted integer.
 * @returns {number} Parsed integer or fallback.
 */
function parseIntegerAtLeast(value, fallback, minimum = 1) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

/**
 * Parses an environment value as a positive integer.
 * @param {unknown} value Environment value.
 * @param {number} fallback Fallback used for missing or invalid values.
 * @returns {number} Parsed positive integer or fallback.
 */
function parsePositiveInteger(value, fallback) {
  return parseIntegerAtLeast(value, fallback, 1);
}

/**
 * Parses an environment value as a non-empty trimmed string.
 * @param {unknown} value Environment value.
 * @param {string} fallback Fallback used for missing or blank values.
 * @returns {string} Parsed string or fallback.
 */
function parseString(value, fallback) {
  if (typeof value !== 'string') {
    return fallback;
  }

  const trimmed = value.trim();
  return trimmed === '' ? fallback : trimmed;
}

/**
 * Security-related configuration options for request validation and CORS.
 * @typedef {object} SecurityConfig
 * @property {string[]} ALLOWED_METHODS - List of allowed HTTP methods for incoming requests
 * @property {string[]} ALLOWED_ORIGINS - List of allowed CORS origins (use ['*'] for all origins)
 * @property {number} MAX_PATH_LENGTH - Maximum allowed URL path length in characters
 * @example
 * // Default security config
 * const security = {
 *   ALLOWED_METHODS: ['GET', 'HEAD'],
 *   ALLOWED_ORIGINS: ['*'],
 *   MAX_PATH_LENGTH: 2048
 * };
 * @example
 * // Custom security config with restricted origins
 * const security = {
 *   ALLOWED_METHODS: ['GET', 'HEAD', 'POST'],
 *   ALLOWED_ORIGINS: ['https://example.com', 'https://app.example.com'],
 *   MAX_PATH_LENGTH: 4096
 * };
 */

/**
 * Complete application configuration object with runtime settings.
 *
 * This configuration controls timeout behavior, retry logic, caching, security policies,
 * and platform URL mappings. All values can be overridden via environment variables
 * on the Aliyun ESA runtime.
 * @typedef {object} ApplicationConfig
 * @property {number} TIMEOUT_SECONDS - Request timeout in seconds (default: 30)
 * @property {number} MAX_RETRIES - Maximum number of retry attempts for failed requests (default: 3)
 * @property {number} RETRY_DELAY_MS - Delay between retry attempts in milliseconds (default: 1000)
 * @property {number} CACHE_DURATION - Fallback cache duration in seconds for mutable successful responses (default: 300)
 * @property {'strict' | 'html'} FORCE_DOWNLOAD - Forced-download mode (default: 'strict')
 * @property {string} SITE_NAME - Landing page service name (default: 'Xget')
 * @property {string} SOURCE_URL - Corresponding-source link advertised on the landing page
 * @property {number} RATE_LIMIT_PER_MINUTE - Per-IP request budget per 60s window (default: 120, 0 disables)
 * @property {string} EDGEKV_NAMESPACE - EdgeKV namespace holding the rate limit counters
 * @property {SecurityConfig} SECURITY - Security-related configurations
 * @property {{ [key: string]: string }} PLATFORMS - Platform-specific base URL mappings
 * @example
 * // Default configuration
 * const config = {
 *   TIMEOUT_SECONDS: 30,
 *   MAX_RETRIES: 3,
 *   RETRY_DELAY_MS: 1000,
 *   CACHE_DURATION: 300,
 *   SECURITY: {
 *     ALLOWED_METHODS: ['GET', 'HEAD'],
 *     ALLOWED_ORIGINS: ['*'],
 *     MAX_PATH_LENGTH: 2048
 *   },
 *   PLATFORMS: { gh: 'https://github.com', ... }
 * };
 * @example
 * // Configuration with environment overrides
 * const env = {
 *   TIMEOUT_SECONDS: '60',
 *   MAX_RETRIES: '5',
 *   CACHE_DURATION: '3600'
 * };
 * const config = createConfig(env);
 * // Results in timeout of 60s, 5 retries, 1 hour cache
 */

/**
 * Creates application configuration with environment variable overrides.
 *
 * This function merges default configuration values with environment-specific overrides
 * provided by the ESA function environment. Environment variables are parsed as integers where
 * applicable, and fallback to defaults if parsing fails or values are missing.
 *
 * **Environment variable mapping:**
 * - `TIMEOUT_SECONDS` - Override default timeout (default: 30)
 * - `MAX_RETRIES` - Override max retry attempts (default: 3)
 * - `RETRY_DELAY_MS` - Override retry delay (default: 1000)
 * - `CACHE_DURATION` - Override fallback mutable cache TTL (default: 300 = 5 minutes)
 * - `FORCE_DOWNLOAD` - `strict` (default, everything is an attachment) or `html` (only HTML)
 * - `SITE_NAME` - Landing page service name (default: 'Xget')
 * - `SOURCE_URL` - Corresponding-source link shown on the landing page
 * - `RATE_LIMIT_PER_MINUTE` - Per-IP requests per 60s window (default: 120, 0 disables)
 * - `EDGEKV_NAMESPACE` - EdgeKV namespace for rate limit counters (default: 'xget-ratelimit')
 * - `ALLOWED_METHODS` - Comma-separated HTTP methods (default: 'GET,HEAD')
 * - `ALLOWED_ORIGINS` - Comma-separated CORS origins (default: '*')
 * - `MAX_PATH_LENGTH` - Override max path length (default: 2048)
 * @param {Record<string, unknown>} env - Environment variables from the ESA function env object
 * @returns {ApplicationConfig} Complete application configuration with applied overrides
 * @example
 * // Create config with defaults (no environment variables)
 * const config = createConfig();
 * console.log(config.TIMEOUT_SECONDS); // 30
 * console.log(config.CACHE_DURATION); // 300
 * @example
 * // Create config with environment overrides
 * const env = {
 *   TIMEOUT_SECONDS: '60',
 *   MAX_RETRIES: '5',
 *   CACHE_DURATION: '3600',
 *   ALLOWED_METHODS: 'GET,HEAD,POST,PUT'
 * };
 * const config = createConfig(env);
 * console.log(config.TIMEOUT_SECONDS); // 60
 * console.log(config.MAX_RETRIES); // 5
 * console.log(config.CACHE_DURATION); // 3600 (1 hour)
 * console.log(config.SECURITY.ALLOWED_METHODS); // ['GET', 'HEAD', 'POST', 'PUT']
 * @example
 * // Invalid environment values fallback to defaults
 * const env = {
 *   TIMEOUT_SECONDS: 'invalid',
 *   MAX_RETRIES: 'not-a-number'
 * };
 * const config = createConfig(env);
 * console.log(config.TIMEOUT_SECONDS); // 30 (default)
 * console.log(config.MAX_RETRIES); // 3 (default)
 * @example
 * // Custom CORS origins
 * const env = {
 *   ALLOWED_ORIGINS: 'https://example.com,https://app.example.com'
 * };
 * const config = createConfig(env);
 * console.log(config.SECURITY.ALLOWED_ORIGINS);
 * // ['https://example.com', 'https://app.example.com']
 */
export function createConfig(env = {}) {
  const allowedMethods =
    typeof env.ALLOWED_METHODS === 'string'
      ? env.ALLOWED_METHODS.split(',')
          .map(method => method.trim())
          .filter(Boolean)
      : ['GET', 'HEAD'];
  const allowedOrigins =
    typeof env.ALLOWED_ORIGINS === 'string'
      ? env.ALLOWED_ORIGINS.split(',')
          .map(origin => origin.trim())
          .filter(Boolean)
      : ['*'];

  return {
    TIMEOUT_SECONDS: parsePositiveInteger(env.TIMEOUT_SECONDS, 30),
    // ESA: retries are disabled, see ESA_MAX_FETCH_ATTEMPTS.
    MAX_RETRIES: Math.min(
      parsePositiveInteger(env.MAX_RETRIES, ESA_MAX_FETCH_ATTEMPTS),
      ESA_MAX_FETCH_ATTEMPTS
    ),
    RETRY_DELAY_MS: parseIntegerAtLeast(env.RETRY_DELAY_MS, 1000, 0),
    CACHE_DURATION: parsePositiveInteger(env.CACHE_DURATION, 300), // 5 minutes
    FORCE_DOWNLOAD: resolveForceDownloadMode(env.FORCE_DOWNLOAD),
    SITE_NAME: parseString(env.SITE_NAME, DEFAULT_SITE_NAME),
    SOURCE_URL: parseString(env.SOURCE_URL, DEFAULT_SOURCE_URL),
    // 0 disables per-IP limiting entirely.
    RATE_LIMIT_PER_MINUTE: parseIntegerAtLeast(env.RATE_LIMIT_PER_MINUTE, 120, 0),
    EDGEKV_NAMESPACE: parseString(env.EDGEKV_NAMESPACE, 'xget-ratelimit'),
    SECURITY: {
      ALLOWED_METHODS: allowedMethods.length ? allowedMethods : ['GET', 'HEAD'],
      ALLOWED_ORIGINS: allowedOrigins.length ? allowedOrigins : ['*'],
      MAX_PATH_LENGTH: parsePositiveInteger(env.MAX_PATH_LENGTH, 2048)
    },
    PLATFORMS
  };
}

/**
 * Default application configuration instance.
 *
 * This is a pre-instantiated configuration object using default values with no
 * environment overrides. In production (Aliyun ESA), you should use
 * `createConfig(env)` instead to allow runtime configuration.
 * @type {ApplicationConfig}
 * @example
 * // Import default config
 * import { CONFIG } from './config/index.js';
 * console.log(CONFIG.TIMEOUT_SECONDS); // 30
 * @example
 * // Check platform availability
 * if (CONFIG.PLATFORMS.npm) {
 *   console.log('npm platform available');
 * }
 */
export const CONFIG = createConfig();
