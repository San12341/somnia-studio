# API 契约 — EXP-95 下游三跳 trace 发送端 ID 传播

| 项 | 值 |
|---|---|
| Issue | EXP-95（P1，EXP-92 转出改进点 3 发送端改造；parent: EXP-92） |
| 产物 | api-contract.md **v2**（勘误升版，零语义变更，6 项勘误见 §10；v1 为本 EXP-95 Issue 附件首传） |
| 作者 | BackendDev |
| 日期 | 2026-12-30 |
| 上游 | `design.md` (v2)（附件 01a2c4cf，G1 PASS 生效版）+ ArchReviewer G1 评审 3 条非阻断建议（Leader 派发词逐条落入本契约）+ EXP-94 `api-contract.md` (v2)（命名对齐基线） |
| 传播通道 | gRPC metadata / HTTP 出站头 / BullMQ payload 字段 / 接收端日志行——**本契约不含任何新 REST 端点**，对外 API 面（admin REST、muse2api REST、gRPC 消息、SSE）零变化 |
| 行号复核基线 | `release/EXP-94-errlog-task-mapping` @ `97f7b63`（Leader 声明的实现切出点，已 fetch 实读；见 §0） |
| 验证分支 | `release/EXP-95-trace-id-propagation`（S3b 实现已合入并推送 fork @ `0da7238`，G2b PASS；实现分支自含 EXP-94 成果的验证分支切出，design D6/F-0） |
| 本版范围 | v1 = 契约固化（S2a；服务端实现属 S3b，已交付 @ `0da7238`）；v2 = 纯勘误升版（Leader G2b 派发）：仅修正行号笔误 / 代码样例 / 实况注记，全部规范性条款（M-*/G-*/H-*/A-*/P-*/C-* 与 §1/§5/§6/§7）**零语义变更** |
| 兼容性 | **零破坏性变更**：全部为可选增量通道（metadata / 头 / payload 可选字段 / 新增日志行）；无 ID 时各端行为与现状逐字节一致（design D7） |

---

## 0. 行号复核与实现基线声明（Leader 强制输入 #2 的回应）

**声明**：本契约全部 file:line 引用以 `97f7b63` 实读复核为准（2026-12-30 逐项实查），**不沿用 design v2 行号直接施工**。design v2 核验基线为 `b9b94d7`；`97f7b63` = `b9b94d7` 之后经 EXP-92（`d56ea17`）、EXP-94（`22666c9`/`59b1eea`/`97f7b63`）两轮合入的成果链，其中 EXP-94 改动了 async-image 链路源文件，部分行号漂移。S3b 实现以本节行号为唯一施工行号源。

### 0.1 行号复核结果

**精确命中（97f7b63 实读，与 design v2 一致）**：

| design 引用 | 复核结果 |
|---|---|
| `trace.ts:41-57` `ensureRequestId`（外部 ID 截 128 :46-52） | 命中 |
| `client.ts` 4 注入点：直接调 `client.extractPoster` :177-184、`callWorker` :225、`callWorkerStrict` :272、直接调 `client.probeMedia` :524；`GrpcUnaryCall` 类型 :11-15；灰度开关 :6-7/:82-89；`:78` PROTO_RELATIVE | 全部命中（文件总 542 行） |
| `media_grpc.pb.go:32-40` RPC 全集 9 个 | 命中 |
| `media.go` Health :109 / ProbeMedia :121 / ExtractPoster :160 / `log.Printf` :203 | 全部命中（`metadata.FromIncomingContext` 零命中 = 接收端无读取，F-2.3 成立） |
| `media_m2.go` ConcatVideos :145 / MuxAudio :494 / ExtractLastFrame :591 / ExtractFramesAt :623 / SplitVideo :683 / TranscodeProxy :735 | 全部精确命中 |
| `buf.yaml:4` `path: ../../packages/proto` | 命中（proto 源仍不在 worktree，metadata 通道零 proto 改动决策维持） |
| `task.agents-bridge.ts` :8037 fetch `/chat`、headers :8039-8045、:7829 fetch `/chat/status`、:9420 `traceparent`、:9451 `observabilityContext`、:9629 `targetUrl` 定义（实际 fetch :9640） | 全部命中（该文件在 b9b94d7 与 97f7b63 间零差异，`git diff` 实测 0 行） |
| `agent-observability.context.ts:49-78` `createHonoAgentTraceContext` | 命中 |
| `http-server.ts:265` POST /chat 分支、`contracts.ts:312` `parseAgentsChatRequest`、:47-70 类型、`raw` :69-70（赋值 :424）、`harness-runtime.ts:490` `run`、trace.runtime :377-390 | 全部命中 |
| schema `index.d.ts:270-283`（Service 枚举 :270-276 含 `"agents-cli"`/`"async-worker"`；`AgentTraceCorrelationInputV1` :277-283 含 `requestId`） | 命中 |
| `start.sh:109-116` agents-bridge spawn → `logs/agents-bridge.log` | 命中 |
| `rootRequestId` 声明 `async-agent-continuation.ts:157`、`public-chat-turn:` 前缀断言 :410、赋值 `execution.agent-runner.ts:3424` / `execution.agent-cancellation.ts:184` / `deadline.worker.ts:61/:107` | 全部精确命中 |
| 入队点 `public-agents-chat.ts:2173` / `:2504`；消费注册 `inprocess-worker.ts:126/:130/:248`；`execution.redis-queue.ts:21`；`queues.ts:14-39`；`task.service.ts:2492` 锚点 | 全部命中 |
| `apiKey.routes.ts:2045-2053` 初始入队 `queueJob` 构造 | 命中（EXP-94 在其后 :2054-2066 追加 `triggerRequestId` 传参与豁免标记，构造体本身行号不变） |

**漂移项（EXP-94 改动所致，S3b 按本表施工）**：

| design v2 引用 | 97f7b63 实际 | 说明 |
|---|---|---|
| `async-image.queue.ts:7-15` `AsyncImageQueueJob` | **:7-15**（v1 记录 :8-16 系笔误；Leader G2b 于 `0da7238` 复核实测 L7 `export type` 起、L15 `}>;` 收，`97f7b63` 实读同） | 无漂移；字段面不变（taskId/userId/request/activeTeamId/apiKeyBillingTeamId/apiKeyId/enqueuedAt）；S3b 后 `0da7238` 该类型块扩展至 **:7-20**（P-1 增 `originRequestId` 字段） |
| `async-image.processor.ts:337` 重派入队 | **:347** `enqueueAsyncImageTask(contract.job)` | EXP-94 插入代码；原值透传形态不变 |
| `async-image.processor.ts:426` 合成 context | **:455** `c.set("requestId", \`async-image:${job.taskId}\`)` | **分隔符仍为 `:`，OP-5 改 `-` 的落点**；:456-459 已有 EXP-94 注释（synthetic 不入落库取值链） |
| `async-image.processor.ts:466` `processAsyncImageTask` | **:499** | 定义行漂移 |
| `async-agent-continuation.queue.ts:8-12` / `:14-17` | **:9-13** / **:15-19** | 1-2 行漂移；payload 形态不变 |
| `deadline.queue.ts:7-16` `PublicChatVideoProductionDeadlineJob` | **:9-18** | 2 行漂移；字段面不变（version/userId/sessionKey/publicTurnId/rootTraceId/deadlineAt/…） |
| `async-image-worker.ts:47-58` 日志行 | **:47**（completed）/ **:52**（failed） | 无独立 begin 行；D4-5 补 begin/done 行时按现状文件结构插入 |
| 流式路径日志行（design 称 :9624） | **console.info :9630-9637，`requestId` 字段引用 :9633** | 6 行偏差；「作用域内已有 requestId 变量」事实不变（定义 :8284） |

### 0.2 实现基线差距（须在 S3b 派发时由 Leader 收口，见 §9 OP-95-1）

`97f7b63` 实测**不含 EXP-84 成果**：`fork/release/EXP-84-log-request-id` @ `7496888` 经 `git merge-base --is-ancestor` 实测**非** `97f7b63` 祖先；`muse2apiRequest.ts` 与 `muse2api/request_context.py` 在 `97f7b63` 树上零命中（`git ls-tree -r` 实查）。hono-api 出站 `x-request-id` 当前仅 `trace.ts:47` 一处（入站读取），muse2api 侧无任何 request_id 处理。

影响与对策：

1. design D6 明确要求「实现基线须含 EXP-84 + EXP-92 + EXP-94 成果」。**S3b 切分支时须将 EXP-84 成果带入**（合入 `fork/release/EXP-84-log-request-id` @ `7496888` 或 Leader 指定的等效基线）——这是分支动作，不改变本契约内容，已列为待确认项 OP-95-1。
2. 本契约 §4-5（async-image 消费侧出站 muse2api 携带 ID）的端到端断言依赖 EXP-84 的 `muse2apiFetch` 出站收口与 muse2api `RequestIdMiddleware` 在位（EXP-84 已实测：CASE-017/020/AC-4，test-report v2 §1 基线 `7496888`）。**契约文本不受影响；若 OP-95-1 未落实，该断言在 T3 不可达**，须按 design R7 显式降级口径记录。
3. design v2 F-1.5/F-1.6 引用（`muse2api/request_context.py`、`muse2apiRequest.ts:19-67`）维持 design 原标注的分支来源（`agent/backenddev/exp-84`，实现提交 `356945c`/顶部 `7496888`），本契约不重复复核（EXP-84 产物链已实测）。

---

## 1. 传播契约总纲（design D1）

### 1.1 统一载体与头名

| 项 | 契约值 |
|---|---|
| ID 载体 | hono-api HTTP 入口 `requestId`（`ensureRequestId` 产物，`trace.ts:41-57`；含外部自带 `x-trace-id`/`x-request-id` 形态，截 128） |
| 头名 / metadata key | **`x-request-id`，全小写**（与 muse2api 入站 R-4、hono-api 入站、EXP-84 出站收口既有约定一致，全链一个头名；gRPC metadata 与 BullMQ payload 字段同语义） |
| BullMQ payload 字段 | **`originRequestId?: string`**，全部可选（4 业务队列统一命名，见 §4） |
| 无 ID 降级 | 发送端不发送（头/metadata/payload 均缺席）；接收端日志以 `"-"` 占位或不打字段——与现状逐字节一致（D7） |

### 1.2 命名对齐声明（OP-1 收口，Leader 派发词强制）

本契约以 design v2 §1 D1 已定稿的 **`originRequestId`**（BullMQ payload 域）为准。与 EXP-94 已定稿字段的关系：

| 域 | 字段 | 定稿来源 | 语义 |
|---|---|---|---|
| EXP-94 落库域 | 表列 `request_id`（`vendor_api_call_logs.request_id` / `task_statuses.request_id`）；API 字段 `requestId`（OBS-05/06、`VendorCallLogItem.requestId`） | EXP-94 `api-contract.md` (v2) | 任务 ↔ 请求映射的**落库面** |
| EXP-95 传播域 | BullMQ payload `originRequestId`；gRPC/HTTP 出站 `x-request-id` | design v2 D1 + 本契约 | 发送端 → 消费端的**传播面** |

**两域不同名不同义、不冲突，不引入第二套命名。** 交汇点显式关系：

1. **async-image 初始入网点**（`apiKey.routes.ts:2045-2053` 构造 payload + :2060 EXP-94 `triggerRequestId`）：payload `originRequestId` 与 EXP-94 `triggerRequestId` **同源于同一 HTTP requestId**（同一请求作用域 `c.get("requestId")`，两处取值在同一构造点相邻代码块）。前者进 BullMQ payload（传播面），后者写 `task_statuses.request_id`（落库面）。
2. **两通道独立**：消费侧读回值（EXP-94 `readbackAsyncImageTriggerRequestId`，processor :422）来自 DB 契约行，`originRequestId` 来自 payload——正常链路两者等值（注册事务提交先于入队，EXP-94 §4 #4 时序不变量），但取值通道不同，互不兜底猜测。
3. **取值不变量继续有效**（EXP-94 §4 #3）：synthetic 值**禁止写入** EXP-94 落库域任一列；本契约新增传播通道不改变该不变量——`originRequestId` 传播到消费侧后，消费侧再触发的落库写入仍受 EXP-94 §4 全部规约约束。

### 1.3 ID 清洗规则（跨端统一，design D1/§7）

`trim → [A-Za-z0-9._-] 白名单剔除 → 128 截断 → 空则按各端现状降级`。各端降级形态：

| 端 | 空值降级 |
|---|---|
| muse2api 入站（EXP-84 既有） | 自生成 `uuid4().hex` |
| gRPC 接收端（media-worker） | `""` → 日志 `requestId:"-"` |
| agents-cli 接收端 | 无 ID → 日志行不打 `requestId` 字段或 `"-"` |
| BullMQ 消费侧 | `??` 回退合成 ID 或 `"-"` |
| 发送端（全部） | 空/清洗后为空 → 不发送（头/metadata 不带、payload 字段缺席） |

白名单不含 `:`：hono-api 入站白名单（`trace.ts` 允许 `:`）宽于本口径，`:` 形态 ID 在下游被清洗变形——与 muse2api 既有 R-4 行为一致，非新引入风险（design R9）。本契约通过 OP-5（§5.2）消除仓内既有 `:` 形态的主要落点。

### 1.4 合成 ID 形态注册表（全链唯一清单，`-` 连接）

| 形态 | 生成端 | 用途 | 现状 → 本契约 |
|---|---|---|---|
| `async-image-<taskId>` | async-image processor（:455） | worker 出站上下文与自身日志 | `async-image:<taskId>`（`:`）**改为 `-`（OP-5，一行）** |
| `workflow-node-<executionId>-<nodeRunId>` | hono-api worker 进程内 media-worker 调用点 | gRPC metadata 值（D2 T1 批） | 新增（`-` 连接）。**v2 实况注记（S3b 实测）**：T1 批 5 个调用点全部位于持有 HTTP 上下文 `c` 的函数内，该合成形态当前无实际消费者——注册表按 §1.3 原样保留备用，未编造落点 |
| `request_<uuid>` | hono-api 流式路径（:8284 兜底） | 流式出站头值兜底 | 既有形态不变（`_`/`-` 均在白名单内，经下游清洗不变形） |
| `async-image:<taskId>`（`:` 形态） | — | **废止** | 仅存于历史消息/历史日志；新代码不再生成 |

> 命名惯例佐证：`queues.ts:12-14` 注释明示「BullMQ v5 rejects ':' in queue names — use hyphens only」，全仓队列名一律 `-` 连接；合成 ID 改 `-` 与仓内惯例一致。

---

## 2. 跳 1 · media-worker gRPC metadata 契约（design D2）

### 2.1 发送端类型与值语义（Leader 强制输入 #1，**契约定死，禁止实现期漂移**）

```ts
// client.ts 内 type-only 引入——编译期擦除，不新增运行时依赖
//（@grpc/grpc-js 已是 client.ts 既有依赖：gen/ 生成物经 grpc 库建立通道；
//  Metadata 构造器运行时经既有惰性 require 获取——S3b 实现形态）
import type { Metadata } from "@grpc/grpc-js";

type GrpcUnaryCall<Res> = (
  req: unknown,
  options: { deadline: Date; metadata?: Metadata },   // 放宽：仅增可选 metadata 键
  cb: (err: Error | null, res?: Res) => void,
) => void;

function buildWorkerMetadata(requestId?: string | null): Metadata | undefined {
  // §1.3 跨端统一清洗（v2 修正：补白名单剔除步骤——v1 样例仅 trim+slice 系简化示意，
  // 规范性口径以 §1.3 / §7 断言组为准：全白名单外字符 → 清洗后为空 → undefined）
  const id = (requestId ?? "").trim().replace(/[^A-Za-z0-9._-]/g, "").slice(0, 128);
  if (!id) return undefined;                           // 无 ID / 清洗后为空 → 不带 metadata，与现状一致
  // v2 修正：grpc-js Metadata.set() 返回 void 非链式——v1 `new Metadata().set(...)`
  // 链式形态不可用（S3b 实跑证实）；M-3 单值覆盖语义不变
  const metadata = new Metadata();
  metadata.set("x-request-id", id);
  return metadata;
}
```

| # | 固化项 | 契约值 |
|---|---|---|
| M-1 | 类型 | **type-only `import type { Metadata } from "@grpc/grpc-js"`**；`GrpcUnaryCall` 第二参 CallOptions 放宽为 `{ deadline: Date; metadata?: Metadata }`（可选键，不引入 grpc-js 的完整 `CallOptions` 类型面） |
| M-2 | 值语义 | **单值 string**（清洗后 UTF-8 字符串）；**禁止 binary 双值形态**（禁止 `-bin` 后缀键、禁止 `Buffer` 值） |
| M-3 | 写入 API | `md.set("x-request-id", <string>)`（grpc-js `set` = 覆盖式单值写）；**禁止 `append`**（多值通道禁用） |
| M-4 | 注入点 | 4 处结构全覆盖：`extractPosterViaMediaWorker` 内直接调（:177-184）、`callWorker`（:225）、`callWorkerStrict`（:272）、`probeMediaViaMediaWorker` 内直接调（:524）。CallOptions 改为 `{ deadline, ...(md ? { metadata: md } : {}) }`——无 ID 时**不得出现空 `metadata` 键**（与现状逐字节一致） |
| M-5 | 显式透传 | **不用 AsyncLocalStorage**。9 个业务公开函数（poster/concat/mux/lastFrame/framesAt/split/transcode/transcodeStrict/probe，:166-:508）签名加可选尾参 `trace?: { requestId?: string \| null }`，显式参数可测试、可审计 |
| M-6 | 未透传降级 | 未透传的调用点（T2 批遗留点）自动无 metadata，**不报错、不阻断**（回归风险零） |

**T1/T2 透传分批（design D2-3，行号按 §0.1 命中表）**：

- **T1 批**：`concatVideosViaMediaWorker` / `muxAudioViaMediaWorker` / `transcodeProxyViaMediaWorker(Strict)` / `splitVideoViaMediaWorker` 的调用点——HTTP 上下文传 `c.get("requestId")`（video-orchestrator 系、`apiKey/video-concat.ts` 等已持有 `c`），worker 进程调用点传合成 ID（`workflow-node-<executionId>-<nodeRunId>`）。
- **T2 批**：extractPoster / probeMedia / extractLastFrame / extractFramesAt 调用点，同一模式补齐。

### 2.2 接收端（Go）契约

| # | 固化项 | 契约值 |
|---|---|---|
| G-1 | 读取 | 新增 `internal/server/tracemeta.go`：`RequestIDFromContext(ctx) string` —— `metadata.FromIncomingContext` 取 `x-request-id`，按 §1.3 清洗（trim → 白名单剔除 → 128 截断 → 空返回 `""`）。**metadata 属 grpc 官方包**（`go.mod` 已直接依赖 `google.golang.org/grpc v1.69.2`，实查 :11），零新依赖 |
| G-2 | 接线面 | `media.go` / `media_m2.go` **全部 9 个 RPC handler** 入口统一接线（Health :109 / ProbeMedia :121 / ExtractPoster :160 / ConcatVideos :145 / MuxAudio :494 / ExtractLastFrame :591 / ExtractFramesAt :623 / SplitVideo :683 / TranscodeProxy :735）：函数首行取 rid + `defer` 打 done 行 |
| G-3 | 日志行 | 每 RPC 2 行结构化 JSON，字段**定死**（新增字段须升版本契约）： |

```
{"ts":"…","svc":"media-worker","rpc":"ConcatVideos","requestId":"<rid|->","phase":"start"}
{"ts":"…","svc":"media-worker","rpc":"ConcatVideos","requestId":"<rid|->","phase":"done","durationMs":1234,"ok":true}
```

- `requestId`：`RequestIDFromContext` 结果；空 → 字符串 `"-"`（**始终打字段**，占位形态统一，grep 口径稳定）。
- done 行追加 `durationMs`（整数毫秒）与 `ok`（bool）；err 时 `ok:false` + `err` 摘要字段（单行、定长摘要，不打媒体 URL/对象 key 内容——日志体积与脱敏，design D2-5）。
- proto 消息结构与 `gen/` 生成物**零改动**（F-2.5 proto 源缺失缺口被 metadata 通道规避，维持 design 决策）。

---

## 3. 跳 2 · agents-bridge HTTP 头契约（design D3）

### 3.1 发送端（hono-api `task.agents-bridge.ts`，3 处）

| # | 落点（97f7b63 行号） | 契约 |
|---|---|---|
| H-1 | `enqueueAgentsBridgeMessage` fetch `/chat`（:8037；headers :8039-8045） | headers 追加 `...(requestId ? { "x-request-id": requestId } : {})`。取值 = 该函数持有 `c` 的请求作用域 requestId（requestTrace 中间件已 ensure，`c.get("requestId")` 必有值；**不新增 `ensureRequestId` import，取现有作用域值**） |
| H-2 | 流式路径 fetch `/chat`（targetUrl :9629 / fetch :9640；headers traceparent :9420） | init.headers 在既有 `traceparent` 旁追加 `x-request-id: requestId`——作用域内已有局部变量 `requestId`（:8284，含 `request_<uuid>` 兜底合成，形态过白名单） |
| H-3 | `/chat/status`（fetch :7829） | 同 H-1 模式。**注意**：`reconcileAgentsBridgeAdmission`（:7812 起）为纯 input 参数形态不持有 `c`——requestId 须由调用方（HTTP 请求作用域）显式传入；**无 HTTP 上下文的调用路径不发送**（D7 降级） |

三条通用约束：① 不覆盖既有显式头；② 值经 §1.3 清洗；③ 无 ID 不发送。

### 3.2 接收端（agents-cli）解析优先级与日志契约

| # | 固化项 | 契约值 |
|---|---|---|
| A-1 | 解析优先级 | **HTTP 头 `x-request-id`（http-server 传入）> `raw.observabilityContext.requestId`（流式路径 body 已带，F-3.2 :9451 / F-3.5 raw :424）> 无**。清洗 §1.3。落点 `parseAgentsChatRequest`（contracts.ts:312）增加可选 `requestId` 解析 |
| A-2 | 双通道即刻生效 | 流式路径 `observabilityContext` 已随 `raw` 到达 agents-cli（发送端零改动），接收端解析实现后该路径**即刻生效**；H-1/H-3 头通道补齐非流式入队与状态查询路径 |
| A-3 | 结构化日志 | `http-server.ts` /chat handler：`chat_begin` / `chat_done` / `chat_fail` 三行式。**字段定死**： |

```jsonc
{"ts":"…","svc":"agents-bridge","phase":"chat_begin","requestId":"<id|->","userId":"…","sessionId":"…","stream":true,"model":"…","promptChars":123}
{"ts":"…","svc":"agents-bridge","phase":"chat_done","requestId":"<id|->","turnId":"…","durationMs":45678}
{"ts":"…","svc":"agents-bridge","phase":"chat_fail","requestId":"<id|->","errCode":"…"}
```

- `lifecycle.complete` 后打 `chat_done`（+turnId/durationMs），`lifecycle.fail` 打 `chat_fail`（+错误码摘要）；中断有 fail 行覆盖（R3）。
- **每回合 2~3 行，不打 prompt/响应内容**（BR-3 脱敏口径，R2/R10）。
- agents-cli 保持零日志框架依赖（现状 bridge 目录 `console.*` 0 处，仅 cli/index.ts 两处 stdout write——F-3.6 复核确认），日志经 stdout → `logs/agents-bridge.log`（start.sh :109-116 既有映射，零运维改动）。
| A-4 | 回程字段 | `harness-runtime.ts` trace.runtime 对象（:377-390）增加可选 `requestId` 字段——hono-api 侧 agents observability span build 自动获得回程关联，不改其逻辑 |

---

## 4. 跳 3 · BullMQ payload 契约（design D4）

### 4.1 payload 字段定义（4 业务队列，全部可选字段）

| # | 队列（QUEUE_NAMES） | payload 类型（97f7b63 行号） | 增量字段 | 填充点契约 |
|---|---|---|---|---|
| P-1 | `tapcanvas-async-image` | `AsyncImageQueueJob`（:7-15；v1 记 :8-16 系笔误——见 §0.1 漂移表勘误；S3b 后 `0da7238` 扩展至 :7-20） | `originRequestId?: string` | 初始入队 `apiKey.routes.ts` :2045-2053 `queueJob` 构造填 `c.get("requestId")`（该请求已被 requestTrace ensure，必有值；与 EXP-94 `triggerRequestId` :2060 同源同一 HTTP requestId，见 §1.2 交汇点 1）；**重派 processor :347 `enqueueAsyncImageTask(contract.job)` 原值透传，不覆盖** |
| P-2 | `tapcanvas-async-agent-continuation` | `AsyncAgentContinuation`（声明 ：157） | `originRequestId?: string`（**与既有 `rootRequestId` 并存**，类型注释写明：`rootRequestId` = publicTurnId 域（`:410` 断言 `public-chat-turn:` 前缀；赋值 ：3424/:184/:61/:107），`originRequestId` = HTTP 请求域） | 填充点 = continuation 工厂/注册构造处（HTTP 流式回合内 `c` 可用时**冻结一次**；实现期定位到最小单一填充函数，避免多点散填——design D4-2） |
| P-3 | `tapcanvas-continuation-settlement` | `ContinuationSettlementQueueJob`（:15-19，record 类型） | settlement record 内 `originRequestId?: string` | record 构造时冻结（恢复场景无 HTTP 上下文，读冻结值，不新造 ID——D1 载体约束） |
| P-4 | `tapcanvas-public-chat-video-production-deadline-v2` | `PublicChatVideoProductionDeadlineJob`（:9-18） | `originRequestId?: string` | 入队点在流式回合内（`public-agents-chat.ts:2504` 上游），同 P-2 取值方式。**v2 实况注记（S3b 实测）**：`enqueuePublicChatVideoProductionDeadline` 仓内**零调用方**（队列休眠）——payload 类型字段与消费侧 C-3 日志字段已就位，真实填充随未来入队点启用落地；T2/T3 相关用例按「队列休眠、字段就绪、D7 平凡降级」处置（Leader G2b 裁决口径） |

**第 5 队列 `tapcanvas-workflow-node-dispatch` 不纳入本期**（OP-2 维持 design 裁决）：workflow 自有 executionId 身份体系；如未来裁决纳入，按「execution 创建时冻结 originRequestId + dispatch 时带上」最小方案追加并升版本契约。

### 4.2 消费侧契约（3 进程）

| # | 进程 | 契约 |
|---|---|---|
| C-1 | async-image（processor） | :455 合成 context 改为 `c.set("requestId", sanitizeTraceRequestId(job.originRequestId) || \`async-image-${job.taskId}\`)`（S3b 实现形态；v1 的 `??` 直落写法按实现精化）——取值口径 **§1.3 清洗 → 原值优先 → 合成 ID 回退**（payload 值经清洗后方进上下文，与 §7 断言组口径对齐）；合成形态同步改 `-`（OP-5）。与 EXP-94 通道关系：`readbackAsyncImageTriggerRequestId`（:422）读回值仅用于写 `task_statuses` 契约行（落库面），本字段仅用于出站上下文与日志（传播面），**两通道互不替代**（§1.2 交汇点 2）。该 ID 经 EXP-84 `muse2apiFetch` 出站后，muse2api 日志 `[%(request_id)s]` 携带原始 ID（**此断言链依赖 OP-95-1：EXP-84 成果在实现基线上**，见 §0.2） |
| C-2 | inprocess-worker（continuation 续跑 / settlement recovery / deadline enforce 三 handler，:126/:130/:248） | 从 payload 取 `originRequestId` → 显式传参进入续跑链路；续跑内部对 agents-bridge `/chat` 的出站 fetch 头带该值（§3.1 H-1 形态）；每 job begin/done console 行增加 `requestId` 字段 |
| C-3 | 日志行 | worker 主循环 begin/done 结构化行统一增加 `"requestId"` 字段（原值或 `"-"`；async-image 现状 :47/:52 两处 console 行为基准补齐 begin 行） |

### 4.3 兼容性（旧消息重放，D7）

- 全部新增字段可选：旧 BullMQ 消息（无 `originRequestId`）重放 → 消费端 `??` 回退合成 ID（async-image）或 `"-"`（其余），**不报错**。
- `removeOnFail: 200`（queues 配置既有，`async-image.queue.ts:109` 实查——v1 笔误 :108，:108 是 `removeOnComplete: true`；S3b 后 `0da7238` 因 P-1 类型注释插入整体漂移至 :115-:116）的重放窗口覆盖验证场景（design R5 / §7）。
- 队列基础设施零改动：`queues.ts` 连接设施、BullMQ 配置（attempts / removeOnFail 等）维持现状。

---

## 5. 固化项汇总（OP-5 与既有裁决的契约落位）

### 5.1 灰度与环境（F-2.6 维持）

- media-worker 不在 `start.sh` 服务清单；`MEDIA_WORKER_GRPC_ADDR` 未设整链禁用（client.ts :6-7/:82-89 实查）。本地默认环境不启用——OP-6（T3 执行口径）维持 design 裁决：可启用则端到端，否则按 R7 显式降级记录，不放水。

### 5.2 OP-5 生效口径（Leader 已采纳）

- 分隔符 `:` → `-`：**采纳并生效**，落点 = processor :455 一行（§4.2 C-1）；§1.4 注册表中 `:` 形态废止。
- 该改动使合成 ID 经 muse2api R-4 白名单清洗不变形——但 **synthetic 值禁止写入落库列的不变量（EXP-94 §4 #3）不因形态可清洗而放宽**。

### 5.3 其余 OP 维持 design v2 裁决

OP-2（workflow 队列不纳入）/ OP-3（D5 trace 事件增强不做）/ OP-4（EXP-92 注记升版由 Leader 于 G4 后裁决）/ OP-6（T3 gRPC 环境口径）——均不产生本契约增量；如推翻须升版本契约并重走 G2a。

---

## 6. 零变化面声明（D7）

| 层 | 声明 |
|---|---|
| web / admin-web 前端 | 零改动（EXP-92 兜底标注解耦，F-5；「未知/断链」命中自然减少由日志层达成） |
| muse2api | 零改动（接收端 F-1.5 已就绪于 EXP-84 分支；taskId↔requestId 落库归 EXP-94 已交付） |
| proto / gen | 零改动（metadata 通道规避 F-2.5 缺口） |
| queues.ts / BullMQ 基础设施 | 零改动（连接与配置维持现状） |
| DB schema | 零改动（无新表新列；trace_json 结构不变；D5 未做时无新 stage 值） |
| 对外 API | 零变化（admin REST / muse2api REST / gRPC 消息面 / SSE 全部不动） |
| 无 ID 行为 | 与现状逐字节一致（发送端不发送、接收端 `"-"` 占位或缺席） |
| 回滚 | revert 各发送端提交即可；无数据迁移、无配置变更 |

---

## 7. 测试断言落点（供 @Tester S3c `api-cases.md` 与 S3b 单测对齐）

**S3b 单测（Leader 强制输入 #3：断言落点对齐既有 `client.test.ts` 结构——该文件在 97f7b63 存在，实查 `tapcanvas/apps/hono-api/src/platform/media-worker/client.test.ts`）**：

| 断言组 | 落点 | 断言内容 |
|---|---|---|
| metadata 两态 | client.test.ts 既有结构扩展 | 有 ID → `buildWorkerMetadata` 返回 Metadata 且 `x-request-id` 为单值 string（清洗+截断断言）；无 ID / 空串 / 全白名单外字符 → `undefined` 且 CallOptions **无 metadata 键** |
| 类型形态 | 编译期 | type-only import（运行时零新增）；binary / append 用法编译不可达（契约 M-2/M-3） |
| originRequestId 优先级 | async-image.processor.test.ts | `job.originRequestId` 有值且清洗非空 → 合成 context 为原值（v2 对齐勘误 ④：值先经 §1.3 清洗）；清洗后为空或无值 → `async-image-<taskId>`（`-` 形态断言，OP-5） |
| 旧 payload 回退 | 同上 | 缺字段 payload（v1 形态消息）→ 回退合成 ID，不报错 |
| 接收端解析优先级 | agents-cli contracts 测试 | 头 > `raw.observabilityContext.requestId` > 无；清洗用例（白名单剔除 / 128 截断） |
| 接收端清洗 | media-worker `go test ./internal/...` | tracemeta 清洗 / 截断 / 空值 `""` |
| 日志行形态 | http-server / handler 测试 | chat_begin/chat_done/chat_fail 字段面与 §3.2 A-3 一致；无 prompt 内容 |

**S3c 接口用例映射提示**（T1 分批透传边界与 OP-6 口径按 Leader 派发词）：

- 三跳逐跳：metadata 通道（gRPC）、头与接收端解析（agents-cli）、4 队列传播与回退（BullMQ）。
- 兼容性：旧消息重放、无 ID 降级零行为变化（§6 逐项）。
- T1 边界：未透传调用点降级不报错（M-6）；H-3 无 HTTP 上下文路径不发送。
- OP-6：gRPC 跳本地环境 media-worker 可用性为 T3 执行口径，用例标注环境依赖即可。

---

## 8. 验收对照（Issue 描述 / design D1~D4/D7 ↔ 契约落点）

| 上游条目 | 契约落点 |
|---|---|
| media-worker gRPC 无 metadata 传 ID | §2（M-1~M-6 / G-1~G-3） |
| agents-cli 对话链路未接入 | §3（H-1~H-3 / A-1~A-4） |
| 4 个异步 worker ID 不传播 | §4（P-1~P-4 / C-1~C-3） |
| 接口已预留，改动面集中在发送端 | §0.1 预留清单复核（F-3.2/F-3.5/F-3.7 命中确认） |
| 与 EXP-92 兜底标注解耦 | §6 前端零改动 + F-5 解耦机制 |
| 头名统一 / 清洗统一 | §1.1 / §1.3 |
| `originRequestId` 命名与 EXP-94 对齐（OP-1） | §1.2 |
| 合成 ID 分隔符（OP-5） | §1.4 / §5.2 |
| 未透传降级零行为变化（D7） | §2 M-6 / §6 / §4.3 |
| 实施前核实源码现状 | §0 全节（97f7b63 实读留痕） |

---

## 9. 待确认项

| 编号 | 事项 | 建议 | 裁决者 |
|---|---|---|---|
| OP-95-1 | **S3b 实现基线的 EXP-84 成果带入方式**：`97f7b63` 实测不含 EXP-84 成果（§0.2），design D6 要求实现基线含 EXP-84+EXP-92+EXP-94 | S3b 切分支时合入 `fork/release/EXP-84-log-request-id` @ `7496888`；契约文本不变，仅 §4.2 C-1 出站断言链依赖此项落实 | Leader（S3b 派发时） |
| OP-95-2 | 无（design OP-1~OP-6 已全部在 Leader G1 判门与派发词中收口：OP-1 本契约 §1.2 落位；OP-5 §5.2 生效；OP-2/3/4/6 §5.3 维持） | — | — |

---

## 10. 修订记录

| 版本 | 日期 | 修订人 | 修订内容 |
|---|---|---|---|
| v1 | 2026-12-30 | BackendDev | 首版：§0 行号复核（97f7b63 全部 design v2 引用逐项实查：命中表 + 漂移表 + 实现基线差距声明）；§1 传播总纲（头名/payload 字段/清洗规则/合成 ID 注册表/OP-1 命名对齐）；§2 gRPC metadata 契约（Leader 强制 #1 落位：type-only Metadata + 单值 string）；§3 agents-bridge 头与接收端契约；§4 BullMQ payload 契约（4 队列 + 3 进程 + 旧消息兼容）；§5 固化项（OP-5 生效等）；§6 零变化面；§7 测试断言落点（Leader 强制 #3 对齐 client.test.ts）；§8 验收对照；OP-95-1 待确认（EXP-84 成果带入方式） |
| v2 | 2026-12-30 | BackendDev | 勘误升版（Leader G2b 派发，**零语义变更**）：① §2.1 代码样例补 §1.3 白名单剔除步骤 + `Metadata.set()` 非链式修正（返回 void，v1 链式形态不可用，S3b 实跑证实）+ 惰性 require 说明；② §4.3 removeOnFail 行号 :108→:109（:108 是 removeOnComplete；`0da7238` 漂移至 :115-:116）；③ §0.1/§4.1 `AsyncImageQueueJob` 类型块 :8-16→:7-15（v1 记录笔误；`0da7238` 扩展至 :7-20）；④ §4.2 C-1 取值口径按 S3b 实现精化：清洗→原值→合成回退（原 `??` 直落写法），§7 originRequestId 断言行同步对齐；⑤ §4.1 P-4 入队点实况注记（enqueue 零调用方、队列休眠、字段就绪）；⑥ §1.4 workflow-node 形态实况注记（暂无 T1 消费者，注册表保留备用） |
