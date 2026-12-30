<script setup lang="ts">
import { computed, onUnmounted, reactive, ref } from 'vue'
import { Search, WarningFilled } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { ApiError } from '@/api/http'
import {
  getRequestLogDetail,
  getRequestLogs,
  type RequestLogDetail,
  type RequestLogListItem,
  type TraceEvent,
} from '@/api/observability'
import {
  ASSOC_DISPATCH_BADGE,
  BROKEN_DOWNSTREAM_ITEMS,
  DOWNSTREAM_BLOCK_BADGE,
  DOWNSTREAM_BLOCK_FOOT,
  DOWNSTREAM_BLOCK_NOTE,
  DOWNSTREAM_BLOCK_TITLE,
  DOWNSTREAM_UNKNOWN_BADGE,
  PROBE_COMMAND_TEMPLATES,
  PROBE_COMMAND_PROJECT_ROOT_PLACEHOLDER,
  PROBE_PROJECT_ROOT_NOTE,
  REQUEST_ID_MISS_REASONS,
  TRACE_DISPATCH_STAGE_ANCHOR,
  TRACE_NO_DOWNSTREAM_TEXT,
  TRACE_REQUEST_START_STAGE,
  buildAssocDispatchText,
  buildProbeCommand,
  copyTextToClipboard,
  validateRequestId,
  type ProbeCommandTemplate,
} from '@/constants/observability'
import { formatDateTime, formatDurationMs } from '@/utils/format'

type TableState = 'normal' | 'loading' | 'empty' | 'emptyById' | 'error'

const tableState = ref<TableState>('normal')
const tableError = ref('')
const items = ref<RequestLogListItem[]>([])
const total = ref(0)
const slowThresholdMs = ref(30000)

/* 筛选条件（S-2：默认 range=24h） */
const filters = reactive({
  range: '24h' as '1h' | '24h' | '7d' | 'custom',
  since: '',
  until: '',
  method: '',
  statusClass: '' as '' | '2xx' | '4xx' | '5xx' | 'aborted',
  pathPrefix: '',
  userId: '',
  requestId: '',
  abortedOnly: false,
  slowOnly: false,
})
const requestIdInputError = ref('')
const queriedMissId = ref('')

const pagination = reactive({ page: 1, pageSize: 100 })

/* ========== 查询分流（契约 §4 固化口径） ========== */

function buildListParams() {
  const params: Record<string, unknown> = {
    page: pagination.page,
    pageSize: pagination.pageSize,
  }
  if (filters.range === 'custom') {
    if (filters.since) params.since = new Date(filters.since).toISOString()
    if (filters.until) params.until = new Date(filters.until).toISOString()
  } else {
    params.range = filters.range
  }
  if (filters.method) params.method = filters.method
  if (filters.statusClass === 'aborted') {
    params.abortedOnly = 'true'
  } else if (filters.statusClass) {
    params.statusClass = filters.statusClass
  }
  if (filters.pathPrefix.trim()) params.pathPrefix = filters.pathPrefix.trim()
  if (filters.userId.trim()) params.userId = filters.userId.trim()
  if (filters.abortedOnly || filters.statusClass === 'aborted') params.abortedOnly = 'true'
  if (filters.slowOnly) params.slowOnly = 'true'
  return params
}

async function searchList() {
  tableState.value = 'loading'
  tableError.value = ''
  try {
    const res = await getRequestLogs(buildListParams() as Parameters<typeof getRequestLogs>[0])
    items.value = res.items || []
    total.value = res.total || 0
    if (res.meta && typeof res.meta.slowThresholdMs === 'number') {
      slowThresholdMs.value = res.meta.slowThresholdMs
    }
    tableState.value = items.value.length ? 'normal' : 'empty'
  } catch (err) {
    tableState.value = 'error'
    tableError.value = err instanceof Error ? err.message : '请求日志加载失败'
  }
}

/** 按请求 ID 精确查询：仅走 detail 端点（D10），列表筛选条件不参与该次查询 */
async function searchById() {
  const check = validateRequestId(filters.requestId)
  if (!check.valid) {
    requestIdInputError.value = check.message
    return
  }
  requestIdInputError.value = ''
  tableState.value = 'loading'
  tableError.value = ''
  try {
    const detail = await getRequestLogDetail(check.trimmed)
    drawerDetail.value = detail
    drawerVisible.value = true
    tableState.value = items.value.length ? 'normal' : 'empty'
  } catch (err) {
    if (err instanceof ApiError && (err.code === 'request_log_not_found' || err.status === 404)) {
      queriedMissId.value = check.trimmed
      tableState.value = 'emptyById'
    } else {
      tableState.value = 'error'
      tableError.value = err instanceof Error ? err.message : '按 ID 查询失败'
    }
  }
}

/** 查询按钮与回车统一入口：请求 ID 非空 → 仅按 ID 精确查询；为空 → 列表筛选 */
function handleSearch() {
  if (filters.requestId.trim()) {
    void searchById()
  } else {
    pagination.page = 1
    void searchList()
  }
}

/** 重置：同时清空请求 ID 输入框与全部列表筛选条件，按默认口径（range=24h）重新查询列表 */
function handleReset() {
  filters.range = '24h'
  filters.since = ''
  filters.until = ''
  filters.method = ''
  filters.statusClass = ''
  filters.pathPrefix = ''
  filters.userId = ''
  filters.requestId = ''
  filters.abortedOnly = false
  filters.slowOnly = false
  requestIdInputError.value = ''
  pagination.page = 1
  void searchList()
}

function handleRequestIdEnter() {
  const trimmed = filters.requestId.trim()
  if (trimmed) {
    const check = validateRequestId(trimmed)
    if (!check.valid) {
      requestIdInputError.value = check.message
      return
    }
  }
  handleSearch()
}

function clearRequestIdError() {
  if (requestIdInputError.value) requestIdInputError.value = ''
}

/* ========== 列表渲染 ========== */

function methodClass(method: string): string {
  const m = (method || '').toUpperCase()
  if (m === 'GET') return 'is-get'
  if (m === 'POST') return 'is-post'
  if (m === 'PUT') return 'is-put'
  if (m === 'DELETE') return 'is-del'
  return ''
}

function isSlow(row: RequestLogListItem): boolean {
  return typeof row.durationMs === 'number' && row.durationMs >= slowThresholdMs.value
}

function statusChipClass(status: number | null): string {
  if (status === null) return 'chip-abort'
  if (status >= 500) return 'chip-err'
  if (status >= 400) return 'chip-warn'
  return 'chip-ok'
}

function statusText(status: number | null): string {
  return status === null ? '无响应' : String(status)
}

const pageTotalPages = computed(() => Math.max(1, Math.ceil(total.value / pagination.pageSize)))

/* ========== 详情抽屉 ========== */

const drawerVisible = ref(false)
const drawerDetail = ref<RequestLogDetail | null>(null)

const traceEvents = computed<TraceEvent[]>(() => {
  const trace = drawerDetail.value?.trace
  if (!trace || trace.truncated) return []
  return trace.events || []
})

const traceTruncated = computed(() => {
  const trace = drawerDetail.value?.trace
  return !!trace && trace.truncated === true ? trace : null
})

const hasDownstreamEvent = computed(() =>
  traceEvents.value.some((e) => e.stage && e.stage !== TRACE_REQUEST_START_STAGE),
)

const dispatchEvent = computed(() =>
  traceEvents.value.find((e) => e.stage === TRACE_DISPATCH_STAGE_ANCHOR) || null,
)

const assocText = computed(() => {
  const meta = (dispatchEvent.value?.meta || {}) as Record<string, unknown>
  return buildAssocDispatchText(
    typeof meta.vendor === 'string' ? meta.vendor : undefined,
    typeof meta.taskKind === 'string' ? meta.taskKind : undefined,
  )
})

function eventClass(ev: TraceEvent): string {
  const stage = ev.stage || ''
  if (stage.includes('abort')) return 'is-abort'
  if (stage.includes('error') || stage.includes('fail')) return 'is-err'
  return ''
}

function eventMetaText(ev: TraceEvent): string {
  if (!ev.meta || !Object.keys(ev.meta).length) return ''
  return Object.entries(ev.meta)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(' · ')
}

/* ========== 排查命令复制（design §6.5：每条命令独立复制，填充后的纯文本） ========== */

const copiedIndex = ref(-1)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

const probeCommands = computed(() => {
  const id = queriedMissId.value || validateRequestId(filters.requestId).trimmed
  return PROBE_COMMAND_TEMPLATES.map((tpl) => ({
    tpl,
    command: buildProbeCommand(tpl, id),
  }))
})

function commandComment(tpl: ProbeCommandTemplate): string {
  return tpl.comment
}

async function handleCopy(index: number) {
  const entry = probeCommands.value[index]
  const ok = await copyTextToClipboard(entry.command)
  if (ok) {
    copiedIndex.value = index
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedIndex.value = -1
      copiedTimer = null
    }, 1600)
  } else {
    ElMessage.error('复制失败，请手动选择命令文本复制')
  }
}

onUnmounted(() => {
  if (copiedTimer) clearTimeout(copiedTimer)
})

function openRow(row: RequestLogListItem) {
  void openRowDetail(row.id)
}

async function openRowDetail(id: string) {
  try {
    drawerDetail.value = await getRequestLogDetail(id)
    drawerVisible.value = true
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载请求详情失败')
  }
}
</script>

<template>
  <div class="page-stack">
    <div class="page-toolbar">
      <div>
        <div class="page-title">请求日志</div>
        <div class="page-subtitle">慢请求与中断请求检索 · trace 时间线下钻</div>
      </div>
      <span class="autofresh-note">查询实时（无自动刷新）</span>
    </div>

    <!-- FR-R4 数据边界提示（固定位置；阈值取响应 meta.slowThresholdMs） -->
    <div class="boundary-banner">
      <el-icon :size="15"><WarningFilled /></el-icon>
      <span>
        <strong>本页仅记录慢请求与中断请求</strong>（落库边界 BR-2）：时长 ≥ 慢阈值
        <strong class="mono-text">{{ slowThresholdMs.toLocaleString('zh-CN') }} ms</strong>
        （env <span class="mono-text">REQUEST_TRACE_SLOW_MS</span>）或客户端中断的请求写入
        <span class="mono-text">api_request_logs</span>；正常速度请求仅输出 stdout trace，不出现在本列表。
      </span>
    </div>

    <!-- FR-R2 筛选 -->
    <div class="surface-card">
      <div class="section-body">
        <div class="filter-bar">
          <div class="filter-field">
            <span class="filter-label">时间范围</span>
            <el-radio-group v-model="filters.range" size="small">
              <el-radio-button value="1h">近 1h</el-radio-button>
              <el-radio-button value="24h">近 24h</el-radio-button>
              <el-radio-button value="7d">近 7d</el-radio-button>
              <el-radio-button value="custom">自定义</el-radio-button>
            </el-radio-group>
          </div>
          <div v-if="filters.range === 'custom'" class="filter-field">
            <el-date-picker
              v-model="filters.since"
              type="datetime"
              placeholder="开始时间"
              size="small"
              format="YYYY-MM-DD HH:mm"
              style="width: 165px"
            />
            <span class="filter-label">→</span>
            <el-date-picker
              v-model="filters.until"
              type="datetime"
              placeholder="结束时间"
              size="small"
              format="YYYY-MM-DD HH:mm"
              style="width: 165px"
            />
          </div>
          <div class="filter-field">
            <span class="filter-label">方法</span>
            <el-select v-model="filters.method" size="small" style="width: 100px" clearable>
              <el-option label="全部" value="" />
              <el-option label="GET" value="GET" />
              <el-option label="POST" value="POST" />
              <el-option label="PUT" value="PUT" />
              <el-option label="DELETE" value="DELETE" />
            </el-select>
          </div>
          <div class="filter-field">
            <span class="filter-label">状态码</span>
            <el-select v-model="filters.statusClass" size="small" style="width: 130px" clearable>
              <el-option label="全部" value="" />
              <el-option label="2xx" value="2xx" />
              <el-option label="4xx" value="4xx" />
              <el-option label="5xx" value="5xx" />
              <el-option label="中断（无响应）" value="aborted" />
            </el-select>
          </div>
          <div class="filter-field">
            <span class="filter-label">路径前缀</span>
            <el-input v-model="filters.pathPrefix" size="small" placeholder="/api/generate" style="width: 150px" clearable />
          </div>
          <div class="filter-field">
            <span class="filter-label">用户</span>
            <el-input
              v-model="filters.userId"
              size="small"
              placeholder="user_id"
              title="按 user_id 精确匹配，输展示名查不到"
              style="width: 110px"
              clearable
            />
          </div>
          <div class="filter-field">
            <span class="filter-label">请求 ID</span>
            <el-input
              v-model="filters.requestId"
              size="small"
              placeholder="req_… / UUID"
              title="精确查询：trim 后 ≤128 字符，仅限字母、数字及 . _ : @ -；含其他字符不发起查询"
              style="width: 160px"
              class="reqid-input"
              :class="{ 'is-invalid': !!requestIdInputError }"
              clearable
              @input="clearRequestIdError"
              @keyup.enter="handleRequestIdEnter"
            />
          </div>
          <el-checkbox v-model="filters.abortedOnly" size="small">仅看中断</el-checkbox>
          <el-checkbox v-model="filters.slowOnly" size="small">仅看慢</el-checkbox>
          <el-button type="primary" size="small" :icon="Search" @click="handleSearch">查询</el-button>
          <el-button size="small" @click="handleReset">重置</el-button>
        </div>
        <div v-if="requestIdInputError" class="reqid-error">{{ requestIdInputError }}</div>
      </div>
    </div>

    <!-- FR-R1 列表 -->
    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">
          日志列表
          <span class="section-en">FR-R1 · 按开始时间倒序 · 单次 ≤500 条</span>
        </div>
        <span class="page-info tabular-nums">
          共 {{ total.toLocaleString('zh-CN') }} 条 · 第 {{ pagination.page }} / {{ pageTotalPages }} 页 · 每页 {{ pagination.pageSize }} 条
        </span>
      </div>

      <div v-loading="tableState === 'loading'" class="section-body">
        <!-- 正常表格 -->
        <template v-if="tableState === 'normal' || tableState === 'loading'">
          <el-table
            :data="items"
            stripe
            highlight-current-row
            empty-text="当前筛选范围内无慢请求或中断请求记录"
            @row-click="openRow"
          >
            <el-table-column label="开始时间" width="165">
              <template #default="{ row }">
                <span class="tabular-nums">{{ formatDateTime(row.startedAt) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="方法" width="86">
              <template #default="{ row }">
                <span class="method-tag" :class="methodClass(row.method)">{{ row.method }}</span>
              </template>
            </el-table-column>
            <el-table-column label="路径" min-width="200" show-overflow-tooltip>
              <template #default="{ row }"><span class="mono-text">{{ row.path }}</span></template>
            </el-table-column>
            <el-table-column label="状态码" width="92">
              <template #default="{ row }">
                <span class="status-chip" :class="statusChipClass(row.status)">{{ statusText(row.status) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="耗时" width="100" align="right">
              <template #default="{ row }">
                <span class="tabular-nums" :class="{ 'is-slow': isSlow(row) }">
                  {{ row.durationMs === null ? '—' : row.durationMs.toLocaleString('zh-CN') }}
                </span>
              </template>
            </el-table-column>
            <el-table-column label="中断" width="76">
              <template #default="{ row }">
                <span v-if="row.aborted" class="abort-tag">中断</span>
                <span v-else class="text-muted">—</span>
              </template>
            </el-table-column>
            <el-table-column label="stage" width="130" show-overflow-tooltip>
              <template #default="{ row }"><span class="mono-text">{{ row.stage || '—' }}</span></template>
            </el-table-column>
            <el-table-column label="用户" width="120" show-overflow-tooltip>
              <template #default="{ row }">
                <span v-if="row.userId">{{ row.userId }}</span>
                <span v-else class="text-muted">—（匿名）</span>
              </template>
            </el-table-column>
            <el-table-column label="API Key" width="130" show-overflow-tooltip>
              <template #default="{ row }">
                <span v-if="row.apiKeyId" class="mono-text text-muted">{{ row.apiKeyId }}</span>
                <span v-else class="text-muted">—</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="76" fixed="right">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click.stop="openRow(row)">详情</el-button>
              </template>
            </el-table-column>
          </el-table>
          <div class="pager-row">
            <span class="pager-note">脱敏说明：列表不展示 cookie / API Key 明文 / 账号凭据（BR-3）</span>
            <el-pagination
              v-model:current-page="pagination.page"
              v-model:page-size="pagination.pageSize"
              :total="total"
              :page-sizes="[50, 100, 200]"
              layout="sizes, prev, pager, next"
              @change="searchList"
            />
          </div>
        </template>

        <!-- 空态 A · 列表筛选空（与「按 ID 无命中」两场景不得混用文案，design §6.5） -->
        <div v-else-if="tableState === 'empty'" class="state-block">
          <div class="state-icon state-icon--empty">
            <el-icon :size="22"><Search /></el-icon>
          </div>
          <div class="state-title">当前筛选范围内无慢请求或中断请求记录</div>
          <div class="state-desc state-desc--wide">
            本页仅记录时长 ≥ 慢阈值（{{ slowThresholdMs.toLocaleString('zh-CN') }} ms）或客户端中断的请求；正常速度请求不落库。若刚构造了慢请求，请放宽时间范围后重试。
          </div>
          <el-button size="small" @click="handleReset">清空筛选并刷新</el-button>
        </div>

        <!-- 空态 B · 按请求 ID 精确查询 404（FR-R6 / design §6.5：未命中原因 4 条 + 排查命令模板） -->
        <div v-else-if="tableState === 'emptyById'" class="state-block">
          <div class="state-icon state-icon--empty">
            <el-icon :size="22"><Search /></el-icon>
          </div>
          <div class="state-title">未找到该请求 ID 的记录</div>
          <div class="state-desc state-desc--wide">
            按请求 ID 精确查询 <span class="mono-text">api_request_logs</span> 未命中（
            <span class="mono-text">{{ queriedMissId }}</span> ），可能原因：
          </div>
          <ul class="miss-reasons">
            <li v-for="reason in REQUEST_ID_MISS_REASONS" :key="reason.title">
              <el-icon :size="14" class="miss-icon"><WarningFilled /></el-icon>
              <span><strong>{{ reason.title }}</strong>：{{ reason.detail }}</span>
            </li>
          </ul>

          <div class="cmd-card">
            <div class="cmd-card__head">
              <div class="cmd-card__title">服务器侧排查命令模板</div>
              <span class="cmd-card__hint">在服务所在主机执行 · 需自行登录目标机</span>
            </div>
            <div v-for="(entry, idx) in probeCommands" :key="entry.tpl.command" class="cmd-row">
              <pre class="cmd-card__code"><span class="cmt">{{ commandComment(entry.tpl) }}</span>
{{ entry.command }}</pre>
              <button
                type="button"
                class="copy-btn"
                :class="{ 'is-copied': copiedIndex === idx }"
                :aria-label="`复制${entry.tpl.service}命令`"
                @click="handleCopy(idx)"
              >
                {{ copiedIndex === idx ? '✓ 已复制' : '复制' }}
              </button>
            </div>
            <div class="cmd-card__legend">
              <span><i class="cmd-ph">{{ queriedMissId }}</i> = 自动填充的查询 ID（白名单校验通过后生成命令）</span>
              <span><i class="cmd-ph">{{ PROBE_COMMAND_PROJECT_ROOT_PLACEHOLDER }}</i> = 保留占位符；{{ PROBE_PROJECT_ROOT_NOTE }}</span>
              <span>下游 stdout 不含请求 ID（发送端断链，EXP-95 改造）——预期仅 tapcanvas-api.log 命中</span>
            </div>
          </div>

          <div class="cmd-foot-note">
            命令模板与占位符取值为前端常量（design §6.5：service / logPath / command / note 集中于
            <span class="mono-text">src/constants/observability.ts</span>）；每条命令附一键复制，复制内容为填充后的命令文本。
          </div>
        </div>

        <!-- 错误态（FR-M6 区块级错误） -->
        <div v-else-if="tableState === 'error'" class="state-block">
          <div class="state-icon state-icon--error">
            <el-icon :size="22"><WarningFilled /></el-icon>
          </div>
          <div class="state-title">请求日志加载失败</div>
          <div class="state-desc state-desc--wide">查询接口失败（{{ tableError }}），已保留当前筛选条件。请重试；若持续失败，请检查 tapcanvas-api 服务状态。</div>
          <el-button type="primary" size="small" @click="handleSearch">重试</el-button>
        </div>
      </div>
    </div>
    <div class="foot-hint">点击任意行或行内「详情」按钮展开 trace 详情抽屉（FR-R3）；行内按钮保证键盘可达</div>

    <!-- 详情抽屉 -->
    <el-drawer v-model="drawerVisible" :title="drawerDetail ? `请求详情 · ${drawerDetail.method} ${drawerDetail.path}` : '请求详情'" size="600px">
      <div v-if="drawerDetail" class="page-stack">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="请求 ID" :span="2">
            <span class="mono-text">{{ drawerDetail.id }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="开始时间" :span="2">
            <span class="tabular-nums">{{ formatDateTime(drawerDetail.startedAt) }}</span>
            <span class="text-muted">（本地时区，UTC 存储 BR-7）</span>
          </el-descriptions-item>
          <el-descriptions-item label="状态码 / stage" :span="2">
            <span class="status-chip" :class="statusChipClass(drawerDetail.status)">{{ statusText(drawerDetail.status) }}</span>
            · <span class="mono-text">{{ drawerDetail.stage || '—' }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="耗时" :span="2">
            <span class="tabular-nums">{{ formatDurationMs(drawerDetail.durationMs) }}</span>
            <span v-if="drawerDetail.durationMs >= slowThresholdMs" class="slow-note">（≥ 慢阈值 {{ slowThresholdMs.toLocaleString('zh-CN') }} ms，故落库）</span>
          </el-descriptions-item>
          <el-descriptions-item v-if="drawerDetail.aborted && drawerDetail.trace && !drawerDetail.trace.truncated && drawerDetail.trace.abortedAtMs != null" label="中断耗时" :span="2">
            <span class="tabular-nums">abortedAtMs {{ drawerDetail.trace.abortedAtMs.toLocaleString('zh-CN') }} ms（客户端主动断开）</span>
          </el-descriptions-item>
          <el-descriptions-item label="用户 / API Key" :span="2">
            <span>{{ drawerDetail.userId || '—（匿名）' }}</span> ·
            <span class="mono-text">{{ drawerDetail.apiKeyId || '—' }}</span>
            <span class="text-muted">（脱敏 BR-3）</span>
          </el-descriptions-item>
          <el-descriptions-item label="aborted" :span="2">{{ drawerDetail.aborted ? 'true → 落库' : 'false' }}</el-descriptions-item>
          <el-descriptions-item label="结束时间" :span="2">
            <span class="tabular-nums">{{ formatDateTime(drawerDetail.finishedAt) }}</span>
          </el-descriptions-item>
        </el-descriptions>

        <div class="tl-heading">trace 事件时间线</div>

        <!-- 截断形态（AC-4） -->
        <template v-if="traceTruncated">
          <div class="truncate-tag">✂ trace_json 已截断：当前 18,000 / 原始 {{ traceTruncated.originalLength.toLocaleString('zh-CN') }} 字符（originalLength，上限 18,000）</div>
          <pre class="json-viewer">{{ traceTruncated.preview }}</pre>
        </template>

        <!-- 完整形态：事件时间线 -->
        <template v-else>
          <div v-if="traceEvents.length" class="timeline">
            <div v-for="(ev, idx) in traceEvents" :key="idx" class="tl-item" :class="eventClass(ev)">
              <div class="tl-item__stage">
                <span class="mono-text tl-stage">{{ ev.stage }}</span>
                <span class="tl-item__t tabular-nums">+{{ ev.atMs.toLocaleString('zh-CN') }} ms</span>
              </div>
              <div v-if="eventMetaText(ev)" class="tl-item__desc">{{ eventMetaText(ev) }}</div>
            </div>
          </div>

          <!-- 「无下游调用」空态（与断链区块语义不同、可并存） -->
          <div v-if="!hasDownstreamEvent" class="tl-none">
            <span>{{ TRACE_NO_DOWNSTREAM_TEXT }}</span>
          </div>

          <!-- 「已关联」行：仅当 events 存在 task:vendor:dispatch（机器判定锚，design §6.6） -->
          <div v-if="dispatchEvent" class="assoc-row">
            <span class="assoc-badge">{{ ASSOC_DISPATCH_BADGE }}</span>
            <span>{{ assocText }}</span>
          </div>

          <!-- 「下游链路说明」静态区块：时间线后恒渲染（design §6.6，内容全部来自常量） -->
          <div class="dl-link-block">
            <div class="dl-link-block__head">
              {{ DOWNSTREAM_BLOCK_TITLE }}
              <span class="dl-badge">{{ DOWNSTREAM_BLOCK_BADGE }}</span>
            </div>
            <div class="dl-link-block__note">{{ DOWNSTREAM_BLOCK_NOTE }}</div>
            <div v-for="d in BROKEN_DOWNSTREAM_ITEMS" :key="d.name" class="dl-link-item">
              <span class="dl-chip-unknown">{{ DOWNSTREAM_UNKNOWN_BADGE }}</span>
              <span><span class="dl-link-item__name">{{ d.name }}</span> · {{ d.link }} · {{ d.miss }}</span>
            </div>
            <div class="dl-link-foot">{{ DOWNSTREAM_BLOCK_FOOT }}</div>
          </div>
        </template>
      </div>
    </el-drawer>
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

.autofresh-note {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.section-en {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}

.page-info {
  font-size: 12px;
  color: var(--text-secondary);
}

.boundary-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 14px;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-secondary);
  background: var(--obs-boundary-bg);
  border: 1px solid var(--obs-boundary-border);
  border-radius: 10px;
}

.boundary-banner .el-icon {
  margin-top: 2px;
  color: var(--el-color-primary);
  flex-shrink: 0;
}

.filter-bar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}

.filter-field {
  display: flex;
  align-items: center;
  gap: 6px;
}

.filter-label {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

.reqid-input :deep(input) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
}

.reqid-input.is-invalid :deep(.el-input__wrapper) {
  box-shadow: 0 0 0 1px var(--el-color-danger) inset;
}

.reqid-error {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-color-danger);
}

.method-tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.method-tag.is-get {
  color: var(--method-get);
  background: var(--method-get-bg);
}

.method-tag.is-post {
  color: var(--method-post);
  background: var(--method-post-bg);
}

.method-tag.is-put {
  color: var(--method-put);
  background: var(--method-put-bg);
}

.method-tag.is-del {
  color: var(--method-del);
  background: var(--method-del-bg);
}

.status-chip {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.status-chip.chip-ok {
  color: var(--el-color-success);
  background: #ecfdf5;
}

.status-chip.chip-warn {
  color: var(--el-color-warning);
  background: #fffbeb;
}

.status-chip.chip-err {
  color: var(--el-color-danger);
  background: #fef2f2;
}

.status-chip.chip-abort {
  color: var(--obs-abort);
  background: var(--obs-abort-bg);
}

.is-slow {
  color: var(--el-color-danger);
  font-weight: 600;
}

.abort-tag {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: var(--obs-abort);
  background: var(--obs-abort-bg);
}

.text-muted {
  color: var(--text-muted);
}

.pager-row {
  margin-top: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.pager-note {
  font-size: 11px;
  color: var(--text-muted);
}

.foot-hint {
  font-size: 11px;
  color: var(--text-muted);
}

/* 状态区块（空态 A/B 与错误态） */
.state-block {
  padding: 30px 24px 26px;
  text-align: center;
}

.state-icon {
  margin: 0 auto 12px;
  width: 48px;
  height: 48px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.state-icon--empty {
  background: var(--obs-unknown-bg);
  color: var(--text-muted);
}

.state-icon--error {
  background: #fef2f2;
  color: var(--el-color-danger);
}

.state-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 6px;
}

/* ★非阻断修正②：emptyById 副标题放宽 max-width，消除孤字折行 */
.state-desc {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.7;
  max-width: 420px;
  margin: 0 auto 14px;
}

.state-desc--wide {
  max-width: 640px;
}

.miss-reasons {
  text-align: left;
  max-width: 620px;
  margin: 0 auto 16px;
  padding: 0;
  list-style: none;
}

.miss-reasons li {
  display: flex;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.7;
  padding: 4px 0;
}

.miss-icon {
  flex-shrink: 0;
  margin-top: 3px;
  color: var(--text-muted);
}

/* 排查命令模板卡片 */
.cmd-card {
  max-width: 680px;
  margin: 0 auto 12px;
  text-align: left;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: #fbfcfe;
  overflow: hidden;
}

.cmd-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: #fff;
}

.cmd-card__title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-primary);
}

.cmd-card__hint {
  font-size: 11px;
  color: var(--text-muted);
}

.cmd-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 0 14px;
}

.cmd-card__code {
  flex: 1;
  margin: 0;
  padding: 10px 0;
  background: transparent;
  color: var(--text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.8;
  white-space: pre-wrap;
  word-break: break-word;
}

.cmd-card__code .cmt {
  display: block;
  color: var(--text-muted);
}

.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--border-subtle);
  background: #fff;
  color: var(--text-secondary);
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
  margin-top: 8px;
  transition: border-color 0.15s, color 0.15s;
}

.copy-btn:hover {
  border-color: var(--el-color-primary-light-5);
  color: var(--el-color-primary);
}

.copy-btn.is-copied {
  border-color: var(--el-color-success);
  color: var(--el-color-success);
}

.cmd-card__legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  padding: 9px 14px;
  border-top: 1px solid var(--border-subtle);
  background: #fff;
}

.cmd-card__legend span {
  font-size: 11px;
  color: var(--text-muted);
}

.cmd-ph {
  color: #b45309;
  background: #fef3c7;
  border: 1px dashed rgba(217, 119, 6, 0.5);
  border-radius: 4px;
  padding: 0 4px;
  font-style: normal;
  white-space: nowrap;
}

.cmd-foot-note {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 4px;
}

/* 抽屉内 trace 时间线 */
.tl-heading {
  font-size: 13px;
  font-weight: 700;
}

.timeline {
  position: relative;
  padding-left: 20px;
}

.timeline::before {
  content: '';
  position: absolute;
  left: 5px;
  top: 6px;
  bottom: 6px;
  width: 2px;
  background: var(--el-color-primary-light-7);
  border-radius: 1px;
}

.tl-item {
  position: relative;
  padding-bottom: 16px;
}

.tl-item:last-child {
  padding-bottom: 0;
}

.tl-item::before {
  content: '';
  position: absolute;
  left: -19px;
  top: 5px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #fff;
  border: 2px solid var(--el-color-primary);
}

.tl-item.is-err::before {
  border-color: var(--el-color-danger);
}

.tl-item.is-abort::before {
  border-color: var(--obs-abort);
}

.tl-stage {
  font-size: 12.5px;
  font-weight: 600;
}

.tl-item__t {
  font-size: 11px;
  color: var(--text-muted);
  font-weight: 500;
}

.tl-item__desc {
  font-size: 11.5px;
  color: var(--text-secondary);
  margin-top: 3px;
  line-height: 1.6;
}

.tl-none {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin-top: 12px;
  padding: 9px 12px;
  border: 1px dashed var(--border-subtle);
  border-radius: 8px;
  background: #fafbfd;
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.7;
  text-align: left;
}

/* ★非阻断修正③：.assoc-row 色值使用注册 token（--obs-assoc-*） */
.assoc-row {
  margin-top: 16px;
  display: flex;
  gap: 8px;
  align-items: baseline;
  text-align: left;
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.7;
  background: var(--obs-assoc-bg);
  border: 1px solid var(--obs-assoc-border);
  border-radius: 8px;
  padding: 9px 12px;
}

.assoc-badge {
  flex-shrink: 0;
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  color: var(--el-color-success);
  background: #ecfdf5;
}

.slow-note {
  font-size: 11px;
  color: var(--el-color-danger);
}

.truncate-tag {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 7px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--obs-degraded);
  background: var(--obs-degraded-bg);
}

/* 「下游链路说明」静态区块（★非阻断修正①：note 为实质性说明文字，用 --text-secondary） */
.dl-link-block {
  margin-top: 18px;
  border: 1px dashed var(--obs-unknown);
  border-radius: 10px;
  background: #f8fafc;
  overflow: hidden;
}

.dl-link-block__head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 10px 14px;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-secondary);
  border-bottom: 1px dashed var(--border-subtle);
  background: #fff;
}

.dl-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
  color: var(--obs-unknown);
  background: var(--obs-unknown-bg);
}

.dl-link-block__note {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.7;
  padding: 10px 14px 6px;
  text-align: left;
}

.dl-link-item {
  display: flex;
  gap: 8px;
  padding: 7px 14px;
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.6;
  text-align: left;
}

.dl-chip-unknown {
  flex-shrink: 0;
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--obs-unknown);
  background: var(--obs-unknown-bg);
  margin-top: 1px;
}

.dl-link-item__name {
  font-weight: 600;
  color: var(--text-secondary);
}

.dl-link-foot {
  padding: 6px 14px 12px;
  font-size: 11px;
  color: var(--text-muted);
  text-align: left;
}
</style>
