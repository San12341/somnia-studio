<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  createAdminRefund, getAdminOrder, getAdminRefund, listAdminOrders, listAdminRefunds, previewAction,
  previewAdminRefund, rejectAdminRefund, resolveAdminRefund, retryAdminFulfillment, submitAdminRefund,
  verifyAdminOrder, type AdminOrder, type AdminOrderDetail, type AdminRefund,
} from '@/api/commercial'
import { formatCurrencyCents, formatDateTime, formatJson } from '@/utils/format'

const activeTab = ref<'orders' | 'refunds'>('orders')
const loading = ref(false)
const orderFilters = reactive({ orderNo: '', outTradeNo: '', tradeNo: '', payState: '', refundState: '', latePaid: '' })
const orders = ref<AdminOrder[]>([])
const detailVisible = ref(false)
const orderDetail = ref<AdminOrderDetail | null>(null)
const refundFilters = reactive({ state: '', orderId: '' })
const refunds = ref<AdminRefund[]>([])
const refundDrawer = ref(false)
const refundDetail = ref<Record<string, unknown> | null>(null)
const createRefundVisible = ref(false)
const createRefundForm = reactive({ transactionId: '', reason: '' })
const resolveVisible = ref(false)
const resolveForm = reactive({ refundId: '', decision: 'REFUNDED' as 'REFUNDED' | 'REFUND_FAILED', evidenceRef: '', checkedAt: new Date().toISOString(), verifiedAmountFen: 5000, reason: '' })
const busy = ref(false)

const payStateLabel: Record<string, string> = { PENDING: '待支付', PAYING: '支付中', EXPIRED: '已过期', PAID: '已支付' }
const refundStateLabel: Record<string, string> = {
  NONE: '无', REQUESTED: '待确认', REJECTED: '已拒绝', HELD: '已冻结', REFUND_SUBMITTING: '提交中',
  REFUND_UNKNOWN: '结果未知', REFUNDED: '已退款', REFUND_FAILED: '退款失败',
}
const fulfillLabel: Record<string, string> = { NONE: '未履约', PENDING: '待发分', FULFILLED: '已到账', ERROR: '发分失败', BLOCKED: '已阻断', REVERSED: '已收回' }

function cleanQuery(source: Record<string, string | number>) {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== '' && value !== undefined))
}

async function loadOrders() {
  loading.value = true
  try {
    const res = await listAdminOrders(cleanQuery({ ...orderFilters, limit: 50 }))
    orders.value = res.items || []
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载订单失败')
  } finally {
    loading.value = false
  }
}

async function openOrder(row: AdminOrder) {
  detailVisible.value = true
  orderDetail.value = null
  try {
    orderDetail.value = await getAdminOrder(row.id)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载订单详情失败')
  }
}

async function verifyOrder() {
  if (!orderDetail.value) return
  busy.value = true
  try {
    await verifyAdminOrder(orderDetail.value.order.id)
    ElMessage.success('已登记核实支付')
    orderDetail.value = await getAdminOrder(orderDetail.value.order.id)
    await loadOrders()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '核实失败')
  } finally {
    busy.value = false
  }
}

async function retryFulfillment() {
  if (!orderDetail.value) return
  const detail = orderDetail.value
  try {
    const reason = await ElMessageBox.prompt(`重试订单 ${detail.order.orderNo} 的失败履约发分？`, '重试发分', {
      inputPlaceholder: '操作原因', confirmButtonText: '确认重试',
      inputValidator: (value) => Boolean(value && value.trim()) || '请填写操作原因',
    }).then(r => r.value)
    if (!reason) return
    const preview = await previewAction('fulfillment.retry', detail.order.id, detail.order.revision, { id: detail.order.id })
    await retryAdminFulfillment(detail.order.id, { previewId: preview.previewId, expectedRevision: detail.order.revision, reason })
    ElMessage.success('已重新排队发分')
    orderDetail.value = await getAdminOrder(detail.order.id)
    await loadOrders()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '重试失败')
  }
}

async function loadRefunds() {
  loading.value = true
  try {
    const res = await listAdminRefunds(cleanQuery({ ...refundFilters, limit: 50 }))
    refunds.value = res.items || []
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载退款失败')
  } finally {
    loading.value = false
  }
}

async function openRefund(row: AdminRefund | { id: string }) {
  refundDrawer.value = true
  refundDetail.value = null
  try {
    refundDetail.value = await getAdminRefund(row.id)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载退款详情失败')
  }
}

const refundCheckedAt = computed(() => {
  const refund = refundDetail.value?.refund as Record<string, unknown> | undefined
  return typeof refund?.checkedAt === 'string' ? refund.checkedAt : ''
})

function refundRecord(): { id: string; refundNo: string; state: string; revision: number; amountFen: number; reason: string; evidenceRef?: string | null } | null {
  const r = refundDetail.value?.refund as { id: string; refundNo: string; state: string; revision: number; amountFen: number; reason: string; evidenceRef?: string | null } | undefined
  return r || null
}

async function submitRefundFlow() {
  const r = refundRecord()
  if (!r) return
  busy.value = true
  try {
    const preview = await previewAdminRefund(r.id)
    const summary = preview.recoverable
      ? `退款单 ${preview.refundNo} 将原路退回 ${formatCurrencyCents(preview.amountFen)}，定向冻结 ${preview.holds.reduce((sum, h) => sum + h.credits, 0)} 积分。`
      : `可收回积分不足，缺口 ${preview.shortfallCredits} 积分，无法提交。`
    const reason = await ElMessageBox.prompt(summary, '提交原路退款', {
      inputPlaceholder: '确认原因', confirmButtonText: '确认提交',
      inputValidator: (value) => Boolean(value && value.trim()) || '请填写确认原因',
    }).then(res => res.value)
    if (!reason) return
    const res = await submitAdminRefund(r.id, { previewId: preview.previewId, expectedRevision: preview.revision, reason })
    ElMessage.success(`退款状态：${refundStateLabel[String((res as Record<string, unknown>).state)] || String((res as Record<string, unknown>).state)}`)
    refundDetail.value = await getAdminRefund(r.id)
    await loadRefunds()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '提交退款失败')
  } finally {
    busy.value = false
  }
}

async function rejectRefundFlow() {
  const r = refundRecord()
  if (!r) return
  try {
    const reason = await ElMessageBox.prompt(`拒绝退款申请 ${r.refundNo}？`, '拒绝退款', {
      inputPlaceholder: '拒绝原因', confirmButtonText: '确认拒绝',
      inputValidator: (value) => Boolean(value && value.trim()) || '请填写拒绝原因',
    }).then(res => res.value)
    if (!reason) return
    const preview = await previewAction('refund.reject', r.id, r.revision, { refundId: r.id })
    await rejectAdminRefund(r.id, { previewId: preview.previewId, expectedRevision: r.revision, reason })
    ElMessage.success('已拒绝退款申请')
    refundDetail.value = await getAdminRefund(r.id)
    await loadRefunds()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '拒绝失败')
  }
}

function openResolve() {
  const r = refundRecord()
  if (!r) return
  resolveForm.refundId = r.id
  resolveForm.decision = 'REFUNDED'
  resolveForm.verifiedAmountFen = r.amountFen
  resolveForm.evidenceRef = ''
  resolveForm.checkedAt = new Date().toISOString()
  resolveForm.reason = ''
  resolveVisible.value = true
}

async function resolveRefundFlow() {
  const r = refundRecord()
  if (!r) return
  if (!resolveForm.evidenceRef.trim() || !resolveForm.reason.trim()) return ElMessage.warning('请填写凭据引用与操作原因')
  busy.value = true
  try {
    const payload: Record<string, unknown> = {
      decision: resolveForm.decision, evidenceRef: resolveForm.evidenceRef.trim(), checkedAt: resolveForm.checkedAt,
      ...(resolveForm.decision === 'REFUNDED' || Number(resolveForm.verifiedAmountFen) > 0 ? { verifiedAmountFen: Number(resolveForm.verifiedAmountFen) } : {}),
    }
    const preview = await previewAction('refund.resolve', r.id, r.revision, payload)
    const res = await resolveAdminRefund(r.id, {
      decision: resolveForm.decision, evidenceRef: String(payload.evidenceRef), checkedAt: resolveForm.checkedAt,
      ...(payload.verifiedAmountFen !== undefined ? { verifiedAmountFen: Number(payload.verifiedAmountFen) } : {}),
      previewId: preview.previewId, expectedRevision: r.revision, reason: resolveForm.reason.trim(),
    })
    ElMessage.success(`退款已核实为 ${refundStateLabel[String((res as Record<string, unknown>).state)] || ''}`)
    resolveVisible.value = false
    refundDetail.value = await getAdminRefund(r.id)
    await loadRefunds()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '核实失败')
  } finally {
    busy.value = false
  }
}

async function createRefundFlow() {
  if (!createRefundForm.transactionId.trim() || !createRefundForm.reason.trim()) return ElMessage.warning('请填写交易号与原因')
  busy.value = true
  try {
    const transactionId = createRefundForm.transactionId.trim()
    const preview = await previewAction('refund.create', transactionId, 0, { transactionId })
    await createAdminRefund({ transactionId, previewId: preview.previewId, expectedRevision: 0, reason: createRefundForm.reason.trim() })
    ElMessage.success('已创建退款申请')
    createRefundVisible.value = false
    createRefundForm.transactionId = ''
    createRefundForm.reason = ''
    await loadRefunds()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '创建退款失败')
  } finally {
    busy.value = false
  }
}

function tabChange() {
  if (activeTab.value === 'orders') void loadOrders()
  else void loadRefunds()
}

onMounted(loadOrders)
</script>

<template>
  <div class="page-stack">
    <el-tabs v-model="activeTab" @tab-change="tabChange">
      <el-tab-pane label="订单" name="orders">
        <div class="page-stack">
          <div class="page-toolbar">
            <div class="page-toolbar-group">
              <el-input v-model="orderFilters.orderNo" size="small" placeholder="订单号" style="width: 150px" @keyup.enter="loadOrders" />
              <el-input v-model="orderFilters.outTradeNo" size="small" placeholder="商户单号" style="width: 160px" @keyup.enter="loadOrders" />
              <el-input v-model="orderFilters.tradeNo" size="small" placeholder="交易号" style="width: 140px" @keyup.enter="loadOrders" />
              <el-select v-model="orderFilters.payState" size="small" placeholder="支付状态" clearable style="width: 120px">
                <el-option v-for="(label, value) in payStateLabel" :key="value" :label="label" :value="value" />
              </el-select>
              <el-select v-model="orderFilters.refundState" size="small" placeholder="退款状态" clearable style="width: 130px">
                <el-option v-for="(label, value) in refundStateLabel" :key="value" :label="label" :value="value" />
              </el-select>
              <el-select v-model="orderFilters.latePaid" size="small" placeholder="晚到款" clearable style="width: 105px">
                <el-option label="晚到" value="true" />
                <el-option label="正常" value="false" />
              </el-select>
              <el-button size="small" type="primary" @click="loadOrders">查询</el-button>
              <el-button size="small" :icon="Refresh" @click="loadOrders">刷新</el-button>
            </div>
          </div>
          <div class="surface-card" v-loading="loading">
            <el-table :data="orders" stripe @row-click="openOrder">
              <el-table-column label="订单" min-width="200">
                <template #default="{ row }">
                  <div>{{ row.name }}</div>
                  <div class="mono-text">{{ row.orderNo }}</div>
                </template>
              </el-table-column>
              <el-table-column label="金额" width="110"><template #default="{ row }">{{ formatCurrencyCents(row.amountFen) }}</template></el-table-column>
              <el-table-column label="支付" width="100"><template #default="{ row }">{{ payStateLabel[row.payState] || row.payState }}</template></el-table-column>
              <el-table-column label="履约" width="110"><template #default="{ row }">{{ fulfillLabel[row.fulfillmentState] || row.fulfillmentState }}</template></el-table-column>
              <el-table-column label="退款" width="120">
                <template #default="{ row }"><el-tag size="small" :type="row.refundState === 'REFUNDED' ? 'success' : row.refundState === 'NONE' ? 'info' : 'warning'">{{ refundStateLabel[row.refundState] || row.refundState }}</el-tag></template>
              </el-table-column>
              <el-table-column label="晚到" width="80"><template #default="{ row }">{{ row.latePaid ? '是' : '否' }}</template></el-table-column>
              <el-table-column label="到期" width="170"><template #default="{ row }">{{ formatDateTime(row.expiresAt) }}</template></el-table-column>
            </el-table>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="退款" name="refunds">
        <div class="page-stack">
          <div class="page-toolbar">
            <div class="page-toolbar-group">
              <el-select v-model="refundFilters.state" size="small" placeholder="退款状态" clearable style="width: 140px">
                <el-option v-for="(label, value) in refundStateLabel" :key="value" :label="label" :value="value" />
              </el-select>
              <el-input v-model="refundFilters.orderId" size="small" placeholder="订单 ID" style="width: 200px" @keyup.enter="loadRefunds" />
              <el-button size="small" type="primary" @click="loadRefunds">查询</el-button>
              <el-button size="small" :icon="Refresh" @click="loadRefunds">刷新</el-button>
            </div>
            <el-button size="small" type="primary" plain @click="createRefundVisible = true">按交易新建退款</el-button>
          </div>
          <div class="surface-card" v-loading="loading">
            <el-table :data="refunds" stripe @row-click="openRefund">
              <el-table-column label="退款单" min-width="190">
                <template #default="{ row }"><div class="mono-text">{{ row.refundNo }}</div><div class="kpi-card__meta">{{ row.orderNo }}</div></template>
              </el-table-column>
              <el-table-column label="金额" width="110"><template #default="{ row }">{{ formatCurrencyCents(row.amountFen) }}</template></el-table-column>
              <el-table-column label="状态" width="120"><template #default="{ row }"><el-tag size="small" :type="row.state === 'REFUNDED' ? 'success' : row.state === 'REFUND_UNKNOWN' ? 'danger' : 'warning'">{{ refundStateLabel[row.state] || row.state }}</el-tag></template></el-table-column>
              <el-table-column label="原因" min-width="180" show-overflow-tooltip prop="reason" />
              <el-table-column label="提交时间" width="170"><template #default="{ row }">{{ formatDateTime(row.submittedAt || row.createdAt) }}</template></el-table-column>
              <el-table-column label="确认时间" width="170"><template #default="{ row }">{{ formatDateTime(row.confirmedAt) }}</template></el-table-column>
            </el-table>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>

    <el-drawer v-model="detailVisible" title="订单详情" size="720px">
      <div v-if="orderDetail" class="page-stack">
        <div class="surface-card">
          <div class="section-header">
            <div class="section-title">{{ orderDetail.order.name }} <span class="mono-text">{{ orderDetail.order.orderNo }}</span></div>
            <div class="page-toolbar-group">
              <el-button size="small" :loading="busy" @click="verifyOrder">核实支付</el-button>
              <el-button v-if="orderDetail.order.fulfillmentState === 'ERROR'" size="small" type="warning" :loading="busy" @click="retryFulfillment">重试发分</el-button>
            </div>
          </div>
          <div class="section-body">
            <el-descriptions :column="3" border size="small">
              <el-descriptions-item label="应付">{{ formatCurrencyCents(orderDetail.order.amountFen) }}</el-descriptions-item>
              <el-descriptions-item label="支付方式">{{ orderDetail.order.type }}</el-descriptions-item>
              <el-descriptions-item label="支付状态">{{ payStateLabel[orderDetail.order.payState] || orderDetail.order.payState }}</el-descriptions-item>
              <el-descriptions-item label="履约">{{ fulfillLabel[orderDetail.order.fulfillmentState] || orderDetail.order.fulfillmentState }}</el-descriptions-item>
              <el-descriptions-item label="退款">{{ refundStateLabel[orderDetail.order.refundState] || orderDetail.order.refundState }}</el-descriptions-item>
              <el-descriptions-item label="晚到款">{{ orderDetail.order.latePaid ? '是' : '否' }}</el-descriptions-item>
              <el-descriptions-item label="支付时间">{{ formatDateTime(orderDetail.order.paidAt) }}</el-descriptions-item>
              <el-descriptions-item label="到账时间">{{ formatDateTime(orderDetail.order.creditedAt) }}</el-descriptions-item>
              <el-descriptions-item label="版本">v{{ orderDetail.order.revision }}</el-descriptions-item>
            </el-descriptions>
          </div>
        </div>
        <div class="surface-card">
          <div class="section-header"><div class="section-title">支付尝试</div></div>
          <el-table :data="orderDetail.attempts" size="small" stripe>
            <el-table-column prop="outTradeNo" label="商户单号" min-width="160" />
            <el-table-column prop="mode" label="模式" width="75" />
            <el-table-column prop="state" label="状态" width="105" />
            <el-table-column prop="expectedTradeNo" label="绑定交易号" width="120" />
            <el-table-column label="创建" width="160"><template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template></el-table-column>
          </el-table>
          <div class="section-header"><div class="section-title">收款事实</div></div>
          <el-table :data="orderDetail.transactions" size="small" stripe>
            <el-table-column prop="tradeNo" label="交易号" min-width="140" />
            <el-table-column label="金额" width="100"><template #default="{ row }">{{ formatCurrencyCents(row.amountFen) }}</template></el-table-column>
            <el-table-column label="主收款" width="85"><template #default="{ row }">{{ row.isPrimary ? '是' : '否' }}</template></el-table-column>
            <el-table-column prop="timeSource" label="时间来源" width="150" />
            <el-table-column label="支付时间" width="165"><template #default="{ row }">{{ formatDateTime(row.paidAt) }}</template></el-table-column>
          </el-table>
          <div class="section-header"><div class="section-title">履约与批次</div></div>
          <el-table :data="orderDetail.fulfillments" size="small" stripe>
            <el-table-column prop="benefitKey" label="权益项" width="100" />
            <el-table-column prop="credits" label="积分" width="90" />
            <el-table-column prop="state" label="状态" width="105" />
            <el-table-column prop="attempts" label="重试" width="70" />
            <el-table-column prop="safeCode" label="安全码" min-width="130" />
            <el-table-column prop="batchId" label="批次" min-width="160" />
          </el-table>
          <div v-if="orderDetail.refunds.length" class="section-header"><div class="section-title">退款记录</div></div>
          <el-table v-if="orderDetail.refunds.length" :data="orderDetail.refunds" size="small" stripe>
            <el-table-column prop="refundNo" label="退款单" min-width="180" />
            <el-table-column label="金额" width="100"><template #default="{ row }">{{ formatCurrencyCents(row.amountFen) }}</template></el-table-column>
            <el-table-column prop="state" label="状态" width="120" />
            <el-table-column label="确认" width="160"><template #default="{ row }">{{ formatDateTime(row.confirmedAt) }}</template></el-table-column>
            <el-table-column label="操作" width="90"><template #default="{ row }"><el-button link size="small" type="primary" @click="openRefund(row)">详情</el-button></template></el-table-column>
          </el-table>
          <div v-if="orderDetail.cases.length" class="section-header"><div class="section-title">差异案件</div></div>
          <el-table v-if="orderDetail.cases.length" :data="orderDetail.cases" size="small" stripe>
            <el-table-column prop="kind" label="类型" min-width="180" />
            <el-table-column prop="state" label="状态" width="120" />
            <el-table-column label="差额" width="100"><template #default="{ row }">{{ formatCurrencyCents(row.deltaFen) }}</template></el-table-column>
            <el-table-column prop="objectRef" label="对象" min-width="140" />
          </el-table>
          <div class="section-header"><div class="section-title">时间线</div></div>
          <div class="section-body">
            <el-timeline>
              <el-timeline-item v-for="(item, idx) in orderDetail.timeline" :key="idx" :timestamp="formatDateTime(item.at)">
                {{ item.kind }} · {{ item.summary }}
              </el-timeline-item>
            </el-timeline>
          </div>
        </div>
      </div>
    </el-drawer>

    <el-drawer v-model="refundDrawer" title="退款详情" size="680px">
      <div v-if="refundDetail" class="page-stack">
        <div class="surface-card">
          <div class="section-header">
            <div class="section-title">{{ refundRecord()?.refundNo }} <el-tag size="small" style="margin-left: 8px">{{ refundStateLabel[refundRecord()?.state || ''] || refundRecord()?.state }}</el-tag></div>
            <div class="page-toolbar-group">
              <template v-if="refundRecord()?.state === 'REQUESTED'">
                <el-button size="small" type="primary" :loading="busy" @click="submitRefundFlow">预览并提交</el-button>
                <el-button size="small" type="danger" plain @click="rejectRefundFlow">拒绝</el-button>
              </template>
              <el-button v-if="refundRecord()?.state === 'REFUND_UNKNOWN'" size="small" type="warning" @click="openResolve">人工核实终态</el-button>
            </div>
          </div>
          <div class="section-body">
            <el-descriptions :column="2" border size="small">
              <el-descriptions-item label="金额">{{ formatCurrencyCents(refundRecord()?.amountFen) }}</el-descriptions-item>
              <el-descriptions-item label="状态">{{ refundStateLabel[refundRecord()?.state || ''] || refundRecord()?.state }}</el-descriptions-item>
              <el-descriptions-item label="原因" :span="2">{{ refundRecord()?.reason }}</el-descriptions-item>
              <el-descriptions-item label="凭据引用" :span="2">{{ refundRecord()?.evidenceRef || '—' }}</el-descriptions-item>
              <el-descriptions-item label="版本">v{{ refundRecord()?.revision }}</el-descriptions-item>
              <el-descriptions-item label="核实时间">{{ formatDateTime(refundCheckedAt) }}</el-descriptions-item>
            </el-descriptions>
          </div>
        </div>
        <div class="surface-card">
          <div class="section-header"><div class="section-title">定向冻结批次</div></div>
          <el-table :data="(refundDetail.holds as Array<Record<string, unknown>>) || []" size="small" stripe>
            <el-table-column prop="batchId" label="批次" min-width="180" />
            <el-table-column prop="credits" label="冻结积分" width="95" />
            <el-table-column prop="sourceType" label="来源" width="130" />
            <el-table-column prop="remainingAmount" label="剩余" width="80" />
            <el-table-column prop="reservedAmount" label="冻结" width="80" />
            <el-table-column label="结算流水" min-width="160"><template #default="{ row }"><span class="mono-text">{{ row.settlementId || '—' }}</span></template></el-table-column>
          </el-table>
        </div>
        <div class="surface-card">
          <div class="section-header"><div class="section-title">审计时间线</div></div>
          <div class="section-body">
            <el-timeline>
              <el-timeline-item v-for="(item, idx) in ((refundDetail.timeline as Array<Record<string, unknown>>) || [])" :key="idx" :timestamp="formatDateTime(String(item.at || ''))">
                <div>{{ item.action }} · {{ item.reason }}</div>
                <pre class="json-viewer">{{ formatJson({ before: item.before, after: item.after }) }}</pre>
              </el-timeline-item>
            </el-timeline>
          </div>
        </div>
      </div>
    </el-drawer>

    <el-dialog v-model="createRefundVisible" title="按交易新建退款" width="480px">
      <el-form label-width="90px">
        <el-form-item label="交易 ID"><el-input v-model="createRefundForm.transactionId" placeholder="payment_transactions.id" /></el-form-item>
        <el-form-item label="原因"><el-input v-model="createRefundForm.reason" placeholder="例如：用户申请整单原路退款" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createRefundVisible = false">取消</el-button>
        <el-button type="primary" :loading="busy" @click="createRefundFlow">创建申请</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="resolveVisible" title="人工核实退款终态" width="520px">
      <el-form label-width="110px">
        <el-form-item label="核实结论">
          <el-radio-group v-model="resolveForm.decision">
            <el-radio value="REFUNDED">商户后台已全额退款</el-radio>
            <el-radio value="REFUND_FAILED">商户后台确认未出款</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="核实金额（分）"><el-input-number v-model="resolveForm.verifiedAmountFen" :min="0" :max="2147483647" /></el-form-item>
        <el-form-item label="凭据引用"><el-input v-model="resolveForm.evidenceRef" placeholder="商户后台截图/流水编号" /></el-form-item>
        <el-form-item label="核实时间"><el-input v-model="resolveForm.checkedAt" /></el-form-item>
        <el-form-item label="操作原因"><el-input v-model="resolveForm.reason" placeholder="核实说明" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="resolveVisible = false">取消</el-button>
        <el-button type="primary" :loading="busy" @click="resolveRefundFlow">确认核实结果</el-button>
      </template>
    </el-dialog>
  </div>
</template>
