<script setup lang="ts">
/**
 * 新会话分支选择（「+ → 新会话（选分支…）」的落地对话框）。
 *
 * 用户诉求「打开项目支持选择项目分支」的实现方式：会话跑在**所选分支的
 * 独立工作树**（~/.omp/wt 下）里，主检出目录不动——直接 checkout 会弄脏
 * 用户 IDE 里正开着的检出，与并发会话互相打架。
 *
 * 打开时预检：非 git 仓库 / 本机无 git → 不渲染分支列表，说明原因后关闭，
 * 走普通的新建会话（与不选分支等价）。
 *
 * 当前分支不可选：它已经在主检出里打开着，`git worktree add <路径> <分支>`
 * 会以 "already used by worktree" 拒绝（实测 git 2.x），所以对话框默认落
 * 在第一个别的分支上，而不是默认选中一个必然失败的操作。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyDialog, MyIcon, MyInput, MySpinner, toast } from '@/components/MyUI'
import { gitBranches, gitStatus } from '@/api/omp/commands'
import type { GitBranchEntry } from '@/api/omp/types'

const props = defineProps<{
  modelValue: boolean
  /** 当前项目目录（新会话的目标工作区） */
  workspace: string
}>()

const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  /** 选定分支：checkoutBranch = 已有分支；newBranch = 从当前检出新建 */
  picked: [branch: { checkoutBranch?: string; newBranch?: string }]
}>()

const { t } = useLocale()

const loading = ref(false)
const usable = ref(false)
const branches = ref<GitBranchEntry[]>([])
const selected = ref('')
const newName = ref('')

const open = computed(() => props.modelValue)

async function load(): Promise<void> {
  if (!props.workspace) return
  loading.value = true
  // 换项目或重开时不带着上一次没提交的新分支名
  newName.value = ''
  usable.value = false
  try {
    const status = await gitStatus(props.workspace)
    if (!status.isRepository || !status.gitAvailable) {
      usable.value = false
      return
    }
    const next = await gitBranches(props.workspace)
    branches.value = next
    // 当前分支已经在主检出里打开：git worktree add 会以 "already used by worktree"
    // 拒绝，所以它不可选，默认落在第一个别的分支上
    selected.value = next.find((branch) => !branch.isCurrent)?.name ?? ''
    usable.value = next.length > 0
  } catch (cause) {
    usable.value = false
    toast(t('omp.newSessionBranchLoadFailed', { reason: cause instanceof Error ? cause.message : String(cause) }), {
      type: 'error',
    })
  } finally {
    loading.value = false
  }
}

watch(
  open,
  (value) => {
    if (value) void load()
  },
  { immediate: true },
)

watch(
  () => props.workspace,
  () => {
    if (props.modelValue) void load()
  },
)

/** 确认按钮在「没选分支也没填新名」时是禁用的（见 confirm-disabled），这里二者必居其一 */
function confirm(): void {
  const name = newName.value.trim()
  emit('picked', name ? { newBranch: name } : { checkoutBranch: selected.value })
  emit('update:modelValue', false)
}
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.newSessionBranchTitle')"
    width="min(460px, calc(100vw - 48px))"
    :confirm-text="t('omp.newSessionBranchStart')"
    :cancel-text="t('common.cancel')"
    :confirm-disabled="!newName.trim() && (!usable || !selected)"
    @update:model-value="emit('update:modelValue', $event)"
    @confirm="confirm"
  >
    <div class="branch-pick">
      <p class="branch-pick-hint">
        <MyIcon name="Share" />
        <span>{{ t('omp.newSessionBranchHint') }}</span>
      </p>

      <div v-if="loading" class="branch-pick-loading">
        <MySpinner />
      </div>
      <template v-else-if="usable">
        <ul class="branch-pick-list">
          <li v-for="branch in branches" :key="branch.name">
            <label
              class="branch-pick-item"
              :class="{ 'is-locked': branch.isCurrent }"
              :title="branch.isCurrent ? t('omp.newSessionBranchCurrentLocked') : undefined"
            >
              <input v-model="selected" type="radio" :value="branch.name" :disabled="branch.isCurrent" />
              <span class="branch-pick-name">{{ branch.name }}</span>
              <span v-if="branch.isCurrent" class="branch-pick-badge">{{ t('omp.gitCurrentBranch') }}</span>
              <span v-if="branch.upstream" class="branch-pick-meta">{{ branch.upstream }}</span>
            </label>
          </li>
        </ul>
        <label class="branch-pick-new">
          <span>{{ t('omp.newSessionBranchNew') }}</span>
          <MyInput
            v-model="newName"
            :placeholder="t('omp.newSessionBranchNewPlaceholder')"
            :aria-label="t('omp.newSessionBranchNew')"
          />
        </label>
      </template>
      <p v-else class="branch-pick-empty">{{ t('omp.newSessionBranchNotRepo') }}</p>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.branch-pick {
  display: grid;
  gap: $space-2;
}

.branch-pick-hint {
  display: flex;
  align-items: flex-start;
  gap: $space-1;
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-xs;
  line-height: 1.5;
}

.branch-pick-loading {
  min-height: 60px;
  display: grid;
  place-items: center;
}

.branch-pick-list {
  max-height: 220px;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  list-style: none;
}

.branch-pick-item {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: 6px $space-1;
  border-radius: $radius-sm;
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
  }
}

.branch-pick-item.is-locked {
  color: var(--text-disabled);
  cursor: not-allowed;

  &:hover {
    background: transparent;
  }
}

.branch-pick-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  font-size: $fs-sm;
}

.branch-pick-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-base);
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.branch-pick-meta {
  margin-left: auto;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  white-space: nowrap;
}

.branch-pick-new {
  display: grid;
  gap: $space-1;

  > span {
    color: var(--text-secondary);
    font-size: $fs-sm;
  }
}

.branch-pick-empty {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}
</style>
