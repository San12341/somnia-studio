/**
 * EXP-92 日志与监控 · 前端常量（design.md v3 §6.5 / §6.5 R10 / §6.6）
 *
 * 四组常量集中定义，页面不硬编码文案：
 * 1. 请求 ID 输入校验（白名单 / 长度上限 / 报错文案）
 * 2. 按 ID 无命中空态引导：未命中原因清单（4 条）
 * 3. 服务器侧排查命令模板（service / logPath / command / note）
 * 4. trace 下游链路说明：断链下游清单与固定文案
 *
 * 注意：排查命令两条为 design.md v3 §6.5 字面文本（Leader G1 归档口径），
 * `grep -F --` 加固形态：`--` 终止选项解析（防 `-` 开头外部 ID 被 getopt 解析）、
 * `-F` 固定串匹配（防 ID 中 `.` 等正则元字符误匹配）。
 * ui-design.html v6 内命令文本仅为视觉演示，不作为实现口径来源。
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

/* ========== 2. 按 ID 无命中空态引导：未命中原因清单（4 条，按可能性排序） ========== */

export interface RequestIdMissReason {
  title: string
  detail: string
}

export const REQUEST_ID_MISS_REASONS: RequestIdMissReason[] = [
  {
    title: '该请求未达落库条件（最常见）',
    detail:
      '按现行落库边界（BR-2）：仅慢请求（时长 ≥ 当前慢阈值，见页面提示条的 meta.slowThresholdMs）或客户端中断请求写入 api_request_logs；瞬时 4xx / 5xx 正常完成的请求不落库（EXP-94 将评估扩展落库策略）。',
  },
  {
    title: '已超出保留期',
    detail: 'api_request_logs 保留 30 天（env 可覆盖），超期记录已由保留任务删除。',
  },
  {
    title: '输入的不是请求 ID（requestId）',
    detail:
      '请求 ID 形如 UUID 或 req_ 前缀串；任务 ID（taskId）属任务跟踪域，可尝试在「任务跟踪」页按关键字检索。',
  },
  {
    title: '罕见：落库失败',
    detail: 'hono-api stdout trace 行含 persist_failed 事件可证实（写入 DB 失败时中间件仅记 stdout）。',
  },
]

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

export function buildAssocDispatchText(vendor?: string, taskKind?: string): string {
  const meta = `vendor=${vendor ?? '—'} · taskKind=${taskKind ?? '—'}，见事件 meta`
  return `muse2api 异步任务分发已发生（${meta}）；任务 ID 与本请求 ID 的映射暂未落库，暂不可在任务跟踪页按请求 ID 检索（EXP-94 落地后开通）`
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
