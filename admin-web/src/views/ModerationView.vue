<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { decideAppeal, decideModerationCase, listModerationAppeals, listModerationCases, openModerationCase } from '@/api/phaseB'
import { formatDateTime } from '@/utils/format'

const loading = ref(false)
const saving = ref(false)
const cases = ref<Array<Record<string, any>>>([])
const appeals = ref<Array<Record<string, any>>>([])
const filter = reactive({ objectType: '', state: '' })
const openForm = reactive({ objectType: 'project', objectId: '', objectVersion: '', reason: '' })

async function load() {
  loading.value = true
  try {
    const [c, a] = await Promise.all([
      listModerationCases({ objectType: filter.objectType || undefined, state: filter.state || undefined }),
      listModerationAppeals(),
    ])
    cases.value = c.items || []
    appeals.value = a.items || []
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载审核队列失败') }
  finally { loading.value = false }
}

async function submitCase() {
  if (!openForm.objectId.trim()) return ElMessage.warning('请填写对象 ID')
  saving.value = true
  try {
    await openModerationCase({ ...openForm })
    ElMessage.success('已加入审核队列')
    openForm.objectId = ''; openForm.objectVersion = ''; openForm.reason = ''
    await load()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '提交失败') }
  finally { saving.value = false }
}

async function decide(row: Record<string, any>, decision: string) {
  try {
    const res = await ElMessageBox.prompt(`决定：${decision}。请填写对作者可见的原因`, '审核决定', { inputValue: row.publicReason || '', inputPlaceholder: '公开原因', inputValidator: v => Boolean(v && v.trim()) || '请填写原因' }).then(r => r.value)
    await decideModerationCase(row.id, { decision, version: Number(row.revision), publicReason: res }, res)
    ElMessage.success('审核决定已生效')
    await load()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '操作失败')
  }
}

async function decideAppealRow(row: Record<string, any>, decision: 'RESTORE' | 'REJECT') {
  try {
    await ElMessageBox.confirm(decision === 'RESTORE' ? '确认恢复作品公开？' : '确认维持下架决定？', '申诉处理', { type: 'warning' })
    await decideAppeal(row.id, { decision })
    ElMessage.success('申诉已处理')
    await load()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '操作失败')
  }
}

const decisionLabels: Record<string, string> = { APPROVE: '通过', REJECT: '驳回', TAKEDOWN: '下架', RESTORE: '恢复', KEEP: '维持下架' }
const stateLabels: Record<string, string> = { PENDING_REVIEW: '待审', APPROVED: '通过', REJECT: '驳回', TAKEDOWN: '下架', RESTORED: '已恢复', APPEALED: '申诉中' }

onMounted(load)
</script>

<template>
  <div class="page-stack" v-loading="loading">
    <div class="surface-card">
      <div class="section-header"><div class="section-title">新建审核案件</div></div>
      <div class="section-body">
        <el-form inline>
          <el-form-item label="对象">
            <el-select v-model="openForm.objectType" style="width: 120px">
              <el-option label="作品项目" value="project" /><el-option label="素材" value="asset" />
            </el-select>
          </el-form-item>
          <el-form-item label="对象 ID"><el-input v-model="openForm.objectId" style="width: 220px" /></el-form-item>
          <el-form-item label="送审版本"><el-input v-model="openForm.objectVersion" placeholder="可选" style="width: 140px" /></el-form-item>
          <el-form-item label="说明"><el-input v-model="openForm.reason" style="width: 220px" /></el-form-item>
          <el-form-item><el-button type="primary" :loading="saving" @click="submitCase">送审</el-button></el-form-item>
        </el-form>
      </div>
    </div>
    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">审核队列</div>
        <div style="display: flex; gap: 8px">
          <el-select v-model="filter.objectType" clearable placeholder="对象类型" style="width: 130px" @change="load">
            <el-option label="作品项目" value="project" /><el-option label="素材" value="asset" />
          </el-select>
          <el-select v-model="filter.state" clearable placeholder="状态" style="width: 140px" @change="load">
            <el-option v-for="(label, key) in stateLabels" :key="key" :label="label" :value="key" />
          </el-select>
        </div>
      </div>
      <div class="section-body">
        <el-table :data="cases" stripe>
          <el-table-column label="对象" min-width="190"><template #default="{ row }">{{ row.objectType }} · {{ row.objectId }} <span style="opacity: .6">v{{ row.objectVersion }}</span></template></el-table-column>
          <el-table-column label="状态" width="100"><template #default="{ row }">{{ stateLabels[row.state] || row.state }}</template></el-table-column>
          <el-table-column prop="publicReason" label="公开原因" min-width="180" />
          <el-table-column label="申诉" width="70"><template #default="{ row }">{{ row.appealCount }}</template></el-table-column>
          <el-table-column label="最近更新" width="160"><template #default="{ row }">{{ formatDateTime(row.updatedAt) }}</template></el-table-column>
          <el-table-column label="操作" width="320">
            <template #default="{ row }">
              <el-button v-for="action in row.availableActions" :key="action" size="small" text :type="action === 'APPROVE' || action === 'RESTORE' ? 'success' : 'danger'" @click="decide(row, action)">
                {{ decisionLabels[action] || action }}
              </el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>
    <div class="surface-card">
      <div class="section-header"><div class="section-title">作者申诉</div></div>
      <div class="section-body">
        <el-table :data="appeals" stripe>
          <el-table-column prop="caseId" label="案件" width="220" />
          <el-table-column prop="authorId" label="作者" width="180" />
          <el-table-column prop="body" label="申诉说明" min-width="260" />
          <el-table-column prop="state" label="状态" width="100" />
          <el-table-column label="操作" width="180">
            <template #default="{ row }">
              <template v-if="row.state === 'PENDING'">
                <el-button size="small" type="success" text @click="decideAppealRow(row, 'RESTORE')">恢复</el-button>
                <el-button size="small" type="danger" text @click="decideAppealRow(row, 'REJECT')">驳回</el-button>
              </template>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>
  </div>
</template>
