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
import { resolveForceDownloadMode } from '../utils/force-download.js';

/**
 * 本实例（改版）源码基线 commit：fork 仓库 `Xi-Cloud-xitong/xget`。
 * 部署时应通过 `SOURCE_COMMIT` 或 `SOURCE_URL` 覆盖成"包含本次改动"的提交。
 */
export const DEFAULT_SOURCE_COMMIT = '1ce9645bc03051fbed7ac8e9477dc8d2113f2972';

/** 本实例源码默认地址（fork 仓库 + 基线 commit）。 */
export const DEFAULT_SOURCE_URL =
  `https://github.com/Xi-Cloud-xitong/xget/tree/${DEFAULT_SOURCE_COMMIT}`;

/** 默认服务名。 */
export const DEFAULT_SITE_NAME = 'Xget';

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
 * Parses an environment value as a non-empty string.
 * @param {unknown} value Environment value.
 * @param {string} fallback Fallback used for missing or invalid values.
 * @returns {string} Trimmed string or fallback.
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
 * in Cloudflare Workers.
 * @typedef {object} ApplicationConfig
 * @property {number} TIMEOUT_SECONDS - Request timeout in seconds (default: 30)
 * @property {number} MAX_RETRIES - Maximum number of retry attempts for failed requests (default: 3)
 * @property {number} RETRY_DELAY_MS - Delay between retry attempts in milliseconds (default: 1000)
 * @property {number} CACHE_DURATION - Fallback cache duration in seconds for mutable successful responses (default: 300)
 * @property {SecurityConfig} SECURITY - Security-related configurations
 * @property {'strict' | 'html'} FORCE_DOWNLOAD - 强制下载模式：strict 全部 attachment，html 仅 HTML 强制
 * @property {{ MAX_REQUESTS: number, WINDOW_SECONDS: number }} RATE_LIMIT - IP 限流配置（默认 120 请求 / 60 秒）；原生 binding 模式下真正的阈值由 wrangler.toml 的 [[ratelimits]] 决定，这里的值只用于响应头与降级路径
 * @property {{ NAME: string, SOURCE_URL: string }} SITE - 落地页信息（服务名与本实例源码地址）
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
 * provided by Cloudflare Workers. Environment variables are parsed as integers where
 * applicable, and fallback to defaults if parsing fails or values are missing.
 *
 * **Environment variable mapping:**
 * - `TIMEOUT_SECONDS` - Override default timeout (default: 30)
 * - `MAX_RETRIES` - Override max retry attempts (default: 3)
 * - `RETRY_DELAY_MS` - Override retry delay (default: 1000)
 * - `CACHE_DURATION` - Override fallback mutable cache TTL (default: 300 = 5 minutes)
 * - `ALLOWED_METHODS` - Comma-separated HTTP methods (default: 'GET,HEAD')
 * - `ALLOWED_ORIGINS` - Comma-separated CORS origins (default: '*')
 * - `MAX_PATH_LENGTH` - Override max path length (default: 2048)
 * - `FORCE_DOWNLOAD` - Force-download mode: `strict` (default, all responses) or `html` (HTML only)
 * - `RATE_LIMIT_MAX_REQUESTS` - Requests allowed per IP per window (default: 120)
 * - `RATE_LIMIT_WINDOW_SECONDS` - Fixed rate-limit window in seconds (default: 60)
 * - `SITE_NAME` - Service name shown on the landing page (default: `Xget`)
 * - `SOURCE_URL` - This instance's source URL shown on the landing page
 * - `SOURCE_COMMIT` - Commit used to build the default `SOURCE_URL` when `SOURCE_URL` is unset
 * @param {Record<string, unknown>} env - Environment variables from Cloudflare Workers env object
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
  const sourceCommit = parseString(env.SOURCE_COMMIT, DEFAULT_SOURCE_COMMIT);

  return {
    TIMEOUT_SECONDS: parsePositiveInteger(env.TIMEOUT_SECONDS, 30),
    MAX_RETRIES: parsePositiveInteger(env.MAX_RETRIES, 3),
    RETRY_DELAY_MS: parseIntegerAtLeast(env.RETRY_DELAY_MS, 1000, 0),
    CACHE_DURATION: parsePositiveInteger(env.CACHE_DURATION, 300), // 5 minutes
    SECURITY: {
      ALLOWED_METHODS: allowedMethods.length ? allowedMethods : ['GET', 'HEAD'],
      ALLOWED_ORIGINS: allowedOrigins.length ? allowedOrigins : ['*'],
      MAX_PATH_LENGTH: parsePositiveInteger(env.MAX_PATH_LENGTH, 2048)
    },
    FORCE_DOWNLOAD: resolveForceDownloadMode(env.FORCE_DOWNLOAD),
    RATE_LIMIT: {
      MAX_REQUESTS: parsePositiveInteger(env.RATE_LIMIT_MAX_REQUESTS, 120),
      WINDOW_SECONDS: parsePositiveInteger(env.RATE_LIMIT_WINDOW_SECONDS, 60)
    },
    SITE: {
      NAME: parseString(env.SITE_NAME, DEFAULT_SITE_NAME),
      SOURCE_URL: parseString(
        env.SOURCE_URL,
        `https://github.com/Xi-Cloud-xitong/xget/tree/${sourceCommit}`
      )
    },
    PLATFORMS
  };
}

/**
 * Default application configuration instance.
 *
 * This is a pre-instantiated configuration object using default values with no
 * environment overrides. In production (Cloudflare Workers), you should use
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
