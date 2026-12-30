# EXP-92 功能用例（T1 · t1-cases.md）

| 项 | 值 |
|---|---|
| Issue | EXP-92（admin 日志与监控独立功能模块） |
| 产物 | t1-cases.md v2 |
| 作者 | Tester |
| 日期 | 2026-12-30 |
| 上游产物 | `prd.md` v3（01a2c15c）/ `design.md` v3（01a2c16d）/ `ui-design.html` v6（01a2c16c）/ `api-contract.md` v1（01a2c306，G2a 契约分支 PASS） |
| 派发口径 | Leader S2b 派发评论（G1 PASS 收口轮）所列已裁决口径：S-1 列表投影字段、S-2 默认 range=24h、Q-1 排队任务数口径、Q-2 错误率口径、D10 按 ID 复用 detail 端点、查询分流口径；另含 G2a 判门 Leader 裁决口径（Muse/vendor 任务域枚举与三色映射，见 CASE-061） |
| 阶段声明 | **本轮只写用例，不执行**（T3 为唯一执行阶段，硬前置 G2c 环境就绪门 PASS + `deploy-summary.md` 本地环境 URL） |
| 验证分支 | `release/EXP-92-admin-logging-monitoring` |

## 1. 测试范围

**在范围内**：admin-web 新增「日志与监控」分组 4 页（监控看板 / 请求日志 / 任务跟踪 / 健康探针）+ 现有运营总览页「平台运行摘要」区块增强；hono-api 新增 `/admin/observability/*` 路由组（4 端点）、Redis 分钟桶指标、日志保留 sweep。

**不在范围内（回归确认即可，不做深测）**：现有「队列与任务」/queue 页（OP-2 裁决本期保留现状）、muse2api 侧 admin.html、用户端 tapcanvas-web、`GET /stats/requests` / `GET /tasks/logs` / `/admin/muse-pool/*` 既有端点行为（design §2.7 原样复用，仅做打通性验证）。

## 2. 测试数据构造与前置（供 T3 使用）

| 构造 | 方法 | 服务于用例 |
|---|---|---|
| 慢请求落库 | `REQUEST_TRACE_SLOW_MS=1` 重启 hono-api → 任意正常请求即按「慢」落库；恢复默认 30000 后清理 | CASE-020/040/050 |
| 中断请求落库 | `curl --max-time 1` 打一个长请求，或浏览器中止长请求 | CASE-021 |
| 正常请求不落库 | 恢复正常阈值后发普通请求，确认不入表 | CASE-022 |
| 截断 trace | 构造事件数超限的长请求使 trace_json >18,000 字符 | CASE-024/028 |
| muse2api 宕机 | kill muse2api 进程 → 探针 error；重启 → 恢复 ok | CASE-014/071 |
| muse2api 就绪降级 | 停用全部启用账号 → `/readyz` 返回 no_account | CASE-011 |
| Redis 未配置 | 不设 `REDIS_URL` 启动 hono-api → metrics `dataSource=unconfigured`、探针 redis `not_configured` | CASE-013/073 |
| 保留 sweep | SQL 手工插入 `started_at` 早于 cutoff 的记录 → 启动 60s 后首扫核对删除计数日志 `[log-retention]` | CASE-090/091 |
| 断链判定锚 | 慢请求含 `task:vendor:dispatch` 事件（发起生成任务）/ 不含（普通慢请求） | CASE-050/051 |
| admin / 非 admin 会话 | 现有登录体系构造两种角色会话 | CASE-001~005 |

## 3. 追溯矩阵（AC ↔ CASE）

| AC | 用例 | AC | 用例 |
|---|---|---|---|
| AC-1 | CASE-001/002/003 | AC-7 | CASE-070/071/072 |
| AC-2 | CASE-010/011/014/015/017 | AC-8 | CASE-080/081 |
| AC-3 | CASE-020/021/022 | AC-9 | CASE-004/013/029/031/046/068/073/076 |
| AC-4 | CASE-023/024/028 | AC-10 | CASE-030 |
| AC-5 | CASE-025 | AC-11 | CASE-040/041/042/043/044/045 |
| AC-6 | CASE-060/061/062/063/064/065 | AC-12 | CASE-050/051/052/053/054 |

FR / BR / KPI 覆盖见 §6 覆盖自查。

## 4. 用例明细

### A. 信息架构与权限（AC-1、BR-1、BR-8）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-001 | admin 侧边栏新增分组与 4 页路由 | P0 | admin 登录 | ① 查看侧边栏分组与排序；② 依次点击 4 个菜单项 | 「日志与监控」分组出现且紧随「概览」之后；含监控看板 /monitoring、请求日志 /monitoring/requests、任务跟踪 /monitoring/tasks、健康探针 /monitoring/health；命名与排序对齐 ui-design.html v6；4 页均可正常打开（AC-1） | AC-1 |
| CASE-002 | 非 admin 账号访问 4 路由重定向 | P0 | 非 admin 普通用户登录态 | 直接访问 4 个路由 URL 各一次 | 全部重定向 `/login?redirect=<原路径>`，不渲染任何模块内容（AC-1、BR-8） | AC-1、BR-8 |
| CASE-003 | 未登录 / 会话过期访问重定向 | P0 | 无会话（或已过期会话） | 直接访问 4 个路由 URL | 重定向 `/login?redirect=<原路径>`；登录成功后回跳原路径 | AC-1、BR-8 |
| CASE-004 | API 层鉴权与 403 提示 | P1 | 非 admin 会话 + admin 会话各一 | ① 非 admin 会话直接调用 `/admin/observability/health` 等 4 端点；② 未登录调用；③ admin 会话正常调用 | 非 admin → 403（页面呈现「无管理员权限」）；未登录 → 401；admin → 200；响应含 `Cache-Control: no-store`（AC-9、BR-1、D1） | AC-9、BR-1 |
| CASE-005 | 禁用 / 已删除账号会话访问 | P2 | 构造 disabled / deletedAt 非空账号的有效格式会话 | 调用 `/admin/observability/*` 端点 | 按 D1 守卫语义拒绝（401/403），不放行（对齐 muse-pool 守卫 disabled/deletedAt/guest 校验） | BR-1 |

### B. 监控看板（AC-2、FR-M1~M6、Q-1、Q-2、KPI-4）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-010 | 看板四区块单屏展示 | P0 | 全栈本地环境正常 | 打开 /monitoring 单屏查看 | 同时呈现：服务实例状态卡（≥5 服务目标：muse2api 存活/就绪、tapcanvas-api 存活/就绪、PostgreSQL、Redis、agents-bridge，两级状态分卡展示）、请求趋势图、上游厂商健康摘要、号池与队列摘要（AC-2、FR-M1/M2/M3/M4） | AC-2 |
| CASE-011 | muse2api 存活与就绪两级分离 | P0 | 停用全部启用账号（/readyz → no_account） | 查看看板与探针页 muse2api 两张状态卡 | 存活卡 ok（/healthz 正常）、就绪卡显示「降级」（degraded ≠ error），两级不互相污染（RISK-3、FR-H1）；恢复账号后就绪恢复 ok | AC-2、FR-H1 |
| CASE-012 | 请求趋势窗口切换与 summary 口径 | P0 | Redis 可用、有流量数据 | ① 依次切换近 1h / 24h / 7d；② 核对 summary 卡数值与 Redis 桶数据 | 窗口切换正常（默认 24h）；summary 含请求量/错误率/慢/中断；错误率 = (5xx + 客户端中断) / 总数、保留 4 位小数（Q-2）；数据按开始分钟归属桶 | AC-2、FR-M2、Q-2 |
| CASE-013 | 聚合数据源未配置空态 | P1 | REDIS_URL 未设启动 | 打开 /monitoring 查看趋势区块 | 趋势区块展示「聚合数据源未配置」空态文案（`dataSource:"unconfigured"`、points 空），**非错误态**，其余区块正常 | AC-9、FR-M2 |
| CASE-014 | 号池区块独立降级与重试 | P1 | kill muse2api | ① 打开 /monitoring；② 点击号池区块重试按钮；③ 重启 muse2api 后再重试 | 仅号池/依赖 muse2api 的区块展示错误提示 + 重试入口，其余区块正常渲染（FR-M6）；恢复后重试成功 | AC-2、FR-M6 |
| CASE-015 | 排队任务数口径与标注 | P1 | muse2api 有已知数量的 queued/processing 任务 | 核对看板「当前排队任务数」与 `/admin/muse-pool/tasks?limit=200` 中 status∈{queued,processing} 条数 | 数值一致；UI 标注「近 200 条任务内统计」（Q-1） | AC-2、FR-M4、Q-1 |
| CASE-016 | 自动刷新与后台暂停 | P2 | 打开 /monitoring 放置 ≥1 分钟 | ① 不操作观察自动刷新；② 切后台标签再返回 | 自动刷新间隔 30s（OP-6 固定，无配置入口）；`document.hidden` 时暂停轮询、返回恢复；手动刷新按钮即时生效（FR-M5） | FR-M5 |
| CASE-017 | 厂商健康摘要口径一致 | P1 | 有厂商调用记录 | 对照看板厂商区块与 `GET /stats/vendors` 原始返回 | 厂商、近 7 天成功率、平均耗时、最近状态、最近时间逐项一致（BR-9 零口径漂移） | AC-2、FR-M3、BR-9 |
| CASE-018 | 看板首屏加载时长 | P2 | 本地环境 | 打开 /monitoring 计时首屏可交互 | ≤3s（KPI-4，本地环境） | KPI-4 |

### C. 请求日志（AC-3、AC-4、AC-5、AC-10、BR-2、BR-3、BR-6）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-020 | 慢请求落库可检索且字段完整 | P0 | `REQUEST_TRACE_SLOW_MS=1` 重启后发任意请求 | 请求日志页检索该记录，核对列表列 | 列表含：开始时间、方法、路径、状态码、耗时(ms)、中断标记、阶段(stage)、用户、API Key、请求 ID（S-1 投影全列 + id 供详情跳转 + aborted）；默认按开始时间倒序（AC-3、FR-R1、S-1） | AC-3 |
| CASE-021 | 中断请求落库 | P0 | `curl --max-time 1` 打长请求 | 请求日志页筛选「仅看中断」检索 | 记录存在、aborted=true、status 为空时页面合理展示（无状态码占位）（AC-3） | AC-3 |
| CASE-022 | 正常请求不落库 | P0 | 恢复正常慢阈值（30000ms） | 发普通快速请求后在请求日志页检索 | 该请求不出现在列表（AC-3、BR-2 落库边界：仅慢或中断落库） | AC-3、BR-2 |
| CASE-023 | 筛选组合与数据库一致 | P0 | 已有多条慢/中断样本（不同方法/状态码/路径/用户） | ① 组合筛选：时间范围(1h/24h/7d/自定义)+方法+状态码分类(2xx/4xx/5xx)+路径前缀+用户+仅中断/仅慢；② 与 DB 记录比对；③ range/since/until 全不传 | 筛选结果与数据库一致（AC-4、FR-R2）；时间参数均未传时默认 `range=24h`（Leader S-2 口径） | AC-4 |
| CASE-024 | trace 详情抽屉与截断标记 | P0 | 一条正常 trace + 一条截断 trace（>18,000 字符） | 点击行展开详情抽屉 | 抽屉展示 stage、事件时间线（trace_json.events）、中断耗时 abortedAtMs；截断 trace 展示截断标记与原始长度 originalLength（AC-4、FR-R3） | AC-4 |
| CASE-025 | 落库边界固定提示 | P0 | 打开请求日志页 | 查看页面固定位置提示 | 标注「仅记录慢请求与中断请求」及当前慢阈值（取响应 `meta.slowThresholdMs`，如 30000ms）（AC-5、FR-R4） | AC-5 |
| CASE-026 | 分页与上限边界 | P1 | 样本量足够 | ① pageSize 依次 50/100/200；② 尝试 pageSize=501；③ 翻页核对 total | pageSize 有效域 1..500（默认 100），501 钳制取边界值 500（契约 §3.3「1–500（BR-6），超界取边界值」；越界为非数字等非法值才 400）；total 与翻页数据一致（FR-R1） | BR-6 |
| CASE-027 | 时间参数边界 | P1 | — | ① 自定义 since>until；② 非法时间格式；③ 仅传 range=1h | 非法组合不产生 500 / 前端 panic，返回参数校验错误或空结果；range 预设正确展开为 since/until（FR-R2） | FR-R2 |
| CASE-028 | 脱敏与截断不放大 | P1 | 含敏感头的请求样本 | 检查列表与详情字段 | 不出现 cookie、API Key 明文、账号凭据；trace_json 沿用 18,000 字符截断，preview 原样带回不放大（BR-3） | AC-4、BR-3 |
| CASE-029 | 列表空态文案 | P1 | 新环境或筛选无命中 | 触发列表查询空结果 | 空态文案「当前筛选范围内无慢请求或中断请求记录」+ 落库边界说明；与「按 ID 查询无命中」空态文案不混用（FR-R5、§6.5 场景区分） | AC-9 |
| CASE-030 | 查询接口 P95 | P1 | 本地环境、500 条上限 | 按 T3 压测脚本实测（参数口径 T3 时与 Leader 确认后执行） | P95 ≤2s（AC-10、KPI-2） | AC-10 |
| CASE-031 | 列表加载态与错误态 | P2 | 模拟接口失败 | 断开/挂起列表接口观察 | 加载态呈现；失败时区块级错误态保留已加载数据、可重试；连续失败提示检查服务状态（FR-R5） | AC-9 |

### D. 按 ID 精确查询与空态引导（AC-11、FR-R6、D10、查询分流口径）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-040 | 按 ID 查询命中 | P0 | 一条已落库请求（知其 requestId） | 输入该 requestId 点查询（及回车） | 命中打开详情抽屉（复用行点击抽屉，D10：走 `GET /admin/observability/request-logs/:id`，无新增端点）（AC-11） | AC-11 |
| CASE-041 | 按 ID 未命中空态引导齐现 | P0 | 一个未落库的合法格式 ID（随机 UUID，即用户报错场景） | 输入并查询 | 空态引导卡片**同时**呈现两组内容：① 未命中可能原因 4 条（按序：未达落库条件[BR-2]→超出 30 天保留期→输入的不是请求 ID[含 taskId 引导]→罕见落库失败[persist_failed]）；② 排查命令模板卡片 2 条：`grep -F -- '<REQUEST_ID>' <PROJECT_ROOT>/logs/tapcanvas-api.log`（主排查点·全量事实源）与 `grep -rF -- '<REQUEST_ID>' <PROJECT_ROOT>/logs/`（全服务兜底）+ 各自说明（AC-11、FR-R6、§6.5） | AC-11 |
| CASE-042 | 一键复制命令可用性 | P0 | 同 CASE-041 空态 | ① 点击复制按钮；② 粘贴检查；③ 在服务器上执行粘贴的命令 | 复制内容为 `<REQUEST_ID>` 已动态填充、`<PROJECT_ROOT>` 保留占位符且卡片注明本地默认值（start.sh 所在仓库根目录）的命令文本；粘贴执行能命中该请求的 stdout trace 行（`request_finished` 等）——**该请求未落库时同样有行**（AC-11、§10 步骤 9） | AC-11 |
| CASE-043 | 输入校验拒绝非法 ID | P0 | — | 依次输入：含引号 / 空格 / `$` / 分号 / 管道的字符串；纯空格；129 字符超长串 | 均报错「请求 ID 仅支持字母、数字及 . _ : @ -」（纯空格/超长按各自校验提示），**不发起查询、不生成排查命令**（§6.5、R10 防命令注入）（AC-11） | AC-11 |
| CASE-044 | 输入白名单等价类边界 | P1 | — | 依次输入：标准 UUID；`req_` 前缀串；含 `.` `_` `:` `@` `-` 的 x-trace-id 形态串；恰 128 字符合法串；129 字符串 | 前 4 种全部通过校验并发起查询；129 字符被拒绝；白名单 `[A-Za-z0-9._:@-]` 全字符集逐一可用（FR-R6） | AC-11 |
| CASE-045 | 查询分流口径 | P0 | 已设列表筛选条件 + 已知落库 requestId | ① ID 输入框非空时点查询按钮 / 回车；② 清空 ID 输入框后点查询；③ 点重置 | 非空时仅走按 ID 精确查询（detail 端点），列表筛选条件不参与该次查询；为空时走列表筛选查询；重置**同时**清空 ID 输入框与列表筛选条件（Leader 派发查询分流口径） | AC-11 |
| CASE-046 | 按 ID 查询服务端错误态 | P2 | 模拟 detail 端点 500 | 输入合法 ID 查询 | 展示区块级错误态（FR-M6 模式）可重试，**不误显示空态引导**（404 语义=未命中，其余错误≠未命中，§6.5） | AC-9 |

### E. trace「未知/断链」标注（AC-12、FR-R7、D11）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-050 | 含 dispatch 事件：已关联行 + 断链区块 | P0 | 一条含 `task:vendor:dispatch` 事件的慢请求 | 打开其详情抽屉查看时间线尾部 | ①「已关联」行出现，文案为「muse2api 异步任务分发已发生（vendor/taskKind 见事件 meta）；任务 ID 与本请求 ID 的映射暂未落库，暂不可在任务跟踪页按请求 ID 检索（EXP-94 落地后开通）」；②「未知/断链」静态说明区块出现（AC-12、§6.6） | AC-12 |
| CASE-051 | 无 dispatch 事件：仅断链区块 | P0 | 一条不含 dispatch 事件的慢请求 | 打开详情抽屉 | 无「已关联」行；「未知/断链」静态区块正常出现（判定锚仅 `task:vendor:dispatch`，§6.6） | AC-12 |
| CASE-052 | 与「无下游调用」空态区分且可并存 | P0 | 一条 events 仅含 `request:start` 的慢请求 | 打开详情抽屉对照 ui-design.html v6 | 时间线呈现「无下游调用」空态（既有行为），断链说明区块**并存且语义不同**（前者=本进程内无事件、后者=跨进程不可追溯），文案与视觉明确可区分（AC-12、§6.6） | AC-12 |
| CASE-053 | 断链区块内容与措辞约束 | P1 | 任意慢请求详情 | 核对断链区块全文 | 含三跳下游清单：media-worker（Go/gRPC 未携带请求 ID metadata）、agents-bridge 对话链路（HTTP /chat 未携带请求 ID 头）、异步 worker ×3（BullMQ payload 未携带请求 ID）；尾注「发送端传播改造另行立项（EXP-95）」；措辞为「即使发生也不可按本请求 ID 追溯」类，**不写死**「本次请求经过了 media-worker」等未证实事实（FR-R7、R9） | AC-12 |
| CASE-054 | 「已关联」行禁用表述回归 | P1 | 含 dispatch 事件的慢请求 | 全文检索详情抽屉文案 | 不出现「已按请求 ID 关联，可在任务跟踪页检索」类越界承诺（ArchReviewer B-1 评审项回归，design §14）（AC-12） | AC-12 |

### F. 任务跟踪（AC-6、FR-T1~T6、BR-4、BR-6）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-060 | 双 Tab 数据与上限 | P0 | muse2api 有任务、有 vendor 调用记录 | 打开 /monitoring/tasks 逐 Tab 核对 | Tab1 Muse 任务 ≤20 条（`/admin/muse-pool/tasks` 口径）；Tab2 vendor 日志后端分页、每页 ≤100 条（BR-6）；两 Tab 数据源与口径表一致（AC-6、FR-T1） | AC-6 |
| CASE-061 | 状态三色映射与原始状态保留 | P0 | Tab1（Muse 域）含 queued/processing/completed/failed 样本（契约 §5.3 实际取值集合；`succeeded` 无写入路径、读侧还被归一化为 `completed`，Tab1 样本不可构造）；Tab2（vendor 域）含 running/succeeded/failed 样本（契约 §5.6 域枚举，与 Muse 任务域不同） | 查看状态列与详情 | 统一映射三色：进行中(queued/processing/running) / 成功(completed 或 succeeded，任一命中即成功色) / 失败(failed)；原始状态值保留在详情（FR-T2、契约 §5.3 裁决口径、Leader G2a 判门裁决） | AC-6 |
| CASE-062 | Muse 任务详情字段 | P0 | 一条失败任务 + 一条成功任务 | 展开行详情 | 展示账号、attempt、排队耗时、纯生成耗时、总耗时（三段独立计时）、原始错误（重试超期不被覆盖）（FR-T4、GENERATION_QUEUE.md 口径）；vendor 任务展开请求/响应 payload 摘要 | AC-6 |
| CASE-063 | Muse 任务单条删除二次确认 | P0 | 存在可删任务 | ① 点单条删除；② 取消确认框；③ 再删除并确认 | 二次确认弹窗文案明示影响范围「单条」；取消不删除；确认后调用 `DELETE /admin/muse-pool/tasks/:tid` 且列表即时更新（AC-6、BR-4、FR-T5） | AC-6 |
| CASE-064 | 清空操作二次确认 | P0 | 存在多条任务 | ① 点清空；② 核对确认文案后确认 | 确认文案明示影响范围「全部」；确认后调用 `POST /admin/muse-pool/tasks/clear` 且列表即时刷新（AC-6、BR-4） | AC-6 |
| CASE-065 | vendor Tab 只读 | P0 | 打开 Tab2 | 检查行操作区 | 无删除 / 清空入口（AC-6、FR-T5） | AC-6 |
| CASE-066 | Tab1 前端本地过滤 | P1 | Tab1 有 ≥2 类型 / ≥2 状态样本 | 按类型(image/video/chat/audio)、状态、关键字(任务 ID/账号/prompt)过滤 | 在 20 条数据上限内过滤结果正确；关键字含大小写/部分匹配按 UI 约定（FR-T3） | FR-T3 |
| CASE-067 | Tab2 后端筛选与分页 | P1 | vendor 日志跨用户多页 | 按类型、状态、用户、时间范围筛选并翻页 | 筛选生效、翻页正确（admin 特权跨用户查询）（FR-T3） | FR-T3 |
| CASE-068 | 任务空态文案 | P1 | 清空任务后查看 Tab1；无 vendor 记录看 Tab2 | 查看两 Tab 空态 | Tab1「暂无生成任务」；Tab2「暂无供应商调用记录」（AC-9） | AC-9 |
| CASE-069 | Tab1 自动刷新 | P2 | 打开 Tab1 放置 ≥1 分钟 | 观察 | 30s 自动刷新（OP-6 固定）；手动刷新即时生效（FR-T6） | FR-T6 |

### G. 健康探针（AC-7、FR-H1~H5、KPI-3、BR-5）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-070 | 全目标两级状态与关键信息 | P0 | 全栈正常 | 打开 /monitoring/health | 展示全部探针目标（含 agents-bridge）：muse2api 存活+就绪、tapcanvas-api 存活+就绪、PostgreSQL、Redis、agents-bridge；每目标展示状态/响应时延(ms)/关键信息（version、gitHash、uptimeMs、启用账号数、browser_running 按目标适用）（AC-7、FR-H1/H2） | AC-7 |
| CASE-071 | 停起 muse2api 状态翻转 | P0 | 探针页正常 | ① kill muse2api → 立即探测；② 重启 muse2api → 立即探测 | 停止时该目标显示异常（error）、其余目标不受影响；恢复后显示正常（AC-7） | AC-7 |
| CASE-072 | 立即探测时长与单目标超时不阻塞 | P0 | 构造一个不可达/挂起目标（如 iptables DROP 8799 或停 agents-bridge 改挂起） | 点「立即探测」计时 | 单轮 ≤5s（KPI-3，响应 `roundMs` 可核）；超时目标显示「超时」+ 时延上限值（3000），**不阻塞其余目标**（AC-7、FR-H3、D5） | AC-7、KPI-3 |
| CASE-073 | Redis 未配置状态 | P1 | REDIS_URL 未设启动 | 探针页查看 redis 目标 | 状态 `not_configured`（区别于 error），页面合理展示（§5.2） | AC-9 |
| CASE-074 | 会话内探测历史 | P1 | 连续探测多轮 | ① 核对历史列表；② 刷新页面再看 | 保留最近 50 轮（时间 + 各目标状态摘要）；刷新页面后历史清空（OP-5 会话内内存，FR-H4） | FR-H4 |
| CASE-075 | 自动探测与只读边界 | P1 | 打开探针页 ≥1 分钟 | ① 观察自动探测；② 检查页面全部操作入口 | 自动探测间隔 60s（OP-6 固定）；页面**无**重启/升级/清理等任何变更入口（FR-H5、BR-5 严格只读） | FR-H5、BR-5 |
| CASE-076 | 探测历史空态 | P2 | 刷新页面未探测 | 查看历史区 | 文案「尚未探测，点击立即探测获取各服务状态」（AC-9） | AC-9 |

### H. 运营概览（AC-8、FR-O1~O3）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-080 | 平台运行摘要区块 | P0 | 打开 /dashboard | 查看「平台核心指标」下方新区块 | 「平台运行摘要」含：今日请求量、今日错误率（window=today 的 summary，Q-2 口径）、当前排队任务数（含「近 200 条任务内统计」标注，Q-1）、服务健康摘要（正常 x / 异常 y / 降级 z 计数）（AC-8、FR-O1/O3） | AC-8 |
| CASE-081 | 跨页数值一致性 | P0 | 同一时刻打开三页 | 对照 /dashboard 摘要 vs /monitoring 看板 vs /monitoring/health 探针页的同类数值 | 排队任务数与服务健康计数逐项一致（同端点同口径，AC-8 显式要求、BR-9） | AC-8、BR-9 |
| CASE-082 | 现有区块回归 | P1 | — | 检查 /dashboard 现有 KPI、DAU、厂商健康区块 | 保留不动、口径沿用 `GET /stats`、`GET /stats/dau`、`GET /stats/vendors`，无口径漂移（FR-O2） | FR-O2 |
| CASE-083 | 摘要区块独立降级 | P1 | 模拟 metrics 或 health 端点失败 | 观察 /dashboard | 摘要区块错误态 + 重试入口，不影响现有 KPI/DAU/厂商区块（D9 分块独立降级） | FR-M6 |
| CASE-084 | today 口径跨零点 | P2 | 服务器本地时区临近 00:00 | 零点前后各取一次 `window=today` summary | 「今日」= 服务器本地时区自然日，零点正确翻转（D8） | D8 |

### I. 日志保留策略（OP-4、D3、Q-3）

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-090 | 请求日志 30 天 sweep | P1 | SQL 插入 `started_at` 早于 cutoff(now-30d) 的记录 | 启动后等 60s 首扫（或触发单测），核对 `[log-retention]` 日志与表内容 | 过期记录被删除、未过期保留；删除走 `started_at` 索引；`REQUEST_LOG_RETENTION_DAYS=0` 无效（钳制 ≥1）；批 250 / pause 100ms 节奏（OP-4、§5.5） | OP-4 |
| CASE-091 | vendor 日志 90 天与 running 行边界 | P2 | 插入 `finished_at` 早于 cutoff 与 running 且 finished_at 为空的陈旧记录各一 | 首扫后核对 | 按 `finished_at` 判过期删除 90 天前记录；running 且 finished_at 为空的陈旧行**不清理**（Q-3 已知边界，不判缺陷） | OP-4、Q-3 |

### J. 通用口径与闭环

| 编号 | 标题 | 优先级 | 前置条件 | 操作步骤 | 预期结果 | 关联 |
|---|---|---|---|---|---|---|
| CASE-100 | 时间展示口径 | P1 | 有跨时区可辨样本 | 核对列表/详情/历史时间显示 | 存储 ISO 8601 UTC，前端一律本地时区展示（BR-7） | BR-7 |
| CASE-101 | KPI-1 人工串联闭环 | P2 | 慢请求样本 + 关联任务可见 | 从请求日志筛慢请求 → 展开 trace → 依据 vendor/taskKind/时间线索到任务跟踪页对照定位 | 全程页面跳转 ≤3 次；**口径说明**：任务 ID↔请求 ID 映射未落库（EXP-94 范围），本期「关联任务」为人工对照而非按 ID 直查，按此口径验收 | KPI-1 |

## 5. UI 自动化规划（T3 · Playwright / e2e 候选清单）

> 执行硬前置：G2c 环境就绪门 PASS + `deploy-summary.md` 提供本地验证环境 URL。**本期仅规划。**

| 候选用例 | 自动化可行性 | 说明 |
|---|---|---|
| CASE-001/002/003 | 高 | 路由与守卫纯前端行为，Playwright 直接覆盖 |
| CASE-010/012/013/015 | 高 | 看板渲染与窗口切换；unconfigured 场景需 env 组合，可降为接口层断言 + UI 空态快照 |
| CASE-020/023/024/025/029 | 高 | 列表/筛选/抽屉/截断标记/空态，配合 REQUEST_TRACE_SLOW_MS=1 构造 |
| CASE-040/041/042/043/044/045 | 高 | 按 ID 查询全路径（命中/404 空态/校验/复制内容断言 clipboard）+ 分流口径 |
| CASE-050/051/052/053/054 | 高 | 断链标注 DOM 断言 + 文案禁用表述回归（可静态断言常量文件） |
| CASE-060/061/063/064/065/068 | 中 | 双 Tab 与二次确认（Playwright 处理 ElMessageBox）；删除/清空操作注意测试数据隔离 |
| CASE-070/072/076 | 中 | 探针页渲染与空态；超时场景用不可达端口注入 |
| CASE-080/081 | 高 | dashboard 区块渲染 + 跨页数值一致断言 |
| CASE-011/014/071/073/083/090 | 低→接口层 | 需停起进程 / env 变更 / SQL 构造，建议接口级或手工执行，UI 层仅验证降级渲染快照 |

## 6. 覆盖自查

- **AC 覆盖**：AC-1~AC-12 全部 12 条均有用例（§3 矩阵），无缺口。
- **FR 覆盖**：FR-M1~M6、FR-R1~R7、FR-T1~T6、FR-O1~O3、FR-H1~H5 全覆盖。
- **BR 覆盖**：BR-1(CASE-004/005)、BR-2(022/041)、BR-3(028)、BR-4(063/064)、BR-5(075)、BR-6(026/060)、BR-7(100)、BR-8(002/003)、BR-9(017/081)。
- **KPI 覆盖**：KPI-1(101)、KPI-2(030)、KPI-3(072)、KPI-4(018)。
- **派发口径落用例**：S-1(020)、S-2(023)、Q-1(015/080)、Q-2(012/080)、D10(040)、查询分流(045)、Leader 口径逐项已内嵌。
- **受限项（T3 执行时注意，非用例缺口）**：
  1. 停起进程 / env 变更 / SQL 构造类用例（011/014/071/073/083/090/091）需本地环境操作权限，T3 于 G2c 环境就绪门 PASS 后执行；
  2. CASE-030 P95 压测的并发参数 T3 时定，届时与 Leader 确认口径；
  3. CASE-101 KPI-1 受 EXP-94 边界限制，按人工对照口径验收（已注明）；
  4. 视觉细节（图标/配色/像素）不在功能用例锁死范围，以 ui-design.html v6 为准，T3 UI 自动化做关键视觉存在性断言。
- **待确认项**：无阻塞项。上述受限项 2 为 T3 前置口径确认，不阻塞本轮用例评审。

## 7. 修订记录

| 版本 | 日期 | 修订人 | 修订内容 |
|---|---|---|---|
| v1 | 2026-12-30 | Tester | 首版：依据 prd.md v3 + design.md v3 + ui-design.html v6 与 Leader S2b 派发口径产出；64 条用例（§4 实数；§5 为 9 行自动化候选组合行，不计用例）逐条对齐 AC-1~AC-12（含重开后新增 FR-R6/R7、AC-11/12），附追溯矩阵、UI 自动化规划与覆盖自查；本轮只写用例不执行（v1 自述误写「47 条」，v2 更正） |
| v2 | 2026-12-30 | Tester | 按 Leader G2a 用例分支判门修改清单（4 项）升版：① 【必改·实质】CASE-061 域样本与三色映射对齐契约 §5.3/§5.6 及 Leader 裁决——Tab1（Muse 域）样本改为 queued/processing/completed/failed（`succeeded` 无写入路径不可构造）、Tab2（vendor 域）样本 running/succeeded/failed，映射断言改为「成功 = completed 或 succeeded」，原始状态保留详情；② 【必改】自述用例总数修正 47→64（§4 实数）；③ 【必改】门禁引用 G2.5 → G2c 环境就绪门（共 3 处：表头阶段声明、§5 执行硬前置、§6 受限项）；④ 【建议】CASE-026 pageSize=501 预期收敛为「钳制取边界值（1..500）」并引契约 §3.3 原文。用例本体仅改 CASE-026/061 两行，其余 62 条与文档结构不变；上游产物版本不变（prd v3 / design v3 / ui-design v6），另补列 `api-contract.md` v1 为上游依据（CASE-061/026 引其口径） |
