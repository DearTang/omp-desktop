<script setup lang="ts">
/** 本会话实际执行过的文件修改；数据来自转录，不依赖 Git。 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyDialog, MyIcon, MyResultState, MySelect, MyTooltip, toast } from '@/components/MyUI'
import type { CheckpointFilePreview, CheckpointHistoryEntry } from '@/api/omp/commands'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { RemoteFileScope } from '@/services/omp/remote-dev'
import { gitChangeFor, type SessionChangesView } from '../composables/use-session-changes'
import { formatClockTime } from './task-hud'
import FileViewPane from './FileViewPane.vue'

const props = defineProps<{
  session: OmpSession | null
  workspace?: string
  remoteScope?: RemoteFileScope
  changes: SessionChangesView
  preselect?: { root: string; path: string; request: number } | null
  request?: number
}>()
const emit = defineEmits<{
  'dirty-change': [dirty: boolean]
  'consume-preselect': []
}>()

const { t } = useLocale()
const selected = ref<{ root: string; path: string } | null>(null)
const files = computed(() => props.changes.changes.changes)
const missing = computed(() => props.changes.changes.unmatched > 0)
const hasBashChanges = computed(() => Boolean(props.session?.state.messages?.some((message) => message.tools.some((tool) =>
  /^(bash|shell|terminal|sh|zsh|powershell|cmd|run_command|execute_command|exec)$/i.test(tool.name)
  && tool.status === 'success'
  && /\b(rm|mv|cp|mkdir|touch|tee)\b|sed\s+-i|perl\s+-pi|git\s+(checkout|restore|reset|clean)\b|>\s*[^&]/i.test(tool.argsText),
))))
const rewind = computed(() => props.changes.rewind)
const rewindableFiles = computed(() => files.value.filter((item) => sameRoot(item.root, props.workspace)))
const rewindOpen = ref(false)
const rewindPaths = ref<string[]>([])
const rewindFiles = ref<CheckpointFilePreview[]>([])
const rewindLoading = ref(false)
const rewindError = ref('')
const rewindTarget = ref('')
const rewindHistoryOpen = ref(false)
const rewriteConfirmPaths = ref<string[]>([])
const rewindBusyPaths = computed(() => new Set(rewriteConfirmPaths.value))
const safeRewindFiles = computed(() => rewindFiles.value.filter((item) => ['safe', 'new', 'deleted'].includes(item.state)))
const ignoredRewindFiles = computed(() => rewindFiles.value.filter((item) => item.state === 'ignored'))
const blockedRewindFiles = computed(() => rewindFiles.value.filter((item) => !['safe', 'new', 'deleted', 'ignored'].includes(item.state)))
const rewindNodeOptions = computed(() => rewind.value.nodes.map((node) => ({
  value: node.refName,
  label: `${formatClockTime(Math.floor(node.createdAt / 1_000_000))} · ${node.kind === 'baseline' ? t('omp.sessionChangesCheckpointBaseline') : t('omp.sessionChangesCheckpointChange', { n: node.files.length })}`,
})))

function sameRoot(left: string, right: string | undefined): boolean {
  const normalize = (value: string) => {
    const cleaned = value.replaceAll('\\', '/').replace(/\/+$/, '')
    return /^[A-Za-z]:|^\/\//.test(cleaned) ? cleaned.toLowerCase() : cleaned
  }
  return normalize(left) === normalize(right ?? '')
}

function canRewind(item: { root: string }): boolean {
  return rewind.value.supported && sameRoot(item.root, props.workspace)
}

function rewindStateLabel(state: CheckpointFilePreview['state']): string {
  switch (state) {
    case 'safe': return t('omp.sessionChangesUndoSafe')
    case 'modified': return t('omp.sessionChangesUndoModified')
    case 'new': return t('omp.sessionChangesUndoNew')
    case 'deleted': return t('omp.sessionChangesUndoDeleted')
    case 'ignored': return t('omp.sessionChangesUndoIgnored')
    case 'type-mismatch': return t('omp.sessionChangesUndoTypeMismatch')
    case 'read-failed': return t('omp.sessionChangesUndoReadFailed')
    default: return t('omp.sessionChangesUndoMissing')
  }
}

function rewindErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function loadRewindPreview(): Promise<void> {
  rewindFiles.value = []
  rewindError.value = ''
  rewindLoading.value = true
  try {
    rewindFiles.value = await rewind.value.preview(rewindPaths.value)
  } catch (error) {
    rewindError.value = rewindErrorText(error)
  } finally {
    rewindLoading.value = false
  }
}

/** 撤销前先预检：不安全文件会在对话框里标出，只写入安全文件。 */
async function startRewind(paths: string[]): Promise<void> {
  if (!rewind.value.supported || rewind.value.locked || !paths.length) return
  rewindPaths.value = paths
  rewindTarget.value = rewind.value.nodes.find((node) => node.kind === 'baseline')?.refName ?? ''
  rewindOpen.value = true
  await loadRewindPreview()
}

async function confirmRewind(): Promise<void> {
  const paths = safeRewindFiles.value.map((item) => item.path)
  if (rewindLoading.value || !paths.length || rewind.value.locked || rewind.value.busy) return
  rewindLoading.value = true
  rewindError.value = ''
  try {
    const result = await rewind.value.apply(paths, rewindTarget.value)
    if (!result.ok) {
      rewindError.value = result.output || t('omp.sessionChangesUndoFailed', { message: '' })
      return
    }
    rewindOpen.value = false
    toast(t('omp.sessionChangesUndoDone', { n: paths.length }), { type: 'success' })
  } catch (error) {
    rewindError.value = rewindErrorText(error)
  } finally {
    rewindLoading.value = false
  }
}

async function reapplyFile(path: string): Promise<void> {
  if (rewind.value.busy) return
  rewriteConfirmPaths.value = [path]
  try {
    const result = await rewind.value.reapply([path])
    if (!result.ok) {
      toast(t('omp.sessionChangesReapplyFailed', { message: result.output || '' }), { type: 'error' })
    }
  } catch (error) {
    toast(t('omp.sessionChangesReapplyFailed', { message: rewindErrorText(error) }), { type: 'error' })
  } finally {
    rewriteConfirmPaths.value = []
  }
}

async function reapplyHistory(entry: CheckpointHistoryEntry): Promise<void> {
  if (rewind.value.busy) return
  rewriteConfirmPaths.value = entry.paths
  try {
    const result = await rewind.value.reapply(entry.paths, entry)
    if (!result.ok) {
      toast(t('omp.sessionChangesReapplyFailed', { message: result.output || '' }), { type: 'error' })
      return
    }
    rewindHistoryOpen.value = false
    toast(t('omp.sessionChangesReapplyDone', { n: entry.paths.length }), { type: 'success' })
  } catch (error) {
    toast(t('omp.sessionChangesReapplyFailed', { message: rewindErrorText(error) }), { type: 'error' })
  } finally {
    rewriteConfirmPaths.value = []
  }
}

watch(() => props.request, () => {
  const target = props.preselect
  if (!target) {
    selected.value = null
    return
  }
  selected.value = target
  emit('consume-preselect')
}, { immediate: true })

/** 切会话 / 换工作区后旧预览不再属于当前上下文：连同草稿脏态一起清掉。 */
watch(() => [props.session, props.workspace], () => {
  selected.value = null
  emit('dirty-change', false)
})

function openFile(root: string, path: string): void {
  selected.value = { root, path }
}

/** 该文件在当前工作区里的 Git 行数统计；附加目录或 Git 不可用时为 undefined。 */
function gitChangeOf(item: { root: string; path: string }) {
  if (!props.changes.statsAvailable) return undefined
  return gitChangeFor(props.changes.gitChanges, props.workspace, item.root, item.path)
}

function onFileDirty(dirty: boolean): void {
  emit('dirty-change', dirty)
}

function closePreview(): void {
  selected.value = null
  emit('dirty-change', false)
}
</script>

<template>
  <section class="session-changes" :aria-label="t('omp.sessionChangesTitle')">
    <header class="changes-head">
      <div class="changes-head-text">
        <h3>{{ t('omp.sessionChangesTitle') }}</h3>
        <p>{{ t('omp.sessionChangesHint') }}</p>
      </div>
      <div class="changes-head-actions">
        <MyTooltip v-if="rewind.canReapply" :content="t('omp.sessionChangesHistory')" placement="bottom">
          <button
            type="button"
            class="changes-refresh"
            :disabled="rewind.busy"
            :aria-label="t('omp.sessionChangesHistory')"
            @click="rewindHistoryOpen = true"
          >
            <MyIcon name="Timer" />
          </button>
        </MyTooltip>
        <MyTooltip
          v-if="rewind.supported"
          :content="rewind.locked ? t('omp.sessionChangesUndoLocked') : t('omp.sessionChangesUndoAll')"
          placement="bottom"
        >
          <button
            type="button"
            class="changes-refresh"
            :disabled="rewind.locked || rewind.busy || rewindLoading || !rewindableFiles.length"
            :aria-label="t('omp.sessionChangesUndoAll')"
            @click="startRewind(rewindableFiles.map((item) => item.path))"
          >
            <MyIcon name="RefreshLeft" />
          </button>
        </MyTooltip>
        <MyTooltip :content="t('omp.sessionChangesRefresh')" placement="bottom">
          <button
            type="button"
            class="changes-refresh"
            :disabled="changes.loading"
            :aria-label="t('omp.sessionChangesRefresh')"
            @click="changes.refresh"
          >
            <MyIcon name="RefreshRight" :spin="changes.loading" />
          </button>
        </MyTooltip>
      </div>
    </header>

    <FileViewPane
      v-if="selected && workspace"
      :cwd="remoteScope ? workspace : selected.root"
      :path="selected.path"
      :remote-scope="remoteScope"
      :initial-view="'changes'"
      @dirty-change="onFileDirty"
      @close="closePreview"
    />
    <template v-else>
      <p v-if="!session" class="changes-empty">{{ t('omp.sessionChangesNeedSession') }}</p>
      <p v-else-if="!workspace" class="changes-empty">{{ t('omp.fileTreeNeedWorkspace') }}</p>
      <MyResultState
        v-else-if="!files.length"
        type="empty"
        :title="t('omp.sessionChangesEmpty')"
        :description="t('omp.sessionChangesEmptyHint')"
        compact
      />
      <ul v-else class="changes-list">
        <li v-for="item in files" :key="`${item.root}:${item.path}`" class="change-row">
          <button type="button" class="change-file" @click="openFile(item.root, item.path)">
            <MyIcon name="Document" class="change-icon" :class="`is-${item.status}`" />
            <span class="change-path" :class="{ 'is-rewound': rewind.rewound.has(item.path) }">{{ item.path }}</span>
            <template v-if="gitChangeOf(item)">
              <span class="change-stat is-added">+{{ gitChangeOf(item)!.added }}</span>
              <span class="change-stat is-removed">-{{ gitChangeOf(item)!.removed }}</span>
            </template>
            <span class="change-count" :title="t('omp.sessionChangesTimesHint', { n: item.count })">
              {{ t('omp.sessionChangesTimes', { n: item.count }) }}
            </span>
            <span class="change-meta">{{ formatClockTime(item.lastAt) }}</span>
          </button>
          <div v-if="canRewind(item)" class="change-actions">
            <MyTooltip
              :content="rewind.locked ? t('omp.sessionChangesUndoLocked') : t('omp.sessionChangesUndoFile')"
              placement="top"
            >
              <button
                type="button"
                class="change-action"
                :disabled="rewind.locked || rewind.busy || rewindLoading"
                :aria-label="t('omp.sessionChangesUndoFile')"
                @click="startRewind([item.path])"
              >
                <MyIcon name="RefreshLeft" />
              </button>
            </MyTooltip>
            <MyTooltip
              v-if="rewind.rewound.has(item.path)"
              :content="t('omp.sessionChangesReapply')"
              placement="top"
            >
              <button
                type="button"
                class="change-action"
                :disabled="rewind.locked || rewind.busy"
                :aria-label="t('omp.sessionChangesReapply')"
                @click="reapplyFile(item.path)"
              >
                <MyIcon name="RefreshRight" />
              </button>
            </MyTooltip>
          </div>
          <span class="change-source">{{ item.source === 'main' ? t('omp.sessionChangesMain') : item.source.replace(/^subagent:[^:]+:/, '') }}</span>
        </li>
      </ul>
      <p v-if="missing" class="changes-note">{{ t('omp.sessionChangesUnmatched', { n: props.changes.changes.unmatched }) }}</p>
      <p v-if="hasBashChanges" class="changes-note">{{ t('omp.sessionChangesBashHint') }}</p>
      <p v-if="props.changes.partial" class="changes-note is-error">{{ t('omp.sessionChangesPartial') }}</p>
    </template>

    <MyDialog
      v-model="rewindOpen"
      :title="t('omp.sessionChangesUndoTitle')"
      :confirm-text="t('omp.sessionChangesUndoConfirm')"
      :cancel-text="t('common.cancel')"
      manual-close
      :confirm-disabled="rewindLoading || !safeRewindFiles.length || rewind.locked || rewind.busy"
      @confirm="confirmRewind"
    >
      <p class="rewind-hint">{{ t('omp.sessionChangesUndoHint') }}</p>
      <label class="rewind-target">
        <span>{{ t('omp.sessionChangesUndoTarget') }}</span>
        <MySelect
          v-model="rewindTarget"
          :options="rewindNodeOptions"
          :disabled="rewindLoading"
          :aria-label="t('omp.sessionChangesUndoTarget')"
        />
      </label>
      <p v-if="rewindLoading" class="rewind-hint" role="status">{{ t('omp.sessionChangesUndoChecking') }}</p>
      <template v-else>
        <p v-if="blockedRewindFiles.length" class="rewind-summary is-warning" role="status">
          {{ t('omp.sessionChangesPartialIgnored', { n: blockedRewindFiles.length + ignoredRewindFiles.length }) }}
        </p>
        <ul v-if="safeRewindFiles.length" class="rewind-list">
          <li v-for="file in safeRewindFiles" :key="`safe:${file.path}`" class="rewind-file" :class="`is-${file.state}`">
            <MyIcon name="Document" class="rewind-icon" />
            <span class="rewind-path">{{ file.path }}</span>
            <span class="rewind-state">{{ rewindStateLabel(file.state) }}</span>
          </li>
        </ul>
        <ul v-if="ignoredRewindFiles.length" class="rewind-list">
          <li v-for="file in ignoredRewindFiles" :key="`ignored:${file.path}`" class="rewind-file is-ignored">
            <MyIcon name="Document" class="rewind-icon" />
            <span class="rewind-path">{{ file.path }}</span>
            <span class="rewind-state">{{ rewindStateLabel(file.state) }}</span>
          </li>
        </ul>
        <ul v-if="blockedRewindFiles.length" class="rewind-list">
          <li v-for="file in blockedRewindFiles" :key="`blocked:${file.path}`" class="rewind-file is-blocked">
            <MyIcon name="Warning" class="rewind-icon" />
            <span class="rewind-path">{{ file.path }}</span>
            <span class="rewind-state" :title="file.reason">{{ rewindStateLabel(file.state) }}</span>
          </li>
        </ul>
        <p v-if="!rewindFiles.length" class="rewind-hint">{{ t('omp.sessionChangesUndoNothing') }}</p>
      </template>
      <MyAlert v-if="rewindError" tone="warning" compact>{{ rewindError }}</MyAlert>
    </MyDialog>

    <MyDialog
      v-model="rewindHistoryOpen"
      :title="t('omp.sessionChangesHistoryTitle')"
      :hide-footer="true"
    >
      <p v-if="!rewind.history.length" class="rewind-hint">{{ t('omp.sessionChangesHistoryEmpty') }}</p>
      <ul v-else class="rewind-list">
        <li v-for="entry in [...rewind.history].reverse()" :key="entry.redoRef" class="rewind-history-row">
          <div>
            <span class="rewind-history-time">{{ formatClockTime(Math.floor(entry.createdAt / 1_000_000)) }}</span>
            <span class="rewind-history-paths">{{ entry.paths.join(', ') }}</span>
          </div>
          <button
            type="button"
            class="change-action"
            :disabled="rewind.busy || rewind.locked || rewindBusyPaths.size > 0"
            :aria-label="t('omp.sessionChangesReapply')"
            @click="reapplyHistory(entry)"
          >
            <MyIcon name="RefreshRight" />
          </button>
        </li>
      </ul>
    </MyDialog>
  </section>
</template>

<style scoped lang="scss">
.session-changes {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  /* 面板宽度随副窗拖拽变化：次数等次级信息按面板自身宽度收纳 */
  container-type: inline-size;
}

.changes-head {
  position: relative;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: $space-2 $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);

  h3 {
    margin: 0;
    font-size: $fs-sm;
    color: var(--text-primary);
  }

  p {
    margin: $space-1 0 0;
    font-size: $fs-xs;
    line-height: 1.5;
    color: var(--text-tertiary);
  }
}

/* 标题与说明居中；左右留出右上角动作按钮的宽度，保证文字仍居中 */
.changes-head-text {
  min-width: 0;
  padding-inline: 64px;
  text-align: center;
}

/* 头部右上角：撤销全部 + 刷新 */
.changes-head-actions {
  position: absolute;
  top: $space-1;
  right: $space-1;
  display: flex;
  gap: 2px;
}

.changes-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  &:disabled {
    cursor: default;
    opacity: 0.7;
  }
}

.changes-list {
  flex: 1 1 auto;
  margin: 0;
  padding: $space-1;
  overflow-y: auto;
  list-style: none;
}

.change-row {
  position: relative;
}

.change-file {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  min-height: 32px;
  /* 右侧给撤销/重新应用按钮留位，路径省略号不会压到按钮下面 */
  padding: $space-1 96px $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;

  &:hover,
  &:focus-visible {
    background: var(--accent-subtle);
    outline: none;
  }
}

/* 行内动作：撤销 / 重新应用（不参与整行点击，避免误开预览） */
.change-actions {
  position: absolute;
  top: 4px;
  right: $space-1;
  display: flex;
  gap: 2px;
}

.change-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  &:disabled {
    cursor: default;
    opacity: 0.45;
  }
}

.change-icon {
  flex: none;
  color: var(--text-tertiary);

  &.is-success { color: var(--success); }
  &.is-error { color: var(--danger); }
}

.change-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-family: $font-mono;
  font-size: $fs-xs;
  text-overflow: ellipsis;
  white-space: nowrap;

  &.is-rewound {
    color: var(--text-tertiary);
    text-decoration: line-through;
  }
}

.change-meta,
.change-count {
  flex: none;
  color: var(--text-tertiary);
  font-size: $font-size-metadata;
}

.change-stat {
  flex: none;
  font-family: $font-mono;
  font-size: $font-size-metadata;

  &.is-added { color: var(--success); }
  &.is-removed { color: var(--danger); }
}

/* 窄副窗：保留路径、行数统计与时间，修改次数让位（悬停提示仍在） */
@container (max-width: 380px) {
  .change-count {
    display: none;
  }
}

.change-source {
  display: block;
  flex: none;
  padding: 0 $space-2 $space-1 $space-8;
  overflow: hidden;
  color: var(--text-tertiary);
  font-size: $font-size-metadata;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.changes-empty,
.changes-note {
  margin: 0;
  padding: $space-3;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.changes-note.is-error {
  color: var(--danger);
}

/* 撤销确认对话框：逐文件列出可撤销 / 不安全状态 */
.rewind-hint {
  margin: 0 0 $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.5;
}

.rewind-target {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);

  > :deep(.my-select) {
    flex: 1 1 auto;
    min-width: 0;
  }
}

.rewind-summary {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  line-height: 1.5;

  &.is-warning { color: var(--warning); }
}

.rewind-history-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 0;

  > div {
    flex: 1 1 auto;
    min-width: 0;
  }
}

.rewind-history-time {
  display: block;
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.rewind-history-paths {
  display: block;
  overflow: hidden;
  color: var(--text-tertiary);
  font-family: $font-mono;
  font-size: $font-size-metadata;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rewind-list {
  max-height: 320px;
  margin: 0 0 $space-2;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}

.rewind-file {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 0;
  font-size: $fs-xs;

  &.is-modified .rewind-state {
    color: var(--danger);
  }

  &.is-ignored .rewind-state,
  &.is-blocked .rewind-state {
    color: var(--warning);
  }

  &.is-new .rewind-state,
  &.is-deleted .rewind-state {
    color: var(--accent);
  }
}

.rewind-icon {
  flex: none;
  color: var(--text-tertiary);
}

.rewind-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-family: $font-mono;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rewind-state {
  flex: none;
  color: var(--text-tertiary);
}
</style>
