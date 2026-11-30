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
 * 统计 API（Cloudflare Workers 版，规格见 stats-spec.md v1）。
 *
 * 存储复用 `RATE_LIMIT_KV`（CF 原生 Rate Limiting binding 没有数据出口）：
 *
 * - 请求路径的写入全部通过 `ctx.waitUntil(kv.put(...))` 异步完成，不阻塞响应；
 *   每次写入都单独 catch，KV 抖动只丢计数、绝不影响主响应。
 * - 已知局限：CF KV 每**键**每秒 1 写，高并发同键读改写会丢计数（最终一致），
 *   统计值是近似值，本服务不做精确计费，可接受。
 * - KV 不可用（未绑定 / binding 缺方法）时降级为进程内 `Map` 计数器，
 *   键名与 KV 完全一致，isolate 生命周期内有效；`/stats` 会如实返回
 *   `persistent:false, store:"memory"`。
 *
 * 键设计（与规格一致）：
 *   stat:req:<YYYY-MM-DD>   当日请求数（每日轮换，lazy 清理保留 35 天）
 *   stat:bw:<YYYY-MM-DD>    当日流量字节（同上）
 *   stat:req:<YYYY-MM>      当月请求数（每月轮换，保留 25 个月）
 *   stat:bw:<YYYY-MM>       当月流量字节（同上）
 *   stat:req:total          全局请求数（永不轮换）
 *   stat:bw:total           全局流量字节（永不轮换）
 *   stat:peak               全局峰值 JSON {"value":<bytes>,"date":"YYYY-MM-DD"}（只增不减）
 *   stat:peak:<YYYY-MM>     当月峰值单响应字节（每月轮换）
 *
 * 窗口一律 UTC。
 */

/** KV binding 名称（与 wrangler.toml 一致，复用限流的命名空间）。 */
const KV_BINDING_NAME = 'RATE_LIMIT_KV';

/** 全局累计键（永不轮换）。 */
const REQ_TOTAL_KEY = 'stat:req:total';
const BW_TOTAL_KEY = 'stat:bw:total';

/** 全局峰值键（JSON，只增不减）。 */
const PEAK_KEY = 'stat:peak';

/** 日窗口保留期（天）；过期键在写入路径顺带删除。 */
const DAY_RETENTION_DAYS = 35;

/** 月窗口保留期（月）。 */
const MONTH_RETENTION_MONTHS = 25;

/**
 * 内存降级计数器：键名与 KV 完全一致。
 * @type {Map<string, number | { value: number, date: string }>}
 */
const memoryStore = new Map();

/**
 * 读取 KV binding。
 * @param {Record<string, unknown>} [env] Workers 环境变量。
 * @returns {{ get: Function, put: Function, delete?: Function } | null} KV binding 或 null。
 */
function getKvBinding(env) {
  const raw = env && typeof env === 'object' ? env[KV_BINDING_NAME] : null;
  const kv = raw;

  if (
    kv &&
    typeof (/** @type {{ get?: unknown }} */ (kv).get) === 'function' &&
    typeof (/** @type {{ put?: unknown }} */ (kv).put) === 'function'
  ) {
    return /** @type {{ get: Function, put: Function, delete?: Function }} */ (kv);
  }

  return null;
}

/**
 * 当前 UTC 日窗口，形如 `2026-11-30`。
 * @param {number} [now] 时间戳（毫秒）。
 * @returns {string}
 */
export function getUtcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * 当前 UTC 月窗口，形如 `2026-11`。
 * @param {number} [now] 时间戳（毫秒）。
 * @returns {string}
 */
export function getUtcMonth(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

/**
 * UTC 日窗口平移。
 * @param {string} day 形如 `2026-11-30`。
 * @param {number} delta 天数（可为负）。
 * @returns {string} 平移后的日窗口。
 */
function shiftUtcDay(day, delta) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/**
 * UTC 月窗口平移。
 * @param {string} month 形如 `2026-11`。
 * @param {number} delta 月数（可为负）。
 * @returns {string} 平移后的月窗口。
 */
function shiftUtcMonth(month, delta) {
  const [year, mon] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, mon - 1 + delta, 1));
  return date.toISOString().slice(0, 7);
}

/**
 * 解析计数；无数据（键不存在 / 非法）返回 null，而不是编造 0。
 * @param {string | number | { value: number, date: string } | null} raw KV 原始值或内存计数。
 * @returns {number | null}
 */
function parseCount(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }

  if (typeof raw !== 'string') {
    return null;
  }

  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * 解析峰值 JSON；无数据返回 null。
 * @param {string | number | { value: number, date: string } | null} raw KV 原始值或内存峰值对象。
 * @returns {{ value: number, date: string | null } | null}
 */
function parsePeak(raw) {
  if (raw && typeof raw === 'object' && Number.isFinite(raw.value) && raw.value > 0) {
    return { value: raw.value, date: typeof raw.date === 'string' ? raw.date : null };
  }

  if (typeof raw !== 'string') {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);

    if (parsed && typeof parsed === 'object' && Number.isFinite(parsed.value) && parsed.value > 0) {
      return { value: parsed.value, date: typeof parsed.date === 'string' ? parsed.date : null };
    }
  } catch {
    // 坏数据按无数据处理。
  }

  return null;
}

/**
 * 计数累加辅助：原值无数据按 0 起步。
 * @param {string | number | { value: number, date: string } | null} raw 原值。
 * @param {number} delta 增量。
 * @returns {number}
 */
function bump(raw, delta) {
  return (parseCount(raw) ?? 0) + delta;
}

/**
 * 内存计数读取。
 * @param {string} key
 * @returns {number | { value: number, date: string } | null}
 */
function memGet(key) {
  return (
    /** @type {number | { value: number, date: string } | undefined} */ (memoryStore.get(key)) ??
    null
  );
}

/**
 * 一次性构造本次请求要写的日/月/total 键名。
 * @param {number} [now] 时间戳（毫秒）。
 * @returns {{ day: string, dayBw: string, dayReq: string, month: string, monthBw: string, monthReq: string }}
 */
function buildWindowKeys(now) {
  const day = getUtcDay(now);
  const month = getUtcMonth(now);

  return {
    day,
    dayBw: `stat:bw:${day}`,
    dayReq: `stat:req:${day}`,
    month,
    monthBw: `stat:bw:${month}`,
    monthReq: `stat:req:${month}`
  };
}

/**
 * 判断本次是否计字节。落地页只计请求；HEAD 只计请求；非法/0 字节不计。
 * @param {{ bytes: number | null, isLanding: boolean }} payload
 * @returns {number}
 */
function countableBytes({ bytes, isLanding }) {
  if (isLanding || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return 0;
  }

  return Math.floor(bytes);
}

/**
 * KV 写入路径：读 8 键 → 写 6~8 键，全部异步，异常逐项吞掉。
 * @param {{ get: Function, put: Function, delete?: Function }} kv KV binding。
 * @param {{ bytes: number | null, isLanding: boolean }} payload
 * @returns {Promise<void>}
 */
async function recordWithKv(kv, payload) {
  const now = Date.now();
  const { day, dayBw, dayReq, month, monthBw, monthReq } = buildWindowKeys(now);
  const monthPeakKey = `stat:peak:${month}`;
  const addBytes = countableBytes(payload);

  /** @type {Array<string | number | { value: number, date: string } | null>} */
  let raw;

  try {
    raw = await Promise.all(
      [dayReq, dayBw, monthReq, monthBw, REQ_TOTAL_KEY, BW_TOTAL_KEY, PEAK_KEY, monthPeakKey].map(
        key => kv.get(key).catch(() => null)
      )
    );
  } catch (error) {
    console.warn('Stats KV read failed:', error);
    return;
  }

  const [dayReqRaw, dayBwRaw, monthReqRaw, monthBwRaw, totalReqRaw, totalBwRaw, peakRaw] = raw;
  const firstWriteOfDay = parseCount(dayReqRaw) === null;
  const firstWriteOfMonth = parseCount(monthReqRaw) === null;

  /** @type {Array<Promise<unknown>>} */
  const writes = [
    kv.put(dayReq, String(bump(dayReqRaw, 1))),
    kv.put(dayBw, String(bump(dayBwRaw, addBytes))),
    kv.put(monthReq, String(bump(monthReqRaw, 1))),
    kv.put(monthBw, String(bump(monthBwRaw, addBytes))),
    kv.put(REQ_TOTAL_KEY, String(bump(totalReqRaw, 1))),
    kv.put(BW_TOTAL_KEY, String(bump(totalBwRaw, addBytes)))
  ];

  const prevPeak = parsePeak(peakRaw);
  const prevMonthPeak = parseCount(raw[7]);

  if (addBytes > 0) {
    if (!prevPeak || addBytes > prevPeak.value) {
      writes.push(kv.put(PEAK_KEY, JSON.stringify({ value: addBytes, date: day })));
    }

    if (prevMonthPeak === null || addBytes > prevMonthPeak) {
      writes.push(kv.put(monthPeakKey, String(addBytes)));
    }
  }

  // lazy cleanup：新窗口的第一次写入时顺带清掉保留期之外的旧键。
  if (firstWriteOfDay) {
    const expired = shiftUtcDay(day, -(DAY_RETENTION_DAYS + 1));
    writes.push(Promise.resolve(kv.delete ? kv.delete(`stat:req:${expired}`) : null));
    writes.push(Promise.resolve(kv.delete ? kv.delete(`stat:bw:${expired}`) : null));
  }

  if (firstWriteOfMonth) {
    const expiredMonth = shiftUtcMonth(month, -(MONTH_RETENTION_MONTHS + 1));
    writes.push(Promise.resolve(kv.delete ? kv.delete(`stat:req:${expiredMonth}`) : null));
    writes.push(Promise.resolve(kv.delete ? kv.delete(`stat:bw:${expiredMonth}`) : null));
    writes.push(Promise.resolve(kv.delete ? kv.delete(`stat:peak:${expiredMonth}`) : null));
  }

  await Promise.all(
    writes.map(promise =>
      promise.catch(error => {
        // 每键每秒 1 写的限频会让部分并发写入失败，丢计数可接受，不外抛。
        console.warn('Stats KV write failed:', error);
        return null;
      })
    )
  );
}

/**
 * 内存降级写入路径：键名与 KV 一致，isolate 生命周期内有效。
 * @param {{ bytes: number | null, isLanding: boolean }} payload
 * @returns {void}
 */
function recordInMemory(payload) {
  const now = Date.now();
  const { day, dayBw, dayReq, month, monthBw, monthReq } = buildWindowKeys(now);
  const monthPeakKey = `stat:peak:${month}`;
  const addBytes = countableBytes(payload);
  const firstWriteOfDay = memGet(dayReq) === null;
  const firstWriteOfMonth = memGet(monthReq) === null;

  memoryStore.set(dayReq, bump(/** @type {string | null} */ (memGet(dayReq)), 1));
  memoryStore.set(dayBw, bump(/** @type {string | null} */ (memGet(dayBw)), addBytes));
  memoryStore.set(monthReq, bump(/** @type {string | null} */ (memGet(monthReq)), 1));
  memoryStore.set(monthBw, bump(/** @type {string | null} */ (memGet(monthBw)), addBytes));
  memoryStore.set(REQ_TOTAL_KEY, bump(/** @type {string | null} */ (memGet(REQ_TOTAL_KEY)), 1));
  memoryStore.set(
    BW_TOTAL_KEY,
    bump(/** @type {string | null} */ (memGet(BW_TOTAL_KEY)), addBytes)
  );

  if (addBytes > 0) {
    const prevPeak = /** @type {{ value: number, date: string } | null} */ (memGet(PEAK_KEY));
    const prevMonthPeak = /** @type {number | null} */ (memGet(monthPeakKey));

    if (!prevPeak || addBytes > prevPeak.value) {
      memoryStore.set(PEAK_KEY, { value: addBytes, date: day });
    }

    if (prevMonthPeak === null || addBytes > prevMonthPeak) {
      memoryStore.set(monthPeakKey, addBytes);
    }
  }

  // lazy cleanup：与 KV 路径一致，新窗口首写时清掉保留期之外的旧键。
  if (firstWriteOfDay) {
    const expired = shiftUtcDay(day, -(DAY_RETENTION_DAYS + 1));
    memoryStore.delete(`stat:req:${expired}`);
    memoryStore.delete(`stat:bw:${expired}`);
  }

  if (firstWriteOfMonth) {
    const expiredMonth = shiftUtcMonth(month, -(MONTH_RETENTION_MONTHS + 1));
    memoryStore.delete(`stat:req:${expiredMonth}`);
    memoryStore.delete(`stat:bw:${expiredMonth}`);
    memoryStore.delete(`stat:peak:${expiredMonth}`);
  }
}

/**
 * 创建统计记录器。
 *
 * 有 `ctx.waitUntil` 时写入放到后台执行、不阻塞响应；`record` 本身永不抛出。
 * @param {{
 *   ctx?: ExecutionContext,
 *   env?: Record<string, unknown>
 * }} [options]
 * @returns {{
 *   persistent: boolean,
 *   record: (payload: { bytes: number | null, isLanding: boolean }) => void,
 *   store: 'kv' | 'memory'
 * }} recorder
 */
export function createStatsRecorder({ ctx, env } = {}) {
  const kv = getKvBinding(env);

  /** @param {{ bytes: number | null, isLanding: boolean }} payload */
  const record = payload => {
    try {
      const result = kv ? recordWithKv(kv, payload) : recordInMemory(payload);

      if (result && typeof result.catch === 'function') {
        result.catch(error => {
          console.warn('Stats recording failed:', error);
        });
      }
    } catch (error) {
      diag.lastError = String(error && error.message || error);
      console.warn('Stats recording failed:', error);
    }
  };

  if (kv && ctx && typeof ctx.waitUntil === 'function') {
    return {
      persistent: true,
      record: payload => {
        // 关键：waitUntil 必须收到【包含全部 KV 操作】的 promise。
        // 原实现的外层 promise 在 record 同步体执行完就 resolve，
        // CF 会在 KV put 完成前冻结 isolate —— 写静默丢失（本地 Node 模拟不出来，
        // 因为 Node 事件循环会跑完所有微任务）。
        ctx.waitUntil(Promise.resolve().then(() => {
          const inner = kv ? recordWithKv(kv, payload) : recordInMemory(payload);
          if (inner && typeof inner.catch === 'function') {
            inner.catch(error => { console.warn('Stats recording failed:', error); });
          }
          return inner;
        }));
      },
      store: 'kv'
    };
  }

  return { persistent: Boolean(kv), record, store: kv ? 'kv' : 'memory' };
}

/**
 * 统计响应体字节数并记录：有 Content-Length 用之，否则流式实测。
 *
 * 流式路径会把响应体接一个只数不缓存的 TransformStream（零拷贝透传，
 * 不破坏已有的流式转发），流结束（flush）时在后台记录总字节。
 * HEAD 请求只计请求数、不计字节。
 * @param {ReturnType<typeof createStatsRecorder> | null} recorder
 * @param {Response} response 待计数的响应。
 * @param {{ isHead?: boolean }} [options]
 * @returns {Response} 原响应或换了计数流的同内容响应。
 */
export function recordResponseStats(recorder, response, { isHead = false } = {}) {
  if (!recorder || typeof recorder.record !== 'function' || !response) {
    return response;
  }

  try {
    if (isHead) {
      recorder.record({ bytes: null, isLanding: false });
      return response;
    }

    const contentLength = response.headers.get('Content-Length');

    if (contentLength !== null) {
      const parsed = Number.parseInt(contentLength, 10);

      if (Number.isFinite(parsed) && parsed >= 0) {
        recorder.record({ bytes: parsed, isLanding: false });
        return response;
      }
    }

    if (!response.body) {
      recorder.record({ bytes: 0, isLanding: false });
      return response;
    }

    let totalBytes = 0;
    let reported = false;
    const report = () => {
      if (!reported) {
        reported = true;
        recorder.record({ bytes: totalBytes, isLanding: false });
      }
    };

    const countingStream = new TransformStream({
      flush() {
        report();
      },
      transform(chunk, controller) {
        totalBytes += chunk.byteLength;
        controller.enqueue(chunk);
      }
    });

    return new Response(response.body.pipeThrough(countingStream), {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText
    });
  } catch (error) {
    console.warn('Stats byte accounting failed:', error);
    return response;
  }
}

/**
 * 供落地页“今日概览”读取当日请求数与流量。
 *
 * 只读 2 个当日键，绝不写；由 handle-request 调用并传入 homepage，
 * homepage 自身不发任何 KV 读。
 * @param {Record<string, unknown>} [env] Workers 环境变量。
 * @returns {Promise<{ bytes: number | null, requests: number | null }>}
 */
export async function readTodayOverview(env) {
  const kv = getKvBinding(env);
  const day = getUtcDay();
  const dayReqKey = `stat:req:${day}`;
  const dayBwKey = `stat:bw:${day}`;

  if (!kv) {
    const requests = memGet(dayReqKey);
    const bytes = memGet(dayBwKey);

    return {
      bytes: typeof bytes === 'number' ? bytes : null,
      requests: typeof requests === 'number' ? requests : null
    };
  }

  try {
    const [requestsRaw, bytesRaw] = await Promise.all([
      kv.get(dayReqKey).catch(() => null),
      kv.get(dayBwKey).catch(() => null)
    ]);

    return { bytes: parseCount(bytesRaw), requests: parseCount(requestsRaw) };
  } catch (error) {
    console.warn('Stats overview read failed:', error);
    return { bytes: null, requests: null };
  }
}

/**
 * 读取 /stats 的全部指标（KV 路径 8 次 get，全部容错）。
 * @param {{ get: Function }} kv KV binding。
 * @param {string} day 当前 UTC 日窗口。
 * @param {string} month 当前 UTC 月窗口。
 * @returns {Promise<{
 *   monthPeak: number | null,
 *   peak: { value: number, date: string | null } | null,
 *   todayBw: number | null,
 *   todayReq: number | null,
 *   totalBw: number | null,
 *   totalReq: number | null,
 *   monthBw: number | null,
 *   monthReq: number | null
 * }>}
 */
async function readStatsFromKv(kv, day, month) {
  const keys = [
    `stat:req:${day}`,
    `stat:bw:${day}`,
    `stat:req:${month}`,
    `stat:bw:${month}`,
    REQ_TOTAL_KEY,
    BW_TOTAL_KEY,
    PEAK_KEY,
    `stat:peak:${month}`
  ];

  const raw = await Promise.all(keys.map(key => kv.get(key).catch(() => null)));
  const [todayReq, todayBw, monthReq, monthBw, totalReq, totalBw, peakRaw, monthPeakRaw] = raw;

  return {
    monthBw: parseCount(monthBw),
    monthPeak: parseCount(monthPeakRaw),
    monthReq: parseCount(monthReq),
    peak: parsePeak(peakRaw),
    todayBw: parseCount(todayBw),
    todayReq: parseCount(todayReq),
    totalBw: parseCount(totalBw),
    totalReq: parseCount(totalReq)
  };
}

/**
 * 读取 /stats 的全部指标（内存降级路径）。
 * @param {string} day 当前 UTC 日窗口。
 * @param {string} month 当前 UTC 月窗口。
 * @returns {{
 *   monthPeak: number | null,
 *   peak: { value: number, date: string } | null,
 *   todayBw: number | null,
 *   todayReq: number | null,
 *   totalBw: number | null,
 *   totalReq: number | null,
 *   monthBw: number | null,
 *   monthReq: number | null
 * }}
 */
function readStatsFromMemory(day, month) {
  const peak = /** @type {{ value: number, date: string } | null} */ (memGet(PEAK_KEY));
  const monthPeak = /** @type {number | null} */ (memGet(`stat:peak:${month}`));

  return {
    monthBw: parseCount(memGet(`stat:bw:${month}`)),
    monthPeak,
    monthReq: parseCount(memGet(`stat:req:${month}`)),
    peak: peak && Number.isFinite(peak.value) ? peak : null,
    todayBw: parseCount(memGet(`stat:bw:${day}`)),
    todayReq: parseCount(memGet(`stat:req:${day}`)),
    totalBw: parseCount(memGet(BW_TOTAL_KEY)),
    totalReq: parseCount(memGet(REQ_TOTAL_KEY))
  };
}

/**
 * 处理 `GET /stats`。
 *
 * 该路由在 handle-request 最前面短路：不计入统计、不消耗限流额度。
 * `?reset=1` 本期预留，返回 405。
 * @param {Record<string, unknown>} env Workers 环境变量。
 * @param {Request} request
 * @returns {Promise<Response>} JSON 统计响应。
 */
export async function handleStatsRequest(env, request) {
  const url = new URL(request.url);
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json'
  });

  if (request.method !== 'GET' || url.searchParams.has('reset')) {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      headers,
      status: 405
    });
  }

  const kv = getKvBinding(env);
  const day = getUtcDay();
  const month = getUtcMonth();

  let snapshot;

  if (kv) {
    try {
      snapshot = await readStatsFromKv(kv, day, month);
    } catch (error) {
      console.warn('Stats read failed:', error);
      snapshot = null;
    }
  } else {
    snapshot = readStatsFromMemory(day, month);
  }

  const empty = {
    monthBw: null,
    monthPeak: null,
    monthReq: null,
    peak: null,
    todayBw: null,
    todayReq: null,
    totalBw: null,
    totalReq: null
  };
  const data = snapshot || empty;
  const avg =
    data.todayReq !== null && data.todayReq > 0 && data.todayBw !== null
      ? Math.round(data.todayBw / data.todayReq)
      : null;

  const body = {
    bandwidth: {
      avg_today_bytes: avg,
      month_bytes: data.monthBw,
      peak_bytes: data.peak ? data.peak.value : null,
      peak_date: data.peak ? data.peak.date : null,
      today_bytes: data.todayBw,
      total_bytes: data.totalBw
    },
    peak: {
      bytes: data.peak ? data.peak.value : null,
      date: data.peak ? data.peak.date : null,
      month_bytes: data.monthPeak
    },
    persistent: Boolean(kv),
    requests: {
      month: data.monthReq,
      today: data.todayReq,
      total: data.totalReq
    },
    store: kv ? 'kv' : 'memory',
    windows: {
      day,
      month,
      timezone: 'UTC'
    }
  };

  return new Response(JSON.stringify(body), { headers, status: 200 });
}

/** 仅供冒烟测试观察内部状态；生产代码不要使用。 */
export const __statsInternals = {
  memoryStore,
  parseCount,
  parsePeak,
  shiftUtcDay,
  shiftUtcMonth
};
