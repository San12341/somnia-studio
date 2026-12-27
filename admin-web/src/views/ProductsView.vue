<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { Plus, Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  createAdminProduct, listAdminProducts, offlineAdminProduct, previewAction, publishAdminProduct,
  type AdminProduct,
} from '@/api/commercial'
import { formatCurrencyCents } from '@/utils/format'

const loading = ref(false)
const saving = ref(false)
const generating = ref(false)
const products = ref<AdminProduct[]>([])
const dialogVisible = ref(false)
const form = reactive({
  sku: '', name: '', priceFen: 5000, baseCredits: 5000, bonusCredits: 250, validDays: 30, terms: '全额原路退款，已消耗积分不支持快捷退款', sort: 0,
})

async function load() {
  loading.value = true
  try {
    const res = await listAdminProducts()
    products.value = res.items || []
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '加载商品失败')
  } finally {
    loading.value = false
  }
}

async function submitCreate() {
  if (!form.sku.trim() || !form.name.trim() || !form.terms.trim()) return ElMessage.warning('请填写 SKU、名称与退款条款')
  saving.value = true
  try {
    const res = await createAdminProduct({
      sku: form.sku.trim(), name: form.name.trim(), kind: 'PACK', priceFen: Number(form.priceFen),
      baseCredits: Number(form.baseCredits), bonusCredits: Number(form.bonusCredits),
      validDays: Number(form.validDays) > 0 ? Number(form.validDays) : undefined, terms: form.terms.trim(), sort: Number(form.sort),
    })
    ElMessage.success(`已创建草稿 v${res.version}`)
    dialogVisible.value = false
    await load()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '创建失败')
  } finally {
    saving.value = false
  }
}

const SAMPLE_PRODUCTS: Array<Record<string, unknown>> = [
  {
    sku: 'pack_basic', name: '基础积分包', kind: 'PACK', priceFen: 1000,
    baseCredits: 1000, bonusCredits: 0, validDays: 365,
    terms: '积分自到账起 365 天内有效；已消耗积分不支持退款。', sort: 10,
  },
  {
    sku: 'pack_pro', name: '进阶积分包', kind: 'PACK', priceFen: 5000,
    baseCredits: 5000, bonusCredits: 500, validDays: 365,
    terms: '积分自到账起 365 天内有效；已消耗积分不支持退款。', sort: 20,
  },
  {
    sku: 'member_monthly', name: '月度会员', kind: 'MEMBER', priceFen: 2900,
    baseCredits: 0, bonusCredits: 0,
    terms: '会员周期内按规则发放积分；已发放积分不支持退款。', sort: 30,
    benefits: {
      billingCycle: 'monthly', durationDays: 30, monthlyCredits: 1200,
      dailyGiftCredits: 10, concurrencyLimit: 2, timezone: 'Asia/Shanghai', capacityLabel: '标准',
    },
  },
]

async function generateSampleProducts() {
  generating.value = true
  try {
    const existing = new Set((await listAdminProducts()).items.map(item => item.sku))
    const missing = SAMPLE_PRODUCTS.filter(item => !existing.has(String(item.sku)))
    if (!missing.length) {
      ElMessage.info('示例套餐均已存在，无需重复生成')
      return
    }
    for (const item of missing) await createAdminProduct(item)
    ElMessage.success(`已生成 ${missing.length} 个示例套餐草稿`)
    await load()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '生成示例套餐失败')
  } finally {
    generating.value = false
  }
}

async function changeState(row: AdminProduct, action: 'publish' | 'offline') {
  const verb = action === 'publish' ? '发布' : '下架'
  try {
    const reason = await ElMessageBox.prompt(`确认${verb} ${row.name} v${row.version}？${action === 'publish' ? '同 SKU 旧版本将归档。' : ''}`, `${verb}商品`, {
      inputPlaceholder: '操作原因', confirmButtonText: `确认${verb}`,
      inputValidator: (value) => Boolean(value && value.trim()) || '请填写操作原因',
    }).then(r => r.value)
    if (!reason) return
    const preview = await previewAction(`product.${action}`, row.id, row.version, { id: row.id })
    const body = { previewId: preview.previewId, expectedRevision: row.version, reason }
    if (action === 'publish') await publishAdminProduct(row.id, body)
    else await offlineAdminProduct(row.id, body)
    ElMessage.success(`已${verb}`)
    await load()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : `${verb}失败`)
  }
}

const stateLabel = (state: string) => ({ DRAFT: '草稿', LIVE: '在售', ARCHIVED: '已归档', OFFLINE: '已下架' }[state] || state)
const stateType = (state: string) => state === 'LIVE' ? 'success' : state === 'DRAFT' ? 'info' : 'warning'

onMounted(load)
</script>

<template>
  <div class="page-stack" v-loading="loading">
    <div class="page-toolbar">
      <div class="page-toolbar-group">
        <el-button type="primary" :icon="Plus" @click="dialogVisible = true">新建积分包</el-button>
        <el-button :loading="generating" @click="generateSampleProducts">生成默认示例套餐（草稿）</el-button>
        <el-button :icon="Refresh" @click="load">刷新</el-button>
      </div>
    </div>
    <div class="surface-card">
      <el-table :data="products" stripe>
        <el-table-column label="商品" min-width="200">
          <template #default="{ row }">
            <div>{{ row.name }}</div>
            <div class="mono-text">{{ row.sku }} · v{{ row.version }}</div>
          </template>
        </el-table-column>
        <el-table-column label="类型" width="96">
          <template #default="{ row }">{{ row.kind === 'MEMBER' ? '周期会员' : '积分包' }}</template>
        </el-table-column>
        <el-table-column label="售价" width="110">
          <template #default="{ row }">{{ formatCurrencyCents(row.priceFen) }}</template>
        </el-table-column>
        <el-table-column label="积分" width="160">
          <template #default="{ row }">{{ row.baseCredits }} + 赠 {{ row.bonusCredits }}</template>
        </el-table-column>
        <el-table-column label="有效期" width="100">
          <template #default="{ row }">{{ row.validDays ? `${row.validDays} 天` : '永久' }}</template>
        </el-table-column>
        <el-table-column label="状态" width="100">
          <template #default="{ row }"><el-tag :type="stateType(row.state)" size="small">{{ stateLabel(row.state) }}</el-tag></template>
        </el-table-column>
        <el-table-column label="操作" width="180">
          <template #default="{ row }">
            <el-button v-if="row.state === 'DRAFT'" size="small" type="primary" link @click="changeState(row, 'publish')">发布</el-button>
            <el-button v-if="row.state === 'LIVE'" size="small" type="danger" link @click="changeState(row, 'offline')">下架</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="!products.length && !loading" class="section-body kpi-card__meta">暂无商品</div>
    </div>

    <el-dialog v-model="dialogVisible" title="新建个人积分包" width="520px">
      <el-form label-width="92px">
        <el-form-item label="SKU"><el-input v-model="form.sku" placeholder="pack_5000" /></el-form-item>
        <el-form-item label="名称"><el-input v-model="form.name" maxlength="100" placeholder="织梦工坊 5000积分包" /></el-form-item>
        <el-form-item label="售价（分）"><el-input-number v-model="form.priceFen" :min="1" :max="2147483647" /></el-form-item>
        <el-form-item label="本金积分"><el-input-number v-model="form.baseCredits" :min="1" :max="1000000000" /></el-form-item>
        <el-form-item label="赠额积分"><el-input-number v-model="form.bonusCredits" :min="0" :max="1000000000" /></el-form-item>
        <el-form-item label="有效期（天）"><el-input-number v-model="form.validDays" :min="1" :max="3650" /></el-form-item>
        <el-form-item label="排序权重"><el-input-number v-model="form.sort" :min="-100000" :max="100000" /></el-form-item>
        <el-form-item label="退款条款"><el-input v-model="form.terms" type="textarea" :rows="3" maxlength="2000" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitCreate">创建草稿</el-button>
      </template>
    </el-dialog>
  </div>
</template>
