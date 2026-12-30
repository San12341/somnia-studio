/**
 * EXP-92/EXP-94 观测域 API 封装（api-contract.md v2 §3 / §5；OBS-01~06）
 * 端点：OBS-01~04（/admin/observability/*，EXP-92）+ OBS-05/06（EXP-94 增量）。
 * 复用端点（/stats/vendors、/admin/muse-pool/*、/tasks/logs）沿用既有模块
 * （dashboard.ts / musePool.ts / users.ts），零口径漂移。
 */
import { apiRequest } from './http'

/* ========== OBS-01 健康探针（探测即读，§3.1） ========== */

export type HealthTargetKey =
  | 'muse2api_liveness'
  | 'muse2api_readiness'
  | 'tapcanvas_api_liveness'
  | 'tapcanvas_api_readiness'
  | 'postgresql'
  | 'redis'
  | 'agents_bridge'

export type HealthTargetStatus = 'ok' | 'degraded' | 'error' | 'timeout' | 'not_configured'

export type HealthTargetKind = 'liveness' | 'readiness'

export interface HealthTarget {
  key: HealthTargetKey | string
  label: string
  kind: HealthTargetKind
  status: HealthTargetStatus
  latencyMs: number | null
  detail: Record<string, unknown> | null
  checkedAt: string
}

export interface ObservabilityHealthResponse {
  checkedAt: string
  roundMs: number
  targets: HealthTarget[]
}

/** 健康摘要归组约定（契约 §3.1）：正常=ok；异常=error+timeout；降级=degraded；not_configured 单列 */
export function summarizeHealthTargets(targets: HealthTarget[]) {
  let ok = 0
  let abnormal = 0
  let degraded = 0
  let notConfigured = 0
  for (const t of targets) {
    if (t.status === 'ok') ok += 1
    else if (t.status === 'error' || t.status === 'timeout') abnormal += 1
    else if (t.status === 'degraded') degraded += 1
    else if (t.status === 'not_configured') notConfigured += 1
  }
  return { ok, abnormal, degraded, notConfigured }
}

export function getObservabilityHealth() {
  return apiRequest<ObservabilityHealthResponse>('/admin/observability/health')
}

/* ========== OBS-02 请求分钟桶指标（§3.2） ========== */

export type MetricsWindow = '1h' | '24h' | '7d' | 'today'

export type MetricsGranularity = 'minute' | 'hour'

export interface MetricsPoint {
  t: string
  total: number
  error: number
  abort: number
  slow: number
}

export interface RequestMetricsResponse {
  window: MetricsWindow | string
  granularity: MetricsGranularity
  fromIso: string
  toIso: string
  points: MetricsPoint[]
  summary: { total: number; error: number; abort: number; slow: number; errorRate: number }
  dataSource: 'redis' | 'unconfigured'
  slowThresholdMs: number
}

export function getRequestMetrics(window: MetricsWindow) {
  return apiRequest<RequestMetricsResponse>('/admin/observability/metrics/requests', {
    query: { window },
  })
}

/* ========== OBS-03 请求日志列表（契约 §3.3，S-1 投影 10 字段；EXP-94 Δ1：meta 增补 errorLog） ========== */

export interface RequestLogListItem {
  id: string
  startedAt: string
  method: string
  path: string
  status: number | null
  durationMs: number | null
  aborted: boolean
  stage: string | null
  userId: string | null
  apiKeyId: string | null
}

/**
 * EXP-94 Δ1（契约 §3.1）：报错落库策略摘要（实际生效配置 + 观测计数）。
 * - enabled：报错落库总开关实际生效值（G1 定稿默认 true）
 * - sampleRate4xx：4xx 确定性采样比例，**0–1 小数**（EC-94-01：0.25 = 25%；env 为百分比数字，换算在后端）
 * - rateLimitPerMin：status≥400 全局限频容量（条/分钟）
 * - droppedRecent / persistFailedRecent：最近 60 分钟观测计数（Redis 分钟桶求和；未配置 Redis 恒 0）
 */
export interface ErrorLogMeta {
  enabled: boolean
  sampleRate4xx: number
  rateLimitPerMin: number
  droppedRecent: number
  persistFailedRecent: number
}

export interface RequestLogsListResponse {
  items: RequestLogListItem[]
  page: number
  pageSize: number
  total: number
  meta: { slowThresholdMs: number; errorLog?: ErrorLogMeta }
}

export interface RequestLogsListParams {
  range?: '1h' | '24h' | '7d'
  since?: string
  until?: string
  method?: string
  statusClass?: '2xx' | '4xx' | '5xx'
  pathPrefix?: string
  userId?: string
  abortedOnly?: boolean
  slowOnly?: boolean
  page?: number
  pageSize?: number
}

export function getRequestLogs(params: RequestLogsListParams) {
  return apiRequest<RequestLogsListResponse>('/admin/observability/request-logs', {
    query: {
      range: params.range,
      since: params.since,
      until: params.until,
      method: params.method,
      statusClass: params.statusClass,
      pathPrefix: params.pathPrefix,
      userId: params.userId,
      abortedOnly: params.abortedOnly ? 'true' : undefined,
      slowOnly: params.slowOnly ? 'true' : undefined,
      page: params.page,
      pageSize: params.pageSize,
    },
  })
}

/* ========== OBS-04 请求日志详情（§3.4，兼按 ID 精确查询 D10） ========== */

export interface TraceEvent {
  atMs: number
  stage: string
  meta?: Record<string, unknown>
}

/** trace 二态（判别依据 truncated === true）：完整形态 / 截断形态 */
export interface RequestLogTraceComplete {
  stage?: string
  abortedAtMs?: number
  events: TraceEvent[]
  truncated?: false
}

export interface RequestLogTraceTruncated {
  truncated: true
  originalLength: number
  preview: string
}

export type RequestLogTrace = RequestLogTraceComplete | RequestLogTraceTruncated

export interface RequestLogDetail {
  id: string
  userId: string | null
  apiKeyId: string | null
  method: string
  path: string
  status: number | null
  stage: string | null
  aborted: boolean
  startedAt: string
  finishedAt: string
  durationMs: number
  trace: RequestLogTrace | null
}

/** 404（code=request_log_not_found）即「未命中」，由调用方转为空态引导（FR-R6） */
export function getRequestLogDetail(id: string) {
  return apiRequest<RequestLogDetail>(
    `/admin/observability/request-logs/${encodeURIComponent(id)}`,
  )
}

/* ========== OBS-05 按 requestId 精查任务映射（EXP-94 Δ2，契约 §3.2） ========== */

/** tasks[] 元素字段逐一枚举（契约 §3.2「禁止增删改名」）；status 为 vendor 域枚举（running/succeeded/failed） */
export interface TaskMappingItem {
  taskId: string
  vendor: string
  taskKind: string | null
  status: 'running' | 'succeeded' | 'failed' | string
  startedAt: string | null
}

export interface TasksByRequestResponse {
  tasks: TaskMappingItem[]
}

/**
 * 请求 → 任务反向跳转数据源（FR-94-13 / AC-94-10）。
 * EC-94-02：恒返回 200——空数组 = 无映射（历史行 request_id 为 NULL 的诚实态），不使用 404；
 * EC-94-03：tasks[] 按 started_at 降序最多 20 条（防御上限，前端仅消费任务链接渲染）。
 */
export function getTasksByRequest(requestId: string) {
  return apiRequest<TasksByRequestResponse>(
    `/admin/observability/tasks/by-request/${encodeURIComponent(requestId)}`,
  )
}

/* ========== OBS-06 按 taskId 解析触发 requestId（EXP-94 Δ3，契约 §3.3） ========== */

export type TaskMappingSource = 'muse' | 'vendor'

export interface RequestTaskMappingResponse {
  /** 触发该任务的请求 ID；null = 无映射 */
  requestId: string | null
  /** 仅形态三存在（source=muse 且 vendor_task_refs.pid 无该 tid 记录）；字段缺席 = 无特殊原因（EC-94-04 三态分离） */
  reason?: 'not_mapped'
}

/**
 * 任务 → 请求正向跳转解析（FR-94-10/11 / AC-94-8）。
 * 三形态（EC-94-04，语义不同须分别呈现）：
 * ① { requestId } 命中可跳转；② { requestId: null } 无 reason = 历史无映射态；
 * ③ { requestId: null, reason: 'not_mapped' } = 非平台链路态（HTTP 200，业务字段值非错误，BR-94-7）。
 * 本端点无 404：taskId 无命中是合法空态（返回形态二/三）。
 */
export function getRequestTaskMapping(source: TaskMappingSource, taskId: string) {
  return apiRequest<RequestTaskMappingResponse>('/admin/observability/requests/by-task', {
    query: { source, taskId },
  })
}
