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

# EdgeOne Pages 适配层

本目录是 EdgeOne Pages 的函数入口适配层：

- `functions/[[path]].js`：EdgeOne Makers/Cloud Functions 的 catch-all 入口，
  把 `onRequest(context)` 契约（`request` / `env` / `waitUntil` / `clientIp`）
  翻译成共享 handler 期望的 `(request, env, ctx)` 形态，并对
  `waitUntil` 做了运行时不提供时的兜底。
- `wrangler.toml`：仅用于本地类型/工具链对齐，部署目标是 EdgeOne。

## 限流与统计的 KV 绑定

限流与统计共用 `env.RATE_LIMIT_KV` 绑定。绑定步骤、降级行为（无绑定时的
进程内存储）与绑定后行为的完整说明见
[docs/EO-KV-SETUP.md](../../docs/EO-KV-SETUP.md)。
