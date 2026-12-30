<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  clearMuseTasks,
  deleteMuseTask,
  listMuseTasks,
  type MuseTaskItem,
} from '@/api/musePool'
import { listPlatformTaskLogs, type VendorCallLogItem } from '@/api/users'
import { formatDateTime, formatDurationMs, formatJson } from '@/utils/format'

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

function openMuseTaskDrawer(task: MuseTaskItem) {
  activeMuseTask.value = task
  activeLog.value = null
  drawerVisible.value = true
}

function openLogDrawer(log: VendorCallLogItem) {
  activeLog.value = log
  activeMuseTask.value = null
  drawerVisible.value = true
}

/* ========== Tab1 自动刷新 30s（document.hidden 暂停） ========== */

let museTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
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
              <div class="state-desc">当前筛选范围内没有 vendor 调用。供应商调用在任务实际触发后写入 vendor_call_logs（保留 90 天）。</div>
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
</style>
