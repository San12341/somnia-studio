<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Lock, VideoPlay } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { ApiError } from '@/api/http'
import {
  getObservabilityHealth,
  summarizeHealthTargets,
  type HealthTarget,
  type HealthTargetStatus,
} from '@/api/observability'
import { formatDateTime } from '@/utils/format'

interface ProbeRound {
  checkedAt: string
  roundMs: number
  ok: number
  abnormal: number
  degraded: number
  notConfigured: number
  /** 首个非正常目标的摘要（供历史行说明） */
  firstAbnormal: string
}

const history = ref<ProbeRound[]>([])
const probing = ref(false)
const probeError = ref('')
const is403 = ref(false)
const lastTargets = ref<HealthTarget[]>([])
const lastRound = ref<ProbeRound | null>(null)

const HISTORY_LIMIT = 50
const AUTO_PROBE_INTERVAL_MS = 60_000

const totalTargets = computed(() => lastTargets.value.length || 7)

const STATUS_TEXT: Record<HealthTargetStatus, string> = {
  ok: '正常',
  degraded: '降级',
  error: '异常',
  timeout: '超时',
  not_configured: '未配置',
}

function targetOf(key: string): HealthTarget | null {
  return lastTargets.value.find((t) => t.key === key) || null
}

function detailOf(key: string): Record<string, unknown> {
  return (targetOf(key)?.detail || {}) as Record<string, unknown>
}

function statusTextOf(key: string): string {
  const t = targetOf(key)
  return t ? STATUS_TEXT[t.status] : '—'
}

function statusClassOf(key: string): string {
  const t = targetOf(key)
  if (!t) return 'pill-idle'
  if (t.status === 'ok') return 'pill-ok'
  if (t.status === 'degraded') return 'pill-degraded'
  if (t.status === 'not_configured') return 'pill-idle'
  return 'pill-err'
}

function dotClassOf(key: string): string {
  const t = targetOf(key)
  if (!t) return 'dot-muted'
  if (t.status === 'ok') return 'dot-ok'
  if (t.status === 'degraded') return 'dot-warn'
  if (t.status === 'not_configured') return 'dot-muted'
  return 'dot-err'
}

function latencyTextOf(key: string): string {
  const t = targetOf(key)
  if (!t) return '—'
  if (t.status === 'not_configured') return '—'
  return t.latencyMs != null ? `${t.latencyMs.toLocaleString('zh-CN')}` : '—'
}

function fmtUptime(ms: unknown): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n === null) return '—'
  const sec = Math.floor(n / 1000)
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

/* 各目标关键信息行（FR-H2；detail 字段按契约 §3.1） */
function infoOf(key: string): string {
  const t = targetOf(key)
  const detail = detailOf(key)
  switch (key) {
    case 'muse2api_liveness':
      return detail.time !== undefined ? `time ${new Date(Number(detail.time) * 1000).toISOString()}` : 'healthz 探测'
    case 'muse2api_readiness': {
      const parts: string[] = []
      if (detail.accounts !== undefined) parts.push(`启用账号 ${Number(detail.accounts)}`)
      if (detail.browser_running !== undefined) parts.push(`browser_running ${detail.browser_running}`)
      parts.push('no_account 时判定「降级」（RISK-3）')
      return parts.join(' · ')
    }
    case 'tapcanvas_api_liveness': {
      const parts: string[] = []
      if (detail.version) parts.push(`v${String(detail.version)}`)
      if (detail.gitHash) parts.push(`git ${String(detail.gitHash).slice(0, 7)}`)
      if (detail.uptimeMs != null) parts.push(`uptime ${fmtUptime(detail.uptimeMs)}`)
      if (detail.pid !== undefined) parts.push(`pid ${String(detail.pid)}`)
      return parts.join(' · ') || '进程内直读（D4）'
    }
    case 'tapcanvas_api_readiness':
      return `lifecycle.ready = ${String(detail.lifecycle ? (detail.lifecycle as Record<string, unknown>).ready : '—')}（非就绪判「异常」）`
    case 'postgresql':
      return 'hono-api 连接代判（SELECT 1 计时）'
    case 'redis':
      return t?.status === 'not_configured' ? 'REDIS_URL 未配置——非错误态（R1）' : 'hono-api 连接代判 · 分钟桶聚合读写正常'
    case 'agents_bridge': {
      const parts: string[] = []
      if (detail.upstreamVersion) parts.push(`v${String(detail.upstreamVersion)}`)
      if (detail.profile) parts.push(`profile ${String(detail.profile)}`)
      return parts.join(' · ') || 'GET 127.0.0.1:8799/health'
    }
    default:
      return ''
  }
}

function roundSummaryChip(round: ProbeRound): { text: string; cls: string } {
  if (round.abnormal) {
    return { text: `${round.ok} 正常 · ${round.abnormal} 异常/超时`, cls: 'pill-err' }
  }
  if (round.degraded) {
    return { text: `${round.ok} 正常 · ${round.degraded} 降级`, cls: 'pill-degraded' }
  }
  return { text: `${round.ok + round.notConfigured} 目标正常${round.notConfigured ? `（${round.notConfigured} 未配置）` : ''}`, cls: 'pill-ok' }
}

async function runProbe() {
  probing.value = true
  probeError.value = ''
  is403.value = false
  try {
    const res = await getObservabilityHealth()
    lastTargets.value = res.targets || []
    const s = summarizeHealthTargets(lastTargets.value)
    const firstAbnormalTarget = lastTargets.value.find((t) => t.status !== 'ok' && t.status !== 'not_configured')
    const firstNote = firstAbnormalTarget
      ? `${firstAbnormalTarget.label}：${firstAbnormalTarget.status === 'timeout' ? `超时上限 ${firstAbnormalTarget.latencyMs?.toLocaleString('zh-CN') ?? '3,000'}ms` : STATUS_TEXT[firstAbnormalTarget.status]}`
      : ''
    const round: ProbeRound = {
      checkedAt: res.checkedAt,
      roundMs: res.roundMs,
      ...s,
      firstAbnormal: firstNote,
    }
    lastRound.value = round
    history.value.unshift(round)
    if (history.value.length > HISTORY_LIMIT) history.value.length = HISTORY_LIMIT
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) {
      is403.value = true
    } else {
      probeError.value = err instanceof Error ? err.message : '探测失败'
      ElMessage.error(probeError.value)
    }
  } finally {
    probing.value = false
  }
}

/* 自动探测 60s（OP-6；document.hidden 暂停） */
let probeTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  void runProbe()
  probeTimer = setInterval(() => {
    if (document.hidden) return
    void runProbe()
  }, AUTO_PROBE_INTERVAL_MS)
})

onUnmounted(() => {
  if (probeTimer) clearInterval(probeTimer)
})

const GROUPS: Array<{ label: string; rows: Array<{ key: string; name: string; endpoint: string; badge?: string }> }> = [
  {
    label: 'Muse 上游服务',
    rows: [
      { key: 'muse2api_liveness', name: 'muse2api · 存活', endpoint: 'GET {MUSE2API_BASE_URL}/healthz' },
      { key: 'muse2api_readiness', name: 'muse2api · 就绪', endpoint: 'GET {MUSE2API_BASE_URL}/readyz' },
    ],
  },
  {
    label: '业务主服务',
    rows: [
      { key: 'tapcanvas_api_liveness', name: 'tapcanvas-api · 存活', endpoint: '进程内 readRuntimeBuildVersionMeta()' },
      { key: 'tapcanvas_api_readiness', name: 'tapcanvas-api · 就绪', endpoint: '进程内 getRuntimeLifecycleStatus()' },
    ],
  },
  {
    label: '基础设施与桥接',
    rows: [
      { key: 'postgresql', name: 'PostgreSQL', endpoint: 'Prisma $queryRaw SELECT 1', badge: '代判' },
      { key: 'redis', name: 'Redis', endpoint: 'getSharedRedis() ping', badge: '代判' },
      { key: 'agents_bridge', name: 'agents-bridge', endpoint: 'GET {AGENTS_BRIDGE_BASE_URL}/health' },
    ],
  },
]
</script>

<template>
  <div class="page-stack">
    <div class="page-toolbar">
      <div>
        <div class="page-title">健康探针</div>
        <div class="page-subtitle">多目标存活 / 就绪两级探测 · 会话内历史</div>
      </div>
      <div class="page-toolbar-group">
        <span class="autofresh">自动探测 · 60s</span>
        <span v-if="lastRound" class="last-round tabular-nums">
          上轮 {{ formatDateTime(lastRound.checkedAt) }} · 全轮 {{ (lastRound.roundMs / 1000).toFixed(1) }}s · {{ totalTargets }} 目标
        </span>
        <el-button type="primary" :icon="VideoPlay" :loading="probing" @click="runProbe">立即探测</el-button>
      </div>
    </div>

    <div class="readonly-banner">
      <el-icon :size="14"><Lock /></el-icon>
      <span>探针链路<strong>严格只读</strong>（BR-5 / FR-H5）：本页仅发起健康检查查询，不提供重启 / 升级 / 清理入口。</span>
    </div>

    <el-alert
      v-if="is403"
      title="无管理员权限：探针接口返回 403，请使用 admin 角色账号登录。"
      type="error"
      show-icon
      :closable="false"
    />
    <el-alert
      v-if="probeError"
      :title="`探测失败：${probeError}`"
      type="warning"
      show-icon
      :closable="false"
    />

    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">
          探针目标
          <span class="section-en">FR-H1/H2 · 存活与就绪分开展示（RISK-3）</span>
        </div>
        <span class="probe-note">单目标超时 3,000 ms，超时不阻塞整轮（KPI-3 整轮 ≤5s）</span>
      </div>

      <div class="section-body probe-body" v-loading="probing && !lastTargets.length">
        <template v-for="group in GROUPS" :key="group.label">
          <div class="probe-group-label">{{ group.label }}</div>
          <div v-for="row in group.rows" :key="row.key" class="probe-row">
            <span class="dot" :class="dotClassOf(row.key)"></span>
            <div class="probe-row__main">
              <div class="probe-row__name">
                {{ row.name }}
                <span v-if="row.badge" class="probe-badge">{{ row.badge }}</span>
                <span class="status-pill" :class="statusClassOf(row.key)">{{ statusTextOf(row.key) }}</span>
              </div>
              <div class="probe-row__ep mono-text">{{ row.endpoint }}</div>
            </div>
            <div class="probe-row__lat tabular-nums">
              <strong>{{ latencyTextOf(row.key) }}</strong> ms
            </div>
            <div class="probe-row__info">{{ infoOf(row.key) }}</div>
          </div>
        </template>

        <div class="probe-group-label">workers（本期不纳入）</div>
        <div class="probe-row is-disabled">
          <span class="dot dot-muted"></span>
          <div class="probe-row__main">
            <div class="probe-row__name">
              workers ×3（workflow-runtime / async-image / inprocess）
              <span class="probe-badge">本期不纳入</span>
            </div>
            <div class="probe-row__ep">无 HTTP 健康端点（OP-7 非目标）</div>
          </div>
          <div class="probe-row__lat">—</div>
          <div class="probe-row__info text-muted">纳入探针需新增心跳上报机制，另行立项</div>
        </div>
      </div>
    </div>

    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">
          探测历史
          <span class="section-en">FR-H4 · 本会话内 · 最近 {{ HISTORY_LIMIT }} 条</span>
        </div>
        <span class="probe-note">跨会话持久化与可用率统计不在本期（OP-5）</span>
      </div>
      <div class="section-body">
        <div v-if="history.length" class="hist-list">
          <div v-for="(round, idx) in history" :key="`${round.checkedAt}-${idx}`" class="hist-item">
            <span class="hist-item__time tabular-nums">{{ formatDateTime(round.checkedAt) }}</span>
            <span class="hist-item__dur tabular-nums">{{ (round.roundMs / 1000).toFixed(1) }}s</span>
            <span class="status-pill" :class="roundSummaryChip(round).cls">{{ roundSummaryChip(round).text }}</span>
            <span v-if="round.firstAbnormal" class="hist-item__note">{{ round.firstAbnormal }}</span>
          </div>
        </div>
        <div v-else class="state-block">
          <div class="state-title">尚未探测，点击立即探测获取各服务状态</div>
          <div class="state-desc">探测历史仅保留在当前浏览器会话（最近 50 条），刷新页面后清空。</div>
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

.last-round {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.readonly-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--obs-unknown-bg);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
}

.section-en {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}

.probe-note {
  font-size: 11px;
  color: var(--text-muted);
}

.probe-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.probe-group-label {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-muted);
  letter-spacing: 0.04em;
  padding: 10px 0 4px;
}

.probe-row {
  display: grid;
  grid-template-columns: 14px minmax(220px, 1.2fr) 90px 1.6fr;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: #fff;
}

.probe-row + .probe-row {
  margin-top: 6px;
}

.probe-row.is-disabled {
  opacity: 0.62;
}

.dot {
  width: 9px;
  height: 9px;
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

.probe-row__name {
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.probe-badge {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-muted);
  background: var(--obs-unknown-bg);
  padding: 1px 7px;
  border-radius: 999px;
}

.probe-row__ep {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 2px;
}

.probe-row__lat {
  font-size: 15px;
  color: var(--text-primary);
  text-align: right;
}

.probe-row__lat strong {
  font-weight: 700;
}

.probe-row__info {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.6;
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

.hist-list {
  display: flex;
  flex-direction: column;
}

.hist-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 4px;
  border-bottom: 1px dashed var(--border-subtle);
  font-size: 12px;
}

.hist-item:last-child {
  border-bottom: none;
}

.hist-item__time {
  color: var(--text-secondary);
  width: 160px;
}

.hist-item__dur {
  color: var(--text-muted);
  width: 56px;
}

.hist-item__note {
  font-size: 11px;
  color: var(--text-muted);
}

.state-block {
  padding: 26px 24px 18px;
  text-align: center;
}

.state-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 6px;
}

.state-desc {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.7;
}

.text-muted {
  color: var(--text-muted);
}
</style>
