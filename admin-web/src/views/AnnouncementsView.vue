<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  createAnnouncement, createNotificationTemplate, listAdminAnnouncements, listCampaigns, listCampaignRecipients,
  listNotificationTemplates, offlineAnnouncement, previewAnnouncement, previewCampaign, publishAnnouncement,
  recallCampaign, retryCampaign, sendCampaign, stopCampaign, updateAnnouncement,
  type AnnouncementDto, type CampaignDto, type NotificationTemplateDto,
} from '@/api/phaseB'
import { formatDateTime } from '@/utils/format'

const activeTab = ref<'announcements' | 'send' | 'templates' | 'records'>('announcements')
const loading = ref(false)
const saving = ref(false)

// 公告
const announcements = ref<AnnouncementDto[]>([])
const annForm = reactive({
  id: '', version: 0, positionKey: 'banner', audience: 'all', title: '', sourceFormat: 'markdown', sourceBody: '',
  buttonLabel: '', buttonUrl: '', startAt: '', endAt: '', priority: 0, sortWeight: 0, dismissPolicy: 'version',
})
const publishDialog = reactive({ visible: false, id: '', version: 0, startAt: '', endAt: '', renotify: false, reason: '' })
const previewHtml = ref('')

function toLocalInput(iso: string): string {
  const d = iso ? new Date(iso) : new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function loadAnnouncements() {
  loading.value = true
  try { announcements.value = (await listAdminAnnouncements()).items || [] }
  catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载公告失败') }
  finally { loading.value = false }
}

function editAnnouncement(row: AnnouncementDto) {
  Object.assign(annForm, {
    id: row.id, version: row.version, positionKey: row.positionKey, audience: row.audience, title: row.title,
    sourceFormat: row.sourceFormat, sourceBody: row.sourceBody, buttonLabel: row.button?.label || '', buttonUrl: row.button?.url || '',
    startAt: toLocalInput(row.startAt), endAt: toLocalInput(row.endAt), priority: row.priority, sortWeight: row.sortWeight, dismissPolicy: row.dismissPolicy,
  })
}

function resetAnnouncement() {
  const start = new Date(); const end = new Date(Date.now() + 7 * 86400_000)
  Object.assign(annForm, { id: '', version: 0, positionKey: 'banner', audience: 'all', title: '', sourceFormat: 'markdown', sourceBody: '', buttonLabel: '', buttonUrl: '', startAt: toLocalInput(start.toISOString()), endAt: toLocalInput(end.toISOString()), priority: 0, sortWeight: 0, dismissPolicy: 'version' })
}

function announcementPayload() {
  return {
    positionKey: annForm.positionKey, audience: annForm.audience, title: annForm.title, sourceFormat: annForm.sourceFormat,
    sourceBody: annForm.sourceBody, startAt: new Date(annForm.startAt).toISOString(), endAt: new Date(annForm.endAt).toISOString(),
    priority: Number(annForm.priority), sortWeight: Number(annForm.sortWeight), dismissPolicy: annForm.dismissPolicy,
    ...(annForm.buttonLabel || annForm.buttonUrl ? { button: { label: annForm.buttonLabel, url: annForm.buttonUrl } } : {}),
  }
}

async function saveAnnouncement() {
  if (!annForm.title.trim() || !annForm.sourceBody.trim()) return ElMessage.warning('请填写公告标题与正文')
  saving.value = true
  try {
    let result: { id: string; version: number }
    if (annForm.id) result = await updateAnnouncement(annForm.id, announcementPayload())
    else result = await createAnnouncement(announcementPayload())
    ElMessage.success(`已保存草稿 v${result.version}`)
    editAnnouncement({ ...announcementPayload(), id: result.id, version: result.version, html: '', button: null, noticeVersion: 1, state: 'DRAFT', publishedAt: null, offlineAt: null, views: 0, clicks: 0 } as unknown as AnnouncementDto)
    await loadAnnouncements()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '保存失败') }
  finally { saving.value = false }
}

async function runPreview(authenticated: boolean) {
  if (!annForm.id) return ElMessage.warning('请先保存草稿')
  try {
    const res = await previewAnnouncement(annForm.id, { version: annForm.version, at: new Date().toISOString(), authenticated })
    previewHtml.value = res.html
    ElMessage[res.matches ? 'success' : 'info'](res.matches ? '当前时间命中展示窗' : '当前时间不命中展示窗')
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '预览失败') }
}

function openPublish(row: AnnouncementDto) {
  Object.assign(publishDialog, { visible: true, id: row.id, version: row.version, startAt: toLocalInput(row.startAt), endAt: toLocalInput(row.endAt), renotify: false, reason: '' })
}
async function confirmPublish() {
  if (!publishDialog.reason.trim()) return ElMessage.warning('请填写发布原因')
  try {
    await publishAnnouncement(publishDialog.id, { version: publishDialog.version, startAt: new Date(publishDialog.startAt).toISOString(), endAt: new Date(publishDialog.endAt).toISOString(), renotify: publishDialog.renotify }, publishDialog.reason)
    ElMessage.success('公告已发布/排期')
    publishDialog.visible = false
    await loadAnnouncements()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '发布失败') }
}
async function takeOffline(row: AnnouncementDto) {
  try {
    const reason = await ElMessageBox.prompt('确认立即下线该公告？', '下线公告', { inputPlaceholder: '下线原因', inputValidator: v => Boolean(v && v.trim()) || '请填写原因' }).then(r => r.value)
    await offlineAnnouncement(row.id, row.version, reason)
    ElMessage.success('已下线')
    await loadAnnouncements()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '下线失败')
  }
}

// 站内发送
const templates = ref<NotificationTemplateDto[]>([])
const campaigns = ref<CampaignDto[]>([])
const sendForm = reactive({
  templateKey: '', templateVersion: 0, audienceMode: 'all', userIdsText: '', emailsText: '', excludeText: '',
  thresholdCredits: 20, groupConditions: 'active7d,lowBalance', match: 'all', variablesJson: '{}', scheduledAt: '',
})
const previewResult = ref<Record<string, unknown> | null>(null)
const selectedTemplate = (): NotificationTemplateDto | undefined => templates.value.find(t => t.key === sendForm.templateKey && t.version === sendForm.templateVersion)

function buildAudience() {
  const excludeUserIds = sendForm.excludeText.split(/[\s,]+/).map(s => s.trim()).filter(Boolean)
  if (sendForm.audienceMode === 'all') return { rules: [{ type: 'all' }], match: 'all', excludeUserIds }
  if (sendForm.audienceMode === 'ids') return { rules: [{ type: 'ids', ids: sendForm.userIdsText.split(/[\s,]+/).map(s => s.trim()).filter(Boolean), emails: sendForm.emailsText.split(/[\s,]+/).map(s => s.trim()).filter(Boolean) }], match: 'all', excludeUserIds }
  if (sendForm.audienceMode === 'lowBalance') return { rules: [{ type: 'lowBalance', thresholdCredits: Number(sendForm.thresholdCredits) }], match: 'all', excludeUserIds }
  if (sendForm.audienceMode === 'group') {
    const rules = sendForm.groupConditions.split(',').map(s => s.trim()).filter(Boolean).map(type => type === 'lowBalance' ? { type, thresholdCredits: Number(sendForm.thresholdCredits) } : { type })
    return { rules, match: sendForm.match, excludeUserIds }
  }
  return { rules: [{ type: sendForm.audienceMode }], match: 'all', excludeUserIds }
}

async function loadTemplatesAndCampaigns() {
  loading.value = true
  try {
    const [tpl, cmp] = await Promise.all([listNotificationTemplates(), listCampaigns()])
    templates.value = tpl.items || []
    campaigns.value = cmp.items || []
    if (!sendForm.templateKey && templates.value.length) selectTemplate(templates.value[0])
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '加载失败') }
  finally { loading.value = false }
}
function selectTemplate(tpl: NotificationTemplateDto) {
  sendForm.templateKey = tpl.key
  sendForm.templateVersion = tpl.version
}

async function previewSend() {
  if (!selectedTemplate()) return ElMessage.warning('请选择消息模板')
  let variables: Record<string, unknown> = {}
  try { variables = JSON.parse(sendForm.variablesJson || '{}') } catch { return ElMessage.warning('变量 JSON 格式不正确') }
  saving.value = true
  try {
    previewResult.value = await previewCampaign({
      templateKey: sendForm.templateKey, templateVersion: sendForm.templateVersion,
      audience: buildAudience(), variables, scheduledAt: sendForm.scheduledAt ? new Date(sendForm.scheduledAt).toISOString() : null,
    })
    ElMessage.success(`预览完成：命中 ${Number(previewResult.value.recipientCount || 0)} 人`)
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '预览失败') }
  finally { saving.value = false }
}

async function confirmSend() {
  if (!previewResult.value?.snapshotId) return ElMessage.warning('请先预览受众')
  try {
    const reason = await ElMessageBox.prompt(`确认向 ${Number(previewResult.value.recipientCount || 0)} 人发送站内通知？`, '确认发送', { inputPlaceholder: '发送原因', inputValidator: v => Boolean(v && v.trim()) || '请填写原因' }).then(r => r.value)
    await sendCampaign({ snapshotId: String(previewResult.value.snapshotId), scheduledAt: previewResult.value.scheduledAt as string | null }, reason)
    ElMessage.success('发送批次已创建')
    previewResult.value = null
    await loadTemplatesAndCampaigns()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '发送失败')
  }
}

const templateForm = reactive({ key: '', type: 'system', title: '', body: '', actionUrl: '', variablesText: 'orderNo,credits' })
async function saveTemplate() {
  saving.value = true
  try {
    const res = await createNotificationTemplate({
      key: templateForm.key, type: templateForm.type, title: templateForm.title, body: templateForm.body,
      actionUrl: templateForm.actionUrl || null, variables: templateForm.variablesText.split(/[\s,]+/).map(s => s.trim()).filter(Boolean), enabled: true,
    })
    ElMessage.success(`模板 ${res.key} 已保存 v${res.version}`)
    await loadTemplatesAndCampaigns()
  } catch (err) { ElMessage.error(err instanceof Error ? err.message : '保存失败') }
  finally { saving.value = false }
}

// 发送记录详情
const detailVisible = ref(false)
const detail = ref<CampaignDto | null>(null)
const recipients = ref<Array<Record<string, unknown>>>([])
const recipientState = ref('')
async function openDetail(row: CampaignDto) {
  const res = await listCampaigns().then(r => r.items.find(c => c.id === row.id) || row).catch(() => row)
  detail.value = res
  detailVisible.value = true
  await loadRecipients()
}
async function loadRecipients() {
  if (!detail.value) return
  recipients.value = (await listCampaignRecipients(detail.value.id, recipientState.value || undefined)).items || []
}
async function campaignOp(action: 'stop' | 'recall' | 'retry', row: CampaignDto) {
  const labels = { stop: '停止发送', recall: '撤回未读', retry: '重试失败收件人' }
  try {
    const reason = await ElMessageBox.prompt(`确认${labels[action]}？`, labels[action], { inputPlaceholder: '操作原因', inputValidator: v => Boolean(v && v.trim()) || '请填写原因' }).then(r => r.value)
    const fn = action === 'stop' ? stopCampaign : action === 'recall' ? recallCampaign : retryCampaign
    await fn(row.id, row.executionVersion, reason)
    ElMessage.success('操作已受理')
    detail.value = (await listCampaigns()).items.find(c => c.id === row.id) || null
    await loadTemplatesAndCampaigns()
  } catch (err) {
    if (err === 'cancel' || err === 'close') return
    ElMessage.error(err instanceof Error ? err.message : '操作失败')
  }
}

function handleTab(name: string | number) {
  if (name === 'announcements') loadAnnouncements()
  else if (name === 'records' || name === 'send') loadTemplatesAndCampaigns()
}
function annStateLabel(state: string) {
  return { DRAFT: '草稿', SCHEDULED: '已排期', PUBLISHED: '展示中', OFFLINE: '已下线', EXPIRED: '已到期' }[state] || state
}
function percent(v: number | null) { return v === null ? '—' : `${(v * 100).toFixed(1)}%` }

onMounted(() => { resetAnnouncement(); loadAnnouncements() })
</script>

<template>
  <div class="page-stack" v-loading="loading">
    <el-tabs v-model="activeTab" @tab-change="handleTab">
      <el-tab-pane label="全站公告" name="announcements">
        <div class="page-stack">
          <div class="surface-card">
            <div class="section-header"><div class="section-title">{{ annForm.id ? `编辑公告 v${annForm.version}（保存为新草稿）` : '新建公告草稿' }}</div></div>
            <div class="section-body">
              <el-form label-position="top">
                <div class="grid-2">
                  <el-form-item label="位置">
                    <el-select v-model="annForm.positionKey" style="width: 100%">
                      <el-option label="顶部横幅" value="banner" />
                      <el-option label="首页弹窗" value="home_modal" />
                      <el-option label="紧急维护公告" value="maintenance" />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="受众">
                    <el-select v-model="annForm.audience" style="width: 100%">
                      <el-option label="全站含游客" value="all" />
                      <el-option label="仅已登录" value="authenticated" />
                    </el-select>
                  </el-form-item>
                </div>
                <el-form-item label="标题"><el-input v-model="annForm.title" maxlength="120" /></el-form-item>
                <el-form-item label="正文">
                  <el-radio-group v-model="annForm.sourceFormat" style="margin-bottom: 8px">
                    <el-radio-button value="markdown">Markdown</el-radio-button>
                    <el-radio-button value="html">富文本</el-radio-button>
                  </el-radio-group>
                  <el-input v-model="annForm.sourceBody" type="textarea" :rows="5" />
                </el-form-item>
                <div class="grid-2">
                  <el-form-item label="开始时间"><el-input v-model="annForm.startAt" type="datetime-local" /></el-form-item>
                  <el-form-item label="结束时间"><el-input v-model="annForm.endAt" type="datetime-local" /></el-form-item>
                </div>
                <div class="grid-3">
                  <el-form-item label="优先级"><el-input-number v-model="annForm.priority" :min="-100" :max="100" style="width: 100%" /></el-form-item>
                  <el-form-item label="排序权重"><el-input-number v-model="annForm.sortWeight" :min="-100" :max="100" style="width: 100%" /></el-form-item>
                  <el-form-item label="关闭策略">
                    <el-select v-model="annForm.dismissPolicy" style="width: 100%">
                      <el-option label="本次会话" value="session" />
                      <el-option label="今日" value="day" />
                      <el-option label="本版本不再提示" value="version" />
                      <el-option label="不可关闭" value="none" />
                    </el-select>
                  </el-form-item>
                </div>
                <div class="grid-2">
                  <el-form-item label="按钮文案（可选）"><el-input v-model="annForm.buttonLabel" maxlength="40" /></el-form-item>
                  <el-form-item label="按钮链接（可选）"><el-input v-model="annForm.buttonUrl" placeholder="/account 或 https://..." /></el-form-item>
                </div>
                <div style="display: flex; gap: 8px">
                  <el-button type="primary" :loading="saving" @click="saveAnnouncement">保存草稿</el-button>
                  <el-button @click="resetAnnouncement">清空</el-button>
                  <el-button :disabled="!annForm.id" @click="runPreview(false)">预览游客</el-button>
                  <el-button :disabled="!annForm.id" @click="runPreview(true)">预览登录</el-button>
                </div>
                <div v-if="previewHtml" style="margin-top: 12px; border: 1px solid var(--el-border-color); border-radius: 8px; padding: 12px" v-html="previewHtml" />
              </el-form>
            </div>
          </div>
          <div class="surface-card">
            <div class="section-header"><div class="section-title">公告列表</div></div>
            <div class="section-body">
              <el-table :data="announcements" stripe>
                <el-table-column prop="title" label="标题" min-width="160" />
                <el-table-column prop="positionKey" label="位置" width="120" />
                <el-table-column prop="audience" label="对象" width="110" />
                <el-table-column label="版本" width="70"><template #default="{ row }">v{{ row.version }}</template></el-table-column>
                <el-table-column label="有效窗" min-width="210"><template #default="{ row }">{{ formatDateTime(row.startAt) }} ~ {{ formatDateTime(row.endAt) }}</template></el-table-column>
                <el-table-column label="状态" width="90"><template #default="{ row }">{{ annStateLabel(row.state) }}</template></el-table-column>
                <el-table-column label="展示/点击" width="110"><template #default="{ row }">{{ row.views }} / {{ row.clicks }}</template></el-table-column>
                <el-table-column label="操作" width="230">
                  <template #default="{ row }">
                    <el-button size="small" text @click="editAnnouncement(row)">编辑</el-button>
                    <el-button v-if="row.state === 'DRAFT'" size="small" type="primary" text @click="openPublish(row)">发布</el-button>
                    <el-button v-if="row.state === 'PUBLISHED' || row.state === 'SCHEDULED'" size="small" type="danger" text @click="takeOffline(row)">下线</el-button>
                  </template>
                </el-table-column>
              </el-table>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="站内发送" name="send">
        <div class="page-stack">
          <div class="surface-card">
            <div class="section-header"><div class="section-title">创建发送批次</div></div>
            <div class="section-body">
              <el-form label-position="top">
                <div class="grid-2">
                  <el-form-item label="消息模板">
                    <el-select v-model="sendForm.templateKey" style="width: 100%" @change="(v: string) => selectTemplate(templates.find(t => t.key === v)!)">
                      <el-option v-for="t in templates" :key="t.key" :label="`${t.key} v${t.version} · ${t.title}`" :value="t.key" />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="模板变量（JSON）"><el-input v-model="sendForm.variablesJson" placeholder='{"orderNo":"S1","credits":500}' /></el-form-item>
                </div>
                <el-form-item label="受众">
                  <el-select v-model="sendForm.audienceMode" style="width: 240px">
                    <el-option label="全体用户" value="all" />
                    <el-option label="指定用户 ID / 邮箱" value="ids" />
                    <el-option label="近 7 天活跃" value="active7d" />
                    <el-option label="付费用户" value="paid" />
                    <el-option label="余额不足" value="lowBalance" />
                    <el-option label="组合人群" value="group" />
                  </el-select>
                </el-form-item>
                <div v-if="sendForm.audienceMode === 'ids'" class="grid-2">
                  <el-form-item label="用户 ID（逗号或换行分隔）"><el-input v-model="sendForm.userIdsText" type="textarea" :rows="2" /></el-form-item>
                  <el-form-item label="邮箱（可选）"><el-input v-model="sendForm.emailsText" type="textarea" :rows="2" /></el-form-item>
                </div>
                <div v-if="sendForm.audienceMode === 'lowBalance'" class="grid-2">
                  <el-form-item label="余额低于（积分）"><el-input-number v-model="sendForm.thresholdCredits" :min="0" /></el-form-item>
                </div>
                <div v-if="sendForm.audienceMode === 'group'" class="grid-3">
                  <el-form-item label="满足方式">
                    <el-select v-model="sendForm.match" style="width: 100%"><el-option label="全部满足" value="all" /><el-option label="满足任一" value="any" /></el-select>
                  </el-form-item>
                  <el-form-item label="条件（逗号分隔）"><el-input v-model="sendForm.groupConditions" placeholder="active7d,paid,lowBalance" /></el-form-item>
                  <el-form-item label="余额阈值"><el-input-number v-model="sendForm.thresholdCredits" :min="0" /></el-form-item>
                </div>
                <div class="grid-2">
                  <el-form-item label="排除用户 ID"><el-input v-model="sendForm.excludeText" placeholder="逗号分隔" /></el-form-item>
                  <el-form-item label="定时发送（可选）"><el-input v-model="sendForm.scheduledAt" type="datetime-local" /></el-form-item>
                </div>
                <div style="display: flex; gap: 8px">
                  <el-button type="primary" :loading="saving" @click="previewSend">预览受众</el-button>
                  <el-button type="success" :disabled="!previewResult" @click="confirmSend">确认发送</el-button>
                </div>
                <div v-if="previewResult" style="margin-top: 12px; font-size: 13px">
                  <div>命中人数：<strong>{{ previewResult.recipientCount }}</strong>，去重 / 无效 / 多匹配 / 无钱包：{{ (previewResult.skipped as Record<string, number>)?.duplicates ?? 0 }} / {{ (previewResult.skipped as Record<string, number>)?.unmatched ?? 0 }} / {{ (previewResult.skipped as Record<string, number>)?.ambiguous ?? 0 }} / {{ (previewResult.skipped as Record<string, number>)?.noWallet ?? 0 }}</div>
                  <div style="margin-top: 4px">快照到期：{{ formatDateTime(String(previewResult.expiresAt)) }}</div>
                </div>
              </el-form>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="消息模板" name="templates">
        <div class="page-stack">
          <div class="surface-card">
            <div class="section-header"><div class="section-title">新建模板版本</div></div>
            <div class="section-body">
              <el-form label-position="top">
                <div class="grid-2">
                  <el-form-item label="模板标识"><el-input v-model="templateForm.key" placeholder="benefit_credit" /></el-form-item>
                  <el-form-item label="类型">
                    <el-select v-model="templateForm.type" style="width: 100%">
                      <el-option label="系统公告" value="system" /><el-option label="活动运营" value="promo" />
                      <el-option label="权益变动" value="benefit" /><el-option label="下架提醒" value="takedown" /><el-option label="账户提醒" value="account" />
                    </el-select>
                  </el-form-item>
                </div>
                <el-form-item label="标题"><el-input v-model="templateForm.title" /></el-form-item>
                <el-form-item label="正文"><el-input v-model="templateForm.body" type="textarea" :rows="3" /></el-form-item>
                <div class="grid-2">
                  <el-form-item label="按钮链接（可选）"><el-input v-model="templateForm.actionUrl" /></el-form-item>
                  <el-form-item label="允许变量（逗号分隔）"><el-input v-model="templateForm.variablesText" /></el-form-item>
                </div>
                <el-button type="primary" :loading="saving" @click="saveTemplate">保存模板</el-button>
              </el-form>
            </div>
          </div>
          <div class="surface-card">
            <div class="section-header"><div class="section-title">模板列表</div></div>
            <div class="section-body">
              <el-table :data="templates" stripe>
                <el-table-column prop="key" label="标识" width="180" />
                <el-table-column label="版本" width="70"><template #default="{ row }">v{{ row.version }}</template></el-table-column>
                <el-table-column prop="type" label="类型" width="100" />
                <el-table-column prop="title" label="标题" min-width="180" />
                <el-table-column label="状态" width="80"><template #default="{ row }">{{ row.enabled ? '启用' : '停用' }}</template></el-table-column>
              </el-table>
            </div>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="发送记录" name="records">
        <div class="surface-card">
          <div class="section-header"><div class="section-title">发送批次</div></div>
          <div class="section-body">
            <el-table :data="campaigns" stripe>
              <el-table-column label="批次" width="120"><template #default="{ row }"><el-button text size="small" @click="openDetail(row)">{{ row.id.slice(0, 8) }}</el-button></template></el-table-column>
              <el-table-column label="模板" min-width="180"><template #default="{ row }">{{ row.templateSnapshot.key }} v{{ row.templateSnapshot.version }} · {{ row.templateSnapshot.title }}</template></el-table-column>
              <el-table-column prop="status" label="状态" width="130" />
              <el-table-column label="目标/送达/已读/已撤/失败" min-width="230">
                <template #default="{ row }">{{ row.metrics.frozen }} / {{ row.metrics.delivered }} / {{ row.metrics.read }} / {{ row.metrics.revokedUnread }} / {{ row.metrics.failed }}</template>
              </el-table-column>
              <el-table-column label="主已读率" width="90"><template #default="{ row }">{{ percent(row.metrics.readRate) }}</template></el-table-column>
              <el-table-column label="历史口径" width="90"><template #default="{ row }">{{ percent(row.metrics.historicalReadRate) }}</template></el-table-column>
              <el-table-column label="时间" width="160"><template #default="{ row }">{{ formatDateTime(row.snapshotAt) }}</template></el-table-column>
              <el-table-column label="操作" width="260">
                <template #default="{ row }">
                  <el-button size="small" text @click="openDetail(row)">详情</el-button>
                  <el-button v-if="row.status === 'RUNNING' || row.status === 'SENDING' || row.status === 'SCHEDULED'" size="small" type="danger" text @click="campaignOp('stop', row)">停发</el-button>
                  <el-button v-if="row.status !== 'PREVIEW'" size="small" text @click="campaignOp('recall', row)">撤回未读</el-button>
                  <el-button v-if="row.metrics.failed > 0" size="small" text @click="campaignOp('retry', row)">重试失败</el-button>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="publishDialog.visible" title="发布公告" width="520px">
      <el-form label-position="top">
        <div class="grid-2">
          <el-form-item label="开始时间"><el-input v-model="publishDialog.startAt" type="datetime-local" /></el-form-item>
          <el-form-item label="结束时间"><el-input v-model="publishDialog.endAt" type="datetime-local" /></el-form-item>
        </div>
        <el-form-item label="重新提示已关闭用户"><el-switch v-model="publishDialog.renotify" /></el-form-item>
        <el-form-item label="发布原因"><el-input v-model="publishDialog.reason" /></el-form-item>
      </el-form>
      <template #footer><el-button @click="publishDialog.visible = false">取消</el-button><el-button type="primary" @click="confirmPublish">确认发布</el-button></template>
    </el-dialog>

    <el-drawer v-model="detailVisible" title="批次详情" size="560px">
      <template v-if="detail">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="状态">{{ detail.status }}</el-descriptions-item>
          <el-descriptions-item label="执行版本">{{ detail.executionVersion }}</el-descriptions-item>
          <el-descriptions-item label="冻结目标">{{ detail.metrics.frozen }}</el-descriptions-item>
          <el-descriptions-item label="有效送达">{{ detail.metrics.effectiveDelivered }}</el-descriptions-item>
          <el-descriptions-item label="已读">{{ detail.metrics.read }}</el-descriptions-item>
          <el-descriptions-item label="撤回未读">{{ detail.metrics.revokedUnread }}</el-descriptions-item>
          <el-descriptions-item label="主已读率">{{ percent(detail.metrics.readRate) }}</el-descriptions-item>
          <el-descriptions-item label="历史已读率">{{ percent(detail.metrics.historicalReadRate) }}</el-descriptions-item>
          <el-descriptions-item label="尚未清理未读">{{ detail.metrics.visibleUnread }}</el-descriptions-item>
          <el-descriptions-item label="守恒">{{ detail.metrics.conserved ? '一致' : '不一致' }}</el-descriptions-item>
        </el-descriptions>
        <div style="display: flex; gap: 8px; margin: 12px 0">
          <el-button size="small" :disabled="detail.status === 'STOPPED'" @click="campaignOp('stop', detail)">停发</el-button>
          <el-button size="small" @click="campaignOp('recall', detail)">撤回未读</el-button>
          <el-button size="small" :disabled="detail.metrics.failed === 0" @click="campaignOp('retry', detail)">重试失败</el-button>
        </div>
        <el-form inline>
          <el-form-item label="收件人筛选">
            <el-select v-model="recipientState" clearable style="width: 160px" @change="loadRecipients">
              <el-option label="已投递" value="delivered" /><el-option label="已读" value="read" />
              <el-option label="已撤回" value="revoked" /><el-option label="跳过" value="skipped" />
              <el-option label="停止" value="stopped" /><el-option label="失败" value="failed" />
            </el-select>
          </el-form-item>
        </el-form>
        <el-table :data="recipients" size="small" stripe max-height="340">
          <el-table-column prop="userId" label="用户" width="120" />
          <el-table-column prop="status" label="状态" width="100" />
          <el-table-column prop="errorCode" label="原因" />
          <el-table-column label="已读时间" width="160"><template #default="{ row }">{{ row.readAt ? formatDateTime(row.readAt) : '—' }}</template></el-table-column>
        </el-table>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; }
</style>
