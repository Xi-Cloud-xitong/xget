<!--
Xget - High-performance acceleration engine for developer resources
Copyright (C) Xi Xu

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.
-->

# EdgeOne KV 绑定（可选，但强烈建议）

本分支的限流与统计共用同一个 KV 绑定，变量名为 `RATE_LIMIT_KV`。
在 EdgeOne 的 KV 审批下来之前，**无需任何操作也能正常部署运行**——
限流与统计会自动降级为进程内存储；审批通过后按本文绑定即可，全程不改代码。

## 现在不绑会怎样

- 限流降级为进程内计数（响应头 `X-RateLimit-Store: memory`），只能挡单实例爆发；
  不同边缘节点各算各的，全局并发刷不设防。
- `/stats` 的输出中 `persistent` 为 `false`、`store` 为 `"memory"`：
  数值只反映当前 isolate 生命周期内的计数，实例重启后归零，仅供观察，
  不代表真实服务量。
- 落地页的"Today"概览同样只显示进程内数据，并标注 `(in-memory, bind KV to persist)`。
- KV 键的 lazy cleanup（35 天 / 25 个月保留期）也只发生在内存 Map 上。

## 批下来后怎么绑（2 分钟，无需改代码）

1. EdgeOne 控制台 → 项目 → 存储 → KV → 创建命名空间（建议名 `xget-stats`）。
2. 项目设置 → 函数 → KV 绑定 → **变量名填 `RATE_LIMIT_KV`** → 选择刚创建的命名空间。
3. 重新部署一次（让绑定注入运行时）。
4. 验证：

```bash
curl -s https://your-domain.example/stats | head -c 400
# 期望看到
# "persistent": true, "store": "kv"
```

其余快速验证命令：

```bash
# 统计端点（不消耗限流额度，可随便看）
curl -s https://your-domain.example/stats
# 预留的 reset 通道（本期不实现，返回 405）
curl -s -o /dev/null -w '%{http_code}\n' 'https://your-domain.example/stats?reset=1'
# 落地页的 Today 概览
curl -s https://your-domain.example/ | grep -A1 '<h2>Today</h2>'
```

## 绑定后行为

- 限流变为全局近似计数（EdgeOne KV 最终一致，与 ESA 平台同样的局限）。
- 统计持久化：日 / 月 / total / peak 四类口径整体落库于 `stat_agg`，
  历史窗口在内存镜像中保留 35 天（日）与 25 个月（月）；
  EdgeOne KV 的 `put()` 没有 TTL 参数，KV 侧仅保当前窗口（见下方键设计）。
- `/stats` 每次调用 1 次 KV 读（`stat_agg`），不消耗限流额度、自身不计入统计。
- 每个计数请求的 KV 开销：限流 1 get + 1 put（响应路径），统计 1 put
  （waitUntil 后台，首请求另有 1 次 hydration get）—— 总计 ≤3 次。
- 落地页"Today"概览读取进程内镜像（每次请求都会同步更新），零 KV 读。

## KV 键设计

键名一律经过 `[A-Za-z0-9_]` 清洗（EdgeOne KV 不允许冒号等字符）。
为满足每请求 ≤3 次 KV 调用的预算（限流 1 get + 1 put + 统计 1 次后台写），
统计的四类口径合并进**一个聚合文档** `stat_agg`：

```json
{
  "day":   { "d": "2026-11-30", "r": 15234, "b": 82134501234 },
  "month": { "m": "2026-11", "r": 123456, "b": 987654321000,
             "mp": 2147483648, "mpd": "2026-11-30" },
  "total": { "r": 1234567, "b": 10987654321000 },
  "peak":  { "v": 2147483648, "d": "2026-11-30" }
}
```

| 字段 | 含义 | 轮换 |
|---|---|---|
| `day` / `month` | 日 / 月窗口（UTC 边界） | 每日 / 每月轮换 |
| `total` | 全局累计 | 永不轮换 |
| `peak`（`v`/`d`） | 历史最高单次响应字节数及日期 | 永不轮换，只增不减 |
| `month.mp` / `month.mpd` | 当月峰值及日期 | 随月轮换 |

每次计数请求通过 `waitUntil` 后台整体写回一次 `stat_agg`（1 次 put）；
isolate 生命周期内的首次统计写之前先 get 一次做合并（hydration），
避免冷实例清零已有累计。`/stats` 每次调用仅 1 次 KV 读。落地页
"Today" 概览读进程内镜像（每请求同步更新），零 KV 读。

注意：单键聚合意味着多个边缘节点并发写会互相覆盖（与限流键的每秒 1 写
局限同级）；日/月窗口在 KV 中只保留当前窗口，历史窗口仅存于实例内存镜像
（保留 35 天 / 25 个月后裁剪）。限流键（`rl_...`）与 `stat_agg` 共存于
同一命名空间，互不干扰。

## 统计口径速览

- 只统计代理流量与落地页请求；`/stats` 自身、SSRF/限流等 4xx 短路响应、
  OPTIONS 预检不计入。
- 字节：响应带 `Content-Length` 用之，否则用实际流过响应体的字节数；
  HEAD 请求只计请求数不计字节。
- 日 / 月窗口均按 UTC 切换；`avg_today_bytes` = 当日流量 ÷ 当日请求数
  （请求数为 0 时为 `null`）。缺失值输出 `null`（"没有数据"），不编造 `0`。
