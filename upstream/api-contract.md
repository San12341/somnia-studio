# API 契约 — EXP-92 admin 日志与监控

| 项 | 值 |
|---|---|
| Issue | EXP-92 |
| 产物 | api-contract.md v1 |
| 作者 | BackendDev |
| 日期 | 2026-12-30 |
| 上游 | `prd.md` v3 + `design.md` v3（S2a 以 design.md §5 端点形状为源） |
| Base Path | `http://127.0.0.1:8788/admin/observability`（admin-web 经 `/api` 反向代理访问同路径） |
| 验证分支 | `release/EXP-92-admin-logging-monitoring` |
| 本版范围 | 仅契约固化（S2a）；服务端实现属 S3b，G2a PASS 后另派 |

---

## 1. 通用约定

### 1.1 鉴权（BR-1，对齐 muse-pool 守卫语义）

- 本文档全部端点（新增 + 复用）仅 `role='admin'` 会话可访问。
- 路由组中间件逐请求执行：`Cache-Control: no-store` 响应头；未登录/会话失效 → `401`；已登录非 admin（含 disabled / deletedAt / guest）→ `403`。
- 统一错误体形状（与现有 `/admin/muse-pool/*` 完全同构）：

```jsonc
// 401
{ "error": "请先登录", "code": "unauthorized" }
// 403
{ "error": "需要管理员权限", "code": "forbidden" }
```

### 1.2 时间与数字口径

- 传输与存储一律 ISO 8601 UTC（BR-7）；前端本地时区展示。例外：muse2api 任务记录的 `created_at` / `updated_at` / `started_at` 为 Unix epoch 秒（上游既有格式，透传不改，见 §5.3）。
- `errorRate` 固定保留 4 位小数（Q-2）；`latencyMs` / `durationMs` / `duration_ms` 等时长一律整数毫秒（muse2api 任务计时字段除外：`queue_elapsed` / `elapsed` / `total_elapsed` 为秒、一位小数，上游既有格式）。

### 1.3 通用校验错误

```jsonc
// 400（参数非法；query 与 path 均适用）
{ "error": "Invalid query", "code": "invalid_query" }
```

`401` / `403` / `400` / `404` 之外不引入其他错误码；5xx 为服务端意外错误，形状同上（`code: "internal_error"`），前端按区块级错误态处理（FR-M6）。

---

## 2. 端点清单

### 2.1 新增端点（S3b 实现，本契约即实现蓝本）

| API-ID | Method | Path | 用途 | 权限 | 对应 |
|---|---|---|---|---|---|
| OBS-01 | GET | `/admin/observability/health` | 一轮全目标实时探测（探测即读） | admin | FR-M1、FR-H1~H3、AC-7 |
| OBS-02 | GET | `/admin/observability/metrics/requests` | 请求分钟桶趋势与汇总 | admin | FR-M2、FR-O1、AC-8 |
| OBS-03 | GET | `/admin/observability/request-logs` | 请求日志分页列表（筛选） | admin | FR-R1/R2/R4、AC-3/4/5 |
| OBS-04 | GET | `/admin/observability/request-logs/:id` | 请求日志详情（含 trace）**兼按 ID 精确查询（D10）** | admin | FR-R3、FR-R6、AC-4/11 |

### 2.2 复用端点（零改动，形状如实记录供前端对接）

| API-ID | Method | Path | 用途 | 权限 | 对应 |
|---|---|---|---|---|---|
| REUSE-01 | GET | `/stats/vendors` | 厂商健康摘要 | admin | FR-M3 |
| REUSE-02 | GET | `/admin/muse-pool/status` | 号池与队列摘要 | admin | FR-M4 |
| REUSE-03 | GET | `/admin/muse-pool/tasks?limit=N` | Muse 任务列表（N≤200） | admin | FR-T1 Tab1、Q-1 |
| REUSE-04 | DELETE | `/admin/muse-pool/tasks/:tid` | Muse 任务单条删除 | admin | FR-T5 |
| REUSE-05 | POST | `/admin/muse-pool/tasks/clear` | Muse 任务清空 | admin | FR-T5 |
| REUSE-06 | GET | `/tasks/logs` | vendor 调用日志分页（admin 特权参数） | 登录用户（admin 才可跨用户/大页） | FR-T1 Tab2 |

> FR-O2（`GET /stats`、`GET /stats/dau`）与运营总览现有区块口径零改动，不在本契约展开（BR-9）。

---

## 3. 新增端点详情

### 3.1 OBS-01 `GET /admin/observability/health`

探测即读：每次调用实时探测一轮，全目标并发（`Promise.allSettled`），单目标超时不阻塞整轮。严格只读（BR-5）。

**请求**：无 query / body。单目标超时上限服务端常量 3000ms，env `OBSERVABILITY_PROBE_TIMEOUT_MS` 可覆盖。

**响应 200**：

```jsonc
{
  "checkedAt": "2026-12-29T08:00:00.000Z",   // 本轮探测完成时刻
  "roundMs": 812,                             // 整轮耗时（KPI-3：≤5000）
  "targets": [ /* 恒为 7 个目标，顺序与下表一致 */ ]
}
```

**目标对象字段（逐一枚举，前端勿自造字段名）**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `key` | string | 目标标识，枚举见下表 |
| `label` | string | 中文展示名（服务端固定，如 `"muse2api 就绪"`） |
| `kind` | `"liveness"` \| `"readiness"` | 两级状态分开展示（FR-H1/RISK-3） |
| `status` | `"ok"` \| `"degraded"` \| `"error"` \| `"timeout"` \| `"not_configured"` | 判定见下表 |
| `latencyMs` | int \| null | 单目标耗时；`timeout` 时为超时上限值（默认 3000）；`not_configured` 时 null |
| `detail` | object \| null | 关键信息，字段按目标枚举见下表 |
| `checkedAt` | string | 该目标探测完成时刻 ISO UTC |

**七目标判定与 detail 字段表**（判定口径对齐 prd v3 探针目标表）：

| key | kind | 探测方式 | status 判定 | detail 字段（逐一枚举） |
|---|---|---|---|---|
| `muse2api_liveness` | liveness | HTTP GET `{MUSE2API_BASE_URL:-http://127.0.0.1:18610}/healthz` | 200 且响应 `status==="ok"` → ok；否则 error | `{ "time": int }`（epoch 秒，上游原样） |
| `muse2api_readiness` | readiness | 同 base `/readyz` | `status==="ready"` → ok；`status==="no_account"` → **degraded**；其余 error | `{ "accounts": int, "browser_running": bool }` |
| `tapcanvas_api_liveness` | liveness | 进程内 `readRuntimeBuildVersionMeta()`（能响应本端点即存活，恒 ok） | ok | `{ "version": string, "gitHash": string, "buildTime": string|null, "bootTime": string, "pid": int, "uptimeMs": int|null }`（与现有 `/health/version` 同字段） |
| `tapcanvas_api_readiness` | readiness | 进程内 `getRuntimeLifecycleStatus()` | `lifecycle.ready===true` → ok；否则 **error** | `{ "lifecycle": object }`（`getRuntimeLifecycleStatus()` 原样，与 `/health/ready` 的 `lifecycle` 字段一致） |
| `postgresql` | liveness | Prisma `$queryRaw SELECT 1`（计时） | 有返回 → ok；异常 error | `{ "latencyMs": int }` |
| `redis` | liveness | `getSharedRedis()`；实例为 null → **not_configured**；否则 `ping()` | PONG → ok；命令异常 error | `{ "latencyMs": int }` |
| `agents_bridge` | liveness | HTTP GET `{AGENTS_BRIDGE_BASE_URL:-http://127.0.0.1:8799}/health` | 200 且 `ok===true` → ok；否则 error | `{ "runtime": string, "profile": string, "upstreamVersion": string }`（上游 `/health` 原样，不含 `ok`） |

- HTTP fetch 对 muse2api 携带 `x-api-key`（`MUSE2API_API_KEY` 存在时）。
- 任一目标 `error` / `timeout` 不影响其余目标（AC-7：如 kill muse2api 后该两目标 error，其余正常）。
- **前端健康摘要归组约定（FR-O1/看板状态卡）**：正常 = `ok`；异常 = `error` + `timeout`；降级 = `degraded`；`not_configured` 单列「未配置」计数，不计入正常/异常。Redis `not_configured` 不是错误态（对应 metrics 端点 `dataSource:"unconfigured"`，见 §3.2）。

**响应示例**：

```jsonc
{
  "checkedAt": "2026-12-29T08:00:00.000Z",
  "roundMs": 812,
  "targets": [
    { "key": "muse2api_liveness", "label": "muse2api 存活", "kind": "liveness",
      "status": "ok", "latencyMs": 12, "detail": { "time": 1766995200 }, "checkedAt": "..." },
    { "key": "muse2api_readiness", "label": "muse2api 就绪", "kind": "readiness",
      "status": "degraded", "latencyMs": 23, "detail": { "accounts": 0, "browser_running": true }, "checkedAt": "..." },
    { "key": "agents_bridge", "label": "agents-bridge", "kind": "liveness",
      "status": "timeout", "latencyMs": 3000, "detail": null, "checkedAt": "..." }
    // ... 共 7 项
  ]
}
```

### 3.2 OBS-02 `GET /admin/observability/metrics/requests`

**Query 参数**：

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `window` | `"1h"` \| `"24h"` \| `"7d"` \| `"today"` | 否 | 默认 `"24h"`；非法值 → 400 |

**响应 200**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `window` | string | 回显实际生效窗口 |
| `granularity` | `"minute"` \| `"hour"` | `1h`/`24h`/`today` → minute；`7d` → hour |
| `fromIso` / `toIso` | string | 窗口起止（ISO UTC） |
| `points` | array | 见下；`dataSource:"unconfigured"` 时恒为 `[]` |
| `summary` | object | `{ "total": int, "error": int, "abort": int, "slow": int, "errorRate": number }` |
| `dataSource` | `"redis"` \| `"unconfigured"` | `REDIS_URL` 未设 → `unconfigured`（空态文案「聚合数据源未配置」，非错误态） |
| `slowThresholdMs` | int | 当前慢阈值（供前端标注） |

- `points[]` 元素字段：`{ "t": string(ISO UTC，分钟或小时对齐), "total": int, "error": int, "abort": int, "slow": int }`；缺桶按 0 计。
- `t` 命名规则：UTC 分钟桶 `metrics:req:{yyyyMMddHHmm}` 按窗口起点展开；桶归属按请求**开始分钟**（跨分钟请求不拆分）。
- `7d` 窗口降采样：60 桶求和为 1 小时点，恒 168 点。
- `today` = 服务器本地时区当日 00:00 → now（design D8），分钟粒度 ≤1440 点。

**汇总与比率口径（Q-2 固化）**：

- `summary.errorRate` = `(error + abort) / total`，`total=0` 时为 `0`；固定保留 4 位小数。
- 语义标注（UI/接口注释统一措辞）：**「(5xx + 客户端中断) / 总请求数」**。中断请求 `status` 为 null、与 5xx 实践中不相交；极小重叠按分子重复计，误差可接受（design Q-2 原文口径）。
- `error` = `status≥500` 计数；`abort` = 客户端中断计数；`slow` = 写入时按当时阈值判定的慢请求计数（R7：阈值变更不影响历史桶，前端以响应 `slowThresholdMs` 标注当前值）。
- FR-O1「今日请求量 / 今日错误率」= 前端调 `window=today` 取 `summary`（AC-8 与看板同端点同口径）。

**响应示例**：

```jsonc
{
  "window": "24h", "granularity": "minute",
  "fromIso": "2026-12-28T08:00:00.000Z", "toIso": "2026-12-29T08:00:00.000Z",
  "points": [
    { "t": "2026-12-29T07:59:00.000Z", "total": 12, "error": 0, "abort": 1, "slow": 2 }
  ],
  "summary": { "total": 1024, "error": 3, "abort": 9, "slow": 41, "errorRate": 0.0117 },
  "dataSource": "redis",
  "slowThresholdMs": 30000
}
```

**错误**：`400 { "error": "Invalid query", "code": "invalid_query" }`（window 非法）。

### 3.3 OBS-03 `GET /admin/observability/request-logs`（列表）

**Query 参数（逐一枚举）**：

| 参数 | 类型 | 必填 | 默认 | 校验与语义 |
|---|---|---|---|---|
| `range` | `"1h"` \| `"24h"` \| `"7d"` | 否 | — | 预设窗口，服务端展开为 `since=now-range, until=now` |
| `since` | ISO 8601 | 否 | — | `started_at >= since`；与 `until` 成对使用优先于 `range`（同传时 `range` 被忽略） |
| `until` | ISO 8601 | 否 | — | `started_at < until`（左闭右开） |
| `method` | string | 否 | — | 等值匹配，如 `POST`；大写归一 |
| `statusClass` | `"2xx"` \| `"4xx"` \| `"5xx"` | 否 | — | 2xx:200–299 / 4xx:400–499 / 5xx:≥500；中断请求 status 为 null，不落入任何分类 |
| `pathPrefix` | string | 否 | — | `path` 前缀匹配（startsWidth） |
| `userId` | string | 否 | — | 等值匹配 |
| `abortedOnly` | `"true"` / `"1"` | 否 | — | 仅中断请求（`aborted=1`）；其他值视为未传 |
| `slowOnly` | `"true"` / `"1"` | 否 | — | 仅慢请求（`duration_ms >= 当前慢阈值`，口径随 `meta.slowThresholdMs`） |
| `page` | int | 否 | `1` | ≥1 |
| `pageSize` | int | 否 | `100` | 1–500（BR-6），超界取边界值 |

**时间参数裁决口径（S-2 固化）**：`range` / `since` / `until` **三者均未传时，默认 `range=24h`**（即 since=now-24h, until=now）。优先级：显式 `since`+`until` > 显式 `range` > 默认 `range=24h`。仅传 `since` 或仅传 `until` 单边时：另一边不设界（`since` 单传 = `started_at >= since` 无上界；`until` 单传同理），不触发默认值。

**响应 200**：

```jsonc
{
  "items": [ /* 投影见 S-1 字段表，不含 trace */ ],
  "page": 1,
  "pageSize": 100,
  "total": 237,                       // 同 where count()
  "meta": { "slowThresholdMs": 30000 } // 供 FR-R4/AC-5 页面固定标注当前慢阈值
}
```

**`items[]` 投影字段（S-1 固化：FR-R1 全列 + `id` 供详情跳转 + `aborted`；逐一枚举，禁止增删改名）**：

| # | 字段 | 类型 | 对应 FR-R1 列 / 用途 |
|---|---|---|---|
| 1 | `id` | string | 请求 ID（= requestId，落库主键）；**行点击/详情跳转唯一凭据** |
| 2 | `startedAt` | string | 开始时间（ISO UTC） |
| 3 | `method` | string | 方法 |
| 4 | `path` | string | 路径 |
| 5 | `status` | int \| null | 状态码；**中断未产生响应时为 null** |
| 6 | `durationMs` | int \| null | 耗时（毫秒） |
| 7 | `aborted` | bool | 中断标记（前端 tag 渲染依据） |
| 8 | `stage` | string \| null | 阶段 |
| 9 | `userId` | string \| null | 用户（匿名请求为 null） |
| 10 | `apiKeyId` | string \| null | API Key（未用 Key 时为 null） |

- 投影**不含 `trace` / `trace_json`**（大字段仅在 OBS-04 详情返回）；行内判「慢」用 `durationMs >= meta.slowThresholdMs`，不另设 `slow` 字段。
- 排序恒为 `started_at desc`。

**响应示例**：

```jsonc
{
  "items": [
    { "id": "3f1c2a9e-...", "startedAt": "2026-12-29T07:58:12.000Z", "method": "POST",
      "path": "/v1/images", "status": null, "durationMs": 61234, "aborted": true,
      "stage": "muse_generate", "userId": "u_123", "apiKeyId": null }
  ],
  "page": 1, "pageSize": 5, "total": 237,
  "meta": { "slowThresholdMs": 30000 }
}
```

**错误**：`400`（page/pageSize 越界为数字、since/until 非 ISO、statusClass/range 非法枚举、since ≥ until）。

### 3.4 OBS-04 `GET /admin/observability/request-logs/:id`（详情，兼按 ID 精确查询）

**路径参数**：`id` = 请求 ID（requestId）。服务端按主键等值查询，无长度/字符白名单约束（输入白名单校验属前端行为，见 §4）。

**响应 200**（字段逐一枚举）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 请求 ID |
| `userId` | string \| null | 发起用户 |
| `apiKeyId` | string \| null | API Key |
| `method` / `path` | string | 方法 / 路径 |
| `status` | int \| null | 状态码（中断未产生响应为 null） |
| `stage` | string \| null | 中间件标记的处理阶段 |
| `aborted` | bool | 是否客户端中断 |
| `startedAt` / `finishedAt` | string | ISO UTC |
| `durationMs` | int | 总耗时毫秒 |
| `trace` | object \| null | 见下方二态结构 |

**`trace` 二态结构（判别依据：`truncated === true`）**：

```jsonc
// 形态一：完整 trace（未截断）
{
  "stage": "muse_generate",
  "abortedAtMs": 59120,            // 仅中断请求存在；相对 startedAt 的毫秒偏移
  "events": [                       // 事件时间线（el-timeline 渲染源）
    { "atMs": 0, "stage": "request:start" },
    { "atMs": 120, "stage": "task:run:begin", "meta": { } },
    { "atMs": 240, "stage": "task:vendor:dispatch", "meta": { "vendor": "muse", "taskKind": "image" } }
  ]
}

// 形态二：截断 trace（trace_json 超 18,000 字符，BR-3 沿用现有截断机制）
{
  "truncated": true,
  "originalLength": 24112,          // 原始 JSON 字符长度
  "preview": "{\"stage\":..."       // 原始 JSON 前 18,000 字符（字符串）
}
```

- 完整形态的 `events[]` 元素仅 `{ "atMs": int, "stage": string, "meta"?: object }`（源码核验，无其他字段）；`meta` 内容因阶段而异（如 `task:vendor:dispatch` 携带 `vendor` / `taskKind`）。
- FR-R7 断链标注判定锚：`events[].stage === "task:vendor:dispatch"` 精确匹配 → 前端渲染「已关联」行；`meta` 仅展示，不做其他判定。
- 截断形态下前端展示截断标记（AC-4），`preview` 为字符串原样展示，不做二次解析承诺。
- 脱敏（BR-3）：本端点字段白名单输出如上，不含 cookie / 凭据；`trace` 为中间件既有采集范围。

**错误**：

| 状态 | 体 | 场景 |
|---|---|---|
| 404 | `{ "error": "未找到该请求日志", "code": "request_log_not_found" }` | ID 无命中（含未落库、已过保留期、非请求 ID）——**即 FR-R6 空态引导触发信号** |
| 400 | `{ "error": "Invalid request", "code": "invalid_request" }` | 路径参数缺失（理论上路由不匹配，防御性定义） |

**按 ID 精确查询复用声明（D10 固化）**：本端点是「按请求 ID 精确查询」的唯一后端通道，**不新增端点、不加列表 requestId 参数、无任何例外**；命中（200）→ 详情抽屉，未命中（404）→ 前端空态引导卡片（未命中原因 4 条 + 排查命令模板 2 条，内容常量见 design §6.5，非本契约接口范畴）。

---

## 4. 前端调用约定（查询分流口径固化）

本节固化 Leader 派发口径第 6 项，FrontendDev 实现与 Tester 用例共同以此为准：

1. **请求 ID 输入框非空**（trim 后）：「查询」按钮与回车**仅**触发 OBS-04 按 ID 精确查询；列表筛选条件（时间/方法/状态码分类/路径前缀/用户/中断/慢）**不参与该次查询**、不发起 OBS-03。
2. **请求 ID 输入框为空**：查询按钮与回车走 OBS-03 列表筛选（按当前筛选条件 + 分页状态查询）。
3. **重置**：同时清空请求 ID 输入框与全部列表筛选条件，并按默认口径（S-2：range=24h）重新发起 OBS-03 列表查询。
4. **输入校验（进入查询前，防误查）**：trim 后非空、长度 ≤128、字符白名单 `[A-Za-z0-9._:@-]`；白名单外字符（引号、`$`、空格、分号、管道等 shell 元字符）→ 输入框报错「请求 ID 仅支持字母、数字及 . _ : @ -」，**不发起查询、不生成排查命令**。
5. OBS-04 返回 404 → 空态引导卡片（FR-R6/AC-11）；其余错误 → 区块级错误态（FR-M6 模式）。

---

## 5. 复用端点详情（零改动，现状形状记录）

### 5.1 REUSE-01 `GET /stats/vendors`（厂商健康摘要，FR-M3）

**Query**：`days`（默认 7，1–365）、`points`（默认 60，1–180）。

**响应 200**：

```jsonc
{
  "days": 7, "points": 60,
  "vendors": [
    { "vendor": "muse", "total": 320, "success": 300, "avgDurationMs": 4567,
      "successRate": 0.9375,            // success/total，total=0 时为 0
      "lastStatus": "succeeded",        // "succeeded" | "failed" | null
      "lastAt": "2026-12-29T07:59:00.000Z",   // 可 null
      "lastDurationMs": 4120,           // 可 null
      "history": [ { "status": "succeeded", "finishedAt": "2026-12-29T07:00:00.000Z" } ] }
  ]
}
```

- 口径：近 `days` 天（默认 7 天）已完成（succeeded/failed）调用；`running` 不计入分子分母。

### 5.2 REUSE-02 `GET /admin/muse-pool/status`（号池与队列摘要，FR-M4）

muse2api `/admin/status` 透传。**响应 200 关键字段**（前端仅消费下列字段，其余字段存在但不必使用）：

| 字段 | 类型 | 用途 |
|---|---|---|
| `stats` | object | `{ "total": int, "enabled": int, "disabled": int, "healthy": int, "error": int, "expiring": int, "expired": int }`（账号维度计数） |
| `browser_running` | bool | 浏览器进程状态 |
| `accounts` | array | 账号列表原样（`enabled` / `ok` / `label` 等字段） |
| `generation_queue` | object | 队列超时配置（`queue_timeout` 秒） |
| `tasks` / `media_count` / `essential_cookies` / `base_url` / `config` | — | 上游原样，本期前端不依赖 |

> **Q-1 边界说明**：`stats` 仅含**账号维度**计数，**不含任务计数**——排队任务数不得从本端点推导（prd v3 指标口径表的「stats 口径」经源码核验不存在，修正见 §5.3）。

### 5.3 REUSE-03 `GET /admin/muse-pool/tasks?limit=N`（Muse 任务列表 + Q-1 数据源）

muse2api `/admin/tasks?limit=N` 透传；`limit` 上限 200。

**响应 200**：

```jsonc
{
  "tasks": [
    { "id": "task_ab12cd34ef56ab12cd34", "object": "task", "kind": "image",
      "prompt": "...", "api_prompt": "...", "size": "...",
      "status": "queued",            // 原始状态枚举见下
      "progress": 45,                // 可缺省
      "created_at": 1766995200,      // epoch 秒
      "updated_at": 1766995800,      // epoch 秒
      "result": null,                // 完成后为媒体元数据对象
      "error": null,                 // 最终错误
      // —— 以下为运行中/完成后补充字段（可缺省，FR-T4 展开依据）——
      "account": "acc_1",            // 执行账号
      "attempt": 2,                  // 尝试次数
      "queue_elapsed": 3.5,          // 排队耗时（秒，一位小数）
      "elapsed": 42.1,               // 纯生成耗时（秒，一位小数；未获得槽位即失败时可为 0/缺省）
      "total_elapsed": 45.6,         // 总耗时（秒，一位小数）
      "started_at": 1766995210,      // epoch 秒（获得并发槽与账号时写入）
      "last_error": "..."            // 上游原始错误（重试超期不覆盖，既有规则）
    }
  ]
}
```

**Muse 任务原始状态枚举（契约澄清，源码核验 `muse2api/app.py` / `store.py`）**：

- 实际取值集合：`queued` / `processing` / `completed` / `failed`。
- ⚠️ **prd v3 FR-T2 写「succeeded」，与上游实际值 `completed` 不一致**：muse2api 任务成功态源码写入值为 `completed`（app.py:1857/2055），不存在 `succeeded` 写入路径。**统一映射「进行中/成功/失败」三色时，`completed` 与 `succeeded` 均归「成功」**（前端 `QueueMonitorView.vue:120` 现有映射 `completed || succeeded → success` 即此口径）；原始状态值保留在详情中。此澄清已按契约发现如实记录，FR-T2 文字以 PRD 侧后续修订为准（本契约不改需求）。
- **Q-1 口径固化**：当前排队任务数 = 本端点 `limit=200` 响应中 `status ∈ {queued, processing}` 的**条数**；UI/指标注释统一标注**「近 200 条任务内统计（Q-1）」**（muse2api 无全量任务计数端点）。

### 5.4 REUSE-04 `DELETE /admin/muse-pool/tasks/:tid`（FR-T5）

**响应 200**：`{ "deleted": true }`；任务不存在 → `404 { "error": "任务不存在", ... }`（上游原样）。前端必须二次确认后调用（BR-4/AC-6）。

### 5.5 REUSE-05 `POST /admin/muse-pool/tasks/clear`（FR-T5）

**请求 body**：`{ "keep": int }`（可选，保留最近 N 条，默认 0 = 全清）。
**响应 200**：`{ "removed": int }`（实际删除条数）。前端必须二次确认且文案明示「全部」（BR-4/AC-6）。

### 5.6 REUSE-06 `GET /tasks/logs`（vendor 调用日志，FR-T1 Tab2）

**Query 参数**：`page`（≥1）、`pageSize`（≤100；admin 会话方可 >20，非 admin 上限 20）、`userId`（仅 admin 可跨用户）、`vendor`、`status`（`running|succeeded|failed`）、`taskKind`、`taskId`、`createdFrom` / `createdTo`（ISO，From ≤ To 否则 400）。

**响应 200**：

```jsonc
{
  "items": [
    { "vendor": "muse", "taskId": "row_123", "userId": "u_123",
      "userLogin": "login", "userName": "name",   // 均可 null
      "taskKind": "image",                        // 可 null
      "status": "succeeded",                      // running | succeeded | failed（vendor 域枚举，与 Muse 任务域不同）
      "startedAt": "...", "finishedAt": "...",    // 可 null
      "durationMs": 4120,                         // 可 null
      "errorMessage": "...",                      // 可 null
      "requestPayload": { }, "upstreamResponse": { },  // payload 摘要（preview）
      "createdAt": "...", "updatedAt": "..." }
  ],
  "page": 1, "pageSize": 100, "total": 320, "totalPages": 4
}
```

- 只读，无删除入口（FR-T5）。

---

## 6. 非功能要求

| 项 | 要求 | 来源 |
|---|---|---|
| 探针整轮耗时 | `roundMs ≤ 5000`（单目标超时默认 3000ms，并发不阻塞） | KPI-3 |
| 请求日志查询 P95 | ≤ 2s（单次 ≤500 条，本地环境） | KPI-2/AC-10 |
| 列表上限 | OBS-03 pageSize ≤500；Muse 任务 ≤200（Q-1 统计）/20（Tab1 展示）；vendor ≤100/页 | BR-6 |
| 缓存 | 本路由组全部响应 `Cache-Control: no-store` | §1.1 |
| 只读边界 | OBS-01/02/03/04 严格只读，无任何写操作（桶写为中间件旁路，不属端点语义） | BR-5 |
| 降级 | Redis 未配置/不可达：OBS-02 返回 `dataSource` 如实反映，不报错；OBS-01 redis 目标 `not_configured` | R1 |
| 数据边界 | 请求日志仅含慢/中断请求（BR-2 落库边界，S3b 不改动）；30/90 天保留 sweep 为后台任务，不暴露端点 | §5.5 design |

---

## 7. 测试映射（供 @Tester S3c `api-cases.md` 参考）

| 场景 | 用例提示 |
|---|---|
| OBS-01 全目标正常 / 单目标宕机 / 单目标超时 | kill muse2api → 两目标 error、其余 ok（AC-7）；超时目标 `latencyMs`=上限值且不阻塞整轮 |
| OBS-02 窗口与默认值 | `window` 缺省 = 24h；`7d` 恒 168 点、hour 粒度；`errorRate` 4 位小数（Q-2）；`unconfigured` → points=[] 且 200 |
| OBS-03 S-2 默认窗口 | 三参数均不传 → since=now-24h；仅传 since 单边 → 无上界且不触发默认 |
| OBS-03 S-1 投影 | items 键集合恰好为 §3.3 十字段，无 trace 键 |
| OBS-04 命中/未命中 | 存在 ID → 200 完整字段；随机 UUID → 404 `request_log_not_found`（D10/FR-R6 触发信号） |
| OBS-04 trace 二态 | 完整形态含 events；截断形态 `truncated:true` + preview 字符串 |
| 鉴权 | 未登录 401 / 非 admin 403，全端点覆盖（BR-1/AC-9） |
| REUSE-03 Q-1 | 构造 queued/processing/completed/failed 混合任务 → 前两项计数正确且 ≤200 |
| REUSE-04/05 | 二次确认为前端行为；接口层验证 200 返回值与 404 分支 |

---

## 8. 验收标准覆盖对照

| AC | 契约落点 |
|---|---|
| AC-3 | OBS-03 列表可检索慢/中断记录（§3.3）；落库边界由 BR-2 保证，非契约范畴 |
| AC-4 | OBS-03 筛选参数族 + OBS-04 trace 二态（§3.4） |
| AC-5 | OBS-03 `meta.slowThresholdMs`（§3.3） |
| AC-7 | OBS-01 七目标判定表（§3.1） |
| AC-8 | OBS-02 `window=today` summary + OBS-01 归组约定（§3.2/§3.1） |
| AC-9 | §1.1/§1.3 错误体形状 |
| AC-10 | §6 非功能（pageSize ≤500） |
| AC-11 | OBS-04 404 语义 + §4 输入校验与分流 |
| AC-12 | OBS-04 `task:vendor:dispatch` 判定锚（§3.4，前端呈现规则属 design §6.6） |

---

## 9. 已知边界与待确认项

1. **【契约澄清，报 Leader】Muse 任务成功态原始值**：源码为 `completed`，prd v3 FR-T2 写 `succeeded`；本契约按源码如实记录并固化映射口径（两者均归「成功」色）。若 PRD 侧改判以 `succeeded` 为准，则需 muse2api 侧改动，超出本期「零改动复用」边界（design §2.7），建议维持本契约口径。
2. `slowOnly` 的「慢」按**当前**阈值过滤（design R7）：阈值变更后历史记录的 slow 展示口径以查询时点为准，仅影响 slow 维度，不影响 total/error/abort。
3. 排查命令模板、未命中原因清单、断链下游清单为**前端常量**（design §6.5/§6.6），无后端配置端点，本契约不定义。
4. 保留 sweep（30/90 天）为后台调度任务，无 HTTP 端点，本契约不覆盖。

---

## 10. 修订记录

| 版本 | 日期 | 修订人 | 修订内容 |
|---|---|---|---|
| v1 | 2026-12-30 | BackendDev | 首版：基于 design.md v3 §5 固化 4 个新增端点（OBS-01~04）与 6 个复用端点（REUSE-01~06）形状；逐项固化派发口径 S-1（列表投影 10 字段枚举）/ S-2（默认 range=24h）/ Q-1（排队任务数近 200 条内统计）/ Q-2（errorRate 4 位小数）/ D10（按 ID 复用 detail）/ 查询分流前端约定；契约澄清 Muse 任务成功态 `completed` vs `succeeded` |
