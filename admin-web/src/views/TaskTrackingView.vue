<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  clearMuseTasks,
  deleteMuseTask,
  listMuseTasks,
  type MuseTaskItem,
} from '@/api/musePool'
import { getRequestTaskMapping } from '@/api/observability'
import { listPlatformTaskLogs, type VendorCallLogItem } from '@/api/users'
import {
  TRIGGER_REQ_BLOCK_SUB,
  TRIGGER_REQ_BLOCK_TITLE,
  TRIGGER_REQ_ERROR_PREFIX,
  TRIGGER_REQ_HISTORY_HINT,
  TRIGGER_REQ_JUMP_BTN,
  TRIGGER_REQ_JUMP_HINT,
  TRIGGER_REQ_LOADING_TEXT,
  TRIGGER_REQ_NOT_MAPPED_CHIP,
  TRIGGER_REQ_NOT_MAPPED_HINT,
  TRIGGER_REQ_NOT_MAPPED_TEXT,
  TRIGGER_REQ_UNMAPPED_CHIP,
  TRIGGER_REQ_UNMAPPED_TEXT,
  TRIGGER_REQ_VENDOR_LABEL,
} from '@/constants/observability'
import { formatDateTime, formatDurationMs, formatJson } from '@/utils/format'

const route = useRoute()
const router = useRouter()

const activeTab = ref<'muse' | 'vendor'>('muse')

type TaskColor = 'running' | 'success' | 'failed'

/** 三色统一映射（FR-T2 / 契约 §5.3）：completed 与 succeeded 均归「成功」；原始状态保留在详情 */
function taskColor(status: string): TaskColor {
  if (status === 'completed' || status === 'succeeded') return 'success'
  if (status === 'failed') return 'failed'
  return 'running'
}

function taskColorLabel(color: TaskColor): string {
  if (color === 'success') return '成功'
  if (color === 'failed') return '失败'
  return '进行中'
}

/* ========== Tab1 · Muse 号池任务（≤20 条，前端本地过滤，30s 自动刷新） ========== */

const museLoading = ref(false)
const museError = ref<string | null>(null)
const museTasks = ref<MuseTaskItem[]>([])
const museFilter = reactive({
  kind: '',
  color: '' as '' | TaskColor,
  keyword: '',
})

const filteredMuseTasks = computed(() => {
  return museTasks.value.filter((t) => {
    if (museFilter.kind && t.kind !== museFilter.kind) return false
    if (museFilter.color && taskColor(t.status) !== museFilter.color) return false
    if (museFilter.keyword.trim()) {
      const kw = museFilter.keyword.trim().toLowerCase()
      const hay = `${t.id || ''}\n${t.account || ''}\n${t.prompt || ''}`.toLowerCase()
      if (!hay.includes(kw)) return false
    }
    return true
  })
})

function fmtSeconds(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '—'
  return `${val.toFixed(1)}s`
}

async function loadMuseTasks() {
  museLoading.value = true
  museError.value = null
  try {
    const res = await listMuseTasks(20)
    museTasks.value = res.tasks || []
  } catch (err) {
    museError.value = err instanceof Error ? err.message : 'muse2api 不可达，Muse 任务列表暂无法加载'
  } finally {
    museLoading.value = false
  }
}

async function handleDeleteTask(task: MuseTaskItem) {
  try {
    await ElMessageBox.confirm(
      `确认删除任务 ${task.id}？该操作不可恢复。`,
      '删除任务',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await deleteMuseTask(task.id)
    ElMessage.success('任务已删除')
    await loadMuseTasks()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '删除失败')
  }
}

async function handleClearTasks() {
  try {
    await ElMessageBox.confirm(
      '确认清空全部 Muse 任务记录？该操作将删除全部（保留 0 条），不可恢复。',
      '清空任务',
      { type: 'warning', confirmButtonText: '全部清空', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    const res = await clearMuseTasks(0)
    ElMessage.success(`已清理 ${res.removed} 条任务记录`)
    await loadMuseTasks()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '清理失败')
  }
}

/* ========== Tab2 · 供应商调用日志（后端分页，只读） ========== */

const logLoading = ref(false)
const logItems = ref<VendorCallLogItem[]>([])
const logTotal = ref(0)
const logFilter = reactive({
  status: '' as '' | 'running' | 'succeeded' | 'failed',
  taskKind: '',
  userId: '',
  /** EXP-94（ui v4 N-6 / D-94-04）：Tab2「任务 ID」筛选——后端 /tasks/logs taskId 参数承载，反向跳转 query 预填入口 */
  taskId: '',
  range: '' as '' | '24h' | '7d' | 'custom',
  since: '',
  until: '',
  page: 1,
  pageSize: 50,
})

function buildLogQuery() {
  const query: Record<string, unknown> = {
    page: logFilter.page,
    pageSize: logFilter.pageSize,
  }
  if (logFilter.status) query.status = logFilter.status
  if (logFilter.taskKind) query.taskKind = logFilter.taskKind
  if (logFilter.userId.trim()) query.userId = logFilter.userId.trim()
  if (logFilter.taskId.trim()) query.taskId = logFilter.taskId.trim()
  if (logFilter.range === 'custom') {
    if (logFilter.since) query.createdFrom = new Date(logFilter.since).toISOString()
    if (logFilter.until) query.createdTo = new Date(logFilter.until).toISOString()
  } else if (logFilter.range) {
    const ms = logFilter.range === '24h' ? 24 * 3600_000 : 7 * 24 * 3600_000
    query.createdFrom = new Date(Date.now() - ms).toISOString()
    query.createdTo = new Date().toISOString()
  }
  return query
}

async function loadVendorLogs() {
  logLoading.value = true
  try {
    const res = await listPlatformTaskLogs(buildLogQuery() as Parameters<typeof listPlatformTaskLogs>[0])
    logItems.value = res.items || []
    logTotal.value = res.total || 0
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载供应商调用日志失败')
  } finally {
    logLoading.value = false
  }
}

function searchVendorLogs() {
  logFilter.page = 1
  void loadVendorLogs()
}

/* ========== 详情抽屉 ========== */

const drawerVisible = ref(false)
const activeMuseTask = ref<MuseTaskItem | null>(null)
const activeLog = ref<VendorCallLogItem | null>(null)

/* ---- EXP-94（D-94-03 四态）：Tab1 muse 抽屉展开时调 OBS-06（source=muse）解析触发请求；
   三形态语义分离（EC-94-04）：requestId 有值 / null 无 reason（历史无映射）/ reason=not_mapped（非平台链路）。
   Tab2 vendor 抽屉直接消费 REUSE-06 行内 requestId 字段，不调 OBS-06（契约 §5-3） ---- */

type MuseAssocState = 'idle' | 'loading' | 'resolved' | 'error'
const museAssoc = reactive({
  state: 'idle' as MuseAssocState,
  requestId: null as string | null,
  notMapped: false,
  error: '',
})
let museAssocSeq = 0

async function resolveMuseAssoc(taskId: string) {
  const seq = ++museAssocSeq
  museAssoc.state = 'loading'
  museAssoc.requestId = null
  museAssoc.notMapped = false
  museAssoc.error = ''
  try {
    const res = await getRequestTaskMapping('muse', taskId)
    // 抽屉已切换到其他任务时丢弃过期响应
    if (seq !== museAssocSeq || activeMuseTask.value?.id !== taskId) return
    museAssoc.state = 'resolved'
    museAssoc.requestId = res.requestId ?? null
    museAssoc.notMapped = res.reason === 'not_mapped'
  } catch (err) {
    if (seq !== museAssocSeq) return
    museAssoc.state = 'error'
    museAssoc.error = err instanceof Error ? err.message : '触发请求解析失败'
  }
}

function openMuseTaskDrawer(task: MuseTaskItem) {
  activeMuseTask.value = task
  activeLog.value = null
  drawerVisible.value = true
  void resolveMuseAssoc(task.id)
}

function openLogDrawer(log: VendorCallLogItem) {
  activeLog.value = log
  activeMuseTask.value = null
  drawerVisible.value = true
}

/* ========== EXP-94 双向跳转（D-94-03 / D-94-04，页跳形态） ========== */

/** 正向：任务 → 请求。关闭抽屉 → 跳请求日志页并预填 requestId 自动检索（AC-94-8 ①） */
function jumpToRequest(requestId: string) {
  drawerVisible.value = false
  void router.push({ name: 'monitoring-requests', query: { requestId } })
}

/* ---- 反向承接：monitoring-tasks?taskId=<id> 预填 Tab2「任务 ID」筛选并激活 Tab2（FR-94-13 / AC-94-10） ---- */

function applyTaskIdQuery(v: unknown, opts: { fetch: boolean }) {
  const tid = typeof v === 'string' ? v.trim() : ''
  if (!tid) return
  if (tid !== logFilter.taskId.trim()) {
    logFilter.taskId = tid
    logFilter.page = 1
    activeTab.value = 'vendor'
    if (opts.fetch) void loadVendorLogs()
  } else {
    // 同值预填（如刷新携带 query）：仅确保 Tab2 激活
    activeTab.value = 'vendor'
  }
}

watch(
  () => route.query.taskId,
  (v) => applyTaskIdQuery(v, { fetch: true }),
)

/* ========== Tab1 自动刷新 30s（document.hidden 暂停） ========== */

let museTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  applyTaskIdQuery(route.query.taskId, { fetch: false })
  void loadMuseTasks()
  void loadVendorLogs()
  museTimer = setInterval(() => {
    if (document.hidden) return
    void loadMuseTasks()
  }, 30_000)
})

onUnmounted(() => {
  if (museTimer) clearInterval(museTimer)
})
</script>

<template>
  <div class="page-stack">
    <div class="page-toolbar">
      <div>
        <div class="page-title">任务跟踪</div>
        <div class="page-subtitle">Muse 号池任务 + 供应商调用日志，统一状态口径（进行中 / 成功 / 失败）</div>
      </div>
    </div>

    <div class="surface-card">
      <el-tabs v-model="activeTab">
        <el-tab-pane label="Muse 号池任务" name="muse">
          <div class="tab-inner" v-loading="museLoading">
            <el-alert
              v-if="museError"
              :title="`⚠ ${museError}。供应商调用日志 Tab 不受影响。`"
              type="warning"
              show-icon
              :closable="false"
              style="margin-bottom: 12px"
            >
              <el-button size="small" style="margin-left: 12px" @click="loadMuseTasks">重试</el-button>
            </el-alert>

            <div class="filter-bar">
              <div class="filter-field">
                <span class="filter-label">类型</span>
                <el-select v-model="museFilter.kind" size="small" style="width: 100px" clearable>
                  <el-option label="全部" value="" />
                  <el-option label="image" value="image" />
                  <el-option label="video" value="video" />
                  <el-option label="chat" value="chat" />
                  <el-option label="audio" value="audio" />
                </el-select>
              </div>
              <div class="filter-field">
                <span class="filter-label">状态</span>
                <el-select v-model="museFilter.color" size="small" style="width: 110px" clearable>
                  <el-option label="全部" value="" />
                  <el-option label="进行中" value="running" />
                  <el-option label="成功" value="success" />
                  <el-option label="失败" value="failed" />
                </el-select>
              </div>
              <div class="filter-field">
                <span class="filter-label">关键字</span>
                <el-input
                  v-model="museFilter.keyword"
                  size="small"
                  placeholder="任务 ID / 账号 / prompt"
                  style="width: 190px"
                  clearable
                />
              </div>
              <span class="filter-note">数据源最近 20 条（本地过滤）</span>
              <div class="filter-actions">
                <span class="autofresh">自动刷新 · 30s</span>
                <el-button size="small" :icon="Refresh" @click="loadMuseTasks">刷新</el-button>
                <el-button size="small" type="danger" plain @click="handleClearTasks">清空任务</el-button>
              </div>
            </div>

            <el-table v-if="filteredMuseTasks.length" :data="filteredMuseTasks" stripe highlight-current-row @row-click="openMuseTaskDrawer">
              <el-table-column label="任务 ID" width="180" show-overflow-tooltip>
                <template #default="{ row }"><span class="mono-text">{{ row.id }}</span></template>
              </el-table-column>
              <el-table-column prop="kind" label="类型" width="80" />
              <el-table-column label="状态" width="140">
                <template #default="{ row }">
                  <span class="status-pill" :class="`pill-${taskColor(row.status)}`">{{ taskColorLabel(taskColor(row.status)) }}</span>
                  <span class="raw-status">{{ row.status }}</span>
                </template>
              </el-table-column>
              <el-table-column label="账号" width="120" show-overflow-tooltip>
                <template #default="{ row }">
                  <span v-if="row.account" class="mono-text">{{ row.account }}</span>
                  <span v-else class="text-muted">—（排队）</span>
                </template>
              </el-table-column>
              <el-table-column label="Prompt" min-width="200" show-overflow-tooltip>
                <template #default="{ row }">{{ row.prompt || '—' }}</template>
              </el-table-column>
              <el-table-column label="排队耗时" width="90" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ fmtSeconds(row.queue_elapsed as number | undefined) }}</span></template>
              </el-table-column>
              <el-table-column label="生成耗时" width="90" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ fmtSeconds(row.elapsed as number | undefined) }}</span></template>
              </el-table-column>
              <el-table-column label="总耗时" width="90" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ fmtSeconds(row.total_elapsed as number | undefined) }}</span></template>
              </el-table-column>
              <el-table-column label="attempt" width="80" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ row.attempt ?? '—' }}</span></template>
              </el-table-column>
              <el-table-column label="创建时间" width="160">
                <template #default="{ row }"><span class="tabular-nums">{{ formatDateTime(row.created_at) }}</span></template>
              </el-table-column>
              <el-table-column label="操作" width="120" fixed="right">
                <template #default="{ row }">
                  <el-button link type="primary" size="small" @click.stop="openMuseTaskDrawer(row)">详情</el-button>
                  <el-button link type="danger" size="small" @click.stop="handleDeleteTask(row)">删除</el-button>
                </template>
              </el-table-column>
            </el-table>

            <div v-else-if="!museError" class="state-block">
              <div class="state-title">暂无生成任务</div>
              <div class="state-desc">muse2api 当前没有任务记录。新任务提交后将出现在此处（列表保留最近 20 条）。</div>
              <el-button size="small" @click="loadMuseTasks">刷新</el-button>
            </div>

            <div class="status-legend">
              状态口径（FR-T2）：queued / processing → <span class="status-pill pill-running">进行中</span>
              · completed / succeeded → <span class="status-pill pill-success">成功</span>
              · failed → <span class="status-pill pill-failed">失败</span>，原始状态值保留在详情中
            </div>
          </div>
        </el-tab-pane>

        <el-tab-pane label="供应商调用日志" name="vendor">
          <div class="tab-inner" v-loading="logLoading">
            <div class="filter-bar">
              <div class="filter-field">
                <span class="filter-label">类型</span>
                <el-select v-model="logFilter.taskKind" size="small" style="width: 140px" clearable>
                  <el-option label="全部" value="" />
                  <el-option label="chat" value="chat" />
                  <el-option label="prompt_refine" value="prompt_refine" />
                  <el-option label="text_to_image" value="text_to_image" />
                  <el-option label="image_edit" value="image_edit" />
                  <el-option label="text_to_video" value="text_to_video" />
                  <el-option label="image_to_video" value="image_to_video" />
                </el-select>
              </div>
              <div class="filter-field">
                <span class="filter-label">状态</span>
                <el-select v-model="logFilter.status" size="small" style="width: 110px" clearable>
                  <el-option label="全部" value="" />
                  <el-option label="进行中" value="running" />
                  <el-option label="成功" value="succeeded" />
                  <el-option label="失败" value="failed" />
                </el-select>
              </div>
              <div class="filter-field">
                <span class="filter-label">用户</span>
                <el-input
                  v-model="logFilter.userId"
                  size="small"
                  placeholder="user_id"
                  title="按 user_id 精确匹配，输展示名查不到"
                  style="width: 110px"
                  clearable
                />
              </div>
              <!-- ★v94（N-4 页跳形态）：Tab2「任务 ID」筛选——后端 /tasks/logs taskId 参数承载，trace「查看任务详情」反向跳转的 query 预填入口 -->
              <div class="filter-field">
                <span class="filter-label">任务 ID</span>
                <el-input
                  v-model="logFilter.taskId"
                  size="small"
                  placeholder="tk_…"
                  title="按任务 ID 精确过滤（支持跨页跳转 query 预填）"
                  class="taskid-input"
                  style="width: 140px"
                  clearable
                />
              </div>
              <div class="filter-field">
                <span class="filter-label">时间范围</span>
                <el-select v-model="logFilter.range" size="small" style="width: 110px" clearable>
                  <el-option label="近 24h" value="24h" />
                  <el-option label="近 7d" value="7d" />
                  <el-option label="自定义" value="custom" />
                </el-select>
              </div>
              <div v-if="logFilter.range === 'custom'" class="filter-field">
                <el-date-picker
                  v-model="logFilter.since"
                  type="datetime"
                  placeholder="开始时间"
                  size="small"
                  format="YYYY-MM-DD HH:mm"
                  style="width: 160px"
                />
                <span class="filter-label">→</span>
                <el-date-picker
                  v-model="logFilter.until"
                  type="datetime"
                  placeholder="结束时间"
                  size="small"
                  format="YYYY-MM-DD HH:mm"
                  style="width: 160px"
                />
              </div>
              <span class="filter-note">后端分页 · 每页 ≤100 条</span>
              <div class="filter-actions">
                <span class="readonly-chip">只读 · vendor 日志不提供删除（FR-T5）</span>
                <el-button type="primary" size="small" @click="searchVendorLogs">查询</el-button>
              </div>
            </div>

            <el-table v-if="logItems.length" :data="logItems" stripe highlight-current-row @row-click="openLogDrawer">
              <el-table-column prop="vendor" label="vendor" width="120">
                <template #default="{ row }"><strong>{{ row.vendor }}</strong></template>
              </el-table-column>
              <el-table-column prop="taskKind" label="类型" width="120">
                <template #default="{ row }">{{ row.taskKind || '—' }}</template>
              </el-table-column>
              <el-table-column label="状态" width="96">
                <template #default="{ row }">
                  <span class="status-pill" :class="`pill-${taskColor(row.status)}`">{{ taskColorLabel(taskColor(row.status)) }}</span>
                </template>
              </el-table-column>
              <el-table-column label="用户" width="130" show-overflow-tooltip>
                <template #default="{ row }">{{ row.userLogin || row.userName || row.userId || '—' }}</template>
              </el-table-column>
              <el-table-column label="任务 ID" min-width="170" show-overflow-tooltip>
                <template #default="{ row }"><span class="mono-text">{{ row.taskId }}</span></template>
              </el-table-column>
              <el-table-column label="耗时" width="100" align="right">
                <template #default="{ row }"><span class="tabular-nums">{{ formatDurationMs(row.durationMs) }}</span></template>
              </el-table-column>
              <el-table-column label="错误" min-width="160" show-overflow-tooltip>
                <template #default="{ row }">
                  <span :class="row.errorMessage ? 'err-text' : 'text-muted'">{{ row.errorMessage || '—' }}</span>
                </template>
              </el-table-column>
              <el-table-column label="时间" width="160">
                <template #default="{ row }"><span class="tabular-nums">{{ formatDateTime(row.createdAt) }}</span></template>
              </el-table-column>
              <el-table-column label="详情" width="76" fixed="right">
                <template #default="{ row }">
                  <el-button link type="primary" size="small" @click.stop="openLogDrawer(row)">查看</el-button>
                </template>
              </el-table-column>
            </el-table>

            <div v-else class="state-block">
              <div class="state-title">暂无供应商调用记录</div>
              <div class="state-desc">
                当前筛选范围内没有 vendor 调用。供应商调用在任务实际触发后写入 vendor_call_logs（保留 90 天）。<template v-if="logFilter.taskId.trim()">任务 ID <span class="mono-text">{{ logFilter.taskId.trim() }}</span> 无匹配（★v94：预填 / 输入的 taskId 无命中由列表空态承接，可清空「任务 ID」筛选后重试）。</template>
              </div>
              <el-button size="small" @click="searchVendorLogs">清空筛选并刷新</el-button>
            </div>

            <div v-if="logItems.length" class="pager-row">
              <el-pagination
                v-model:current-page="logFilter.page"
                v-model:page-size="logFilter.pageSize"
                :total="logTotal"
                :page-sizes="[20, 50, 100]"
                layout="total, sizes, prev, pager, next"
                @change="loadVendorLogs"
              />
            </div>
          </div>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- 详情抽屉（Muse 任务 / vendor 调用共用容器） -->
    <el-drawer
      v-model="drawerVisible"
      :title="activeMuseTask ? `Muse 任务 · ${activeMuseTask.id}` : activeLog ? `vendor 调用 · ${activeLog.vendor} / ${activeLog.taskId}` : '详情'"
      size="560px"
    >
      <div v-if="activeMuseTask" class="page-stack">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="任务 ID" :span="2"><span class="mono-text">{{ activeMuseTask.id }}</span></el-descriptions-item>
          <el-descriptions-item label="类型">{{ activeMuseTask.kind || '—' }}</el-descriptions-item>
          <el-descriptions-item label="状态（原始）">
            <span class="status-pill" :class="`pill-${taskColor(activeMuseTask.status)}`">{{ taskColorLabel(taskColor(activeMuseTask.status)) }}</span>
            <span class="raw-status">{{ activeMuseTask.status }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="执行账号">
            <span v-if="activeMuseTask.account" class="mono-text">{{ activeMuseTask.account }}</span>
            <span v-else class="text-muted">—（尚未获得账号）</span>
          </el-descriptions-item>
          <el-descriptions-item label="attempt">
            <span class="tabular-nums">{{ activeMuseTask.attempt ?? '—' }}</span>
            <span v-if="(activeMuseTask.attempt ?? 0) > 1" class="text-muted">（重试超期不覆盖）</span>
          </el-descriptions-item>
          <el-descriptions-item label="Prompt" :span="2">{{ activeMuseTask.prompt || '—' }}</el-descriptions-item>
          <el-descriptions-item label="排队耗时">
            <span class="tabular-nums">{{ fmtSeconds(activeMuseTask.queue_elapsed as number | undefined) }}</span>
            <span class="text-muted">（队列预算独立计时）</span>
          </el-descriptions-item>
          <el-descriptions-item label="纯生成耗时">
            <span class="tabular-nums">{{ fmtSeconds(activeMuseTask.elapsed as number | undefined) }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="总耗时" :span="2">
            <span class="tabular-nums">{{ fmtSeconds(activeMuseTask.total_elapsed as number | undefined) }}</span>
            <span v-if="activeMuseTask.total_elapsed == null" class="text-muted">（完成后汇总）</span>
          </el-descriptions-item>
          <el-descriptions-item label="创建时间" :span="2">
            <span class="tabular-nums">{{ formatDateTime(activeMuseTask.created_at) }}</span>
          </el-descriptions-item>
        </el-descriptions>

        <!-- ★v94 D-94-03「触发请求」区块：Tab1 展开时调 OBS-06（source=muse），四态渲染（EC-94-04 三态分离） -->
        <div class="assoc-req">
          <div class="assoc-req__head">{{ TRIGGER_REQ_BLOCK_TITLE }} <span class="assoc-req__sub">{{ TRIGGER_REQ_BLOCK_SUB }}</span></div>

          <div v-if="museAssoc.state === 'loading'" class="assoc-req__row">
            <span class="text-muted">{{ TRIGGER_REQ_LOADING_TEXT }}</span>
          </div>

          <div v-else-if="museAssoc.state === 'error'" class="assoc-req__row">
            <span class="text-muted">{{ TRIGGER_REQ_ERROR_PREFIX }}（{{ museAssoc.error }}）</span>
          </div>

          <!-- ①② requestId 有值 → 「查看关联请求」恒可用（是否命中由请求页查询结果决定，不预判禁用） -->
          <template v-else-if="museAssoc.state === 'resolved' && museAssoc.requestId">
            <div class="assoc-req__row">
              <span class="mono-text">{{ museAssoc.requestId }}</span>
              <el-button type="primary" size="small" @click="jumpToRequest(museAssoc.requestId)">{{ TRIGGER_REQ_JUMP_BTN }}</el-button>
            </div>
            <div class="assoc-req__hint">{{ TRIGGER_REQ_JUMP_HINT }}</div>
          </template>

          <!-- ④ 非平台链路（not_mapped，合法业务响应非错误态，FR-94-11 / BR-94-7） -->
          <template v-else-if="museAssoc.state === 'resolved' && museAssoc.notMapped">
            <div class="assoc-req__row">
              <span class="text-muted">{{ TRIGGER_REQ_UNMAPPED_TEXT }}</span>
              <span class="assoc-chip">{{ TRIGGER_REQ_NOT_MAPPED_CHIP }}</span>
            </div>
            <div class="assoc-req__hint"><strong>{{ TRIGGER_REQ_NOT_MAPPED_TEXT }}</strong>：{{ TRIGGER_REQ_NOT_MAPPED_HINT }}</div>
          </template>

          <!-- ③ 历史无映射（null 无 reason ≠ not_mapped，语义不同须分别呈现，BR-94-7） -->
          <template v-else-if="museAssoc.state === 'resolved'">
            <div class="assoc-req__row">
              <span class="text-muted">{{ TRIGGER_REQ_UNMAPPED_TEXT }}</span>
              <span class="assoc-chip">{{ TRIGGER_REQ_UNMAPPED_CHIP }}</span>
            </div>
            <div class="assoc-req__hint">{{ TRIGGER_REQ_HISTORY_HINT }}</div>
          </template>
        </div>

        <div v-if="activeMuseTask.error || activeMuseTask.last_error">
          <div class="block-heading">原始错误（重试超期不覆盖）</div>
          <pre class="json-viewer">{{ activeMuseTask.error || activeMuseTask.last_error }}</pre>
        </div>
        <div v-if="activeMuseTask.result">
          <div class="block-heading">结果媒体元数据</div>
          <pre class="json-viewer">{{ formatJson(activeMuseTask.result) }}</pre>
        </div>
      </div>

      <div v-else-if="activeLog" class="page-stack">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="vendor">{{ activeLog.vendor }}</el-descriptions-item>
          <el-descriptions-item label="类型">{{ activeLog.taskKind || '—' }}</el-descriptions-item>
          <el-descriptions-item label="状态">
            <span class="status-pill" :class="`pill-${taskColor(activeLog.status)}`">{{ taskColorLabel(taskColor(activeLog.status)) }}</span>
            <span class="raw-status">{{ activeLog.status }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="耗时">
            <span class="tabular-nums">{{ formatDurationMs(activeLog.durationMs) }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="用户" :span="2">
            {{ activeLog.userLogin || activeLog.userName || activeLog.userId || '—' }}
            <span v-if="activeLog.userId" class="mono-text text-muted">（{{ activeLog.userId }}）</span>
          </el-descriptions-item>
          <el-descriptions-item label="任务 ID" :span="2"><span class="mono-text">{{ activeLog.taskId }}</span></el-descriptions-item>
          <el-descriptions-item v-if="activeLog.errorMessage" label="错误" :span="2">
            <span class="err-text">{{ activeLog.errorMessage }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="时间" :span="2">
            <span class="tabular-nums">{{ formatDateTime(activeLog.createdAt) }}</span>
          </el-descriptions-item>
        </el-descriptions>

        <!-- ★v94 D-94-03：Tab2 直接消费 REUSE-06 行内 requestId 字段（契约 §5-3，不调 OBS-06）；
             null → 灰色「未关联」态、不渲染可点按钮（AC-94-8 ③ 历史文案） -->
        <div class="assoc-req">
          <div class="assoc-req__head">{{ TRIGGER_REQ_BLOCK_TITLE }} <span class="assoc-req__sub">{{ TRIGGER_REQ_VENDOR_LABEL }}</span></div>

          <!-- ①② requestId 有值 → 按钮恒可用（未落库时由请求页「按 ID 无命中」引导承接） -->
          <template v-if="activeLog.requestId">
            <div class="assoc-req__row">
              <span class="mono-text">{{ activeLog.requestId }}</span>
              <el-button type="primary" size="small" @click="jumpToRequest(activeLog.requestId)">{{ TRIGGER_REQ_JUMP_BTN }}</el-button>
            </div>
            <div class="assoc-req__hint">{{ TRIGGER_REQ_JUMP_HINT }}</div>
          </template>

          <!-- ③ null → 历史无映射态（灰色，无按钮） -->
          <template v-else>
            <div class="assoc-req__row">
              <span class="text-muted">{{ TRIGGER_REQ_UNMAPPED_TEXT }}</span>
              <span class="assoc-chip">{{ TRIGGER_REQ_UNMAPPED_CHIP }}</span>
            </div>
            <div class="assoc-req__hint">{{ TRIGGER_REQ_HISTORY_HINT }}</div>
          </template>
        </div>
        <div>
          <div class="block-heading">payload 摘要</div>
          <pre class="json-viewer">{{ formatJson(activeLog.requestPayload) }}</pre>
        </div>
        <div>
          <div class="block-heading">上游响应</div>
          <pre class="json-viewer">{{ formatJson(activeLog.upstreamResponse) }}</pre>
        </div>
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

.tab-inner {
  padding: 4px 0 8px;
}

.filter-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-subtle);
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

.filter-note {
  font-size: 11px;
  color: var(--text-muted);
}

.filter-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 10px;
}

.autofresh {
  font-size: 11.5px;
  color: var(--text-secondary);
}

.readonly-chip {
  font-size: 11px;
  color: var(--text-muted);
  background: var(--obs-unknown-bg);
  padding: 2px 9px;
  border-radius: 999px;
}

.status-pill {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
}

.pill-running {
  color: var(--el-color-primary);
  background: var(--method-post-bg);
}

.pill-success {
  color: var(--el-color-success);
  background: #ecfdf5;
}

.pill-failed {
  color: var(--el-color-danger);
  background: #fef2f2;
}

.raw-status {
  margin-left: 6px;
  font-size: 10.5px;
  color: var(--text-muted);
}

.text-muted {
  color: var(--text-muted);
}

.err-text {
  color: #ef4444;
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

.state-desc {
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.7;
  max-width: 560px;
  margin: 0 auto 14px;
}

.status-legend {
  padding: 12px 16px;
  font-size: 11px;
  color: var(--text-muted);
}

.status-legend .status-pill {
  padding: 1px 7px;
}

.pager-row {
  margin-top: 14px;
  display: flex;
  justify-content: flex-end;
}

.block-heading {
  font-size: 13px;
  font-weight: 700;
  margin-bottom: 6px;
}

/* ★v94 Tab2「任务 ID」筛选输入（等宽字体，与请求 ID 输入一致） */
.taskid-input :deep(input) {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
}

/* ★v94「触发请求」区块（D-94-03 四态；视觉沿用 EXP-92 assoc-row 家族 token） */
.assoc-req {
  border: 1px solid var(--obs-assoc-border);
  background: var(--obs-assoc-bg);
  border-radius: 10px;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.assoc-req__head {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-primary);
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}

.assoc-req__sub {
  font-size: 11px;
  font-weight: 400;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.assoc-req__row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12.5px;
}

.assoc-req__hint {
  font-size: 11.5px;
  color: var(--text-secondary);
  line-height: 1.7;
}

.assoc-chip {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  color: var(--obs-unknown);
  background: var(--obs-unknown-bg);
  white-space: nowrap;
}
</style>
