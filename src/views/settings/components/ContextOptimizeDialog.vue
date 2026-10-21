<script setup lang="ts">
/**
 * 上下文提示词优化与回滚。
 *
 * 流程（严格按需求）：
 * 1. 点「优化提示词」→ 先把当前内容存一份秒级快照（可回滚）；
 * 2. 生成逐条意见，每条独立确认 / 驳回（驳回可填意见并要求重新生成）；
 * 3. 确认后整份重生成并写入，未确认段落必须逐字保留。
 *
 * 关掉对话框不会丢备份：快照已在第 1 步落盘，随时能在备份列表里回滚。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyTag, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import {
  listContextBackups,
  pruneContextBackups,
  readContextBackup,
  restoreContextBackup,
  saveContextFile,
  snapshotContextFile,
} from '@/api/omp/commands'
import { reviewContext, rewriteContext, type ContextAdvice } from '@/services/omp/context-optimizer'
import { emitContextChanged } from '@/services/omp/context-events'
import { formatDateTime } from '@/utils/format'
import type { ContextBackupEntry, OmpContextFile } from '@/api/omp/types'

const props = defineProps<{
  modelValue: boolean
  /** 当前编辑的文件类型与作用域 */
  kind: OmpContextFile['kind']
  scope: OmpContextFile['scope']
  /** 当前正文（内存里的草稿，可能是未保存的编辑） */
  content: string
  /** 磁盘指纹：写入时回传做乐观并发校验 */
  revision: string
  /** 目标工作区（项目级必填） */
  cwd?: string
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', value: boolean): void
  (event: 'applied', entry: OmpContextFile): void
}>()

defineOptions({ name: 'ContextOptimizeDialog' })

const { t } = useLocale()

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/** 生成意见中 / 应用中：两个阶段都可能很慢，按钮要分别显示状态 */
const phase = ref<'idle' | 'review' | 'apply'>('idle')
const error = ref('')
const advice = ref<ContextAdvice[]>([])
/** 逐条处置：index -> 是否确认 / 驳回意见 */
const decisions = ref<Record<number, { accepted: boolean; feedback: string }>>({})
/** 用户可改写「建议改成」的正文 */
const drafts = ref<Record<number, string>>({})
const backups = ref<ContextBackupEntry[]>([])

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const acceptedCount = computed(
  () => Object.values(decisions.value).filter((item) => item.accepted).length,
)
/** 生成意见那一刻的正文与指纹：意见的段落序号只对这一刻的正文成立 */
const basis = ref<{ content: string; revision: string } | null>(null)

const rejectedEntries = computed(() =>
  Object.entries(decisions.value)
    .filter(([, value]) => !value.accepted && value.feedback.trim())
    .map(([index, value]) => [Number(index), value.feedback.trim()] as const),
)

async function loadBackups(): Promise<void> {
  try {
    backups.value = await listContextBackups(props.kind, props.scope, props.cwd)
  } catch (err) {
    error.value = messageOf(err)
  }
}

/** 打开时先刷新备份列表；不自动生成意见——生成要花一次模型调用 */
watch(
  () => props.modelValue,
  (value) => {
    if (!value) return
    error.value = ''
    advice.value = []
    decisions.value = {}
    drafts.value = {}
    basis.value = null
    void loadBackups()
  },
  { immediate: true },
)

/** 生成（或按驳回意见重新生成）逐条意见 */
async function generate(): Promise<void> {
  if (phase.value !== 'idle') return
  phase.value = 'review'
  error.value = ''
  try {
    // 需求：点优化按钮先备份。快照在生成意见之前落盘，
    // 即便后面全程放弃，用户也有一个「点之前」的还原点。
    // 快照会把草稿写盘，内容与指纹随之推进——意见的段落序号只对这一刻的
    // 正文成立，应用时必须用同一份基准，否则用户再改草稿就会错位替换
    const entry = await ensureSnapshot()
    basis.value = { content: props.content, revision: entry.revision }
    const feedback: Record<number, string> = {}
    for (const [index, note] of rejectedEntries.value) feedback[index] = note
    const next = await reviewContext(props.content, { cwd: props.cwd, feedback })
    if (!next.length) {
      advice.value = []
      toast(t('omp.contextOptimizeNoAdvice'), { type: 'info' })
      return
    }
    advice.value = next
    // 新一轮意见默认全部待定：用户必须显式确认，不会因为重新生成就把改动写进去
    decisions.value = {}
    drafts.value = Object.fromEntries(next.map((item) => [item.index, item.suggestion]))
  } catch (err) {
    error.value = messageOf(err)
    toast(t('common.actionFailed', { reason: error.value }), { type: 'error' })
  } finally {
    phase.value = 'idle'
  }
}

function confirmAdvice(item: ContextAdvice): void {
  decisions.value = { ...decisions.value, [item.index]: { accepted: true, feedback: '' } }
}

function rejectAdvice(item: ContextAdvice): void {
  const current = decisions.value[item.index]
  decisions.value = {
    ...decisions.value,
    [item.index]: { accepted: false, feedback: current?.feedback ?? '' },
  }
}

function setFeedback(item: ContextAdvice, value: string): void {
  const current = decisions.value[item.index] ?? { accepted: false, feedback: '' }
  decisions.value = { ...decisions.value, [item.index]: { ...current, feedback: value } }
}

/** 应用：确认条目替换，其余逐字保留；写入前再备份一次 */
async function apply(): Promise<void> {
  if (phase.value !== 'idle' || !acceptedCount.value) return
  phase.value = 'apply'
  error.value = ''
  try {
    const decisionsList = advice.value.map((item) => ({
      index: item.index,
      suggestion: drafts.value[item.index] ?? item.suggestion,
      accepted: decisions.value[item.index]?.accepted ?? false,
    }))
    // 必须用快照时的基准：快照已把草稿写盘（指纹推进），拿打开对话框时的
    // props.revision 去保存，dirty 草稿场景必然 conflict
    if (!basis.value) return
    const result = await rewriteContext(basis.value.content, decisionsList, { cwd: props.cwd })
    const entry = await saveContextFile(
      props.kind,
      props.scope,
      result.content,
      props.cwd,
      basis.value.revision,
    )
    emitContextChanged({ kind: entry.kind, scope: entry.scope, path: entry.path })
    emit('applied', entry)
    toast(
      result.usedModel
        ? t('omp.contextOptimizeApplied')
        : t('omp.contextOptimizeAppliedLocal'),
      { type: 'success' },
    )
    open.value = false
    await loadBackups()
  } catch (err) {
    error.value = messageOf(err)
    toast(t('common.actionFailed', { reason: error.value }), { type: 'error' })
  } finally {
    phase.value = 'idle'
  }
}

/** 预览中的备份内容（同在对话框内展开，避免把整份文件塞进 confirm 弹窗） */
const previewing = ref<{ name: string; text: string } | null>(null)

/**
 * 把当前内容写盘并留一份秒级快照。
 *
 * 必须走专门的快照命令：普通保存里的备份是按天命名（同一天互相覆盖），
 * 做不了「点优化之前那一刻」的逐次回滚点。
 */
async function ensureSnapshot(): Promise<OmpContextFile> {
  const entry = await snapshotContextFile(
    props.kind,
    props.scope,
    props.content,
    props.cwd,
    basis.value?.revision ?? props.revision,
  )
  await loadBackups()
  return entry
}

async function preview(entry: ContextBackupEntry): Promise<void> {
  try {
    const text = await readContextBackup(props.kind, props.scope, entry.name, props.cwd)
    previewing.value = { name: entry.name, text }
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  }
}

async function rollback(entry: ContextBackupEntry): Promise<void> {
  const ok = await confirmDialog({
    title: t('omp.contextBackupRestoreTitle'),
    message: t('omp.contextBackupRestoreBody', { time: formatDateTime(entry.createdAt) }),
    confirmButtonText: t('omp.contextBackupRestore'),
    cancelButtonText: t('common.cancel'),
  })
  if (!ok) return
  try {
    const restored = await restoreContextBackup(props.kind, props.scope, entry.name, props.cwd)
    emitContextChanged({ kind: restored.kind, scope: restored.scope, path: restored.path })
    emit('applied', restored)
    toast(t('omp.contextBackupRestored'), { type: 'success' })
    open.value = false
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  }
}

async function prune(): Promise<void> {
  try {
    const removed = await pruneContextBackups(props.kind, props.scope, props.cwd)
    await loadBackups()
    toast(t('omp.contextBackupPruned', { n: removed }), { type: 'info' })
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  }
}
</script>

<template>
  <MyDialog v-model="open" :title="t('omp.contextOptimizeTitle')" width="720px">
    <div class="ctx-opt">
      <p class="ctx-opt-hint">{{ t('omp.contextOptimizeHint') }}</p>

      <div class="ctx-opt-actions">
        <MyButton
          size="small"
          variant="primary"
          :loading="phase === 'review'"
          :disabled="phase !== 'idle'"
          @click="generate"
        >
          {{ advice.length ? t('omp.contextOptimizeRegenerate') : t('omp.contextOptimizeGenerate') }}
        </MyButton>
        <MyButton
          size="small"
          :loading="phase === 'apply'"
          :disabled="phase !== 'idle' || !acceptedCount"
          @click="apply"
        >
          {{ t('omp.contextOptimizeApply', { n: acceptedCount }) }}
        </MyButton>
      </div>

      <p v-if="error" class="ctx-opt-error">{{ error }}</p>

      <!-- 逐条意见：确认 / 驳回（驳回可填意见后重新生成） -->
      <div v-if="advice.length" class="ctx-opt-list">
        <article v-for="item in advice" :key="item.index" class="ctx-opt-item">
          <header class="ctx-opt-head">
            <MyTag size="small" type="info">{{ t('omp.contextOptimizeSection', { n: item.index + 1 }) }}</MyTag>
            <MyTag
              v-if="decisions[item.index]?.accepted"
              size="small"
              type="success"
            >
              {{ t('omp.contextOptimizeConfirmed') }}
            </MyTag>
          </header>
          <p class="ctx-opt-original">{{ item.original }}</p>
          <MyTextArea
            :model-value="drafts[item.index] ?? item.suggestion"
            :rows="3"
            @update:model-value="(value: string) => (drafts[item.index] = value)"
          />
          <p v-if="item.rationale" class="ctx-opt-rationale">{{ item.rationale }}</p>
          <div class="ctx-opt-actions">
            <MyButton size="small" variant="primary" @click="confirmAdvice(item)">
              {{ t('omp.contextOptimizeConfirm') }}
            </MyButton>
            <MyButton size="small" @click="rejectAdvice(item)">
              {{ t('omp.contextOptimizeReject') }}
            </MyButton>
          </div>
          <MyTextArea
            v-if="decisions[item.index] && !decisions[item.index].accepted"
            :model-value="decisions[item.index].feedback"
            :rows="2"
            :placeholder="t('omp.contextOptimizeFeedbackPlaceholder')"
            @update:model-value="(value: string) => setFeedback(item, value)"
          />
        </article>
      </div>

      <!-- 备份时间线：可预览、可回滚 -->
      <section class="ctx-opt-backups">
        <header class="ctx-opt-head">
          <h4 class="ctx-opt-title">{{ t('omp.contextBackupTitle', { n: backups.length }) }}</h4>
          <MyButton size="small" :disabled="!backups.length" @click="prune">
            {{ t('omp.contextBackupPrune') }}
          </MyButton>
        </header>
        <p v-if="!backups.length" class="ctx-opt-hint">{{ t('omp.contextBackupEmpty') }}</p>
        <p v-for="entry in backups" :key="entry.name" class="ctx-opt-backup">
          <span>{{ formatDateTime(entry.createdAt) }}</span>
          <span class="ctx-opt-bytes">{{ entry.bytes }} B</span>
          <MyButton size="small" @click="preview(entry)">
            {{ t('omp.contextBackupPreview') }}
          </MyButton>
          <MyButton size="small" @click="rollback(entry)">
            {{ t('omp.contextBackupRestore') }}
          </MyButton>
        </p>
        <div v-if="previewing" class="ctx-opt-preview">
          <header class="ctx-opt-head">
            <span class="ctx-opt-hint">{{ previewing.name }}</span>
            <MyButton size="small" @click="previewing = null">
              {{ t('common.close') }}
            </MyButton>
          </header>
          <pre class="ctx-opt-preview-body">{{ previewing.text }}</pre>
        </div>
      </section>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.ctx-opt {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  max-height: 70vh;
  overflow-y: auto;
}

.ctx-opt-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ctx-opt-actions {
  display: flex;
  gap: $space-2;
  flex-wrap: wrap;
}

.ctx-opt-list {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.ctx-opt-item {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
}

.ctx-opt-original {
  margin: 0;
  padding: $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);
  background: var(--bg-subtle);
  border-radius: $radius-sm;
  white-space: pre-wrap;
}

.ctx-opt-rationale,
.ctx-opt-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.ctx-opt-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
}

.ctx-opt-backups {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  border-top: 1px solid var(--border-subtle);
  padding-top: $space-3;
}

.ctx-opt-title {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
}

.ctx-opt-backup {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: 0;
  font-size: $fs-xs;
}

.ctx-opt-bytes {
  color: var(--text-tertiary);
}

.ctx-opt-preview-body {
  margin: 0;
  padding: $space-2;
  max-height: 240px;
  overflow: auto;
  font-size: $fs-xs;
  white-space: pre-wrap;
  background: var(--bg-subtle);
  border-radius: $radius-sm;
}
</style>
