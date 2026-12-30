# 技术设计 — EXP-92 admin 日志与监控独立功能模块

- **Issue**：EXP-92
- **上游 PRD**：`prd.md`（v3 生效）
- **作者**：@Architect
- **状态**：G1 增量复审中（v3，回应 ArchReviewer design v2 评审）
- **验证分支**：`release/EXP-92-admin-logging-monitoring`

---

## 0. v2 增量摘要（G1 重开·增量升版，其余内容与 v1 一致）

依据人类裁决「将以上4点纳入考虑，可以重开G1阶段」，本期纳入改进点 4（空态引导 + 排查命令模板）与改进点 3 的兜底标注（「未知/断链」跳显式标注）；改进点 1/2 → EXP-94、改进点 3 发送端 → EXP-95，均不在本期设计内。v2 增量全部落在**前端 + 常量**，**hono-api 零改动**：

| # | 增量 | 设计落点 |
|---|---|---|
| 1 | 请求日志「按请求 ID 精确查询」入口 + 无命中空态引导（未命中原因 + 排查命令模板卡片，可复制执行） | §3 D10、§6.5 |
| 2 | 排查命令模板前端常量：服务名与日志路径按 start.sh 实际部署映射 | §6.5、§8 |
| 3 | trace 详情「下游链路说明」区块：muse 分发跳「已关联」机器判定 + 三跳断链静态标注（区别于「无下游调用」空态） | §3 D11、§6.6 |
| 4 | FrontendDev 实现指引与验证方式增量 | §7.2、§10 |

判定与数据表达的关键事实（本轮源码核验）：trace 事件仅 `{atMs, stage, meta?}`；下游三跳（media-worker gRPC、agents-bridge /chat、BullMQ 入队）在现有 trace 结构中**无任何事件痕迹**——机器可判定的下游跳只有 muse 分发（`task:run:begin` / `task:vendor:dispatch`），故断链兜底 = muse 跳「已关联」标注 + 断链静态说明区块，逐跳精确标注依赖 EXP-95。

---

## 1. 理解（当前系统做什么）

**架构**：admin-web (5176, Vue3+Element Plus) → `/api` 代理 → hono-api (8788, Hono+Prisma, PostgreSQL+Redis) → `/admin/muse-pool/*` 转发 → muse2api (18610, FastAPI+CDP)；另有 agents-bridge (8799) 与 3 个 worker 进程。

**与本设计相关的现有设施**（本轮已逐条核验代码，与预研一致）：

| 设施 | 现状 | 代码位置 |
|---|---|---|
| 请求追踪中间件 | 每请求 stdout 全量 trace；仅慢（默认 ≥30s，env `REQUEST_TRACE_SLOW_MS`）或中断请求落库 `api_request_logs`。finally 块内已具备全量字段（requestId/method/path/status/aborted/durationMs/isSlow/userId/apiKeyId） | `tapcanvas/apps/hono-api/src/middleware/requestTrace.ts:133-197` |
| Redis 客户端 | `getSharedRedis()` ioredis 单例：REDIS_URL 未设返回 null、命令超时 750ms、故障冷却 2s、错误节流日志——自带优雅降级语义 | `tapcanvas/apps/hono-api/src/platform/redis-shared.ts:19` |
| 请求日志查询 | `listApiRequestLogs` 仅 sinceIso/limit(≤500)/pathPrefix；`GET /stats/requests` 包装之。trace_json ≤18,000 字符，超长截断为 `{truncated, originalLength, preview}` | `.../modules/observability/request-logs.repo.ts:121`、`.../stats/stats.routes.ts:430` |
| vendor 调用日志 | prisma 模型 `vendor_api_call_logs`（复合主键 user_id+vendor+task_id；索引 finished_at / status / vendor+finished_at）。**路由已存在**：`GET /tasks/logs`（`listVendorCallLogsPage`，admin 可跨用户查询、pageSize>20） | `.../task/vendor-call-logs.repo.ts:599`、`.../task/task.routes.ts:249` |
| muse 池代理 | `/admin/muse-pool` 下 status / tasks(limit) / DELETE tasks/:tid / POST tasks/clear 均已代理，路由级 admin 守卫（resolveAuth + role 校验 → 403） | `.../muse-pool/muse-pool.routes.ts:15-27,98-106` |
| 探针端点 | hono-api `/health/version`（version/gitHash/buildTime/bootTime/pid/uptimeMs）、`/health/ready`（lifecycle.ready，非就绪 503）注册于根 app；muse2api `/healthz` {status,time}、`/readyz` {status: ready\|no_account, accounts, browser_running}；agents-bridge `GET /health` {ok, runtime, profile, upstreamVersion} | `.../src/app.ts:189-215`、`muse2api/app.py:1758-1768`、`tapcanvas/apps/agents-cli/src/bridge/http-server.ts:197` |
| 分批 sweep 模式 | 每日 interval + 启动延迟 60s + 批 250 条 + 批间 pause 100ms + unref + 优雅停机注销 + NODE_ENV=test 跳过；main.ts 以 `stopFlowVersionRetentionScheduler()` + `shutdownCleanups` 收口 | `.../modules/flow/flow-version-retention.ts:144-166`、`.../src/main.ts:99-135` |
| 侧边栏与路由 | navGroups 静态数组 4 组 9 项；路由 `meta:{title,group}`；守卫 `!auth.isAdmin → /login?redirect=` | `admin-web/src/layouts/AdminLayout.vue:25-53`、`admin-web/src/router/index.ts:18-69` |
| 前端基建 | `apiRequest<T>` 封装（自动 refresh、query 序列化）；musePool.ts 已有 `listMuseTasks/deleteMuseTask/clearMuseTasks`；users.ts 已有 `listPlatformTaskLogs`（QueueMonitorView 在用）；区块降级先例：museError ref + `el-alert type=warning` | `admin-web/src/api/http.ts`、`musePool.ts:261-276`、`users.ts:241`、`views/QueueMonitorView.vue:20,142` |
| 插入位 | DashboardView「平台核心指标」toolbar + kpi-grid 之后即「平台运行摘要」落点 | `admin-web/src/views/DashboardView.vue:116-134` |

**关键缺口**（PRD Gap 分析，设计逐一收口）：全量请求量/错误率无数据源（OP-3 已裁决 Redis 分钟桶）；日志表无保留策略（OP-4 已裁决 30/90 天 sweep）；探针无 UI；两类任务口径分散（前端统一映射）。

## 2. 非目标（Non-goals）

1. 全量请求明细落库（OP-3 明确不做；分钟桶只存计数）。
2. 日志聚合设施（Loki/ELK）——stdout trace 行维持现状。
3. 告警通知（邮件/webhook）。
4. workers 探活（OP-7 本期不纳入）。
5. 请求日志 CSV 导出（OP-8）、探针历史持久化（OP-5）、刷新间隔可配置（OP-6 固定值）。
6. muse2api 侧管理页与用户端（tapcanvas-web）任何改动。
7. 修改现有 `GET /stats/requests`、`GET /tasks/logs`、`/admin/muse-pool/*` 行为——全部原样复用，避免口径漂移（BR-9）。
8. 不抽取 admin 守卫公共中间件（保持 muse-pool 现状，新路由组复制同款守卫；提取公共 helper 属无关重构）。
9. **【v2 增量】** 下游发送端改造（gRPC metadata / agents-bridge 请求头 / BullMQ payload 传播 requestId）——EXP-95 范围；本期断链只做展示层兜底标注（D11）。
10. **【v2 增量】** 报错请求落库策略调整（status ≥ 400 落库、taskId↔requestId 关联字段）——EXP-94 范围；本期落库边界维持 BR-2 不动。
11. **【v2 增量】** 服务端代执行排查命令（SSH/进程执行）——排查命令仅前端生成文本、由运维复制到服务器执行；admin 不新增任何命令执行能力（安全边界）。

## 3. 关键设计决策（含裁决落地与口径精化）

| # | 决策 | 理由 |
|---|---|---|
| D1 | 新增独立路由组 `/admin/observability/*`，守卫复制 muse-pool 模式（resolveAuth + role==='admin'，未登录 401 / 非 admin 403，`Cache-Control: no-store`） | BR-1；与现有 admin 路由组同构，守卫语义比 stats 的 `isAdmin(c)` 更完整（含 disabled/deletedAt/guest 校验） |
| D2 | **OP-3 落地**：requestTrace 中间件 finally 内，fire-and-forget Redis pipeline 写分钟桶（见 §6.3）；REDIS_URL 未设或 Redis 不可达时静默跳过，**主库零新增写、请求路径零新增 await** | Leader 裁决 key `metrics:req:{yyyyMMddHHmm}`、field total/error/abort/slow、TTL 7 天；`getSharedRedis()` 自带降级；RISK-1 收口 |
| D3 | **OP-4 落地**：新增 `log-retention.ts`，完全镜像 flow-version-retention 调度模式（每日、批 250、pause 100ms、延迟 60s、unref、优雅停机注销、test 跳过），api_request_logs 按 `started_at`（有索引）30 天、vendor_api_call_logs 按 `finished_at`（有索引）90 天，env 可覆盖 | 零新依赖；两个表均有对应索引，避免全表扫（见 Q-3） |
| D4 | 探针端点对 **tapcanvas-api 自身与 PG/Redis 采用进程内直读**（`readRuntimeBuildVersionMeta()` + `getRuntimeLifecycleStatus()` + Prisma `$queryRaw SELECT 1` + Redis ping），**muse2api 与 agents-bridge 走真实 HTTP 探测**（各自 base URL 取自现有 env） | FR-H1 判定口径不变（展示字段与 `/health/version` `/health/ready` 完全一致）；进程内直读避免自 HTTP 依赖，少一层故障面；外部服务必须真实探测才有意义 |
| D5 | 探针 = **探测即读**（`GET /admin/observability/health` 每次调用实时探测一轮，全目标并发，单目标 3s 超时） | FR-H3「立即探测」与「周期 60s」都由前端调用同一端点实现，服务端无状态（OP-5 会话内历史由前端内存保存）；单目标超时不阻塞整轮（Promise.allSettled + AbortController），KPI-3 ≤5s 成立 |
| D6 | 监控看板/运营摘要**复用现有端点**：厂商健康用 `GET /stats/vendors`、号池摘要用 `GET /admin/muse-pool/status`、vendor 任务 Tab 用 `GET /tasks/logs`（admin 特权参数）、Muse 任务 Tab 用 `/admin/muse-pool/tasks` | FR-M3/M4、FR-T1 明确要求沿用口径；新端点只做真缺口（探针、分钟桶指标、请求日志筛选） |
| D7 | 趋势图引入 **echarts** 依赖（模块化按需引入，仅 Line/Bar/Tooltip/Grid） | admin-web 现无图表库；FR-M2 要求趋势图；Designer 出视觉稿，echarts 为实现载体；按需引入控制包体 |
| D8 | 「今日」口径 = 服务器本地时区自然日（典型 Asia/Shanghai），分钟桶 key 为 UTC，读取端按 UTC↔本地映射求和 | 桶 key 与 BR-7 存储口径（ISO UTC）一致；「今日」语义符合运营直觉；读取端实现为分钟区间求和，无额外存储 |
| D9 | 监控看板与 Dashboard 摘要区块**分块独立请求、独立降级**（不做一屏聚合大端点） | FR-M6 明确要求单区块失败不拖垮整页；小端点缓存友好、失败半径小 |
| D10 | **【v2 增量】**「按请求 ID 精确查询」**复用 §5.4 detail 端点** `GET /admin/observability/request-logs/:id`：命中 → 详情抽屉；404 → 空态引导。**后端零改动、无例外**（id 即 requestId，主键等值查询天然走主键索引） | `api_request_logs.id = requestId`（`requestTrace.ts:171`）；v1 已设计 404 语义即「未命中」；列表端点不再加 requestId 参数，避免同一查询两条实现路径 |
| D11 | **【v2 增量】**trace「未知/断链」跳兜底 = **muse 分发跳机器判定（`task:vendor:dispatch` 事件存在 → 「已关联」行）+ 其余三跳静态说明区块**（前端常量清单）；不新增 trace 事件、不改 trace 结构、不新增接口字段。逐跳精确标注依赖 EXP-95 发送端补事件/传 ID | 源码核验：media-worker gRPC（`platform/media-worker/client.ts` callWorker/callWorkerStrict 无 trace、无 metadata）、agents-bridge `/chat`（`task.agents-bridge.ts:8037` fetch 无 ID 头）、BullMQ 入队（`async-image.queue.ts:105` payload 无 requestId）三处在现有 trace 结构中**无事件痕迹**，纯前端无法判定「是否发生」；只能静态标注「即使发生也不可按本请求 ID 追溯」，措辞用「可能经过」不写死事实 |

**口径精化（Q-，报 Leader 于 G1 确认，均不改变 PRD 范围）**：

| # | 精化 | 说明 |
|---|---|---|
| Q-1 | 「当前排队任务数」实现口径 = `/admin/muse-pool/tasks?limit=200` 返回中 status ∈ {queued, processing} 的条数（muse2api `stats()` 仅含账号维度计数、无任务字段；`list_tasks` 无全量计数端点） | UI 标注「近 200 条任务内统计」；来源仍是 PRD 指定的 `/admin/muse-pool` 代理，仅修准字段出处（PRD 指标口径表写的「stats 口径」经核验不存在任务计数） |
| Q-2 | 错误率 = (error + abort) / total。桶内四字段独立计数；中断请求 status 为 null、与 5xx 实践中不相交；「响应已发出后中断」的极小重叠按分子重复计，误差可接受 | UI/接口注释标注口径「(5xx + 客户端中断) / 总请求数」；对齐 PRD 指标口径表的并集定义 |
| Q-3 | vendor 日志保留按 `finished_at` 判过期（该列有索引；`created_at` 无索引）。卡在 running 且 finished_at 为空的陈旧行不会被清理 | 数据量极小且迟早会终结；如未来需要可加 created_at 索引，本期不做 |

## 4. 建议改动总览

| 类型 | 内容 |
|---|---|
| 后端新增 | `observability.routes.ts`（4 端点路由组）、`request-metrics.ts`（分钟桶写入+读取）、`log-retention.ts`（保留 sweep）、`request-logs.repo.ts` 内新增 `listApiRequestLogsPage` / `getRequestLogDetail`（旧函数不动） |
| 后端修改 | `requestTrace.ts`（finally 内 +1 次 fire-and-forget 桶写 + 慢阈值读取改用共享 helper）、`main.ts`（挂 sweep 调度 + 停机注销）、`app.ts`（挂新路由组） |
| 前端新增 | `api/observability.ts`、4 个视图（MonitoringView / RequestLogsView / TaskTrackingView / HealthProbesView）、4 条路由、navGroups 新分组、Dashboard「平台运行摘要」区块、依赖 echarts |
| 前端修改 | `AdminLayout.vue`（navGroups 插入一组）、`router/index.ts`（+4 路由）、`DashboardView.vue`（+1 区块） |
| 仅复用不改 | `GET /stats/vendors`、`/admin/muse-pool/*`（status/tasks/DELETE/POST）、`GET /tasks/logs`、`GET /health/*`（muse2api 与 agents-bridge 侧） |

## 5. 后端详细设计

### 5.1 路由组与鉴权

- 新文件 `tapcanvas/apps/hono-api/src/modules/observability/observability.routes.ts`，导出 `observabilityRouter`。
- `app.ts` 顶部 import，`app.route("/admin/observability", observabilityRouter)`（挂载位置紧邻 `app.route(MUSE_POOL_PROXY_PATH, ...)` 风格）。
- 路由组 `use("*")` 守卫：复制 `muse-pool.routes.ts:15-27` 语义——`Cache-Control: no-store`、`resolveAuth` 401、role/状态校验 403、`c.set("userId", ...)`。

### 5.2 端点一：`GET /admin/observability/health`（FR-M1、FR-H1~H3）

探测即读、全目标并发（`Promise.allSettled`），单目标超时 3s（常量 + env `OBSERVABILITY_PROBE_TIMEOUT_MS` 可覆盖）。

| 目标 key | 探测方式 | 存活 | 就绪 | 关键信息 |
|---|---|---|---|---|
| `muse2api_liveness` | HTTP GET `{MUSE2API_BASE_URL:-http://127.0.0.1:18610}/healthz`（AbortController 超时） | 200 且 `status==="ok"` | — | `time` |
| `muse2api_readiness` | 同 base `/readyz` | — | `status==="ready"`；`no_account` → `degraded` | `accounts`、`browser_running` |
| `tapcanvas_api_liveness` | 进程内 `readRuntimeBuildVersionMeta()` | 必 ok（能响应本端点即存活） | — | version/gitHash/buildTime/bootTime/pid/uptimeMs |
| `tapcanvas_api_readiness` | 进程内 `getRuntimeLifecycleStatus()` | — | `lifecycle.ready` | lifecycle |
| `postgresql` | `getPrismaClient().$queryRaw\`SELECT 1\``（计时） | 有返回即 ok | — | latencyMs |
| `redis` | `getSharedRedis()`；null → `not_configured`；否则 `ping()`（ioredis 命令超时 750ms 兜底 + 外层 3s） | PONG 即 ok | — | latencyMs |
| `agents_bridge` | HTTP GET `{AGENTS_BRIDGE_BASE_URL:-http://127.0.0.1:8799}/health` | 200 且 `ok===true` | — | runtime/upstreamVersion |

响应形状：

```jsonc
{
  "checkedAt": "2026-12-29T08:00:00.000Z",
  "roundMs": 812,
  "targets": [{
    "key": "muse2api_readiness", "label": "muse2api 就绪", "kind": "readiness",
    "status": "ok",              // ok | degraded | error | timeout | not_configured
    "latencyMs": 23,
    "detail": { "accounts": 3, "browser_running": true },
    "checkedAt": "..."
  }]
}
```

- 超时目标 `status:"timeout"`、`latencyMs` 为超时上限值（3000），不阻塞其余目标（AC-7/空态表）。
- 严格只读：探测链路无任何写操作（BR-5）。HTTP fetch 对 muse2api 传 `x-api-key`（`MUSE2API_API_KEY` 存在时；healthz/readyz 本身免鉴权，带头无害）。

### 5.3 端点二：`GET /admin/observability/metrics/requests`（FR-M2、FR-O1）

**写入侧（OP-3）**：`request-metrics.ts` 导出 `incrementRequestMetrics(input)` 与 `readSlowThresholdMs(raw): number`（从 requestTrace 抽出解析逻辑，中间件与读取端共用同一阈值来源，防漂移）。requestTrace.ts finally 内、stdout trace 之后插入：

```ts
try { incrementRequestMetrics({ startedAtMs, status, aborted, isSlow }); } catch { /* 永不影响请求 */ }
```

`incrementRequestMetrics` 内部：`getSharedRedis()` 为 null 直接返回；否则 pipeline：
`HINCRBY metrics:req:{yyyyMMddHHmm} total 1`；`status>=500` → `error +1`；`aborted` → `abort +1`；`isSlow` → `slow +1`；最后 `EXPIRE key 604800`（每次滑动续期，覆盖 7d 查询窗）；`void pipeline.exec().catch(() => undefined)`——无 await、无 await 失败路径。桶按请求**开始分钟**归属（跨分钟请求不拆分）。key 时区 UTC（对齐 BR-7）。

**读取侧**：参数 `window=1h|24h|7d|today`（默认 24h）。

- 分钟区间映射 UTC key 列表，pipeline `HGETALL` 分批（每批 500）读取；缺桶按 0 计。
- 降采样：1h/24h → 分钟粒度（60/1440 点）；7d → 小时粒度（168 点，60 桶求和）；today → 分钟粒度（≤1440 点）。
- `today` = 服务器本地时区当日 00:00 → now（D8）。
- 汇总：`summary = {total, error, abort, slow, errorRate}`，`errorRate = (error+abort)/total`（Q-2，4 位小数）。
- 响应：

```jsonc
{
  "window": "24h", "granularity": "minute",
  "fromIso": "...", "toIso": "...",
  "points": [{ "t": "2026-12-29T07:59:00.000Z", "total": 12, "error": 0, "abort": 1, "slow": 2 }],
  "summary": { "total": 1024, "error": 3, "abort": 9, "slow": 41, "errorRate": 0.0117 },
  "dataSource": "redis",          // redis | unconfigured（REDIS_URL 未设时）
  "slowThresholdMs": 30000
}
```

- `dataSource:"unconfigured"` 时 `points` 为空数组——前端按空态文案展示「聚合数据源未配置」，不是错误态。
- FR-O1「今日请求量/今日错误率」= 前端调 `window=today` 取 `summary`；看板趋势默认 `24h`。

### 5.4 端点三/四：请求日志列表与详情（FR-R1~R4）

**`request-logs.repo.ts` 新增**（旧 `listApiRequestLogs` 保持不动，`GET /stats/requests` 不受影响）：

- `listApiRequestLogsPage(db, input)`：
  - 入参：`page(≥1)`、`pageSize(1..500, 默认 100)`、`sinceIso?`、`untilIso?`、`method?`、`statusClass?('2xx'|'4xx'|'5xx')`、`pathPrefix?`、`userId?`、`abortedOnly?`、`slowOnly?`、`slowThresholdMs`。
  - where 映射：`started_at gte/lt`；`method` 等值；`statusClass` → `status` 区间（2xx:200-299 / 4xx:400-499 / 5xx:≥500）；`aborted: 1`；`slowOnly` → `duration_ms gte slowThresholdMs`（按当前阈值过滤，口径见 FR-R4 标注）；`path startsWith`；`user_id` 等值。
  - `orderBy started_at desc` + `skip/take`；同 where `count()` 返回 `total`。列表投影**不含 trace_json**（大字段只在详情取）。
  - 索引适配：时间走 `idx_started_at`、用户走 `idx_user_started_at`、路径前缀走 `idx_path_started_at`；method 无索引但被时间条件收敛（30 天保留窗口内可接受，KPI-2 复核项）。
- `getRequestLogDetail(db, id)`：单行含 `trace_json`，解析后返回：

```jsonc
{ "id": "...", "userId": "...", "apiKeyId": null, "method": "POST", "path": "/v1/images",
  "status": null, "stage": "muse_generate", "aborted": true,
  "startedAt": "...", "finishedAt": "...", "durationMs": 61234,
  "trace": { "stage": "...", "abortedAtMs": 59120, "events": [ /* 原样 */ ],
             "truncated": true, "originalLength": 24112 } }
```

  （`trace_json` 为截断包装时解析 `{truncated, originalLength, preview}` 并原样带回 preview 内容——BR-3 沿用现有截断机制，不放大。）

**路由**：

- `GET /admin/observability/request-logs`：query 同上（时间范围另支持 `range=1h|24h|7d` 预设展开为 since/until），响应 `{items, page, pageSize, total, meta:{slowThresholdMs}}`——`meta.slowThresholdMs` 供 FR-R4/AC-5 页面固定标注当前慢阈值。
- `GET /admin/observability/request-logs/:id`：404 或详情。脱敏：字段白名单输出，不透传 cookie/凭据（BR-3；trace 内容为中间件既有采集范围）。

### 5.5 日志保留 sweep（OP-4，D3）

新文件 `.../modules/observability/log-retention.ts`，镜像 flow-version-retention 全部机制：

- 常量：`REQUEST_LOG_RETENTION_DAYS=30`、`VENDOR_LOG_RETENTION_DAYS=90`（env 同名覆盖，整数 ≥1）、批 250、批间 pause 100ms、初始延迟 60s、间隔 24h。
- `sweepExpiredRequestLogs()`：按 `started_at < cutoff` 循环 `findMany({select:{id}, take:250, orderBy started_at asc})` 选批 → `deleteMany({id in ids, started_at lt cutoff})`（选删间复检，防竞态），直至空批。
- `sweepExpiredVendorCallLogs()`：按 `finished_at < cutoff`（Q-3）选批 `(user_id, vendor, task_id)` → `deleteMany({OR: 三元组, finished_at lt cutoff})`。
- 单次 sweep 串行执行两表并去重并发（`activeSweep` 模式同 flow 版），结果 `console.info("[log-retention] sweep completed", {...cutoff/deleted/batches/durationMs})`。
- `startLogRetentionScheduler(): () => void`（NODE_ENV=test 直接返回空函数）；`main.ts` 在 `startFlowVersionRetentionScheduler()` 旁挂载，`stopLogRetentionScheduler()` 加入 shutdown 序列（紧邻 `stopFlowVersionRetentionScheduler()` 调用处）。

### 5.6 复用端点（零改动）

| FR | 端点 | 说明 |
|---|---|---|
| FR-M3 | `GET /stats/vendors` | 厂商成功率/平均耗时/最近状态（近 7 天） |
| FR-M4 / Q-1 | `GET /admin/muse-pool/status`、`GET /admin/muse-pool/tasks?limit=200` | 可用账号数、browser_running、排队任务数推导 |
| FR-T1 Tab1 / FR-T5 | `GET /admin/muse-pool/tasks?limit=20`、`DELETE /admin/muse-pool/tasks/:tid`、`POST /admin/muse-pool/tasks/clear` | musePool.ts 已有 `listMuseTasks/deleteMuseTask/clearMuseTasks` 封装 |
| FR-T1 Tab2 | `GET /tasks/logs`（admin 会话：跨用户 userId、pageSize>20） | users.ts `listPlatformTaskLogs` 已在 QueueMonitorView 使用 |
| FR-O2 | `GET /stats`、`GET /stats/dau`、`GET /stats/vendors` | 现有区块保留不动 |

## 6. 前端详细设计（admin-web）

### 6.1 路由与导航

- `router/index.ts` children 增加 4 条（AdminLayout 下，紧随 dashboard 之后）：
  `/monitoring` → `MonitoringView.vue`（监控看板）、`/monitoring/requests` → `RequestLogsView.vue`（请求日志）、`/monitoring/tasks` → `TaskTrackingView.vue`（任务跟踪）、`/monitoring/health` → `HealthProbesView.vue`（健康探针）；`meta: { title, group: '日志与监控' }`。守卫零改动（现有 `!auth.isAdmin → /login?redirect=` 全局覆盖，BR-8）。
- `AdminLayout.vue` navGroups 在「概览」组之后插入 `{ label: '日志与监控', items: [4 项] }`；图标建议 `Monitor / Document / Timer / CircleCheckFilled`（最终以 Designer `ui-design.html` 定稿为准，菜单命名与排序 PRD 已授权 Designer）。

### 6.2 新 API 模块 `src/api/observability.ts`

`apiRequest<T>` 封装 4 个函数与 TS 类型：`getObservabilityHealth()`、`getRequestMetrics({window})`、`getRequestLogs(params)`、`getRequestLogDetail(id)`；类型与 §5 响应形状一一对应。

### 6.3 视图要点（交互细节以 `ui-design.html` 为准）

| 视图 | 数据源 | 要点 |
|---|---|---|
| MonitoringView | health + metrics + stats/vendors + muse-pool status/tasks | 区块：服务实例状态卡（≥5 目标，两级状态）、请求趋势（echarts 折线 + 1h/24h/7d 切换 + summary 卡：请求量/错误率/慢/中断）、厂商健康摘要、号池与队列摘要。自动刷新 30s（OP-6 固定）；每区块独立 try/catch → 区块内 el-alert + 重试按钮（FR-M6，QueueMonitor 模式）；`dataSource:"unconfigured"` → 趋势区块空态文案 |
| RequestLogsView | request-logs list + detail | 固定顶栏边界提示（FR-R4/AC-5：「仅记录慢请求与中断请求，当前慢阈值 X ms」取响应 meta）；筛选工具栏（时间范围 1h/24h/7d/自定义、方法、状态码分类、路径前缀、用户、仅中断/仅慢）；表格列 = FR-R1 全列（中断标记用 tag）；分页（pageSize 50/100/200，上限 500）；行点击抽屉：字段摘要 + el-timeline 渲染 trace.events + `abortedAtMs` + 截断标记（truncated/originalLength，AC-4）；**【v2 增量】**工具栏 +「按请求 ID 精确查询」入口（§6.5，404 → 空态引导卡片）+ 详情抽屉尾部「下游链路说明」区块（§6.6） |
| TaskTrackingView | muse-pool tasks + /tasks/logs | 双 Tab（FR-T1）：Tab1 Muse 任务 ≤20 条，前端本地过滤（类型/状态/关键字，FR-T3），行展开详情（账号/attempt/排队耗时/纯生成耗时/总耗时/原始错误，FR-T4），单条删除与清空均 `ElMessageBox.confirm` 二次确认（BR-4/AC-6），操作后即时刷新；Tab2 vendor 日志 `listPlatformTaskLogs` 后端分页（类型/状态/用户/时间范围，FR-T3），只读无删除入口；状态映射三色：进行中(queued/processing/running)/成功(succeeded)/失败(failed)，原始状态保留在详情（FR-T2）；Tab1 自动刷新 30s |
| HealthProbesView | health | 目标卡：两级状态分开展示（FR-H1/RISK-3）、时延、关键信息（version/gitHash/uptimeMs/accounts/browser_running，FR-H2）；「立即探测」按钮（FR-H3）；自动探测 60s（OP-6）；会话内历史列表（内存保存最近 50 轮：时间 + 各目标状态摘要，FR-H4/OP-5）；单目标超时显示「超时」+上限值；只读，无任何重启/升级入口（BR-5/FR-H5） |
| DashboardView 增强区块 | metrics(today) + health + muse-pool tasks | 「平台核心指标」kpi-grid 后新增「平台运行摘要」surface-card：今日请求量、今日错误率、当前排队任务数（Q-1 口径标注）、服务健康摘要（正常 x / 异常 y / 降级 z 计数）；数值与监控看板/探针页同端点同口径（FR-O1/AC-8）；独立降级区块不影响现有 KPI/DAU/厂商区块（FR-O2） |

### 6.4 通用约定

- 时间一律本地时区展示（BR-7）；数字格式化复用 DashboardView 现有 `formatNumber` 风格。
- 自动刷新 `setInterval` + `onUnmounted` 清理；`document.hidden` 时暂停轮询（省资源，非行为变更）。
- 401/403 由 `apiRequest` 现有错误链处理；403 提示「无管理员权限」（AC-9）。
- echarts 按需引入（`echarts/core` + LineChart/BarChart + Tooltip/Grid 组件），避免全量包体。

### 6.5 【v2 增量】按请求 ID 精确查询与无命中空态引导（FR-R6、AC-11）

**后端改动：无。** 复用 §5.4 既有设计的 detail 端点 `GET /admin/observability/request-logs/:id`（命中返回详情、未命中 404），无任何新增端点、参数或字段修改——**例外：无**。`api_request_logs.id` 即请求 ID（requestId，`requestTrace.ts:171` 以 `id: requestId` 落库），主键等值查询天然命中主键索引，不引入列表端点 requestId 参数（D10）。

**入口与行为（RequestLogsView）**：

- 筛选工具栏新增「按请求 ID 精确查询」输入框 + 查询按钮（回车同触发）。
- 输入校验（防误查 + 防命令注入，进入查询与复制命令前同规则）：trim 后非空、长度 ≤128、字符白名单 `[A-Za-z0-9._:@-]`（覆盖 crypto.randomUUID、`req_` 前缀格式与外部传入的 x-trace-id/x-request-id——`trace.ts:47` 允许调用方自带 ID，不能只认 UUID）；含白名单外字符（引号、`$`、空格、分号、管道等 shell 元字符）时输入框报错「请求 ID 仅支持字母、数字及 . _ : @ -」，不发起查询、不生成命令。
- `getRequestLogDetail(trimmedId)`（§6.2 既有封装）：200 → 打开详情抽屉（复用现有行点击抽屉）；404 → 展示空态引导；其余错误 → 区块级错误态（FR-M6 模式）。

**空态引导内容**（视觉呈现以 `ui-design.html` v5 为准，本节约束内容与行为）：

① 未命中可能原因（4 条，按可能性排序）：

| # | 原因 | 补充说明 |
|---|---|---|
| 1 | 该请求未达落库条件（最常见） | 按现行落库边界（BR-2）：仅慢请求（时长 ≥ 当前慢阈值，页面固定提示条已展示的 `meta.slowThresholdMs`）或客户端中断请求写入 `api_request_logs`；瞬时 4xx/5xx 正常完成的请求**不落库**（EXP-94 将评估扩展落库策略） |
| 2 | 已超出保留期 | `api_request_logs` 保留 30 天（env 可覆盖，§5.5），超期记录已由保留任务删除 |
| 3 | 输入的不是请求 ID（requestId） | 请求 ID 形如 UUID 或 `req_` 前缀串（来源见 §6.5 输入校验）；任务 ID（taskId）属任务跟踪域，可尝试在「任务跟踪」页按关键字检索 |
| 4 | 罕见：落库失败 | hono-api stdout trace 行含 `persist_failed` 事件可证实（写入 DB 失败时中间件仅记 stdout） |

② 服务器侧排查命令模板卡片（`<REQUEST_ID>` 以用户输入动态填充，`<PROJECT_ROOT>` 保留占位符并在卡片内注明本地部署默认值 = start.sh 所在的仓库根目录）：

| 服务 | 日志路径 | 命令 | 说明 |
|---|---|---|---|
| tapcanvas-api（hono-api，主排查点） | `<PROJECT_ROOT>/logs/tapcanvas-api.log` | `grep -F -- '<REQUEST_ID>' <PROJECT_ROOT>/logs/tapcanvas-api.log` | **全量事实源**：每个经过 hono-api 的请求都有一行 JSON trace（`request_finished` / `client_abort` / `still_running` / `persist_failed`，`console.warn` 输出），即使未落库也存在 |
| 全服务兜底 | `<PROJECT_ROOT>/logs/` | `grep -rF -- '<REQUEST_ID>' <PROJECT_ROOT>/logs/` | 预期仅 tapcanvas-api.log 命中——muse2api / agents-bridge / 异步 worker 的 stdout 现状**不携带请求 ID**（发送端断链，EXP-95 改造）；此命令用于覆盖未来传播开通后的场景与自定义文件名部署 |

- 两条命令统一使用 `grep -F --`：`--` 终止选项解析，防止以 `-` 开头的外部 ID（x-trace-id 可由调用方自定义，`trace.ts:47`）被 getopt 解析为 grep 的选项；`-F` 固定串匹配，防止 ID 中 `.` 等正则元字符造成误匹配（ID 白名单 `[A-Za-z0-9._:@-]` 为防御性设计，允许这两类字符）。
- 命令路径取值映射源：`start.sh` spawn_detached 各服务 `--logfile`/日志参数（postgres/redis/muse2api/agents-bridge/tapcanvas-api/workflow-runtime-worker/async-image-worker/inprocess-worker/tapcanvas-web/admin-web 全部为 `<项目根>/logs/<服务名>.log`）；每条命令附一键复制按钮（`navigator.clipboard` + execCommand fallback），复制内容为填充后的命令文本。
- 空态引导与列表空态（「当前筛选范围内无慢请求或中断请求记录」）是两个不同场景：前者按 ID 查询 404 触发，后者列表查询空结果触发，不得混用文案。

**文案与常量存放位置**：新增前端常量文件 `admin-web/src/constants/observability.ts`——未命中原因清单、排查命令模板（service/logPath/command/note）、断链下游清单（§6.6）集中定义。**纯前端常量，无后端配置端点**（避免为文案新增端点；部署形态变化时改一处常量并升版）。页面不硬编码文案，一律引用常量。

### 6.6 【v2 增量】trace 详情「下游链路说明」区块与「未知/断链」标注（FR-R7、AC-12）

**后端改动：无。** 只读消费 `getRequestLogDetail` 返回的 `trace.events[].stage`（v1 §5.4 既有形状），不新增 trace 事件、不改 trace 结构、不新增接口字段。

**判定规则（前端，基于现有事件流 + 静态知识）**：

| 判定 | 规则 | 呈现 |
|---|---|---|
| muse 分发跳「已关联」 | `trace.events` 中存在 `stage === "task:vendor:dispatch"` 的事件（源码锚点：`task.service.ts:2492`；muse 执行开始另有 `task:run:begin`，不作为跳判定锚） | 时间线后渲染「已关联跳」行：`muse2api 异步任务分发已发生（vendor/taskKind 见事件 meta）；任务 ID 与本请求 ID 的映射暂未落库，暂不可在任务跟踪页按请求 ID 检索（EXP-94 落地后开通）` |
| 三跳断链标注 | **静态区块**，不依赖事件判定（三跳调用点在现有 trace 结构中无事件痕迹，无法机器判定是否发生——D11） | 渲染「未知/断链」说明区块：固定文案「时间线仅覆盖 hono-api 进程内事件；以下下游的处理即使发生也不携带本请求 ID，不会出现在本时间线与按 ID 检索结果中」+ 下游清单（来自常量）：media-worker（Go，gRPC，RPC 未携带请求 ID metadata）、agents-bridge 对话链路（HTTP /chat 未携带请求 ID 头）、异步 worker ×3（BullMQ payload 未携带请求 ID）；区块尾注「发送端传播改造另行立项（EXP-95）」 |

**呈现字段约束**：

- 区块全部内容来自前端常量 + `events[].stage` / 事件 `meta`（vendor/taskKind），无新增字段；el-timeline 本身渲染逻辑零改动，说明区块是时间线后的附加节点。
- 措辞约束：断链区块不得写死「本次请求经过了 media-worker」等未证实事实——三跳是否发生不可判定，一律用「即使发生也不可按本请求 ID 追溯」表述；「已关联跳」行仅在有 `task:vendor:dispatch` 事件时渲染，同样不推断 muse 任务执行结果；「已关联跳」行仅陈述「muse2api 异步任务分发已发生」这一机器可判定事实，全文禁用「已按请求 ID 关联，可在任务跟踪页检索」类表述——任务 ID 与请求 ID 的映射暂未落库，按请求 ID 检索任务属 EXP-94 范围。
- 与「无下游调用」空态的区别：`trace.events` 除 `request:start` 外无任何业务阶段事件时，时间线本身呈现「无下游调用」空态（既有行为）；断链说明区块与此**可并存且语义不同**（前者=本进程内无事件，后者=跨进程处理不可追溯），视觉上必须可区分（样式以 `ui-design.html` v5 为准）。

## 7. 实现步骤

### 7.1 BackendDev（S2a 契约 + S3b 实现）

前置：本 design.md §5 为实现蓝本；**S2a 先以 §5 端点形状固化 `api-contract.md`**（G2a PASS 后前端才依赖其开工）。

1. `request-metrics.ts`：`readSlowThresholdMs` / `incrementRequestMetrics` / `readRequestMetricsSeries`；配套 `request-metrics.test.ts`（键映射、窗口与降采样、summary 计算、`unconfigured` 分支）。
2. `requestTrace.ts` 接入桶写（finally 内 try/catch、fire-and-forget、无新增 await）；慢阈值解析切至共享 helper。
3. `request-logs.repo.ts` 新增 `listApiRequestLogsPage` / `getRequestLogDetail`（旧 `listApiRequestLogs` 与 `GET /stats/requests` 不动）。
4. `observability.routes.ts`：守卫（复制 muse-pool 模式）+ 4 端点，响应形状严格按 §5（S2a 契约以此为源）。
5. `log-retention.ts` + `main.ts` 挂载与停机注销；配套 `log-retention.test.ts`（cutoff 计算、批次循环、复检条件）。
6. `app.ts` 挂载 `/admin/observability`。
7. 自测：`npm test`、`npm run build`、§10 冒烟 curl 全绿后合入验证分支。

### 7.2 FrontendDev（S3a）

前置必读：`ui-design.html`（S1b 定稿：菜单命名/排序/图标/空态文案以其为准）+ `api-contract.md`（S2a）；本设计 §6 视图要点为实现约束。

1. G2a PASS 前可先行：echarts 依赖引入（按需注册）+ `api/observability.ts` 类型与封装 + 4 条路由与 navGroups 分组（视图先放骨架）。
2. G2a PASS 后按页实现：RequestLogsView（边界提示条 → 筛选工具栏 → 表格分页 → 详情抽屉 timeline/截断标记）→ TaskTrackingView（双 Tab → 三色映射 → 二次确认）→ HealthProbesView（目标卡 → 立即探测/60s → 会话历史 50）→ MonitoringView（四区块 + echarts 趋势 + 30s 轮询 + 独立降级）→ DashboardView「平台运行摘要」区块。
3. 逐条对照 PRD「空态、异常态、无权限态」9 类文案与 AC-9 自检。
4. 自测：`npm run build` + 本地联调（后端已合入验证分支后）。
5. **【v2 增量】**RequestLogsView 追加：①「按请求 ID 精确查询」入口（`src/constants/observability.ts` 新建：输入校验白名单、未命中原因清单、排查命令模板、断链下游清单四组常量集中于此；查询复用 `getRequestLogDetail`，404 → 空态引导卡片 + 一键复制）；②详情抽屉尾部「下游链路说明」区块（`task:vendor:dispatch` 精确匹配 → 「已关联」行 + 三跳断链静态区块，措辞按 §6.6 约束）；③自检 §10 新增验证步骤 8~10。文案一律引常量，视觉对齐 `ui-design.html` v5。

## 8. 受影响组件清单

**hono-api（tapcanvas/apps/hono-api）**

| 文件 | 改动 |
|---|---|
| `src/modules/observability/observability.routes.ts` | 新增：路由组 + 守卫 + 4 端点 |
| `src/modules/observability/request-metrics.ts` | 新增：桶写入 `incrementRequestMetrics`、读取 `readRequestMetricsSeries`、`readSlowThresholdMs` |
| `src/modules/observability/request-metrics.test.ts`、`log-retention.test.ts` | 新增：vitest 单测（桶键映射/窗口降采样/保留 cutoff/批次循环，内存 Redis mock 或接口注入） |
| `src/modules/observability/log-retention.ts` | 新增：两表 sweep + 调度器 |
| `src/modules/observability/request-logs.repo.ts` | 修改：新增 `listApiRequestLogsPage` / `getRequestLogDetail`（旧函数不动） |
| `src/middleware/requestTrace.ts` | 修改：finally 内 +1 次桶写（try/catch 包裹）；慢阈值解析改调 `readSlowThresholdMs` |
| `src/main.ts` | 修改：挂 `startLogRetentionScheduler()`，shutdown 注销 |
| `src/app.ts` | 修改：import + `app.route("/admin/observability", ...)` |

**admin-web**

| 文件 | 改动 |
|---|---|
| `src/api/observability.ts` | 新增 |
| `src/views/MonitoringView.vue` / `RequestLogsView.vue` / `TaskTrackingView.vue` / `HealthProbesView.vue` | 新增 |
| `src/router/index.ts` | 修改：+4 路由 |
| `src/layouts/AdminLayout.vue` | 修改：navGroups +1 组 |
| `src/views/DashboardView.vue` | 修改：+「平台运行摘要」区块 |
| `src/constants/observability.ts` | **【v2 增量】新增**：未命中原因清单、排查命令模板（service/logPath/command/note）、断链下游清单、ID 输入校验白名单 |
| `package.json` | 修改：+echarts（按需引入） |

**【v2 增量】不改**：hono-api（空态引导复用 §5.4 detail 端点、断链区块只读既有 trace 字段，零后端改动）、muse2api、agents-cli、workers、tapcanvas/web。

**不改**：muse2api、agents-cli、workers、tapcanvas/web、prisma schema（无表结构变更；分钟桶在 Redis，保留策略用现有索引）。

## 9. 数据与状态

| 数据 | 变更 | 说明 |
|---|---|---|
| Redis | 新增 key `metrics:req:{yyyyMMddHHmm}`（hash：total/error/abort/slow），TTL 7d 滑动 | 唯一新增存储；写失败静默降级；无迁移 |
| PostgreSQL | 无 schema 变更；两日志表新增定时删除（30d/90d） | 删除走既有索引；cutoff 后数据不可恢复（保留策略即预期行为，首次上线后 30 天才出现首批删除） |
| 前端状态 | 探针历史（最近 50 轮）会话内存 | OP-5：刷新即失，符合本期口径 |

## 10. 验证计划（本地可执行）

```bash
# 1) 后端单测（hono-api，vitest）
cd tapcanvas/apps/hono-api && npm test -- request-metrics log-retention request-logs

# 2) 后端构建
cd tapcanvas/apps/hono-api && npm run build

# 3) 前端类型检查 + 构建
cd admin-web && npm run build        # vue-tsc --noEmit && vite build

# 4) 本地起服（start.sh 全栈）后接口冒烟（admin 登录态 cookie）
curl -s http://127.0.0.1:8788/admin/observability/health | jq '.targets[].status'
curl -s "http://127.0.0.1:8788/admin/observability/metrics/requests?window=1h" | jq '.summary'
curl -s "http://127.0.0.1:8788/admin/observability/request-logs?range=24h&page=1&pageSize=5" | jq '.total'
curl -s http://127.0.0.1:8788/admin/observability/request-logs/<id> | jq '.trace.truncated'

# 5) AC-3 构造法：REQUEST_TRACE_SLOW_MS=1 重启 hono-api → 任意正常请求即按"慢"落库；
#    浏览器中止一个长请求（或 curl --max-time 1）→ aborted 落库；恢复正常阈值后正常请求不入表
# 6) AC-7 停起验证：kill muse2api → 探针页该目标 error、其余目标正常；重启 → 恢复 ok
# 7) 保留 sweep 验证：REQUEST_LOG_RETENTION_DAYS=0 无效（≥1），插一条 started_at 早于 cutoff 的记录
#    （SQL 手工构造）→ 手动触发 sweep 单测或等启动后 60s 首扫，核对删除计数日志 [log-retention]

# 8)【v2 增量】按 ID 命中路径：REQUEST_TRACE_SLOW_MS=1 构造一条落库请求 → 请求日志页输入其 requestId
#    → 详情抽屉打开且字段完整
# 9)【v2 增量】按 ID 未命中路径：输入随机 UUID → 空态引导卡片出现（4 条未命中原因 + 2 条排查命令）；
#    点击复制后粘贴执行 `grep -F -- '<该ID>' logs/tapcanvas-api.log`，确认能命中该请求的 stdout trace 行
#    （该请求未落库时同样有行——全量事实源）；输入含引号/空格的字符串 → 校验报错且不发起查询
# 10)【v2 增量】断链标注：打开含 task:vendor:dispatch 事件的慢请求详情 → 时间线后出现「已关联」行 +
#    「未知/断链」静态区块；打开无 dispatch 事件的慢请求 → 仅断链区块；两区块视觉与「无下游调用」
#    空态可区分（对照 ui-design.html v5）
```

KPI 复核：KPI-2 接口 P95（500 条上限内实测）；KPI-3 探针单轮 `roundMs ≤ 5000`；KPI-4 看板首屏 ≤3s。

## 11. 需求追溯

| PRD | 设计落点 |
|---|---|
| FR-M1 | §5.2 health 端点目标表；看板状态卡 |
| FR-M2 | §5.3 分钟桶 + 趋势端点（OP-3 已关闭，解除「口径待定」约束） |
| FR-M3 | §5.6 复用 `/stats/vendors` |
| FR-M4 | §5.6 复用 `/admin/muse-pool/status` + tasks（Q-1） |
| FR-M5/M6 | §6.3 MonitoringView 30s 轮询 + 区块独立降级 |
| FR-R1/R2 | §5.4 `listApiRequestLogsPage` + list 端点筛选/分页 |
| FR-R3 | §5.4 detail 端点 + 抽屉 timeline + 截断标记 |
| FR-R4 | 响应 `meta.slowThresholdMs` + 页面固定提示（AC-5） |
| FR-R5 | §6.3 RequestLogsView 空态/加载态/错误态（文案依 PRD 空态表） |
| FR-T1 | Tab1 `/admin/muse-pool/tasks`；Tab2 `/tasks/logs`（D6） |
| FR-T2 | §6.3 三色统一映射，原始状态留详情 |
| FR-T3/T4 | Tab1 本地过滤 + 展开；Tab2 后端分页筛选 + payload 摘要 |
| FR-T5 | musePool.ts 既有删除/清空 + 二次确认（BR-4） |
| FR-T6 | Tab1 30s 自动刷新 |
| FR-O1/O3 | §6.3 Dashboard 区块；今日指标走 `window=today`（OP-3 解除后四项全实现） |
| FR-O2 | 现有区块零改动（§2.7） |
| FR-H1 | §5.2 七目标两级状态（D4 进程内直读收口口径） |
| FR-H2 | 目标卡字段（version/gitHash/uptimeMs/accounts/browser_running） |
| FR-H3 | 立即探测按钮 + 60s 轮询（D5 探测即读） |
| FR-H4 | 会话内历史 50 轮（OP-5） |
| FR-H5 | 探针只读（BR-5） |
| FR-R6 | §6.5 按 ID 精确查询复用 detail 端点（D10）+ 空态引导（未命中原因 4 条 + 排查命令模板 2 条，常量见 §8） |
| FR-R7 | §6.6 断链兜底：`task:vendor:dispatch` 机器判定「已关联」行 + 三跳静态说明区块（D11）；逐跳精确标注归 EXP-95 |
| BR-1 | D1 守卫（401/403） |
| BR-2 | 落库边界零改动（requestTrace 只加桶写，不动落库条件） |
| BR-3 | 白名单输出 + 沿用 18k 截断（§5.4） |
| BR-4 | TaskTracking 二次确认 |
| BR-5 | §5.2 只读链路 |
| BR-6 | list pageSize≤500 / Muse 20 条 / vendor pageSize≤100（`listVendorCallLogsPage` 内建） |
| BR-7 | 桶 key UTC + 前端本地展示 |
| BR-8 | 现有全局守卫覆盖新路由 |
| BR-9 | D6/D9 复用端点，零口径漂移 |
| AC-1~AC-10 | §4 IA、§5/§6 各节 + §10 验证步骤逐条对应（AC-8 数值同端点一致性由共用端点天然保证） |
| AC-11/AC-12 | §6.5 / §6.6 + §10 验证步骤 8~10 |

## 12. 风险与边界

| # | 风险 | 应对 |
|---|---|---|
| R1 | Redis 不可用时指标缺失（桶写静默丢弃） | 端点返回 `dataSource` 与点间隙如实反映；stdout trace 仍是全量事实源（PRD RISK-1 语义不变）；文档标注看板指标「尽力而为」 |
| R2 | `7d` 窗口 pipeline 读 10,080 个 key | 分批 500/批；降采样后仅返回 168 点；本地量级实测纳入 KPI-4 复核；如超预期再引入 `SCAN`+按小时聚合桶（本期不做，避免双写口径） |
| R3 | method/user 深分页在 method 筛选下无索引 | 时间条件（默认 range 或 since/until 必传其一）经 `idx_started_at` 收敛；30 天保留上限控制表体量；KPI-2 实测兜底 |
| R4 | vendor 卡死 running 行永不清理由（Q-3） | 量级极小、迟早终结；记录为已知边界 |
| R5 | 探针把 muse2api readyz 的浏览器重启窗口报为 degraded | 两级状态分开展示（RISK-3 对策即 FR-H1 本意）；degraded ≠ error，看板摘要分开计数 |
| R6 | echarts 新依赖包体 | 按需注册组件；仅监控看板路由懒加载 |
| R7 | 慢阈值 env 变更导致历史桶 slow 计数口径不一致 | slow 计数按写入时阈值，读取端展示当前阈值并标注；仅影响 slow 维度展示，不影响 total/error/abort |
| R8 | **【v2 增量】**排查命令模板与本地部署形态耦合：`<PROJECT_ROOT>/logs/<服务名>.log` 映射源自 start.sh；compose/容器等部署路径不同，复制的命令需运维按实际路径调整 | 路径保留 `<PROJECT_ROOT>` 占位符并在卡片注明本地默认值；映射集中单一常量文件，部署形态变化只改一处；命令在用户侧 shell 执行，admin 不代执行（§2.11），路径不准不产生平台侧风险 |
| R9 | **【v2 增量】**断链静态标注的「可能经过」措辞精度：三跳是否发生不可判定，区块为固定说明而非逐跳事实 | 措辞约束写进 §6.6（禁写死事实；「已关联」行禁用「已按请求 ID 关联，可在任务跟踪页检索」表述，按请求 ID 检索任务归 EXP-94）；「已关联」行仅在机器可判定锚（`task:vendor:dispatch`）存在时渲染；逐跳精确化依赖 EXP-95 发送端补事件，作为已知边界记录 |
| R10 | **【v2 增量】**复制的 grep 命令嵌入用户输入的 ID 文本 | 输入字符白名单 `[A-Za-z0-9._:@-]`（§6.5），白名单字符在单引号命令串内无 shell 元字符风险；命令统一 `grep -F --` 加固（`--` 终止选项解析、`-F` 固定串匹配）；校验不通过不生成命令、不发起查询 |

## 13. 待确认事项（报 Leader，不阻塞 S2a）

1. **Q-1/Q-2/Q-3**（§3 口径精化）——建议 G1 时随设计门一并确认；若改判，仅影响展示口径标注与 sweep 条件列，不改架构。
2. 前端图表库选 echarts（D7）——如 Designer 稿要求其他视觉载体（纯 SVG 等），G1 时对齐。
## 14. 评审回应（ArchReviewer design v2 增量评审 FAIL → v3）

| 评审项 | 级别 | 结论 | v3 落点 |
|---|---|---|---|
| B-1：§6.6「已关联」行文案「已按请求 ID 关联，可在任务跟踪页检索」越界承诺 EXP-94 能力（muse 任务对象无 request_id 字段、`vendor_api_call_logs` 无 request_id 列、任务跟踪页两 Tab 均无按 requestId 检索入口，且与本设计非目标 10 自相矛盾） | 阻断 | 采纳 | §6.6 呈现文案改为「muse2api 异步任务分发已发生（vendor/taskKind 见事件 meta）；任务 ID 与本请求 ID 的映射暂未落库，暂不可在任务跟踪页按请求 ID 检索（EXP-94 落地后开通）」；禁用表述写入 §6.6 措辞约束与 R9；判定锚语义与渲染条件（仅 `task:vendor:dispatch` 事件存在时渲染）不变 |
| 建议 1：排查命令加固 `grep -F --` / `grep -rF --` | 非阻断 | 采纳 | §6.5 两条命令与 §10 步骤 9 验证命令统一加固，理由附注于 §6.5；R10 同步记录 |
| 建议 2：文档头 prd 引用过期 + 暂定编号注记清理 | 非阻断 | 采纳 | 文档头改「上游 PRD：prd.md（v3 生效）」；摘除 §6.5 / §6.6 / §11 / §13 暂定编号临时注记（prd v3 已确认 FR-R6/R7、AC-11/12 编号一致） |

评审确认成立、本轮未改动项：断链兜底架构模式（静态区块 + muse 跳机器判定，D11）、R10 ID 输入白名单安全边界、D10 复用 detail 端点无遗漏例外。

## 15. 修订记录

| 版本 | 日期 | 修订人 | 修订内容 |
|---|---|---|---|
| v1 | 2026-12-29 | @Architect | 首版：基于 prd.md v1 + 11 条代码预研核验（本轮全部复核）+ OP-3/OP-4/OP-7 裁决产出；含 4 端点路由组、Redis 分钟桶细化、保留 sweep、前端 4 页与 Dashboard 增强、验证计划与 FR/BR/AC 追溯 |
| v2 | 2026-12-29 | @Architect | G1 重开增量升版（改进点 4 + 改进点 3 兜底标注，其余与 v1 一致）：新增 D10（按 ID 查询复用 detail 端点，零后端改动）、D11（断链 = muse 跳机器判定 + 三跳静态区块）、§6.5（按 ID 精确查询与空态引导：输入白名单校验、未命中原因 4 条、排查命令模板按 start.sh 路径映射、常量文件 `src/constants/observability.ts`）、§6.6（下游链路说明区块：判定规则、呈现字段约束、与「无下游调用」空态区分）、非目标 9~11、FrontendDev 步骤 5、组件清单常量文件、验证步骤 8~10、追溯 FR-R6/FR-R7/AC-11/AC-12（暂定编号）、风险 R8~R10；改进点 1/2 → EXP-94、发送端改造 → EXP-95 写入非目标 |
| v3 | 2026-12-29 | @Architect | G1 增量复审修订（回应 ArchReviewer design v2 评审：B-1 阻断 + 2 条非阻断，其余与 v2 一致，详见 §14 评审回应）：① §6.6「已关联」行呈现文案改为「muse2api 异步任务分发已发生……暂不可在任务跟踪页按请求 ID 检索（EXP-94 落地后开通）」，全文禁用「已按请求 ID 关联，可在任务跟踪页检索」表述（§6.6 措辞约束、R9 同步核改；判定锚语义与渲染条件不变）；② §6.5 两条排查命令与 §10 步骤 9 验证命令加固为 `grep -F --` / `grep -rF --`（理由附注 §6.5，R10 同步）；③ 文档头改「上游 PRD：prd.md（v3 生效）」，摘除 §6.5 / §6.6 / §11 / §13 暂定编号临时注记，新增 §14 评审回应 |
