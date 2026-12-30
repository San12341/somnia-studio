<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import * as echarts from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import {
  GridComponent,
  LegendComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import {
  getObservabilityHealth,
  getRequestMetrics,
  summarizeHealthTargets,
  type HealthTarget,
  type HealthTargetStatus,
  type MetricsWindow,
} from '@/api/observability'
import { getVendorStats, type VendorStatItem } from '@/api/dashboard'
import { getMusePoolStatus, listMuseTasks, type MusePoolStatusResponse } from '@/api/musePool'
import { ERROR_RATE_NOTE, QUEUE_TASKS_COUNT_NOTE } from '@/constants/observability'
import { formatDateTime, formatNumber } from '@/utils/format'

echarts.use([
  BarChart,
  LineChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  VisualMapComponent,
  CanvasRenderer,
])

type BlockState = 'loading' | 'ok' | 'error'

/* ========== 服务实例状态（FR-M1，B1：单目标标错仅标单卡） ========== */

const svcState = ref<BlockState>('loading')
const svcError = ref('')
const svcTargets = ref<HealthTarget[]>([])
const svcCheckedAt = ref('')

interface SvcCardVm {
  key: string
  name: string
  status: HealthTargetStatus
  statusText: string
  metaLines: string[]
  endpoint?: string
}

const STATUS_TEXT: Record<HealthTargetStatus, string> = {
  ok: '正常',
  degraded: '降级',
  error: '异常',
  timeout: '超时',
  not_configured: '未配置',
}

function fmtUptime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  const sec = Math.floor(ms / 1000)
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

function target(key: string): HealthTarget | null {
  return svcTargets.value.find((t) => t.key === key) || null
}

function detailOf(key: string): Record<string, unknown> {
  return (target(key)?.detail || {}) as Record<string, unknown>
}

function combinedStatus(keys: string[]): HealthTargetStatus {
  const list = keys.map((k) => target(k)).filter((t): t is HealthTarget => !!t)
  if (!list.length) return 'error'
  if (list.some((t) => t.status === 'error' || t.status === 'timeout')) return 'error'
  if (list.some((t) => t.status === 'degraded')) return 'degraded'
  if (list.every((t) => t.status === 'not_configured')) return 'not_configured'
  return 'ok'
}

const svcCards = computed<SvcCardVm[]>(() => {
  const museReady = target('muse2api_readiness')
  const museLive = target('muse2api_liveness')
  const museDetail = detailOf('muse2api_readiness')
  const museLines: string[] = []
  if (museDetail.accounts !== undefined) museLines.push(`启用账号 ${formatNumber(Number(museDetail.accounts))}`)
  if (museDetail.browser_running !== undefined) museLines.push(museDetail.browser_running ? '浏览器运行中' : '浏览器未运行')
  if (!museLines.length && museLive) museLines.push(`存活探测 ${STATUS_TEXT[museLive.status]}`)

  const apiDetail = detailOf('tapcanvas_api_liveness')
  const apiLines: string[] = []
  if (apiDetail.version) apiLines.push(`v${String(apiDetail.version)}`)
  if (apiDetail.gitHash) apiLines.push(`git ${String(apiDetail.gitHash).slice(0, 7)}`)
  if (apiDetail.uptimeMs !== undefined && apiDetail.uptimeMs !== null) apiLines.push(`uptime ${fmtUptime(Number(apiDetail.uptimeMs))}`)

  const pg = target('postgresql')
  const redis = target('redis')
  const bridge = target('agents_bridge')
  const bridgeDetail = detailOf('agents_bridge')

  return [
    {
      key: 'muse2api',
      name: 'muse2api',
      status: combinedStatus(['muse2api_liveness', 'muse2api_readiness']),
      statusText: museReady && museReady.status === 'degraded' ? '降级' : STATUS_TEXT[combinedStatus(['muse2api_liveness', 'muse2api_readiness'])],
      metaLines: museLines,
    },
    {
      key: 'tapcanvas-api',
      name: 'tapcanvas-api',
      status: combinedStatus(['tapcanvas_api_liveness', 'tapcanvas_api_readiness']),
      statusText: STATUS_TEXT[combinedStatus(['tapcanvas_api_liveness', 'tapcanvas_api_readiness'])],
      metaLines: apiLines,
    },
    {
      key: 'postgresql',
      name: 'PostgreSQL',
      status: pg?.status || 'error',
      statusText: STATUS_TEXT[pg?.status || 'error'],
      metaLines: [`hono-api 连接代判 · ${pg?.latencyMs != null ? `${pg.latencyMs} ms` : '—'}`],
    },
    {
      key: 'redis',
      name: 'Redis',
      status: redis?.status || 'not_configured',
      statusText: STATUS_TEXT[redis?.status || 'not_configured'],
      metaLines: ['hono-api 连接代判', '分钟桶聚合写入中'],
    },
    {
      key: 'agents-bridge',
      name: 'agents-bridge',
      status: bridge?.status || 'error',
      statusText: STATUS_TEXT[bridge?.status || 'error'],
      metaLines: [
        bridgeDetail.upstreamVersion ? `v${String(bridgeDetail.upstreamVersion)}` : '127.0.0.1:8799',
        bridgeDetail.runtime ? `runtime ${String(bridgeDetail.runtime)}` : '',
      ].filter(Boolean),
    },
  ]
})

const svcHeadText = computed(() => {
  const s = summarizeHealthTargets(svcTargets.value)
  return `${formatNumber(s.ok)} 实例可达${s.degraded ? ` · ${s.degraded} 降级` : ''}${s.abnormal ? ` · ${s.abnormal} 异常` : ''}${s.notConfigured ? ` · ${s.notConfigured} 未配置` : ''}`
})

const svcHeadClass = computed(() => {
  const s = summarizeHealthTargets(svcTargets.value)
  if (s.abnormal) return 'is-err'
  if (s.degraded) return 'is-warn'
  return 'is-ok'
})

async function loadSvc() {
  svcState.value = 'loading'
  svcError.value = ''
  try {
    const res = await getObservabilityHealth()
    svcTargets.value = res.targets || []
    svcCheckedAt.value = res.checkedAt
    svcState.value = 'ok'
  } catch (err) {
    svcState.value = 'error'
    svcError.value = err instanceof Error ? err.message : '服务状态端点不可用'
  }
}

/* ========== 请求趋势（FR-M2，echarts 柱=请求量左轴 / 线=错误率右轴） ========== */

const trendState = ref<BlockState>('loading')
const trendError = ref('')
const trendWindow = ref<MetricsWindow>('24h')
const trendSummary = ref<RequestMetricsSummary | null>(null)
const trendSlowThreshold = ref(30000)
const trendUnconfigured = ref(false)
const chartEl = ref<HTMLDivElement | null>(null)
let chart: echarts.ECharts | null = null

interface RequestMetricsSummary {
  total: number
  error: number
  abort: number
  slow: number
  errorRate: number
}

/** 错误率阈值着色（<1% 默认 / 1–5% 警告 / >5% 危险） */
function errRateClass(rate: number): string {
  if (rate > 0.05) return 'is-err'
  if (rate >= 0.01) return 'is-warn'
  return ''
}

function fmtAxisLabel(iso: string, granularity: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  if (granularity === 'hour') return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function renderTrend(points: Array<{ t: string; total: number; error: number; abort: number; slow: number }>, granularity: string) {
  if (!chartEl.value) return
  if (!chart) chart = echarts.init(chartEl.value)
  const labels = points.map((p) => fmtAxisLabel(p.t, granularity))
  const totals = points.map((p) => p.total)
  const rates = points.map((p) => (p.total > 0 ? Number(((p.error + p.abort) / p.total).toFixed(4)) : 0))

  chart.setOption(
    {
      animation: false,
      grid: { left: 48, right: 48, top: 28, bottom: 28 },
      legend: { data: ['请求量', '错误率 %'], top: 0, textStyle: { fontSize: 11, color: '#475569' }, itemWidth: 14, itemHeight: 8 },
      tooltip: {
        trigger: 'axis',
        textStyle: { fontSize: 11 },
        formatter: (params: unknown) => {
          const list = params as Array<{ axisValue: string; seriesName: string; value: number; dataIndex: number }>
          const idx = list[0]?.dataIndex ?? 0
          const p = points[idx]
          if (!p) return ''
          const rate = p.total > 0 ? ((p.error + p.abort) / p.total) * 100 : 0
          return [
            `${fmtAxisLabel(p.t, granularity)}`,
            `请求量：${p.total}`,
            `错误：${p.error} · 中断：${p.abort}`,
            `错误率：${rate.toFixed(2)}%`,
          ].join('<br/>')
        },
      },
      xAxis: {
        type: 'category',
        data: labels,
        axisLabel: { fontSize: 10, color: '#94a3b8', interval: Math.max(0, Math.floor(labels.length / 8)) },
        axisLine: { lineStyle: { color: '#e2e8f0' } },
        axisTick: { show: false },
      },
      yAxis: [
        {
          type: 'value',
          name: '请求量',
          nameTextStyle: { fontSize: 10, color: '#94a3b8' },
          axisLabel: { fontSize: 10, color: '#94a3b8' },
          splitLine: { lineStyle: { color: '#f1f5f9' } },
        },
        {
          type: 'value',
          name: '错误率 %',
          nameTextStyle: { fontSize: 10, color: '#94a3b8' },
          axisLabel: { fontSize: 10, color: '#94a3b8', formatter: (v: number) => `${v}%` },
          splitLine: { show: false },
          max: (v: { max: number }) => Math.max(5, Math.ceil(v.max)),
        },
      ],
      series: [
        {
          name: '请求量',
          type: 'bar',
          yAxisIndex: 0,
          data: totals,
          barMaxWidth: 14,
          itemStyle: { color: 'rgba(37, 99, 235, 0.82)', borderRadius: [3, 3, 0, 0] },
        },
        {
          name: '错误率 %',
          type: 'line',
          yAxisIndex: 1,
          data: rates.map((r) => Number((r * 100).toFixed(2))),
          smooth: true,
          symbol: 'circle',
          symbolSize: 5,
          lineStyle: { width: 2 },
          visualMap: {
            show: false,
            dimension: 1,
            seriesIndex: 1,
            pieces: [
              { max: 0.99, color: '#2563eb' },
              { min: 1, max: 4.99, color: '#d97706' },
              { min: 5, color: '#ef4444' },
            ],
          },
        },
      ],
    },
    { notMerge: true },
  )
}

async function loadTrend() {
  trendState.value = 'loading'
  trendError.value = ''
  try {
    const res = await getRequestMetrics(trendWindow.value)
    trendSummary.value = res.summary
    trendSlowThreshold.value = res.slowThresholdMs
    trendUnconfigured.value = res.dataSource === 'unconfigured'
    if (res.dataSource !== 'unconfigured') renderTrend(res.points || [], res.granularity)
    trendState.value = 'ok'
  } catch (err) {
    trendState.value = 'error'
    trendError.value = err instanceof Error ? err.message : '趋势指标加载失败'
  }
}

function switchTrendWindow(w: MetricsWindow) {
  trendWindow.value = w
  void loadTrend()
}

/* ========== 上游厂商健康摘要（FR-M3，复用 /stats/vendors） ========== */

const vendorState = ref<BlockState>('loading')
const vendorError = ref('')
const vendors = ref<VendorStatItem[]>([])

async function loadVendors() {
  vendorState.value = 'loading'
  vendorError.value = ''
  try {
    const res = await getVendorStats(7, 60)
    vendors.value = res.vendors || []
    vendorState.value = 'ok'
  } catch (err) {
    vendorState.value = 'error'
    vendorError.value = err instanceof Error ? err.message : '厂商健康加载失败'
  }
}

/* ========== 号池与队列摘要（FR-M4，Q-1 口径） ========== */

const poolState = ref<BlockState>('loading')
const poolError = ref('')
const poolStatus = ref<MusePoolStatusResponse | null>(null)
const queueCount = ref<number | null>(null)

async function loadPool() {
  poolState.value = 'loading'
  poolError.value = ''
  try {
    const [statusRes, tasksRes] = await Promise.all([
      getMusePoolStatus(),
      listMuseTasks(200),
    ])
    poolStatus.value = statusRes
    const tasks = tasksRes.tasks || []
    queueCount.value = tasks.filter((t) => t.status === 'queued' || t.status === 'processing').length
    poolState.value = 'ok'
  } catch (err) {
    poolState.value = 'error'
    poolError.value = err instanceof Error ? err.message : 'muse2api 不可达，号池摘要暂不可用'
  }
}

/* ========== 整页刷新与 30s 自动轮询（OP-6 固定；document.hidden 暂停） ========== */

const refreshing = ref(false)
const countdown = ref(30)
let tickTimer: ReturnType<typeof setInterval> | null = null

async function refreshAll() {
  refreshing.value = true
  await Promise.allSettled([loadSvc(), loadTrend(), loadVendors(), loadPool()])
  refreshing.value = false
  countdown.value = 30
}

function tick() {
  if (document.hidden) return
  countdown.value -= 1
  if (countdown.value <= 0) {
    void refreshAll()
  }
}

onMounted(() => {
  void refreshAll()
  tickTimer = setInterval(tick, 1000)
})

onUnmounted(() => {
  if (tickTimer) clearInterval(tickTimer)
  if (chart) {
    chart.dispose()
    chart = null
  }
})
</script>

<template>
  <div class="page-stack">
    <div class="page-toolbar">
      <div>
        <div class="page-title">监控看板</div>
        <div class="page-subtitle">服务运行 · 请求趋势 · 上游健康 · 号池队列，一屏总览</div>
      </div>
      <div class="page-toolbar-group">
        <span class="autofresh">自动刷新 · 30s（{{ Math.max(0, countdown) }}s 后）</span>
        <el-button :icon="Refresh" :loading="refreshing" @click="refreshAll">手动刷新</el-button>
      </div>
    </div>

    <!-- FR-M1 服务实例状态（与健康探针共用数据端点；单目标 error/timeout 仅标错单卡） -->
    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">
          服务实例状态
          <span class="section-en">FR-M1 · 与健康探针共用数据端点</span>
        </div>
        <span v-if="svcState === 'ok'" class="svc-head" :class="svcHeadClass">
          <span class="dot" :class="svcHeadClass === 'is-err' ? 'dot-err' : svcHeadClass === 'is-warn' ? 'dot-warn' : 'dot-ok'"></span>
          {{ svcHeadText }}
        </span>
      </div>
      <div class="section-body" v-loading="svcState === 'loading'">
        <el-alert
          v-if="svcState === 'error'"
          :title="`⚠ 服务状态端点不可用（${svcError}）：实例状态暂无法获取。其余区块不受影响。`"
          type="warning"
          show-icon
          :closable="false"
        >
          <el-button size="small" style="margin-left: 12px" @click="loadSvc">重试</el-button>
        </el-alert>
        <div v-else class="svc-grid">
          <div v-for="card in svcCards" :key="card.key" class="svc-card" :class="{ 'is-err': card.status === 'error' || card.status === 'timeout' }">
            <div class="svc-card__top">
              <span class="svc-card__name">
                <span
                  class="dot"
                  :class="card.status === 'ok' ? 'dot-ok' : card.status === 'degraded' ? 'dot-warn' : card.status === 'not_configured' ? 'dot-muted' : 'dot-err'"
                ></span>
                {{ card.name }}
              </span>
              <span
                class="status-pill"
                :class="card.status === 'ok' ? 'pill-ok' : card.status === 'degraded' ? 'pill-degraded' : card.status === 'not_configured' ? 'pill-idle' : 'pill-err'"
              >
                {{ card.statusText }}
              </span>
            </div>
            <div class="svc-card__meta">
              <template v-if="card.metaLines.length">{{ card.metaLines.join(' · ') }}</template>
              <template v-else>—</template>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- FR-M2 请求趋势（echarts） -->
    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">
          请求趋势
          <span class="section-en">FR-M2 · Redis 分钟级聚合计数</span>
        </div>
        <el-radio-group size="small" :model-value="trendWindow" @change="(w: unknown) => switchTrendWindow(w as MetricsWindow)">
          <el-radio-button value="1h">近 1h</el-radio-button>
          <el-radio-button value="24h">近 24h</el-radio-button>
          <el-radio-button value="7d">近 7d</el-radio-button>
        </el-radio-group>
      </div>
      <div class="section-body" v-loading="trendState === 'loading'">
        <el-alert
          v-if="trendState === 'error'"
          :title="`⚠ 趋势指标加载失败（${trendError}）。`"
          type="warning"
          show-icon
          :closable="false"
        >
          <el-button size="small" style="margin-left: 12px" @click="loadTrend">重试</el-button>
        </el-alert>

        <template v-else-if="trendUnconfigured">
          <div class="state-block">
            <div class="state-title">聚合数据源未配置</div>
            <div class="trend-unconfig-desc">
              REDIS_URL 未设置，请求指标暂不可用；服务状态与厂商健康不受影响。<br />
              配置后自动开始分钟桶聚合，趋势区块随即恢复。
            </div>
          </div>
        </template>

        <template v-else>
          <div class="mini-kpis">
            <div class="mini-kpi">
              <div class="mini-kpi__label">请求量</div>
              <div class="mini-kpi__value tabular-nums">{{ formatNumber(trendSummary?.total) }}</div>
              <div class="mini-kpi__sub">分钟桶求和</div>
            </div>
            <div class="mini-kpi">
              <div class="mini-kpi__label">错误率</div>
              <div class="mini-kpi__value tabular-nums" :class="errRateClass(trendSummary?.errorRate ?? 0)">
                {{ ((trendSummary?.errorRate ?? 0) * 100).toFixed(2) }}%
              </div>
              <div class="mini-kpi__sub">{{ ERROR_RATE_NOTE }}</div>
            </div>
            <div class="mini-kpi">
              <div class="mini-kpi__label">慢请求数</div>
              <div class="mini-kpi__value tabular-nums">{{ formatNumber(trendSummary?.slow) }}</div>
              <div class="mini-kpi__sub">≥ {{ trendSlowThreshold.toLocaleString('zh-CN') }} ms</div>
            </div>
            <div class="mini-kpi">
              <div class="mini-kpi__label">中断数</div>
              <div class="mini-kpi__value tabular-nums">{{ formatNumber(trendSummary?.abort) }}</div>
              <div class="mini-kpi__sub">客户端主动中断</div>
            </div>
          </div>
          <div class="chart-legend-row">
            <div class="chart-legend">
              <span class="key"><span class="swatch"></span>请求量（左轴）</span>
              <span class="key"><span class="line-key"></span>错误率 %（右轴）</span>
            </div>
            <span class="legend-note">
              口径：{{ ERROR_RATE_NOTE }} · 慢阈值 <span class="mono-text">{{ trendSlowThreshold.toLocaleString('zh-CN') }} ms</span>
            </span>
          </div>
          <div ref="chartEl" class="trend-chart"></div>
        </template>
      </div>
    </div>

    <!-- FR-M3 厂商健康 + FR-M4 号池摘要 -->
    <div class="two-col">
      <div class="surface-card">
        <div class="section-header">
          <div class="section-title">
            上游厂商健康摘要
            <span class="section-en">FR-M3 · 复用 GET /stats/vendors</span>
          </div>
          <span class="range-note">近 7 天</span>
        </div>
        <div class="section-body" v-loading="vendorState === 'loading'">
          <el-alert
            v-if="vendorState === 'error'"
            :title="`⚠ 厂商健康加载失败（${vendorError}）。`"
            type="warning"
            show-icon
            :closable="false"
          >
            <el-button size="small" style="margin-left: 12px" @click="loadVendors">重试</el-button>
          </el-alert>
          <template v-else>
            <el-table :data="vendors" size="small" :show-header="true">
              <el-table-column label="厂商" min-width="110">
                <template #default="{ row }"><strong>{{ row.vendor }}</strong></template>
              </el-table-column>
              <el-table-column label="成功率" width="90" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ ((row.successRate || 0) * 100).toFixed(1) }}%</span></template>
              </el-table-column>
              <el-table-column label="平均耗时" width="100" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ row.avgDurationMs != null ? `${(row.avgDurationMs / 1000).toFixed(1)}s` : '—' }}</span></template>
              </el-table-column>
              <el-table-column label="最近状态" width="92">
                <template #default="{ row }">
                  <span
                    class="status-pill"
                    :class="row.lastStatus === 'succeeded' ? 'pill-ok' : row.lastStatus === 'failed' ? 'pill-err' : 'pill-idle'"
                  >
                    {{ row.lastStatus === 'succeeded' ? '成功' : row.lastStatus === 'failed' ? '失败' : '—' }}
                  </span>
                </template>
              </el-table-column>
              <el-table-column label="最近时间" width="100">
                <template #default="{ row }"><span class="tabular-nums time-cell">{{ formatDateTime(row.lastAt).slice(11) }}</span></template>
              </el-table-column>
            </el-table>
            <div class="table-foot-note">口径沿用现有 /stats/vendors（成功率 = success / total · 平均耗时 = avgDurationMs）</div>
          </template>
        </div>
      </div>

      <div class="surface-card">
        <div class="section-header">
          <div class="section-title">
            号池与队列摘要
            <span class="section-en">FR-M4</span>
          </div>
          <span class="mono-text range-note">/admin/muse-pool</span>
        </div>
        <div class="section-body" v-loading="poolState === 'loading'">
          <el-alert
            v-if="poolState === 'error'"
            :title="`⚠ ${poolError}（其余区块正常展示）。`"
            type="warning"
            show-icon
            :closable="false"
          >
            <el-button size="small" style="margin-left: 12px" @click="loadPool">重试</el-button>
          </el-alert>
          <template v-else>
            <div class="mini-kpis pool-kpis">
              <div class="mini-kpi">
                <div class="mini-kpi__label">可用账号</div>
                <div class="mini-kpi__value tabular-nums is-ok" style="color: var(--el-color-success)">
                  {{ formatNumber(poolStatus?.stats?.healthy) }}
                </div>
                <div class="mini-kpi__sub">enabled 且就绪</div>
              </div>
              <div class="mini-kpi">
                <div class="mini-kpi__label">排队中任务</div>
                <div class="mini-kpi__value tabular-nums">{{ formatNumber(queueCount) }}</div>
                <div class="mini-kpi__sub">{{ QUEUE_TASKS_COUNT_NOTE }}</div>
              </div>
              <div class="mini-kpi">
                <div class="mini-kpi__label">浏览器进程</div>
                <div class="mini-kpi__value">
                  <span class="status-pill" :class="poolStatus?.browser_running ? 'pill-ok' : 'pill-idle'">
                    {{ poolStatus?.browser_running ? '运行中' : '未运行' }}
                  </span>
                </div>
                <div class="mini-kpi__sub">browser_running</div>
              </div>
            </div>
            <div class="pool-link-row">
              <router-link to="/monitoring/tasks" class="pool-link">前往任务跟踪 →</router-link>
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-title {
  font-size: 17px;
  font-weight: 700;
  color: var(--text-primary);
}

.page-subtitle {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 2px;
}

.autofresh {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.section-en {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}

.svc-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}

.dot-ok {
  background: var(--el-color-success);
}

.dot-warn {
  background: var(--obs-degraded);
}

.dot-err {
  background: var(--el-color-danger);
}

.dot-muted {
  background: var(--text-muted);
}

.svc-grid {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 12px;
}

@media (max-width: 1100px) {
  .svc-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

.svc-card {
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #fff;
}

.svc-card.is-err {
  border-color: rgba(239, 68, 68, 0.45);
  background: #fef2f2;
}

.svc-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.svc-card__name {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 7px;
}

.svc-card__meta {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.7;
}

.status-pill {
  display: inline-block;
  padding: 1px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
}

.pill-ok {
  color: var(--el-color-success);
  background: #ecfdf5;
}

.pill-degraded {
  color: var(--obs-degraded);
  background: var(--obs-degraded-bg);
}

.pill-err {
  color: var(--el-color-danger);
  background: #fef2f2;
}

.pill-idle {
  color: var(--text-muted);
  background: var(--obs-unknown-bg);
}

/* 迷你 KPI */
.mini-kpis {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
  margin-bottom: 14px;
}

.pool-kpis {
  grid-template-columns: repeat(3, 1fr);
}

@media (max-width: 900px) {
  .mini-kpis {
    grid-template-columns: repeat(2, 1fr);
  }
}

.mini-kpi {
  padding: 12px 14px;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: #fff;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.mini-kpi__label {
  font-size: 12px;
  color: var(--text-secondary);
}

.mini-kpi__value {
  font-size: 22px;
  font-weight: 700;
  line-height: 1.2;
  color: var(--text-primary);
}

.mini-kpi__value.is-warn {
  color: var(--obs-degraded);
}

.mini-kpi__value.is-err {
  color: var(--el-color-danger);
}

.mini-kpi__sub {
  font-size: 11px;
  color: var(--text-muted);
}

/* 趋势图 */
.chart-legend-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.chart-legend {
  display: flex;
  align-items: center;
  gap: 16px;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.chart-legend .key {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.chart-legend .swatch {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  background: var(--el-color-primary);
}

.chart-legend .line-key {
  width: 16px;
  height: 2px;
  background: var(--el-color-primary);
  border-radius: 1px;
  position: relative;
}

.chart-legend .line-key::after {
  content: '';
  position: absolute;
  left: 6px;
  top: -2px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--el-color-primary);
}

/* ★非阻断修正①：口径角标为实质性说明文字，用 --text-secondary */
.legend-note {
  font-size: 11px;
  color: var(--text-secondary);
}

.trend-chart {
  width: 100%;
  height: 260px;
}

.trend-unconfig-desc {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.7;
}

.state-block {
  padding: 30px 24px 22px;
  text-align: center;
}

.state-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 6px;
}

.two-col {
  display: grid;
  grid-template-columns: 1.6fr 1fr;
  gap: 16px;
}

@media (max-width: 1100px) {
  .two-col {
    grid-template-columns: 1fr;
  }
}

.range-note {
  font-size: 11px;
  color: var(--text-muted);
}

.time-cell {
  font-size: 11.5px;
  color: var(--text-muted);
}

.table-foot-note {
  margin-top: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

.pool-link-row {
  margin-top: 14px;
  font-size: 12px;
}

.pool-link {
  color: var(--el-color-primary);
  font-weight: 600;
  text-decoration: none;
}
</style>
