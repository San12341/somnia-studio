<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { getPoolHealth, getTaskCosts, incidentAction, listIncidents, listPricingVersions, runPoolProbe } from '@/api/phaseB'
import { formatDateTime } from '@/utils/format'

const loading = ref(false)
const health = ref<Record<string, any> | null>(null)
const incidents = ref<Array<Record<string, any>>>([])
const probeForm = reactive({ kind: 'CONNECTION', modelKey: 'muse-spark', capability: 'chat', accountRef: '' })
const probeResult = ref<Record<string, any> | null>(null)
const taskCosts = ref<Record<string, any> | null>(null)
const costQuery = reactive({ modelKey: '', from: '', to: '' })
const pricingHistory = ref<Array<Record<string, any>>>([])
const pricingModel = ref('')

async function load() {
  loading.value = true
  try {
    const [h, i, p] = await Promise.all([
      getPoolHealth(),
      listIncidents(),
      listPricingVersions({ modelKey: pricingModel.value || undefined }),
    ])
    health.value = h
    incidents.value = i.items || []
    pricingHistory.value = p.items || []
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载号池健康失败') }
  finally { loading.value = false }
}

async function runProbe(kind = probeForm.kind) {
  try {
    probeResult.value = await runPoolProbe({ ...probeForm, kind })
    ElMessage[probeResult.value.healthy ? 'success' : 'warning'](`探测结果：${probeResult.value.status}`)
    await load()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '探测失败') }
}

async function act(row: Record<string, any>, action: string) {
  const labels: Record<string, string> = { ISOLATE: '隔离', RETEST: '复测', MUTE: '静默', RESTORE: '恢复' }
  try {
    let until: string | undefined
    if (action === 'MUTE') {
      const input = await ElMessageBox.prompt('静默时长（分钟）', '静默告警', { inputValue: '15', inputValidator: v => (Number(v) > 0 ? true : '请输入正整数') }).then(r => r.value)
      until = new Date(Date.now() + Number(input) * 60_000).toISOString()
    }
    const reason = await ElMessageBox.prompt(`确认${labels[action]}？`, labels[action], { inputPlaceholder: '操作原因', inputValidator: v => Boolean(v && v.trim()) || '请填写原因' }).then(r => r.value)
    const body = { action, ...(until ? { until } : {}) }
    const res = await incidentAction(row.id, body, Number(row.revision), reason)
    if (res.retestRequested) await runProbe('OUTPUT')
    ElMessage.success('操作已生效')
    await load()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '操作失败')
  }
}

async function loadCosts() {
  try {
    taskCosts.value = await getTaskCosts({
      modelKey: costQuery.modelKey || undefined,
      from: costQuery.from ? new Date(costQuery.from).toISOString() : undefined,
      to: costQuery.to ? new Date(costQuery.to).toISOString() : undefined,
    })
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载任务成本失败') }
}

async function loadPricing() {
  try { pricingHistory.value = (await listPricingVersions({ modelKey: pricingModel.value || undefined })).items || [] }
  catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载定价历史失败') }
}

onMounted(() => { load(); loadCosts() })
</script>

<template>
  <div class="page-stack" v-loading="loading">
    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">号池真实可用性</div>
        <div style="display: flex; gap: 8px">
          <el-button size="small" @click="runProbe('CONNECTION')">测连接</el-button>
          <el-button size="small" @click="runProbe('CATALOG')">测目录</el-button>
          <el-button size="small" @click="runProbe('ACCOUNT')">测账号</el-button>
          <el-button size="small" type="primary" @click="runProbe('OUTPUT')">最小真实输出</el-button>
        </div>
      </div>
      <div class="section-body">
        <el-descriptions v-if="health" :column="3" border size="small">
          <el-descriptions-item label="节点">{{ health.nodeRef }}</el-descriptions-item>
          <el-descriptions-item label="配置状态">{{ health.configured ? '已配置' : '未配置' }}</el-descriptions-item>
          <el-descriptions-item label="可用账号">{{ health.availableAccounts }}</el-descriptions-item>
          <el-descriptions-item label="连接层">{{ health.connection?.status || '—' }} <span v-if="health.connection">· {{ health.connection.latencyMs ?? '—' }}ms</span></el-descriptions-item>
          <el-descriptions-item label="目录层">{{ health.catalog?.status || '—' }}</el-descriptions-item>
          <el-descriptions-item label="真实输出">{{ health.outputLayer?.lastSuccessAt ? `最近成功 ${formatDateTime(health.outputLayer.lastSuccessAt)}` : '暂无成功记录' }}</el-descriptions-item>
        </el-descriptions>
        <el-form inline style="margin-top: 12px">
          <el-form-item label="探测类型">
            <el-select v-model="probeForm.kind" style="width: 140px">
              <el-option label="连接" value="CONNECTION" /><el-option label="目录" value="CATALOG" />
              <el-option label="账号" value="ACCOUNT" /><el-option label="真实输出" value="OUTPUT" />
            </el-select>
          </el-form-item>
          <el-form-item label="模型"><el-input v-model="probeForm.modelKey" style="width: 140px" /></el-form-item>
          <el-form-item label="能力"><el-input v-model="probeForm.capability" style="width: 100px" /></el-form-item>
          <el-form-item label="账号引用"><el-input v-model="probeForm.accountRef" style="width: 140px" /></el-form-item>
          <el-form-item><el-button type="primary" @click="runProbe()">立即探测</el-button></el-form-item>
        </el-form>
        <div v-if="probeResult" style="font-size: 13px">
          最近探测：{{ probeResult.status }} · {{ probeResult.layer }} · {{ probeResult.durationMs }}ms · 告警：{{ probeResult.evaluation?.alert ? '是' : '否' }}
        </div>
        <el-alert v-if="health?.accounts?.length" type="info" :closable="false" style="margin-top: 12px">
          <template #title>隔离的账号将在可用账号计数中排除，探测不会扣除用户积分。</template>
        </el-alert>
      </div>
    </div>

    <div class="surface-card">
      <div class="section-header"><div class="section-title">告警</div></div>
      <div class="section-body">
        <el-table :data="incidents" stripe>
          <el-table-column prop="fingerprint" label="指纹" min-width="260" />
          <el-table-column prop="state" label="状态" width="110" />
          <el-table-column label="最近发生" width="160"><template #default="{ row }">{{ formatDateTime(row.lastSeenAt) }}</template></el-table-column>
          <el-table-column label="静默至" width="160"><template #default="{ row }">{{ row.mutedUntil ? formatDateTime(row.mutedUntil) : '—' }}</template></el-table-column>
          <el-table-column label="操作" width="280">
            <template #default="{ row }">
              <el-button size="small" text @click="act(row, 'ISOLATE')">隔离</el-button>
              <el-button size="small" text @click="act(row, 'RETEST')">复测</el-button>
              <el-button size="small" text @click="act(row, 'MUTE')">静默</el-button>
              <el-button size="small" text @click="act(row, 'RESTORE')">恢复</el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>

    <div class="surface-card">
      <div class="section-header"><div class="section-title">模型定价历史</div></div>
      <div class="section-body">
        <el-form inline>
          <el-form-item label="模型键"><el-input v-model="pricingModel" style="width: 180px" /></el-form-item>
          <el-form-item><el-button @click="loadPricing">查询</el-button></el-form-item>
        </el-form>
        <el-table :data="pricingHistory" stripe size="small">
          <el-table-column prop="modelKey" label="模型" width="170" />
          <el-table-column prop="specKey" label="规格" width="120" />
          <el-table-column prop="capability" label="能力" width="110" />
          <el-table-column prop="credits" label="积分" width="90" />
          <el-table-column label="状态" width="110"><template #default="{ row }">{{ row.state }}</template></el-table-column>
          <el-table-column label="发布时间" width="160"><template #default="{ row }">{{ row.publishedAt ? formatDateTime(row.publishedAt) : '—' }}</template></el-table-column>
        </el-table>
      </div>
    </div>

    <div class="surface-card">
      <div class="section-header"><div class="section-title">任务成本与成功率</div></div>
      <div class="section-body">
        <el-form inline>
          <el-form-item label="模型"><el-input v-model="costQuery.modelKey" style="width: 160px" /></el-form-item>
          <el-form-item label="开始"><el-input v-model="costQuery.from" type="datetime-local" /></el-form-item>
          <el-form-item label="结束"><el-input v-model="costQuery.to" type="datetime-local" /></el-form-item>
          <el-form-item><el-button @click="loadCosts">查询</el-button></el-form-item>
        </el-form>
        <template v-if="taskCosts">
          <div style="font-size: 13px; margin-bottom: 8px">成本覆盖率 {{ ((taskCosts.coverage?.cost ?? 0) * 100).toFixed(1) }}% · 时长覆盖率 {{ ((taskCosts.coverage?.duration ?? 0) * 100).toFixed(1) }}%</div>
          <el-table :data="taskCosts.items || []" stripe size="small">
            <el-table-column prop="modelKey" label="模型" width="160" />
            <el-table-column prop="capability" label="能力" width="100" />
            <el-table-column prop="taskCount" label="任务数" width="80" />
            <el-table-column label="成功率" width="90"><template #default="{ row }">{{ row.successRate === null ? '—' : `${(row.successRate * 100).toFixed(1)}%` }}</template></el-table-column>
            <el-table-column prop="retryAttempts" label="重试" width="70" />
            <el-table-column label="P95" width="100"><template #default="{ row }">{{ row.p95Ms === null ? '—' : `${row.p95Ms}ms` }}</template></el-table-column>
            <el-table-column prop="costMicros" label="成本(micros)" width="130" />
            <el-table-column prop="unattributedCostMicros" label="无法归因" width="110" />
          </el-table>
        </template>
      </div>
    </div>
  </div>
</template>
