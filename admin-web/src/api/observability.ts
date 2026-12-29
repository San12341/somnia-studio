/**
 * EXP-92 观测域 API 封装（api-contract.md v1 §3 / §4）
 * 端点：OBS-01~04（/admin/observability/*）。复用端点（/stats/vendors、/admin/muse-pool/*、
 * /tasks/logs）沿用既有模块（dashboard.ts / musePool.ts / users.ts），零口径漂移。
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

/* ========== OBS-03 请求日志列表（§3.3，S-1 投影 10 字段） ========== */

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

export interface RequestLogsListResponse {
  items: RequestLogListItem[]
  page: number
  pageSize: number
  total: number
  meta: { slowThresholdMs: number }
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
