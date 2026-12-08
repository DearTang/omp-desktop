<script setup lang="ts">
/**
 * 流程库：可复用任务的统一入口（替代侧栏 Agent 管理按钮）。
 *
 * 列表来自 omp 原生资产（技能 / 命令 / 工作流 / 定时任务），本组件只做编目、
 * 搜索、运行与沉淀候选；正文编辑交给 FlowEditorDialog。
 * 运行请求写入 store，工作台消费后走现有新会话链路（见 workbench/index.vue）。
 */
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  MyButton,
  MyDialog,
  MyEmpty,
  MyIcon,
  MySegmented,
  confirmDialog,
  promptDialog,
  toast,
} from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { deleteResource, deleteSkill } from '@/api/omp/commands'
import { useOmpFlowLibraryStore, type FlowDraftItem, type FlowEntry } from '@/stores/modules/omp-flow-library'
import { flowMatchScore } from '@/services/omp/flow-search'
import { requestWorkflowCompose } from '@/services/omp/workflow-compose'
import { formatRelativeTime } from '@/utils/format'
import { workflowCenterFocus, workflowCenterOpen } from '@/services/omp/workflow-center'
import { scheduleManagerOpen } from '@/services/omp/schedule-manager'
import FlowEditorDialog from './FlowEditorDialog.vue'

const visible = defineModel<boolean>({ default: false })

const props = defineProps<{ workspace: string }>()

const { t } = useLocale()
const router = useRouter()
const store = useOmpFlowLibraryStore()

const query = ref('')
const typeFilter = ref<'all' | 'skill' | 'command' | 'workflow' | 'schedule'>('all')
const loading = ref(false)
const error = ref('')
const editorOpen = ref(false)
const editorEntry = ref<FlowEntry | null>(null)
const editorDraft = ref<{ name: string; title: string; description: string; content: string } | null>(null)

const typeOptions = computed(() => [
  { value: 'all', label: t('omp.flowTypeAll') },
  { value: 'skill', label: t('omp.flowTypeSkill') },
  { value: 'command', label: t('omp.flowTypeCommand') },
  { value: 'workflow', label: t('omp.flowTypeWorkflow') },
  { value: 'schedule', label: t('omp.flowTypeSchedule') },
])

const kindIcon: Record<FlowEntry['kind'], string> = {
  skill: 'MagicStick',
  command: 'Terminal',
  workflow: 'DataLine',
  schedule: 'AlarmClock',
}

const kindLabel = computed<Record<FlowEntry['kind'], string>>(() => ({
  skill: t('omp.flowTypeSkill'),
  command: t('omp.flowTypeCommand'),
  workflow: t('omp.flowTypeWorkflow'),
  schedule: t('omp.flowTypeSchedule'),
}))

const filtered = computed<Array<{ entry: FlowEntry; score: number }>>(() => {
  const scored: Array<{ entry: FlowEntry; score: number }> = []
  for (const entry of store.entries) {
    if (typeFilter.value !== 'all' && entry.kind !== typeFilter.value) continue
    const score = flowMatchScore(query.value, [
      entry.title,
      entry.name,
      entry.description,
      entry.tags.join(' '),
      kindLabel.value[entry.kind],
    ])
    if (score <= 0) continue
    scored.push({ entry, score })
  }
  return scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score
    if (a.entry.missing !== b.entry.missing) return a.entry.missing ? 1 : -1
    return b.entry.lastUsedAt - a.entry.lastUsedAt || b.entry.updatedAt - a.entry.updatedAt
  })
})

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value ?? '')
}

async function refresh(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    await store.refreshCatalog(props.workspace)
  } catch (value) {
    error.value = messageOf(value)
  } finally {
    loading.value = false
  }
}

watch(
  visible,
  (open) => {
    if (!open) return
    void refresh()
  },
  { immediate: true },
)

/**
 * 编辑器是独立弹窗，叠在流程库上时两层文字互相透底（两版 MyDialog 都没有遮罩）。
 * 打开编辑器就收起流程库，保存或取消关闭编辑器后再恢复，用户只看得到一层表单。
 */
watch(editorOpen, (open) => {
  visible.value = !open
})

function runText(entry: FlowEntry, args: string): string {
  const prefix = entry.kind === 'skill' ? `/skill:${entry.name}` : `/${entry.name}`
  return [prefix, args.trim()].filter(Boolean).join(' ')
}

function dispatch(entry: FlowEntry, text: string, mode: 'send' | 'prefill'): void {
  store.requestRun({
    entryId: entry.id,
    text,
    cwd: entry.cwd || props.workspace,
    mode,
  })
  if (mode === 'send') store.touch(entry.id)
  visible.value = false
  void router.push({
    path: '/workbench',
    query: { task: 'new', cwd: entry.cwd || props.workspace, flow: entry.id, t: String(Date.now()) },
  })
}

async function runEntry(entry: FlowEntry, mode: 'send' | 'prefill' = 'send'): Promise<void> {
  if (entry.missing) {
    toast(t('omp.flowMissingHint'), { type: 'info' })
    return
  }
  if (entry.kind === 'workflow') {
    workflowCenterOpen.value = true
    visible.value = false
    return
  }
  if (entry.kind === 'schedule') {
    scheduleManagerOpen.value = true
    visible.value = false
    return
  }
  let args = ''
  if (entry.kind === 'command' && mode === 'send') {
    const value = await promptDialog({
      title: t('omp.flowParamTitle'),
      message: entry.description,
      inputPlaceholder: t('omp.flowParamPlaceholder'),
    })
    if (value === null) return
    args = value
  }
  dispatch(entry, runText(entry, args), mode)
}

function openCreate(): void {
  reviewingDraftId.value = ''
  editorEntry.value = null
  editorDraft.value = null
  editorOpen.value = true
}

function openEdit(entry: FlowEntry): void {
  // 原生文件已删的条目没有可编辑目标：编辑器读不到正文，附件操作还会回落到
  // 同名用户技能（find_skill_dir 的回落），误写别人的目录。
  if (entry.missing) {
    toast(t('omp.flowMissingHint'), { type: 'info' })
    return
  }
  if (entry.kind === 'skill') {
    reviewingDraftId.value = ''
    editorEntry.value = entry
    editorDraft.value = null
    editorOpen.value = true
    return
  }
  if (entry.kind === 'command') {
    visible.value = false
    void router.push({ path: '/settings', query: { section: 'commands' } })
    return
  }
  if (entry.kind === 'workflow') {
    // 工作流只能在工作流中心编辑：带名字打开并落到它的运行记录
    workflowCenterFocus.value = entry.name
    workflowCenterOpen.value = true
    visible.value = false
    return
  }
  scheduleManagerOpen.value = true
  visible.value = false
}

async function onSaved(payload: { name: string; title: string; tags: string; scope: 'user' | 'project' }): Promise<void> {
  const editedId = editorEntry.value?.id
  const reviewedId = reviewingDraftId.value
  reviewingDraftId.value = ''
  if (reviewedId) store.removeDraft(reviewedId)
  await refresh()
  // 编辑时按 id 定位（同名 user/project 技能并存时 name 不够）；新建时按作用域 + 名称匹配
  const entry = editedId
    ? store.entries.find((item) => item.id === editedId)
    : store.entries.find(
        (item) =>
          item.kind === 'skill' &&
          item.name === payload.name &&
          item.scope === payload.scope &&
          (payload.scope === 'user' || item.cwd === props.workspace),
      )
  if (entry) {
    entry.title = payload.title
    entry.tags = payload.tags
      .split(/[,，]/)
      .map((tag) => tag.trim())
      .filter(Boolean)
  }
  editorEntry.value = null
  editorDraft.value = null
}

async function removeEntry(entry: FlowEntry): Promise<void> {
  if (entry.kind === 'workflow') {
    // 删除按钮对工作流不显示；防御性分支与「编辑」保持一致，去工作流中心处理
    workflowCenterFocus.value = entry.name
    workflowCenterOpen.value = true
    visible.value = false
    return
  }
  if (entry.kind === 'schedule') {
    scheduleManagerOpen.value = true
    visible.value = false
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.flowDeleteTitle'),
    message: t('omp.flowDeleteConfirm', { name: entry.title }),
    confirmButtonText: t('common.delete'),
  })
  if (!confirmed) return
  try {
    if (entry.kind === 'skill') {
      await deleteSkill(entry.path, entry.cwd || props.workspace)
    } else {
      await deleteResource(entry.path, entry.cwd || props.workspace)
    }
    store.dismiss(entry.id)
    toast(t('omp.flowDeleted'), { type: 'success' })
  } catch (value) {
    toast(messageOf(value), { type: 'error' })
  }
}

async function dismissEntry(entry: FlowEntry): Promise<boolean> {
  const confirmed = await confirmDialog({
    title: t('omp.flowRemove'),
    message: t('omp.flowRemoveConfirm', { name: entry.title }),
    confirmButtonText: t('omp.flowRemove'),
  })
  if (!confirmed) return false
  store.dismiss(entry.id)
  toast(t('omp.flowRemoved'), { type: 'success' })
  return true
}

/** 编辑器里的「移出流程库」：确认后关闭编辑器 */
async function onEditorDismiss(): Promise<void> {
  const target = editorEntry.value
  if (!target) return
  // 取消确认时不关编辑器：dismissEntry 返回 false 就保持打开
  if (!(await dismissEntry(target))) return
  editorOpen.value = false
  editorEntry.value = null
}

/* ---------- 待审核草稿（「存为流程」生成） ---------- */

/** 正在审核的草稿 id：保存成功后从待审核列表移除 */
const reviewingDraftId = ref('')

function reviewDraft(draft: FlowDraftItem): void {
  if (draft.kind === 'workflow' && draft.definition) {
    requestWorkflowCompose({ draftId: draft.id, definition: draft.definition })
    workflowCenterOpen.value = true
    visible.value = false
    return
  }
  reviewingDraftId.value = draft.id
  editorEntry.value = null
  editorDraft.value = {
    name: draft.name,
    title: draft.title,
    description: draft.description,
    content: draft.content ?? '',
  }
  editorOpen.value = true
}

async function discardDraft(draft: FlowDraftItem): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.flowPendingDiscardTitle'),
    message: t('omp.flowPendingDiscardConfirm', { name: draft.title }),
    confirmButtonText: t('omp.flowPendingDiscard'),
  })
  if (!confirmed) return
  store.removeDraft(draft.id)
  toast(t('omp.flowPendingDiscarded'), { type: 'success' })
}

defineOptions({ name: 'FlowLibraryDialog' })
</script>

<template>
  <MyDialog
    v-model="visible"
    :title="t('omp.flowLibrary')"
    width="min(900px, calc(100vw - 48px))"
    body-max-height="calc(100vh - 240px)"
    body-scroll
    :hide-footer="true"
    dismissable
  >
    <div class="flow-lib">
      <p class="flow-hint">{{ t('omp.flowSubtitle') }}</p>

      <div class="flow-toolbar">
        <el-input
          v-model="query"
          size="small"
          clearable
          :placeholder="t('omp.flowSearchPlaceholder')"
          class="flow-search"
        />
        <MySegmented v-model="typeFilter" :options="typeOptions" size="small" block class="flow-types" />
        <MyButton variant="secondary" size="small" :loading="loading" @click="refresh">
          {{ t('omp.flowRefresh') }}
        </MyButton>
        <MyButton variant="primary" size="small" @click="openCreate">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.flowNew') }}
        </MyButton>
      </div>

      <p v-if="error" class="flow-error" role="alert">{{ error }}</p>

      <!-- 待审核：由会话生成、尚未落盘的流程草稿；审核保存后才进入正式列表 -->
      <section v-if="store.pendingDrafts.length" class="flow-suggestions">
        <div class="section-title">
          {{ t('omp.flowPendingTitle') }}
          <span class="section-count">{{ store.pendingDrafts.length }}</span>
        </div>
        <div v-for="draft in store.pendingDrafts" :key="draft.id" class="suggestion-row">
          <div class="suggestion-main">
            <span class="suggestion-title" :title="draft.description">{{ draft.title }}</span>
            <span class="suggestion-detail">
              {{ draft.kind === 'skill' ? t('omp.flowTypeSkill') : t('omp.flowTypeWorkflow') }}
              · {{ t('omp.flowPendingFrom', { instruction: draft.instruction.slice(0, 80) }) }}
            </span>
          </div>
          <MyButton variant="ghost-primary" size="small" @click="reviewDraft(draft)">
            {{ t('omp.flowPendingReview') }}
          </MyButton>
          <MyButton variant="ghost" size="small" @click="discardDraft(draft)">
            {{ t('omp.flowPendingDiscard') }}
          </MyButton>
        </div>
      </section>

      <div v-if="filtered.length" class="flow-list">
        <div v-for="{ entry } in filtered" :key="entry.id" class="flow-row" :class="{ 'is-missing': entry.missing }">
          <div class="flow-row-main">
            <div class="flow-row-head">
              <MyIcon :name="kindIcon[entry.kind]" class="flow-kind-icon" />
              <span class="flow-title" :title="entry.title">{{ entry.title }}</span>
              <el-tag size="small" effect="plain" type="info">{{ kindLabel[entry.kind] }}</el-tag>
              <el-tag v-if="entry.scope === 'project'" size="small" effect="plain" type="success">
                {{ t('omp.flowScopeProject') }}
              </el-tag>
              <el-tag v-if="entry.hidden" size="small" effect="plain" type="warning">{{ t('omp.flowHiddenBadge') }}</el-tag>
              <el-tag v-if="entry.disabled" size="small" effect="plain" type="danger">{{ t('omp.flowDisabled') }}</el-tag>
              <el-tag v-if="entry.missing" size="small" effect="plain" type="danger">{{ t('omp.flowMissing') }}</el-tag>
            </div>
            <p class="flow-desc" :title="entry.description">{{ entry.description || entry.name }}</p>
            <div class="flow-meta">
              <span class="flow-name">{{ entry.name }}</span>
              <span v-if="entry.tags.length" class="flow-tags">{{ entry.tags.join(' · ') }}</span>
              <span>
                {{
                  entry.lastUsedAt
                    ? t('omp.flowUses', { n: entry.uses }) + ' · ' + formatRelativeTime(entry.lastUsedAt)
                    : t('omp.flowNeverUsed')
                }}
              </span>
              <span v-if="entry.updatedAt">{{ formatRelativeTime(entry.updatedAt) }}</span>
            </div>
          </div>
          <div class="flow-actions">
            <MyButton variant="primary" size="small" :disabled="entry.missing" @click="runEntry(entry)">
              {{ entry.kind === 'workflow' ? t('omp.flowOpenWorkflow') : entry.kind === 'schedule' ? t('omp.flowOpenSchedule') : t('omp.flowRun') }}
            </MyButton>
            <MyButton
              v-if="entry.kind === 'skill' || entry.kind === 'command'"
              variant="ghost"
              size="small"
              :disabled="entry.missing"
              @click="runEntry(entry, 'prefill')"
            >
              {{ t('omp.flowRunPrefill') }}
            </MyButton>
            <MyButton variant="ghost" size="small" @click="openEdit(entry)">{{ t('omp.flowEdit') }}</MyButton>
            <MyButton v-if="entry.missing" variant="ghost-danger" size="small" @click="dismissEntry(entry)">
              {{ t('omp.flowRemove') }}
            </MyButton>
            <MyButton
              v-else-if="entry.kind !== 'workflow'"
              variant="ghost-danger"
              size="small"
              @click="removeEntry(entry)"
            >
              {{ t('common.delete') }}
            </MyButton>
          </div>
        </div>
      </div>
      <MyEmpty
        v-else-if="!loading"
        :description="query || typeFilter !== 'all' ? t('omp.flowEmptySearch') : t('omp.flowEmpty')"
        :image-size="48"
      />
    </div>
  </MyDialog>

  <FlowEditorDialog
    v-model="editorOpen"
    :entry="editorEntry"
    :draft="editorDraft"
    :workspace="workspace"
    @saved="onSaved"
    @dismiss="onEditorDismiss"
  />
</template>

<style scoped lang="scss">
.flow-lib {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.flow-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.flow-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.flow-search {
  width: 220px;
  flex: 1 1 220px;
  max-width: 360px;
}

.flow-types {
  order: 2;
  flex: 1 1 100%;
  min-width: 0;
}

.flow-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
}

.flow-suggestions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  background: var(--bg-elevated, var(--bg-secondary));
}

.section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-secondary);
}

.section-count {
  min-width: 18px;
  padding: 0 5px;
  border-radius: 9px;
  text-align: center;
  font-size: $font-size-metadata;
  background: var(--accent-soft, rgba(64, 128, 255, 0.16));
  color: var(--accent);
}

.suggestion-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.suggestion-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.suggestion-title {
  font-size: $fs-xs;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.suggestion-detail {
  font-size: $font-size-metadata;
  color: var(--text-tertiary);
}

.flow-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: $space-2;
}

.flow-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  transition: border-color 0.15s ease;

  &:hover {
    border-color: var(--border-strong);
  }
}

.flow-row.is-missing {
  opacity: 0.65;
}

.flow-row-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.flow-row-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.flow-kind-icon {
  color: var(--text-secondary);
}

.flow-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.flow-desc {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.flow-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: $font-size-metadata;
  color: var(--text-tertiary);
}

.flow-name {
  font-family: var(--font-mono);
}

.flow-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: auto;
  padding-top: 2px;
}

@media (max-width: 640px) {
  .flow-search {
    width: 100%;
  }
}
</style>
