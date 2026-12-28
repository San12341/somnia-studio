<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { createShowcaseVersion, listShowcaseVersions, publishShowcaseVersion, rollbackShowcaseVersion } from '@/api/phaseB'
import { formatDateTime } from '@/utils/format'

const loading = ref(false)
const saving = ref(false)
const items = ref<Array<Record<string, any>>>([])
const slotFilter = ref('')
const form = reactive({ slot: 'home-ambient', assetIds: '', projectIds: '', weights: '{}', startAt: '', endAt: '', note: '' })

const slotLabels: Record<string, string> = { 'login-video': '登录循环视频', 'home-ambient': '首页氛围作品位', 'hub-carousel': '广场轮播', 'public-templates': '公开画布模板' }

function toLocalInput(iso?: string): string {
  const d = iso ? new Date(iso) : new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function load() {
  loading.value = true
  try { items.value = (await listShowcaseVersions(slotFilter.value || undefined)).items || [] }
  catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载门面版本失败') }
  finally { loading.value = false }
}

async function createDraft() {
  saving.value = true
  try {
    let weights: Record<string, number> = {}
    try { weights = JSON.parse(form.weights || '{}') } catch { return ElMessage.warning('权重 JSON 格式不正确') }
    const res = await createShowcaseVersion({
      slot: form.slot,
      assetIds: form.assetIds.split(/[\s,]+/).map(s => s.trim()).filter(Boolean),
      projectIds: form.projectIds.split(/[\s,]+/).map(s => s.trim()).filter(Boolean),
      weights, startAt: new Date(form.startAt).toISOString(), endAt: new Date(form.endAt).toISOString(), note: form.note,
    })
    ElMessage.success(`已创建草稿 v${res.version}`)
    await load()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '创建失败') }
  finally { saving.value = false }
}

async function publish(row: Record<string, any>) {
  try {
    const reason = await ElMessageBox.prompt('发布后将替换当前线上版本，并复核内容可见性。确认发布？', `发布门面 v${row.version}`, { inputPlaceholder: '发布原因', inputValidator: v => Boolean(v && v.trim()) || '请填写原因' }).then(r => r.value)
    const res = await publishShowcaseVersion(row.id, Number(row.version), reason)
    ElMessage.success(`已发布，移除不可见项 ${(res.removed as string[] | undefined)?.length || 0} 个`)
    await load()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '发布失败')
  }
}

async function rollback(row: Record<string, any>) {
  try {
    await ElMessageBox.confirm('从该历史版本生成回滚草稿？草稿发布前会重新校验下架状态。', '回滚门面', { type: 'warning' })
    const res = await rollbackShowcaseVersion(row.id)
    ElMessage.success(`已生成回滚草稿 v${res.version}`)
    await load()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '回滚失败')
  }
}

onMounted(() => {
  const start = new Date(); const end = new Date(Date.now() + 7 * 86400_000)
  form.startAt = toLocalInput(start.toISOString()); form.endAt = toLocalInput(end.toISOString())
  load()
})
</script>

<template>
  <div class="page-stack" v-loading="loading">
    <div class="surface-card">
      <div class="section-header"><div class="section-title">新建门面版本草稿</div></div>
      <div class="section-body">
        <el-form label-position="top">
          <div class="grid-2">
            <el-form-item label="展示位">
              <el-select v-model="form.slot" style="width: 100%">
                <el-option v-for="(label, key) in slotLabels" :key="key" :label="label" :value="key" />
              </el-select>
            </el-form-item>
            <el-form-item label="时间窗开始"><el-input v-model="form.startAt" type="datetime-local" /></el-form-item>
          </div>
          <div class="grid-2">
            <el-form-item label="素材 ID（逗号分隔）"><el-input v-model="form.assetIds" /></el-form-item>
            <el-form-item label="项目 ID（逗号分隔）"><el-input v-model="form.projectIds" /></el-form-item>
          </div>
          <div class="grid-2">
            <el-form-item label="权重（JSON）"><el-input v-model="form.weights" placeholder='{"asset-id":10}' /></el-form-item>
            <el-form-item label="时间窗结束"><el-input v-model="form.endAt" type="datetime-local" /></el-form-item>
          </div>
          <el-form-item label="备注"><el-input v-model="form.note" maxlength="200" /></el-form-item>
          <el-button type="primary" :loading="saving" @click="createDraft">保存草稿</el-button>
        </el-form>
      </div>
    </div>
    <div class="surface-card">
      <div class="section-header">
        <div class="section-title">门面版本</div>
        <el-select v-model="slotFilter" clearable placeholder="全部展示位" style="width: 180px" @change="load">
          <el-option v-for="(label, key) in slotLabels" :key="key" :label="label" :value="key" />
        </el-select>
      </div>
      <div class="section-body">
        <el-table :data="items" stripe>
          <el-table-column label="展示位" width="150"><template #default="{ row }">{{ slotLabels[row.slot] || row.slot }}</template></el-table-column>
          <el-table-column label="版本" width="70"><template #default="{ row }">v{{ row.version }}</template></el-table-column>
          <el-table-column label="内容" min-width="220"><template #default="{ row }">素材 {{ row.content?.assetIds?.length || 0 }} · 项目 {{ row.content?.projectIds?.length || 0 }}</template></el-table-column>
          <el-table-column label="时间窗" min-width="200"><template #default="{ row }">{{ formatDateTime(row.startAt) }} ~ {{ formatDateTime(row.endAt) }}</template></el-table-column>
          <el-table-column prop="state" label="状态" width="100" />
          <el-table-column label="操作" width="220">
            <template #default="{ row }">
              <el-button v-if="row.state === 'DRAFT'" size="small" type="primary" text @click="publish(row)">发布</el-button>
              <el-button size="small" text @click="rollback(row)">回滚为草稿</el-button>
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
</style>
