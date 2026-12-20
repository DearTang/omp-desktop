<script setup lang="ts">
/** 远程 Git 只读视图：状态与 diff，写操作统一交给远端 agent。 */
import { computed, ref, watch } from 'vue'
import { MyAlert, MyButton, MyIcon } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import type { GitDiffResult } from '@/api/omp/types'
import { remoteGitDiff, remoteGitStatus, sameRemoteScope, type RemoteFileScope } from '@/services/omp/remote-dev'
import { toRepoRelativePath, toWorkspaceRelative } from '@/services/omp/git-workspace'
import GitDiffView from './GitDiffView.vue'

const props = defineProps<{ scope: RemoteFileScope; preselectPath?: string }>()
const { t } = useLocale()
const status = ref<Awaited<ReturnType<typeof remoteGitStatus>> | null>(null)
const diff = ref('')
const selected = ref('')
const loading = ref(false)
const diffLoading = ref(false)
const error = ref('')
const truncated = ref(false)
let statusSeq = 0
let diffSeq = 0

/** 远程 diff 与本地共用 GitDiffView 渲染（行号 + 行级着色 + 语法高亮） */
const diffResult = computed<GitDiffResult | null>(() =>
  diff.value
    ? { path: selected.value, availability: 'patch', patch: diff.value, added: 0, removed: 0, summary: '' }
    : null,
)

async function refresh(): Promise<void> {
  const scope = props.scope
  if (!scope.hostId) return
  const seq = ++statusSeq
  loading.value = true
  error.value = ''
  selected.value = ''
  diff.value = ''
  truncated.value = false
  try {
    const result = await remoteGitStatus(scope)
    if (seq !== statusSeq || !sameRemoteScope(scope, props.scope)) return
    status.value = result
    const preselect = props.preselectPath
    if (preselect) {
      const change = (result.changes ?? []).find((item) =>
        toWorkspaceRelative(result.repoRoot, scope.workspace, item.path) === preselect,
      )
      if (change) void openDiff(preselect)
    }
  } catch (cause) {
    if (seq === statusSeq && sameRemoteScope(scope, props.scope)) error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (seq === statusSeq) loading.value = false
  }
}

async function openDiff(path: string): Promise<void> {
  const scope = props.scope
  const seq = ++diffSeq
  selected.value = path
  diff.value = ''
  truncated.value = false
  error.value = ''
  diffLoading.value = true
  try {
    const repoPath = status.value ? toRepoRelativePath(status.value.repoRoot, scope.workspace, path) : path
    // 未跟踪文件也必须请求：后端会为它补 untracked 内容为 patch。
    const result = await remoteGitDiff(scope, repoPath)
    if (seq !== diffSeq || selected.value !== path || !sameRemoteScope(scope, props.scope)) return
    diff.value = result.patch
    truncated.value = result.truncated
  } catch (cause) {
    if (seq === diffSeq && sameRemoteScope(scope, props.scope)) error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (seq === diffSeq) diffLoading.value = false
  }
}

const changes = computed(() => (status.value?.changes ?? []).flatMap((change) => {
  const path = toWorkspaceRelative(status.value!.repoRoot, props.scope.workspace, change.path)
  return path ? [{ ...change, path }] : []
}))
watch(
  () => [props.scope.hostId, props.scope.workspace] as const,
  () => {
    status.value = null
    void refresh()
  },
  { immediate: true },
)
</script>

<template>
  <div class="remote-git">
    <header class="remote-git-head">
      <MyIcon name="Share" />
      <strong>{{ status?.branch || t('omp.gitDetached') }}</strong>
      <span class="flex" />
      <MyButton size="small" :loading="loading" @click="refresh">
        <MyIcon name="RefreshRight" />{{ t('omp.gitRefresh') }}
      </MyButton>
    </header>
    <MyAlert v-if="error" tone="warning" compact>{{ error }}</MyAlert>
    <MyAlert tone="info" compact>{{ t('omp.remoteDev.gitReadOnly') }}</MyAlert>
    <div v-if="status && !status.isRepository" class="remote-git-empty">{{ t('omp.gitNotRepository') }}</div>
    <div v-else class="remote-git-body">
      <ul class="remote-git-list">
        <li v-for="change in changes" :key="`${change.section}:${change.path}`">
          <button type="button" :class="{ active: selected === change.path }" @click="openDiff(change.path)">
            <span>{{ change.path }}</span>
            <small>{{ t(`omp.gitSection${change.section.charAt(0).toUpperCase()}${change.section.slice(1)}`) }}</small>
          </button>
        </li>
        <li v-if="!changes.length && !loading" class="remote-git-empty">{{ t('omp.gitNoChanges') }}</li>
      </ul>
      <div v-if="selected" class="remote-git-diff">
        <GitDiffView :loading="diffLoading" :diff="diffResult" error="" :path="selected" :read-only="true" />
      </div>
      <p v-if="truncated" class="remote-git-note">{{ t('omp.fileViewTruncated') }}</p>
    </div>
  </div>
</template>

<style scoped lang="scss">
.remote-git { display: flex; flex-direction: column; gap: $space-2; height: 100%; min-height: 0; padding: $space-2; }
.remote-git-head { display: flex; align-items: center; gap: $space-2; }
.flex { flex: 1; }
.remote-git-body { display: grid; grid-template-columns: minmax(140px, 35%) 1fr; gap: $space-2; min-height: 0; flex: 1; }
.remote-git-list { list-style: none; margin: 0; padding: 0; overflow: auto; border: 1px solid var(--border-color); border-radius: $radius-md; }
.remote-git-list button { display: flex; flex-direction: column; gap: 2px; width: 100%; padding: $space-2; border: 0; background: transparent; color: var(--text-primary); text-align: left; cursor: pointer; span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } small { color: var(--text-secondary); } &.active { background: var(--fill-hover); } }
.remote-git-diff { min-height: 0; overflow: auto; }
.remote-git-empty { padding: $space-4; text-align: center; color: var(--text-secondary); }
.remote-git-note { color: var(--text-secondary); font-size: $fs-xs; }
</style>
