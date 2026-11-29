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
 * 强制下载响应头处理。
 *
 * 行为（Cloudflare Workers 版）：
 * - 一律补 `Content-Disposition: attachment; filename="..."`，文件名取目标 URL 最后一段，
 *   缺失时退回目标主机名；
 * - 上游 `Content-Type` 是 `text/html` / `application/xhtml+xml` 时改写成
 *   `application/octet-stream` 并去掉 `Content-Encoding`，避免浏览器解压后又当网页渲染；
 * - 一律补 `X-Content-Type-Options: nosniff`；
 * - 由环境变量 `FORCE_DOWNLOAD` 控制：`strict`（默认，全部 attachment）/ `html`（仅 HTML 强制）。
 *
 * 注意：内容类型是在**跟随重定向之后**的最终响应上判定的（`finalizeResponse` 拿到的就是
 * 最终响应），所以 302 到登录页/同意页这类情况会按登录页的 `text/html` 重新判定。
 */

/** 需要被强制改写成下载的 HTML 内容类型。 */
const HTML_CONTENT_TYPE_PATTERN = /^(?:text\/html|application\/xhtml\+xml)\b/i

/** 强制下载模式：strict = 全部 attachment，html = 仅 HTML 强制。 */
const DEFAULT_FORCE_DOWNLOAD_MODE = 'strict'

/** 文件名最大长度，避免超长 header 触发 Workers 的响应头体积限制。 */
const MAX_FILENAME_LENGTH = 150

/**
 * 归一化 `FORCE_DOWNLOAD` 环境变量的取值。
 * @param {unknown} value 环境变量原值。
 * @returns {'strict' | 'html'} 归一化后的模式，未知取值一律按默认 strict 处理。
 */
export function resolveForceDownloadMode(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'html'
    ? 'html'
    : DEFAULT_FORCE_DOWNLOAD_MODE
}

/**
 * 清理文件名中的危险字符（控制字符、引号、路径分隔符）。
 * @param {string} filename 原始文件名。
 * @returns {string} 可安全放进响应头的文件名。
 */
function sanitizeFilename(filename) {
  const cleaned = filename
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/["\\/]/g, '_')
    .trim()
    .slice(0, MAX_FILENAME_LENGTH)

  return cleaned || 'download'
}

/**
 * 从目标 URL 推导下载文件名：取最后一段路径，缺失时退回主机名。
 * @param {string} targetUrl 上游目标 URL。
 * @returns {string} 下载文件名。
 */
export function buildDownloadFilename(targetUrl) {
  let parsed

  try {
    parsed = new URL(targetUrl)
  } catch {
    return 'download'
  }

  const lastSegment = parsed.pathname.split('/').filter(Boolean).at(-1)
  const rawName = lastSegment || parsed.hostname || ''

  if (!rawName) {
    return 'download'
  }

  let decoded = rawName

  try {
    decoded = decodeURIComponent(rawName)
  } catch {
    decoded = rawName
  }

  return sanitizeFilename(decoded)
}

/**
 * 构造 `Content-Disposition` 值；非 ASCII 文件名额外补 RFC 5987 的 `filename*`。
 * @param {string} filename 下载文件名。
 * @returns {string} Content-Disposition header value.
 */
function buildContentDisposition(filename) {
  const asciiName = filename.replace(/[^\u0020-\u007e]/g, '_')

  if (asciiName === filename) {
    return `attachment; filename="${asciiName}"`
  }

  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

/**
 * 对响应头应用强制下载规则。
 * @param {{
 *   headers: Headers,
 *   mode?: 'strict' | 'html',
 *   targetUrl: string
 * }} options
 * @returns {Headers} 同一个 headers 对象（就地修改后返回）。
 */
export function applyForceDownload({ headers, mode = DEFAULT_FORCE_DOWNLOAD_MODE, targetUrl }) {
  const contentType = headers.get('Content-Type') || ''
  const isHtml = HTML_CONTENT_TYPE_PATTERN.test(contentType)

  // html 模式只处理 HTML 响应，其它内容原样放过。
  if (mode === 'html' && !isHtml) {
    return headers
  }

  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Content-Disposition', buildContentDisposition(buildDownloadFilename(targetUrl)))

  if (isHtml) {
    headers.set('Content-Type', 'application/octet-stream')
    // 已按二进制下载，编码标记会让浏览器再解压一次，必须去掉。
    headers.delete('Content-Encoding')
  }

  return headers
}
