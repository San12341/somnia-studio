/**
 * EXP-92 / EXP-94 日志与监控 · 前端常量（EXP-92 design.md v3 §6.5 / §6.6；
 * EXP-94 design.md v2 §3.4 文案全集 + api-contract.md v2 EC-94 固化项 + ui-design.html v4）
 *
 * 五组常量集中定义，页面不硬编码文案：
 * 1. 请求 ID 输入校验（白名单 / 长度上限 / 报错文案）
 * 2. 按 ID 无命中空态引导：未命中原因清单（EXP-94 新口径 5 条 + 总开关关闭条件条目 1 条）
 * 3. 服务器侧排查命令模板（service / logPath / command / note）
 * 4. trace 下游链路说明：断链下游清单与固定文案 + 「分发已确认」行二态文案（EXP-94 D-94-04）
 * 5. 任务抽屉「触发请求」区块四态文案（EXP-94 D-94-03，EC-94-04 三态分离）+ 报错落库参数渲染辅助
 *
 * 注意：排查命令两条为 design.md v3 §6.5 字面文本（Leader G1 归档口径），
 * `grep -F --` 加固形态：`--` 终止选项解析（防 `-` 开头外部 ID 被 getopt 解析）、
 * `-F` 固定串匹配（防 ID 中 `.` 等正则元字符误匹配）。
 * 报错落库参数数值（采样比例 / 限频容量 / 丢弃计数）一律从列表接口 meta.errorLog 取实际值渲染
 * （BR-94-8 禁止写死；sampleRate4xx 为 0–1 小数，EC-94-01），本文件不承载任何参数定值。
 */

/* ========== 1. 请求 ID 输入校验（进入查询与复制命令前同规则，R10） ========== */

export const REQUEST_ID_MAX_LENGTH = 128

/** 字符白名单 [A-Za-z0-9._:@-]：覆盖 crypto.randomUUID、req_ 前缀与外部 x-trace-id/x-request-id */
export const REQUEST_ID_ALLOWED_PATTERN = /^[A-Za-z0-9._:@-]+$/

export const REQUEST_ID_INVALID_MESSAGE = '请求 ID 仅支持字母、数字及 . _ : @ -'

export const REQUEST_ID_EMPTY_MESSAGE = '请输入请求 ID'

export const REQUEST_ID_TOO_LONG_MESSAGE = `请求 ID 长度不能超过 ${REQUEST_ID_MAX_LENGTH} 字符`

export interface RequestIdValidation {
  valid: boolean
  message: string
  trimmed: string
}

/** 校验规则（design §6.5）：trim 后非空、长度 ≤128、字符白名单 [A-Za-z0-9._:@-] */
export function validateRequestId(raw: string): RequestIdValidation {
  const trimmed = (raw || '').trim()
  if (!trimmed) return { valid: false, message: REQUEST_ID_EMPTY_MESSAGE, trimmed }
  if (trimmed.length > REQUEST_ID_MAX_LENGTH) {
    return { valid: false, message: REQUEST_ID_TOO_LONG_MESSAGE, trimmed }
  }
  if (!REQUEST_ID_ALLOWED_PATTERN.test(trimmed)) {
    return { valid: false, message: REQUEST_ID_INVALID_MESSAGE, trimmed }
  }
  return { valid: true, message: '', trimmed }
}

/* ========== 2. 按 ID 无命中空态引导：未命中原因清单（EXP-94 §3.4 A 新口径） ==========
 * 基础清单 5 条（①②④⑤⑥）；`ERRORLOG_DISABLED_MISS_REASON`（③ 报错落库未开启）为**条件条目**：
 * 仅当列表 meta.errorLog.enabled === false 时插入到 ② 之后渲染（总开关关闭期间报错请求不落库是真实落空场景）。
 * 渲染顺序：① → ② → ③（条件）→ ④ → ⑤ → ⑥。
 */

export interface RequestIdMissReason {
  title: string
  detail: string
}

export const REQUEST_ID_MISS_REASONS: RequestIdMissReason[] = [
  {
    title: '该请求未达落库条件（最常见）',
    detail:
      '本页落库口径分三类（落库策略 · EXP-94）：慢请求（时长 ≥ 当前慢阈值，见页面提示条的 meta.slowThresholdMs）与客户端中断请求无条件落库；status ≥ 400 报错请求按采样策略落库（实际生效参数见页面提示条 meta.errorLog）；未被采样命中的报错请求与 2xx 且非慢非中断的正常请求不落库，仅输出 stdout trace。',
  },
  {
    title: '报错请求未被采样或限频命中',
    detail:
      '采样未命中的 4xx 与超出限频容量（条/分钟）被丢弃的报错请求不落库；被丢弃请求的 stdout 仍有完整 trace（全量事实源，可用下方命令检索）。',
  },
  {
    title: '已超出保留期',
    detail: 'api_request_logs 保留 30 天（env 可覆盖），超期记录已由保留任务删除。',
  },
  {
    title: '输入的不是请求 ID（requestId）',
    detail:
      '请求 ID 形如 UUID 或 req_ 前缀串；任务 ID（taskId）属任务跟踪域，可在「任务跟踪」页按任务 ID 检索，任务详情抽屉的「触发请求」区块可直达其触发请求。',
  },
  {
    title: '罕见：落库失败',
    detail: 'hono-api stdout trace 行含 persist_failed 事件可证实（写入 DB 失败时中间件仅记 stdout）。',
  },
]

/** 条件条目（③）：仅当 meta.errorLog.enabled === false 期间插入渲染（design §3.4 A「另增条件条目」） */
export const ERRORLOG_DISABLED_MISS_REASON: RequestIdMissReason = {
  title: '报错落库未开启（总开关关闭）',
  detail:
    'REQUEST_LOG_ERROR_ENABLED=false 期间，status ≥ 400 报错请求不落库（行为与 EXP-92 原口径一致：仅慢请求与中断请求落库）；慢请求与中断请求不受影响，照常落库。',
}

/* ========== 3. 服务器侧排查命令模板（service / logPath / command / note） ========== */

export interface ProbeCommandTemplate {
  /** 服务名与角色说明 */
  service: string
  /** 日志路径（<PROJECT_ROOT> 保留占位符） */
  logPath: string
  /** 命令模板（<REQUEST_ID> / <PROJECT_ROOT> 占位符）——design §6.5 字面文本 */
  command: string
  /** 说明 */
  note: string
  /** 命令前的注释行（复制内容包含注释与命令，便于留痕） */
  comment: string
}

export const PROBE_COMMAND_PROJECT_ROOT_PLACEHOLDER = '<PROJECT_ROOT>'
export const REQUEST_ID_PLACEHOLDER = '<REQUEST_ID>'
/** <PROJECT_ROOT> 本地部署默认值 = start.sh 所在的仓库根目录（卡片内注明，不动态填充） */
export const PROBE_PROJECT_ROOT_NOTE = '本地部署默认值 = start.sh 所在的仓库根目录'

export const PROBE_COMMAND_TEMPLATES: ProbeCommandTemplate[] = [
  {
    service: 'tapcanvas-api（hono-api，主排查点）',
    logPath: '<PROJECT_ROOT>/logs/tapcanvas-api.log',
    command: "grep -F -- '<REQUEST_ID>' <PROJECT_ROOT>/logs/tapcanvas-api.log",
    note: '全量事实源：每个经过 hono-api 的请求都有一行 JSON trace（request_finished / client_abort / still_running / persist_failed），即使未落库也存在',
    comment: '# ① 主排查点：tapcanvas-api（hono-api）——全量事实源，即使未落库也存在',
  },
  {
    service: '全服务兜底',
    logPath: '<PROJECT_ROOT>/logs/',
    command: "grep -rF -- '<REQUEST_ID>' <PROJECT_ROOT>/logs/",
    note: '预期仅 tapcanvas-api.log 命中——muse2api / agents-bridge / 异步 worker 的 stdout 现状不携带请求 ID（发送端断链，EXP-95 改造）；此命令用于覆盖未来传播开通后的场景与自定义文件名部署',
    comment: '# ② 全服务兜底：遍历日志目录（覆盖未来传播开通后与自定义文件名部署）',
  },
]

/** 将模板命令中的 <REQUEST_ID> 填充为用户输入（白名单校验通过后才调用，R10） */
export function buildProbeCommand(template: ProbeCommandTemplate, requestId: string): string {
  return template.command.replace(REQUEST_ID_PLACEHOLDER, requestId)
}

/** 复制到剪贴板（navigator.clipboard + execCommand fallback），返回是否成功 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      /* 落入 execCommand 降级 */
    }
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
    return true
  } catch {
    return false
  }
}

/* ========== 4. trace 详情「下游链路说明」：断链下游清单与固定文案（design §6.6） ========== */

export interface BrokenDownstreamItem {
  /** 下游名称 */
  name: string
  /** 调用通道 */
  link: string
  /** 断链原因（未携带请求 ID 的位置） */
  miss: string
}

export const DOWNSTREAM_BLOCK_TITLE = '下游链路说明'
export const DOWNSTREAM_BLOCK_BADGE = '恒渲染'

export const DOWNSTREAM_BLOCK_NOTE =
  '时间线仅覆盖 hono-api 进程内事件；以下下游的处理即使发生也不携带本请求 ID，不会出现在本时间线与按 ID 检索结果中。'

export const BROKEN_DOWNSTREAM_ITEMS: BrokenDownstreamItem[] = [
  { name: 'media-worker（Go）', link: 'gRPC', miss: 'RPC 未携带请求 ID metadata' },
  { name: 'agents-bridge 对话链路', link: 'HTTP /chat', miss: '未携带请求 ID 头' },
  { name: '异步 worker ×3', link: 'BullMQ', miss: 'payload 未携带请求 ID' },
]

export const DOWNSTREAM_BLOCK_FOOT =
  '发送端传播改造另行立项（EXP-95）；三跳是否发生不可判定，本区块为固定说明而非逐跳事实（design v2 R9）。'

export const DOWNSTREAM_UNKNOWN_BADGE = '未知 / 断链'

/** 「已关联」行（仅当 events 存在 task:vendor:dispatch 时渲染；机器判定锚，措辞按 §6.6 约束） */
export const ASSOC_DISPATCH_BADGE = '分发已确认'

/** 「分发已确认」行公共前缀（vendor / taskKind 取事件 meta，缺失占位「—」） */
export function buildAssocDispatchPrefix(vendor?: string, taskKind?: string): string {
  const meta = `vendor=${vendor ?? '—'} · taskKind=${taskKind ?? '—'}，见事件 meta`
  return `muse2api 异步任务分发已发生（${meta}）`
}

/**
 * 「分发已确认」行二态尾段（EXP-94 D-94-04 / B-1；EXP-92 v6 的「EXP-94 落地后开通」尾注作废）：
 * - mapped：by-request 端点命中（tasks 非空）→ 映射已落库 + 任务链接 + 「查看任务详情」反向页跳；
 * - unmapped：by-request 返回空数组（EXP-94 上线前历史行，无映射、不回填）→ 维持历史口径文案、无按钮
 *   （尾注按 design R-6「先于映射字段上线，不回填」语义改写）。
 */
export const ASSOC_MAPPED_TAIL = '任务 ↔ 请求映射已落库（EXP-94 改进点 2）'

export const ASSOC_UNMAPPED_TAIL =
  '任务 ID 与本请求 ID 的映射暂未落库，暂不可在任务跟踪页按请求 ID 检索（本请求先于 EXP-94 映射字段上线，历史行不回填）'

export const ASSOC_LOADING_TAIL = '任务映射解析中…'

export function buildAssocErrorTail(message: string): string {
  return `任务映射解析失败（${message}）——映射状态未知，可关闭抽屉后重试`
}

/** 「无下游调用」空态（events 除 request:start 外无业务阶段事件时；与断链区块语义不同、可并存） */
export const TRACE_NO_DOWNSTREAM_TEXT =
  '该请求无下游调用：时间线仅含请求起点事件，未产生对下游服务的请求。此空态（本进程内无事件）≠ 下方「下游链路说明」区块（跨进程处理不可按本请求 ID 追溯），两者可并存且语义不同。'

/** trace 事件机器判定锚（contract §3.4）：精确匹配该 stage 渲染「已关联」行 */
export const TRACE_DISPATCH_STAGE_ANCHOR = 'task:vendor:dispatch'
/** 请求起点事件 stage（判「无下游调用」空态用） */
export const TRACE_REQUEST_START_STAGE = 'request:start'

/* ========== 5. 共用口径文案（Q-1 / Q-2 / S-2，与看板、契约注释统一措辞） ========== */

/** Q-1 排队任务数口径标注 */
export const QUEUE_TASKS_COUNT_NOTE = 'queued + processing · 近 200 条任务内统计（Q-1）'

/** Q-2 错误率口径标注 */
export const ERROR_RATE_NOTE = '(5xx + 客户端中断) / 总请求数'

/** 默认时间窗口（S-2：三参数均未传时后端默认 range=24h；前端筛选默认同样 24h） */
export const DEFAULT_TIME_RANGE = '24h'

/* ========== 6. EXP-94 报错落库与任务↔请求关联（ui-design v4 D-94-01~05 / api-contract v2） ========== */

/* ---- 6.1 页首边界提示条（FR-R4 三类落库口径；主行随模板组合，参数行常量如下——值一律取 meta.errorLog 实际值渲染，BR-94-8） ---- */

/** 参数行 · 开启态（值全部取自 meta.errorLog 实际生效配置） */
export const BOUNDARY_ERRORLOG_ON = (
  pctText: string,
  rawText: string,
  rateLimitText: string,
  droppedText: string,
  persistFailedText: string,
): string =>
  `报错落库参数（实际生效值，取自 meta.errorLog）：总开关 已开启（REQUEST_LOG_ERROR_ENABLED）· 4xx 采样比例 ${pctText}（meta.errorLog.sampleRate4xx = ${rawText}，5xx 全量不受采样影响）· 限频容量 ${rateLimitText} 条/分钟 · 最近 60 分钟：限频丢弃 ${droppedText} 条 · 落库失败 ${persistFailedText} 条。`

/** 参数行 · 关闭态（总开关关闭 = 行为回退 EXP-92 原口径，AC-94-4） */
export const BOUNDARY_ERRORLOG_OFF =
  '报错落库未开启（总开关 REQUEST_LOG_ERROR_ENABLED=false）：status ≥ 400 报错请求暂不落库，行为与 EXP-92 原口径一致（仅慢请求与中断请求落库）。'

/** 参数行 · 服务端响应未携带 meta.errorLog（后端增量合入前的过渡防御态，不展示任何写死数值） */
export const BOUNDARY_ERRORLOG_ABSENT =
  '报错落库参数以服务端响应 meta.errorLog 为准（当前响应未携带）。'

/** sampleRate4xx 0–1 小数 → 百分比展示文本（EC-94-01：meta 值 0.25 = 25%；仅展示格式化，不做其他换算） */
export function formatSampleRate4xx(v: number): string {
  if (!Number.isFinite(v)) return '—'
  return `${Number((v * 100).toFixed(2))}%`
}

/* ---- 6.2 列表空态 A（EXP-94 口径同步，S-01 / D-94-05） ---- */

export const EMPTY_STATE_A_TITLE = '当前筛选范围内无慢请求、中断请求或报错请求记录'

export const EMPTY_STATE_A_DESC = (slowMsText: string): string =>
  `本页仅记录慢请求（时长 ≥ 慢阈值 ${slowMsText} ms）、客户端中断请求与报错请求（status ≥ 400，采样 / 限频策略见页首提示条）；2xx 且非慢非中断的正常请求不落库。若刚构造了慢请求、客户端中断或 4xx / 5xx 报错请求（报错落库开启时），请放宽时间范围后重试。`

/* ---- 6.3 任务 / vendor 详情抽屉「触发请求」区块（D-94-03 四态；EC-94-04 三态分离） ---- */

export const TRIGGER_REQ_BLOCK_TITLE = '触发请求'
export const TRIGGER_REQ_BLOCK_SUB = 'requestId · 落库列 request_id（EXP-94）'

/** 四态 ①②：requestId 有值 → 按钮恒可用（是否命中由查询结果决定，不预判禁用） */
export const TRIGGER_REQ_JUMP_BTN = '查看关联请求'

/** 四态 ②提示：映射存在但记录可能未落库——跳转后由请求页「按 ID 无命中」引导承接（D-94-03） */
export const TRIGGER_REQ_JUMP_HINT =
  '点击跳转至「请求日志」页并按此 ID 自动精确检索；若该请求未落库（如 2xx 未达落库条件或已超保留期），将呈现「按 ID 无命中」未命中引导（含未命中原因与排查命令模板）。'

/** 四态 ④：非平台链路（source=muse 且 vendor_task_refs.pid 无记录，by-task 返回 not_mapped；合法业务响应非错误态，FR-94-11 / BR-94-7） */
export const TRIGGER_REQ_NOT_MAPPED_TEXT = '未关联（该任务非平台请求链路触发）'
export const TRIGGER_REQ_NOT_MAPPED_CHIP = 'not_mapped · 非平台链路'
export const TRIGGER_REQ_NOT_MAPPED_HINT =
  '此任务由外部 API 直接触发（如直接在 muse2api 创建），不经平台请求链路，无触发请求可关联（by-task 解析返回 not_mapped，合法业务响应，非错误态）。'

/** 四态 ③：历史无映射（映射字段上线前列 NULL；null 无 reason ≠ not_mapped，语义不同须分别呈现） */
export const TRIGGER_REQ_UNMAPPED_TEXT = '—（未关联）'
export const TRIGGER_REQ_UNMAPPED_CHIP = '无关联数据'
export const TRIGGER_REQ_HISTORY_HINT =
  '该任务创建于「任务 ↔ 请求映射」字段上线（EXP-94）之前，历史任务不回填映射，无跳转入口；EXP-94 上线后的新任务均携带触发请求 ID。'

/** 触发请求解析失败（网络 / 权限等错误态，非三态业务语义，诚实呈现） */
export const TRIGGER_REQ_ERROR_PREFIX = '触发请求解析失败'
export const TRIGGER_REQ_LOADING_TEXT = '解析触发请求中…'

/** vendor 行 requestId 字段标签（Tab2 抽屉，REUSE-06 增量字段） */
export const TRIGGER_REQ_VENDOR_LABEL = 'requestId（触发请求 · REUSE-06 行内字段）'

/* ---- 6.4 请求 → 任务反向跳转（D-94-04） ---- */

export const ASSOC_VIEW_TASK_BTN = '查看任务详情'
