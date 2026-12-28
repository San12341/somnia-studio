<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { Refresh, UploadFilled } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox, type UploadFile } from 'element-plus'
import {
  applyCaseAction, createReconciliationRun, getReconciliationCase, getReconciliationRun,
  listReconciliationCases, listReconciliationRuns, previewAction, previewReconciliationCsv, recordSettlement,
  type ReconciliationCase, type ReconciliationRun,
} from '@/api/commercial'
import { formatCurrencyCents, formatDateTime, formatJson, formatNumber } from '@/utils/format'

const activeTab = ref<'runs' | 'cases'>('runs')
const loading = ref(false)
const runs = ref<ReconciliationRun[]>([])
const selectedRun = ref<Record<string, any> | null>(null)
const queryForm = reactive({ merchantRef: 'zpay:1001', states: ['PAID', 'PAYING', 'EXPIRED'] as string[], types: ['alipay', 'wxpay'] as string[], hours: 24 })
const csvForm = reactive({ merchantRef: 'zpay:1001', businessDate: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }), timezone: 'Asia/Shanghai', encoding: 'utf8', mappingVersion: 'zpay-v1' })
const csvFile = ref<File | null>(null)
const importPreview = ref<Record<string, any> | null>(null)
const settlementForm = reactive({ batchRef: '', creditedAt: '', netFen: 0, evidenceRef: '' })
const cases = ref<ReconciliationCase[]>([])
const caseFilters = reactive({ state: '', kind: '' })
const caseDrawer = ref(false)
const caseDetail = ref<Record<string, any> | null>(null)
const caseActionForm = reactive({ action: 'ADD_EVIDENCE', evidenceRef: '', reason: '' })
const saving = ref(false)

const payStateOptions = ['PENDING', 'PAYING', 'EXPIRED', 'PAID']
const caseActions = [
  { value: 'VERIFY', label: '核实支付' }, { value: 'RETRY_GRANT', label: '重试发分' }, { value: 'OPEN_REFUND', label: '创建退款申请' },
  { value: 'RECORD_EXTERNAL_REFUND', label: '登记账外退款' }, { value: 'ADD_EVIDENCE', label: '补充证据' }, { value: 'RECHECK', label: '复核确认' },
]
const caseStateLabel: Record<string, string> = { OPEN: '待处理', INVESTIGATING: '核查中', RESOLVED: '已处理', RECHECKED: '已复核' }

async function loadRuns() {
  loading.value = true
  try {
    const res = await listReconciliationRuns()
    runs.value = res.items || []
    if (!selectedRun.value && runs.value.length) await openRun(runs.value[0])
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载对账任务失败') } finally { loading.value = false }
}

async function openRun(run: ReconciliationRun) {
  try {
    selectedRun.value = await getReconciliationRun(run.id) as Record<string, any>
    const totals = (selectedRun.value.run?.totals || {}) as Record<string, number | boolean | null>
    settlementForm.netFen = typeof totals.netFen === 'number' ? totals.netFen : 0
    settlementForm.batchRef = ''
    settlementForm.creditedAt = new Date().toISOString()
    settlementForm.evidenceRef = ''
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载对账详情失败') }
}

async function createQueryRun() {
  saving.value = true
  try {
    const to = new Date()
    const from = new Date(Date.now() - queryForm.hours * 3_600_000)
    const res = await createReconciliationRun({
      mode: 'QUERY', merchantRef: queryForm.merchantRef.trim(), from: from.toISOString(), to: to.toISOString(),
      ...(queryForm.states.length ? { states: queryForm.states } : {}),
      ...(queryForm.types.length ? { types: queryForm.types } : {}),
    })
    ElMessage.success(`已入队查单任务 ${res.id.slice(0, 8)}`)
    await loadRuns()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '创建查单任务失败') } finally { saving.value = false }
}

function onCsvChange(file: UploadFile) {
  csvFile.value = file.raw || null
  importPreview.value = null
}

async function previewCsv() {
  if (!csvFile.value) return ElMessage.warning('请选择 CSV 文件')
  saving.value = true
  try {
    const form = new FormData()
    form.append('file', csvFile.value)
    form.append('merchantRef', csvForm.merchantRef.trim())
    form.append('businessDate', csvForm.businessDate)
    form.append('timezone', csvForm.timezone)
    form.append('encoding', csvForm.encoding)
    form.append('mappingVersion', csvForm.mappingVersion)
    importPreview.value = await previewReconciliationCsv(form) as Record<string, any>
    ElMessage.success('CSV 已解析')
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : 'CSV 预览失败') } finally { saving.value = false }
}

async function createCsvRun() {
  const preview = importPreview.value
  if (!preview) return ElMessage.warning('请先预览 CSV')
  const totals = (preview.totals || {}) as Record<string, number>
  if (Number(totals.invalidRows || 0) > 0 || Number(totals.duplicateRows || 0) > 0) return ElMessage.warning('存在错误或重复行，不能确认导入')
  saving.value = true
  try {
    const res = await createReconciliationRun({ mode: 'CSV', importId: String(preview.importId) })
    ElMessage.success(`已创建 CSV 对账任务 ${res.id.slice(0, 8)}`)
    importPreview.value = null
    await loadRuns()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '创建对账任务失败') } finally { saving.value = false }
}

async function submitSettlement() {
  const run = selectedRun.value?.run as ReconciliationRun | undefined
  if (!run) return
  if (!settlementForm.batchRef.trim() || !settlementForm.evidenceRef.trim()) return ElMessage.warning('请填写批次号与凭据引用')
  saving.value = true
  try {
    const payload = { batchRef: settlementForm.batchRef.trim(), creditedAt: settlementForm.creditedAt || new Date().toISOString(), netFen: Number(settlementForm.netFen), evidenceRef: settlementForm.evidenceRef.trim() }
    const reason = await ElMessageBox.prompt(`登记银行结算 ${payload.batchRef} · ${formatCurrencyCents(payload.netFen)}？`, '登记结算', {
      inputPlaceholder: '操作原因', confirmButtonText: '确认登记',
      inputValidator: (value) => Boolean(value && value.trim()) || '请填写操作原因',
    }).then(res => res.value)
    if (!reason) return
    const preview = await previewAction('reconciliation.settlement', run.id, 0, payload)
    const res = await recordSettlement(run.id, { ...payload, previewId: preview.previewId, expectedRevision: 0, reason })
    const status = String((res as Record<string, unknown>).status || '')
    ElMessage.success(`结算已登记：${status}`)
    await openRun(run)
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '登记结算失败')
  } finally { saving.value = false }
}

async function loadCases() {
  loading.value = true
  try {
    const res = await listReconciliationCases({ ...Object.fromEntries(Object.entries(caseFilters).filter(([, v]) => v !== '')), limit: 50 })
    cases.value = res.items || []
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载差异案件失败') } finally { loading.value = false }
}

async function openCase(row: ReconciliationCase) {
  caseDrawer.value = true
  caseDetail.value = null
  try {
    caseDetail.value = await getReconciliationCase(row.id) as Record<string, any>
    caseActionForm.action = 'ADD_EVIDENCE'
    caseActionForm.evidenceRef = ''
    caseActionForm.reason = ''
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载案件详情失败') }
}

async function submitCaseAction() {
  const kase = caseDetail.value?.case as ReconciliationCase | undefined
  if (!kase) return
  if (!caseActionForm.reason.trim()) return ElMessage.warning('请填写处理原因')
  if (['RECORD_EXTERNAL_REFUND', 'ADD_EVIDENCE', 'RECHECK'].includes(caseActionForm.action) && !caseActionForm.evidenceRef.trim()) return ElMessage.warning('请填写凭据引用')
  saving.value = true
  try {
    const payload = { action: caseActionForm.action, evidenceRef: caseActionForm.evidenceRef.trim() }
    const preview = await previewAction('case.action', kase.id, kase.revision, payload)
    await applyCaseAction(kase.id, { ...payload, previewId: preview.previewId, expectedRevision: kase.revision, reason: caseActionForm.reason.trim() })
    ElMessage.success('处置已记录')
    caseDetail.value = await getReconciliationCase(kase.id) as Record<string, any>
    await loadCases()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '提交处置失败') } finally { saving.value = false }
}

function tabChange() {
  if (activeTab.value === 'runs') void loadRuns()
  else void loadCases()
}

onMounted(loadRuns)
</script>

<template>
  <div class="page-stack">
    <el-tabs v-model="activeTab" @tab-change="tabChange">
      <el-tab-pane label="对账运行" name="runs">
        <div class="page-stack">
          <div class="grid-two">
            <div class="surface-card">
              <div class="section-header"><div class="section-title">批量查单</div></div>
              <div class="section-body">
                <el-form label-width="96px" size="small">
                  <el-form-item label="商户引用"><el-input v-model="queryForm.merchantRef" placeholder="zpay:1001" /></el-form-item>
                  <el-form-item label="时间范围">
                    <el-select v-model="queryForm.hours" style="width: 130px">
                      <el-option label="最近 24 小时" :value="24" /><el-option label="最近 3 天" :value="72" /><el-option label="最近 7 天" :value="168" />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="订单状态">
                    <el-select v-model="queryForm.states" multiple collapse-tags style="width: 100%">
                      <el-option v-for="state in payStateOptions" :key="state" :label="state" :value="state" />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="支付方式">
                    <el-select v-model="queryForm.types" multiple style="width: 100%">
                      <el-option label="支付宝" value="alipay" /><el-option label="微信支付" value="wxpay" />
                    </el-select>
                  </el-form-item>
                  <el-form-item>
                    <el-button type="primary" :loading="saving" @click="createQueryRun">创建查单任务</el-button>
                  </el-form-item>
                </el-form>
              </div>
            </div>

            <div class="surface-card">
              <div class="section-header"><div class="section-title">商户 CSV 导入</div></div>
              <div class="section-body page-stack">
                <el-form label-width="96px" size="small">
                  <el-form-item label="商户引用"><el-input v-model="csvForm.merchantRef" /></el-form-item>
                  <el-form-item label="业务日期"><el-input v-model="csvForm.businessDate" placeholder="YYYY-MM-DD" /></el-form-item>
                  <el-form-item label="时区"><el-input v-model="csvForm.timezone" /></el-form-item>
                  <el-form-item label="编码">
                    <el-select v-model="csvForm.encoding" style="width: 130px"><el-option label="UTF-8" value="utf8" /><el-option label="GB18030" value="gb18030" /></el-select>
                  </el-form-item>
                  <el-form-item label="映射版本"><el-input v-model="csvForm.mappingVersion" /></el-form-item>
                  <el-form-item label="CSV 文件">
                    <el-upload :auto-upload="false" :limit="1" :on-change="onCsvChange" :on-remove="() => { csvFile = null }" accept=".csv,text/csv">
                      <el-button :icon="UploadFilled">选择 CSV</el-button>
                    </el-upload>
                  </el-form-item>
                  <el-form-item>
                    <el-button type="primary" :loading="saving" @click="previewCsv">预览校验</el-button>
                    <el-button type="success" :disabled="!importPreview" :loading="saving" @click="createCsvRun">确认导入</el-button>
                  </el-form-item>
                </el-form>
                <template v-if="importPreview">
                  <el-descriptions :column="3" border size="small">
                    <el-descriptions-item label="有效行">{{ importPreview.totals?.validRows ?? 0 }}</el-descriptions-item>
                    <el-descriptions-item label="错误行">{{ importPreview.totals?.invalidRows ?? 0 }}</el-descriptions-item>
                    <el-descriptions-item label="重复行">{{ importPreview.totals?.duplicateRows ?? 0 }}</el-descriptions-item>
                    <el-descriptions-item label="实收">{{ formatCurrencyCents(importPreview.totals?.receivedFen) }}</el-descriptions-item>
                    <el-descriptions-item label="退款">{{ formatCurrencyCents(importPreview.totals?.refundFen) }}</el-descriptions-item>
                    <el-descriptions-item label="手续费">{{ importPreview.totals?.feeComplete ? formatCurrencyCents(importPreview.totals?.feeFen) : '未知' }}</el-descriptions-item>
                    <el-descriptions-item label="净额">{{ importPreview.totals?.netFen === null ? '未核完' : formatCurrencyCents(importPreview.totals?.netFen) }}</el-descriptions-item>
                    <el-descriptions-item label="摘要" :span="2"><span class="mono-text">{{ String(importPreview.digest || '').slice(0, 24) }}…</span></el-descriptions-item>
                  </el-descriptions>
                  <el-table v-if="(importPreview.sample || []).length" :data="importPreview.sample" size="small" stripe>
                    <el-table-column prop="rowNo" label="行" width="60" />
                    <el-table-column prop="outTradeNo" label="商户单号" min-width="120" />
                    <el-table-column prop="tradeNo" label="交易号" min-width="100" />
                    <el-table-column prop="type" label="方式" width="80" />
                    <el-table-column prop="money" label="金额" width="90" />
                    <el-table-column prop="status" label="状态" width="70" />
                    <el-table-column prop="fee" label="手续费" width="90" />
                  </el-table>
                  <el-table v-if="(importPreview.invalidRows || []).length" :data="importPreview.invalidRows" size="small" stripe>
                    <el-table-column prop="rowNo" label="行" width="70" />
                    <el-table-column prop="code" label="错误码" width="200" />
                    <el-table-column prop="message" label="说明" />
                  </el-table>
                </template>
              </div>
            </div>
          </div>

          <div class="surface-card">
            <div class="section-header">
              <div class="section-title">对账任务</div>
              <el-button size="small" :icon="Refresh" @click="loadRuns">刷新</el-button>
            </div>
            <el-table :data="runs" stripe v-loading="loading" highlight-current-row @row-click="openRun">
              <el-table-column label="任务" min-width="190"><template #default="{ row }"><div class="mono-text">{{ row.id.slice(0, 8) }}</div><div class="kpi-card__meta">{{ row.merchantRef }}</div></template></el-table-column>
              <el-table-column prop="mode" label="模式" width="90" />
              <el-table-column label="状态" width="100"><template #default="{ row }"><el-tag size="small" :type="row.state === 'COMPLETED' ? 'success' : row.state === 'FAILED' ? 'danger' : 'warning'">{{ row.state }}</el-tag></template></el-table-column>
              <el-table-column label="匹配/差异" width="150"><template #default="{ row }">{{ formatNumber(row.totals?.matchedRows ?? row.totals?.matched ?? 0) }} / {{ formatNumber(row.totals?.cases ?? row.totals?.caseRows ?? 0) }}</template></el-table-column>
              <el-table-column label="净额" width="120"><template #default="{ row }">{{ row.totals?.netFen === null || row.totals?.netFen === undefined ? '—' : formatCurrencyCents(Number(row.totals.netFen)) }}</template></el-table-column>
              <el-table-column label="创建时间" width="170"><template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template></el-table-column>
            </el-table>
          </div>

          <div v-if="selectedRun" class="surface-card">
            <div class="section-header">
              <div class="section-title">任务详情 <span class="mono-text">{{ String(selectedRun.run?.id || '').slice(0, 8) }}</span></div>
              <el-tag size="small">{{ selectedRun.run?.state }}</el-tag>
            </div>
            <div class="section-body page-stack">
              <el-descriptions :column="4" border size="small">
                <el-descriptions-item label="模式">{{ selectedRun.run?.mode }}</el-descriptions-item>
                <el-descriptions-item label="起始">{{ formatDateTime(selectedRun.run?.startsAt) }}</el-descriptions-item>
                <el-descriptions-item label="结束">{{ formatDateTime(selectedRun.run?.endsAt) }}</el-descriptions-item>
                <el-descriptions-item label="净额">{{ selectedRun.run?.totals?.netFen === null || selectedRun.run?.totals?.netFen === undefined ? '—' : formatCurrencyCents(Number(selectedRun.run.totals.netFen)) }}</el-descriptions-item>
              </el-descriptions>
              <pre class="json-viewer">{{ formatJson({ totals: selectedRun.run?.totals, coverage: selectedRun.run?.coverage }) }}</pre>
              <el-table :data="selectedRun.rows || []" size="small" stripe max-height="320">
                <el-table-column prop="rowNo" label="行" width="60" />
                <el-table-column prop="outTradeNo" label="商户单号" min-width="130" />
                <el-table-column prop="tradeNo" label="交易号" min-width="110" />
                <el-table-column prop="status" label="渠道状态" width="130" />
                <el-table-column prop="result" label="结果" width="120" />
                <el-table-column label="金额" width="100"><template #default="{ row }">{{ row.amountFen === null ? '—' : formatCurrencyCents(row.amountFen) }}</template></el-table-column>
              </el-table>
              <el-table v-if="(selectedRun.findings || []).length" :data="selectedRun.findings" size="small" stripe>
                <el-table-column prop="kind" label="差异类型" min-width="190" />
                <el-table-column prop="state" label="状态" width="120" />
                <el-table-column prop="caseId" label="案件 ID" min-width="160" />
                <el-table-column label="差额" width="100"><template #default="{ row }">{{ row.deltaFen === null ? '—' : formatCurrencyCents(row.deltaFen) }}</template></el-table-column>
              </el-table>
              <div class="surface-card">
                <div class="section-header"><div class="section-title">银行结算登记</div></div>
                <div class="section-body">
                  <el-form inline size="small">
                    <el-form-item label="批次号"><el-input v-model="settlementForm.batchRef" placeholder="ZPAY-BATCH-..." /></el-form-item>
                    <el-form-item label="到账时间"><el-input v-model="settlementForm.creditedAt" placeholder="ISO 时间" style="width: 210px" /></el-form-item>
                    <el-form-item label="净额（分）"><el-input-number v-model="settlementForm.netFen" /></el-form-item>
                    <el-form-item label="凭据引用"><el-input v-model="settlementForm.evidenceRef" placeholder="银行流水号" /></el-form-item>
                    <el-form-item><el-button type="primary" :loading="saving" @click="submitSettlement">登记结算</el-button></el-form-item>
                  </el-form>
                </div>
              </div>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="差异案件" name="cases">
        <div class="page-stack">
          <div class="page-toolbar">
            <div class="page-toolbar-group">
              <el-select v-model="caseFilters.state" size="small" placeholder="状态" clearable style="width: 130px">
                <el-option v-for="(label, value) in caseStateLabel" :key="value" :label="label" :value="value" />
              </el-select>
              <el-input v-model="caseFilters.kind" size="small" placeholder="差异类型" style="width: 180px" @keyup.enter="loadCases" />
              <el-button size="small" type="primary" @click="loadCases">查询</el-button>
              <el-button size="small" :icon="Refresh" @click="loadCases">刷新</el-button>
            </div>
          </div>
          <div class="surface-card" v-loading="loading">
            <el-table :data="cases" stripe @row-click="openCase">
              <el-table-column prop="kind" label="类型" min-width="200" />
              <el-table-column label="对象" min-width="150"><template #default="{ row }"><span class="mono-text">{{ row.objectRef }}</span></template></el-table-column>
              <el-table-column label="订单" min-width="150"><template #default="{ row }"><span class="mono-text">{{ row.orderId || '—' }}</span></template></el-table-column>
              <el-table-column label="状态" width="110"><template #default="{ row }"><el-tag size="small" :type="row.state === 'OPEN' ? 'danger' : row.state === 'RESOLVED' ? 'success' : 'warning'">{{ caseStateLabel[row.state] || row.state }}</el-tag></template></el-table-column>
              <el-table-column label="差额" width="110"><template #default="{ row }">{{ row.deltaFen === null ? '—' : formatCurrencyCents(row.deltaFen) }}</template></el-table-column>
              <el-table-column label="更新时间" width="170"><template #default="{ row }">{{ formatDateTime(row.updatedAt) }}</template></el-table-column>
            </el-table>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>

    <el-drawer v-model="caseDrawer" title="差异案件详情" size="640px">
      <div v-if="caseDetail" class="page-stack">
        <div class="surface-card">
          <div class="section-header">
            <div class="section-title">{{ caseDetail.case.kind }} <el-tag size="small">{{ caseStateLabel[caseDetail.case.state] || caseDetail.case.state }}</el-tag></div>
          </div>
          <div class="section-body">
            <el-descriptions :column="2" border size="small">
              <el-descriptions-item label="案件键" :span="2"><span class="mono-text">{{ caseDetail.case.caseKey }}</span></el-descriptions-item>
              <el-descriptions-item label="对象">{{ caseDetail.case.objectRef }}</el-descriptions-item>
              <el-descriptions-item label="订单">{{ caseDetail.case.orderId || '—' }}</el-descriptions-item>
              <el-descriptions-item label="差额">{{ caseDetail.case.deltaFen === null ? '—' : formatCurrencyCents(caseDetail.case.deltaFen) }}</el-descriptions-item>
              <el-descriptions-item label="凭据">{{ caseDetail.case.evidenceRef || '—' }}</el-descriptions-item>
            </el-descriptions>
          </div>
        </div>
        <div class="surface-card">
          <div class="section-header"><div class="section-title">处置操作</div></div>
          <div class="section-body">
            <el-form label-width="96px" size="small">
              <el-form-item label="动作">
                <el-select v-model="caseActionForm.action" style="width: 190px">
                  <el-option v-for="action in caseActions" :key="action.value" :label="action.label" :value="action.value" />
                </el-select>
              </el-form-item>
              <el-form-item label="凭据引用"><el-input v-model="caseActionForm.evidenceRef" placeholder="商户后台截图/流水编号" /></el-form-item>
              <el-form-item label="处理原因"><el-input v-model="caseActionForm.reason" placeholder="必填" /></el-form-item>
              <el-form-item><el-button type="primary" :loading="saving" @click="submitCaseAction">确认处置</el-button></el-form-item>
            </el-form>
          </div>
        </div>
        <div class="surface-card">
          <div class="section-header"><div class="section-title">发现记录</div></div>
          <div class="section-body page-stack">
            <div v-for="(finding, idx) in caseDetail.findings || []" :key="idx">
              <div class="kpi-card__meta">{{ finding.runId }} · {{ formatDateTime(finding.createdAt) }}</div>
              <pre class="json-viewer">{{ formatJson(finding.observed) }}</pre>
            </div>
          </div>
        </div>
      </div>
    </el-drawer>
  </div>
</template>

<style scoped>
.grid-two { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; align-items: start; }
</style>
