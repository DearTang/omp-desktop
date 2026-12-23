<script setup lang="ts">
/**
 * 项目右键「查看 worktree 列表」：列出主检出与全部分支工作树。
 *
 * 只有 ~/.omp/wt 下的工作树可以在这里移除（Rust 侧同样强校验）；用户自己
 * 在别处建的 worktree 只读展示，避免 GUI 误删任意目录。移除不删分支，
 * 分支仍留在本地，需要删分支去 Git 管理。
 */
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { MyButton, MyDialog, MyIcon, MySpinner, confirmDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { gitWorktreeList, gitWorktreeRemove, listSessions, openInApp } from '@/api/omp/commands'
import type { GitWorktreeEntry, SessionMeta } from '@/api/omp/types'
import { GIT_WORKSPACE_CHANGED_EVENT, WORKTREE_CHANGED_EVENT } from '@/services/omp/git-workspace'
import { allSessions } from '@/services/omp/session-registry'
import { rememberWorktreeOwner, sameWorkspacePath, worktreeOwnerOf } from '@/services/omp/worktree-owners'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

const props = defineProps<{
  modelValue: boolean
  workspace: string
}>()

const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>()

const { t } = useLocale()
const router = useRouter()
const projects = useOmpProjectsStore()

const loading = ref(false)
const error = ref('')
const entries = ref<GitWorktreeEntry[]>([])
/** 各工作树的会话来源：用于行内显示最近会话名与「进入会话」选目标 */
const sessions = ref<SessionMeta[]>([])
const removing = ref('')
/** 加载批次：切换 workspace / 重开弹窗时丢弃上一批的晚到结果 */
let generation = 0

/** fresh=true 用于移除后的重载：不能共享移除前发出的在途列表请求 */
async function load(fresh = false): Promise<void> {
  if (!props.workspace) return
  const request = ++generation
  loading.value = true
  error.value = ''
  try {
    // 会话列表只用于展示标题：失败静默，不阻塞工作树列表展示（进入会话时会再请求并报错）
    const [list, sessionList] = await Promise.all([
      gitWorktreeList(props.workspace, fresh),
      listSessions(1000, true).catch(() => null),
    ])
    if (request !== generation) return
    entries.value = list
    if (sessionList) sessions.value = sessionList
  } catch (cause) {
    if (request !== generation) return
    error.value = cause instanceof Error ? cause.message : String(cause)
    entries.value = []
  } finally {
    if (request === generation) loading.value = false
  }
}

/** 该工作树最近一条未归档会话（与「进入会话」同口径） */
function latestSessionOf(path: string): SessionMeta | undefined {
  return sessions.value
    .filter((session) => sameWorkspacePath(session.cwd, path) && !projects.isSessionArchived(session.id))
    .sort((a, b) => b.modified - a.modified)[0]
}

/** 每条工作树对应的展示会话（路径 → 最近会话），随会话列表与归档状态响应式重算 */
const latestSessions = computed(() => {
  const map = new Map<string, SessionMeta>()
  for (const entry of entries.value) {
    const latest = latestSessionOf(entry.path)
    if (latest) map.set(entry.path, latest)
  }
  return map
})

function sessionLabel(path: string): string {
  const session = latestSessions.value.get(path)
  if (!session) return t('omp.gitWorktreeNoSessionShort')
  return projects.sessionTitleOf(session.id, session.title || t('omp.unnamedSession'))
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) void load()
  },
  { immediate: true },
)

watch(
  () => props.workspace,
  () => {
    if (props.modelValue) void load()
  },
)

function branchLabel(entry: GitWorktreeEntry): string {
  if (entry.branch) return entry.branch
  return entry.detached ? t('omp.gitDetached') : t('omp.gitWorktreeNoBranch')
}

/** 归属项目根：当前工作区是工作树时取主检出，避免写出「工作树 → 工作树」归属 */
function projectRoot(): string {
  const owner = worktreeOwnerOf(props.workspace)
  if (owner) return owner
  const main = entries.value.find((item) => item.isMain)?.path
  const isWorktree = entries.value.some((item) => !item.isMain && sameWorkspacePath(item.path, props.workspace))
  return isWorktree && main ? main : props.workspace
}

/** 该工作树里还在跑的会话数：Windows 上文件被占用时目录改名会失败，提前提醒 */
function liveSessionCount(path: string): number {
  return allSessions().filter((session) => {
    if (session.isDisposed) return false
    const state = session.state.status
    if (state.exited || state.exitCode !== null) return false
    return sameWorkspacePath(session.cwd, path)
  }).length
}

async function openSession(entry: GitWorktreeEntry, create: boolean): Promise<void> {
  try {
    let task = 'new'
    if (!create) {
      // 与项目扫描同口径：只取最近 300 条会漏掉较旧工作树里的会话。
      if (!sessions.value.length) sessions.value = await listSessions(1000, true)
      const latest = latestSessionOf(entry.path)
      if (!latest) {
        toast(t('omp.gitWorktreeNoSession'), { type: 'error' })
        return
      }
      task = latest.id
    }
    // 归属账本先登记：CLI 创建的 worktree 可能还没入账，会话启动时才能
    // 认回源项目并把工作树目录自动加入其附加目录。
    rememberWorktreeOwner(entry.path, projectRoot())
    await router.push({ path: '/workbench', query: { task, cwd: entry.path, t: String(Date.now()) } })
    emit('update:modelValue', false)
  } catch (cause) {
    toast(t('omp.gitActionFailed', { reason: cause instanceof Error ? cause.message : String(cause) }), {
      type: 'error',
    })
  }
}

async function reveal(entry: GitWorktreeEntry): Promise<void> {
  try {
    await openInApp('explorer', entry.path)
  } catch (cause) {
    toast(t('omp.gitActionFailed', { reason: cause instanceof Error ? cause.message : String(cause) }), {
      type: 'error',
    })
  }
}

async function remove(entry: GitWorktreeEntry): Promise<void> {
  if (removing.value || !entry.managed || entry.isMain) return
  const live = liveSessionCount(entry.path)
  if (live > 0) {
    toast(t('omp.gitWorktreeRemoveInUse'), { type: 'error' })
    return
  }
  if (entry.locked !== null) return
  const confirmed = await confirmDialog({
    title: t('omp.gitWorktreeRemoveTitle'),
    message:
      entry.dirty
        ? t('omp.gitWorktreeRemoveDirtyConfirm', { branch: branchLabel(entry), path: entry.path })
        : t('omp.gitWorktreeRemoveConfirm', { branch: branchLabel(entry), path: entry.path }),
    type: 'error',
    confirmButtonText: t('omp.gitWorktreeRemove'),
    cancelButtonText: t('common.cancel'),
  })
  if (!confirmed) return
  removing.value = entry.path
  try {
    const result = await gitWorktreeRemove(props.workspace, entry.path, entry.dirty)
    if (!result.ok) {
      toast(t('omp.gitActionFailed', { reason: result.output || t('omp.gitExitCode', { code: result.exitCode ?? '?' }) }), {
        type: 'error',
      })
      return
    }
    toast(t('omp.gitWorktreeRemoved'))
    // 工作树目录已不存在：同步清掉自动登记的附加目录，否则项目设置保存会被
    // 「目录不可访问」拦截。
    projects.removeProjectExtraDir(projectRoot(), entry.path)
    // 先就地移除，不等下一次 list 往返；真正的目录在 Rust 侧后台删
    entries.value = entries.value.filter((item) => item.path !== entry.path)
    window.dispatchEvent(new Event(GIT_WORKSPACE_CHANGED_EVENT))
    window.dispatchEvent(new Event(WORKTREE_CHANGED_EVENT))
    void load(true)
  } catch (cause) {
    toast(t('omp.gitActionFailed', { reason: cause instanceof Error ? cause.message : String(cause) }), {
      type: 'error',
    })
  } finally {
    removing.value = ''
  }
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.gitWorktreeListTitle')"
    width="min(780px, calc(100vw - 48px))"
    hide-footer
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="wt-panel">
      <p class="wt-repo" :title="workspace">{{ workspace }}</p>
      <p v-if="error" class="wt-state is-error">
        {{ t('omp.gitWorktreeLoadFailed', { reason: error }) }}
      </p>
      <MySpinner v-else-if="loading && !entries.length" class="wt-state" />
      <p v-else-if="!entries.length" class="wt-state">{{ t('omp.gitWorktreeEmpty') }}</p>
      <div v-else class="wt-list">
        <div v-for="entry in entries" :key="entry.path" class="wt-row">
          <MyIcon name="Share" class="wt-icon" />
          <div class="wt-main">
            <div class="wt-title-row">
              <span class="wt-branch">{{ branchLabel(entry) }}</span>
              <span v-if="entry.isMain" class="wt-badge">{{ t('omp.gitWorktreeMain') }}</span>
              <span v-if="entry.locked !== null" class="wt-badge is-warning">{{ t('omp.gitWorktreeLocked') }}</span>
              <span v-if="entry.dirty" class="wt-badge is-warning">{{ t('omp.gitWorktreeDirty') }}</span>
              <span v-if="entry.untracked" class="wt-badge is-warning">{{ t('omp.gitWorktreeUntracked') }}</span>
              <span v-if="liveSessionCount(entry.path) > 0" class="wt-badge is-warning">
                {{ t('omp.gitWorktreeLiveSessions', { count: liveSessionCount(entry.path) }) }}
              </span>
              <span v-if="entry.prunable !== null" class="wt-badge is-warning">{{ t('omp.gitWorktreePrunable') }}</span>
            </div>
            <span class="wt-path" :title="entry.path">{{ entry.path }}</span>
            <div class="wt-meta-row">
              <span v-if="entry.head" class="wt-head">{{ entry.head.slice(0, 12) }}</span>
              <span
                class="wt-session"
                :class="{ 'is-empty': !latestSessions.get(entry.path) }"
                :title="sessionLabel(entry.path)"
              >
                {{ sessionLabel(entry.path) }}
              </span>
            </div>
          </div>
          <MyButton size="small" variant="ghost" @click="reveal(entry)">
            {{ t('omp.gitWorktreeOpen') }}
          </MyButton>
          <MyButton size="small" variant="ghost" @click="openSession(entry, false)">
            {{ t('omp.gitWorktreeEnterSession') }}
          </MyButton>
          <MyButton size="small" variant="ghost" @click="openSession(entry, true)">
            {{ t('omp.gitWorktreeNewSession') }}
          </MyButton>
          <MyButton
            v-if="entry.managed && !entry.isMain && entry.locked === null"
            size="small"
            variant="ghost-danger"
            :loading="removing === entry.path"
            :disabled="!!removing"
            @click="remove(entry)"
          >
            {{ t('omp.gitWorktreeRemove') }}
          </MyButton>
        </div>
      </div>
      <p v-if="entries.some((entry) => !entry.managed && !entry.isMain)" class="wt-hint">
        {{ t('omp.gitWorktreeUnmanagedHint') }}
      </p>
      <div class="wt-footer">
        <MyButton size="small" variant="secondary" :loading="loading" @click="load()">
          {{ t('omp.gitRefresh') }}
        </MyButton>
      </div>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.wt-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  max-height: min(62vh, 560px);
}

.wt-repo {
  margin: 0;
  overflow: hidden;
  color: var(--text-tertiary);
  font: $fs-xs var(--font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wt-state {
  display: block;
  margin: $space-4 0;
  color: var(--text-secondary);
  text-align: center;

  &.is-error {
    color: var(--danger);
  }
}

.wt-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-height: 0;
  overflow-y: auto;
}

.wt-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.wt-icon {
  flex: none;
  color: var(--text-tertiary);
}

.wt-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.wt-title-row {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex-wrap: wrap;
}

.wt-branch {
  font-weight: 600;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.wt-badge {
  padding: 0 4px;
  border-radius: 2px;
  background: var(--accent-subtle);
  color: var(--accent);
  font-size: $fs-xs;

  &.is-warning {
    background: color-mix(in srgb, var(--warning) 16%, transparent);
    color: var(--warning);
  }
}

.wt-path,
.wt-head {
  overflow: hidden;
  color: var(--text-tertiary);
  font: $fs-xs var(--font-mono);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wt-meta-row {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  min-width: 0;
}

.wt-head {
  flex: none;
}

.wt-session {
  min-width: 0;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-overflow: ellipsis;
  white-space: nowrap;

  &.is-empty {
    color: var(--text-tertiary);
  }
}

.wt-hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.wt-footer {
  display: flex;
  justify-content: flex-end;
  padding-top: $space-1;
  border-top: 1px solid var(--border-subtle);
}
</style>
