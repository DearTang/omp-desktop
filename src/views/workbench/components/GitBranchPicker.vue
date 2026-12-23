<script setup lang="ts">
/**
 * 新建任务行的 Git 分支选择器（项目 chip 右侧）。
 *
 * 形态与 PersonaChip 一致：一颗 chip + popover 内搜索 / 全量分支 / 新建分支 /
 * Git 管理。选择只决定「接下来这个会话从哪个分支起步」，不在这里执行 git：
 * 当前分支直接开会话，其他分支由建会话流程放进独立 worktree，避免弄脏主检出。
 *
 * 非仓库 / 无 git 时仍可打开：popover 给出原因和「初始化 Git 仓库」入口，
 * 否则用户只能离开新建任务页去找别的入口。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MyButton, MyIcon, MyInput, MyPopover, toast, promptDialog } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { gitBranches, gitInit, gitStatus, gitWorktreeList } from '@/api/omp/commands'
import type { GitBranchEntry, GitStatus, GitWorktreeEntry } from '@/api/omp/types'
import { generateBranchName } from '@/services/omp/branch-name'
import { WORKTREE_CHANGED_EVENT } from '@/services/omp/git-workspace'
import { sameWorkspacePath } from '@/services/omp/worktree-owners'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import {
  resolveNewSessionBranch,
  sameBranchChoice,
  type NewSessionBranchChoice,
} from './session-branch'

const props = defineProps<{
  /** 新会话的目标项目目录 */
  workspace: string
  /** 当前选择（null = 正在加载 / 无可用分支） */
  modelValue: NewSessionBranchChoice | null
  /** 用户已写下的任务描述（欢迎页草稿）：AI 生成分支名的输入 */
  promptText?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: NewSessionBranchChoice | null]
  /** 打开 Git 管理面板（无会话态由宿主用对话框承载） */
  manage: []
}>()

const { t } = useLocale()
const projectsStore = useOmpProjectsStore()

const open = ref(false)
const keyword = ref('')
const loading = ref(false)
const initializing = ref(false)
const error = ref('')
const status = ref<GitStatus | null>(null)
const branches = ref<GitBranchEntry[]>([])
const worktrees = ref<GitWorktreeEntry[]>([])

let generation = 0

const usable = computed(() => !!status.value?.isRepository && !!status.value?.gitAvailable)
/** 已被其他 worktree 检出的分支 → 工作树路径与目录是否已丢失（选中即复用，不再新建） */
const occupied = computed(() => {
  const entries = new Map<string, { path: string; broken: boolean }>()
  for (const item of worktrees.value) {
    if (!item.branch) continue
    // 主检出只在当前工作区不是它时才算占用：从工作树里新建会话时，
    // 主检出上的分支同样不能再被第二个工作树检出。
    if (item.isMain && sameWorkspacePath(item.path, props.workspace)) continue
    entries.set(item.branch, { path: item.path, broken: !!item.prunable })
  }
  return entries
})

const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return branches.value
  return branches.value.filter((branch) => branch.name.toLowerCase().includes(query))
})

const chipLabel = computed(() => {
  if (!props.workspace) return t('omp.gitBranchPick')
  if (loading.value && !props.modelValue) return t('omp.gitBranchLoading')
  if (status.value && !status.value.gitAvailable) return t('omp.gitUnavailable')
  if (status.value && !status.value.isRepository) return t('omp.gitBranchNoRepoShort')
  return props.modelValue?.name ?? t('omp.gitBranchPick')
})

function emitChoice(choice: NewSessionBranchChoice | null): void {
  if (!sameBranchChoice(props.modelValue, choice)) emit('update:modelValue', choice)
}

async function load(): Promise<void> {
  const request = ++generation
  const workspace = props.workspace.trim()
  error.value = ''
  if (!workspace) {
    status.value = null
    branches.value = []
    worktrees.value = []
    loading.value = false
    emitChoice(null)
    return
  }
  loading.value = true
  try {
    // 三个只读查询并发发：分支与工作树只用来标记占用，不必等 status 落地。
    // 非仓库时这两个请求会失败，按空数组降级，不把整个选择器打成错误态。
    const [nextStatus, nextBranches, nextWorktrees] = await Promise.all([
      gitStatus(workspace),
      gitBranches(workspace).catch(() => [] as GitBranchEntry[]),
      gitWorktreeList(workspace).catch(() => [] as GitWorktreeEntry[]),
    ])
    if (request !== generation) return
    status.value = nextStatus
    if (!nextStatus.isRepository || !nextStatus.gitAvailable) {
      branches.value = []
      worktrees.value = []
      emitChoice(null)
      return
    }
    branches.value = nextBranches
    worktrees.value = nextWorktrees
    const choice = resolveNewSessionBranch({
      branches: nextBranches,
      currentBranch: nextStatus.branch,
      stored: projectsStore.projectBranchOf(workspace),
      occupied: [...occupied.value].map(([name, entry]) => ({ name, path: entry.path, broken: entry.broken })),
    })
    emitChoice(choice)
  } catch (cause) {
    if (request !== generation) return
    status.value = null
    branches.value = []
    worktrees.value = []
    error.value = cause instanceof Error ? cause.message : String(cause)
    emitChoice(null)
  } finally {
    if (request === generation) loading.value = false
  }
}

watch(() => props.workspace, () => void load(), { immediate: true })

/**
 * 工作树被移除后重算占用：删除的是另一个组件（侧栏弹窗），不重载的话
 * 被释放的分支仍显示为「占用」，只能靠切会话导致 workspace 变化才恢复。
 */
function onWorktreeChanged(): void {
  if (props.workspace.trim()) void load()
}

onMounted(() => window.addEventListener(WORKTREE_CHANGED_EVENT, onWorktreeChanged))
onBeforeUnmount(() => window.removeEventListener(WORKTREE_CHANGED_EVENT, onWorktreeChanged))

function pick(branch: GitBranchEntry): void {
  // 已被其他 worktree 检出的分支复用那个目录开会话：git 不允许重复检出，
  // 再建 worktree 必然失败；目录已丢失的工作树不能复用。
  const entry = branch.isCurrent ? undefined : occupied.value.get(branch.name)
  if (entry?.broken) return
  const choice: NewSessionBranchChoice = {
    name: branch.name,
    isNew: false,
    isCurrent: branch.isCurrent,
    ...(entry ? { worktreePath: entry.path } : {}),
  }
  emitChoice(choice)
  // 只记「已有分支」；新建分支名在会话启动后才真正存在，提前记住下次会命中占用。
  projectsStore.setProjectBranch(props.workspace, branch.name)
  open.value = false
}

/** 分支项悬停说明：目录已丢失 > 已有工作树 > 分支名 */
function branchTitle(branch: GitBranchEntry): string {
  const entry = branch.isCurrent ? undefined : occupied.value.get(branch.name)
  if (entry?.broken) return t('omp.gitBranchWorktreeMissing')
  if (entry) return t('omp.gitBranchOccupied')
  return branch.name
}

/** 新建分支时的名字校验：只挡能确定非法的形态，其余交给 git 自己报错 */
function validateBranchName(raw: string): true | string {
  const name = raw.trim()
  if (!name) return t('omp.gitBranchNameRequired')
  if (/\s/.test(name)) return t('omp.gitBranchNameNoSpace')
  if (name.startsWith('-') || name.endsWith('/') || name.endsWith('.lock') || name.includes('..')) {
    return t('omp.gitBranchNameInvalid')
  }
  if (branches.value.some((branch) => branch.name === name)) return t('omp.gitBranchNameExists')
  return true
}

async function createBranch(): Promise<void> {
  const name = await promptDialog({
    title: t('omp.gitBranchCreateTitle'),
    message: t('omp.gitBranchCreateHint'),
    inputPlaceholder: t('omp.gitBranchNamePlaceholder'),
    inputValidator: validateBranchName,
  })
  const trimmed = name?.trim()
  if (!trimmed) return
  emitChoice({ name: trimmed, isNew: true, isCurrent: false })
  open.value = false
}

const generating = ref(false)

/**
 * AI 生成分支名：拿用户已写的任务描述命名，成功即按「新分支」选择切过去
 * （与会话启动流程同一语义：建会话时创建并检出到独立 worktree）。
 * 描述在点击瞬间快照，生成期间改草稿不影响这一单。
 */
async function aiGenerateBranch(): Promise<void> {
  if (generating.value) return
  const prompt = props.promptText?.trim() ?? ''
  if (!prompt) {
    toast(t('omp.gitBranchAiEmpty'), { type: 'info' })
    return
  }
  generating.value = true
  try {
    const name = await generateBranchName(prompt, {
      cwd: props.workspace,
      taken: [...branches.value.map((branch) => branch.name), ...occupied.value.keys()],
    })
    emitChoice({ name, isNew: true, isCurrent: false })
    open.value = false
  } catch (cause) {
    toast(
      t('omp.gitBranchAiFailed', {
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
      { type: 'error' },
    )
  } finally {
    generating.value = false
  }
}

async function initialize(): Promise<void> {
  if (initializing.value) return
  initializing.value = true
  try {
    const result = await gitInit(props.workspace)
    if (!result.ok) {
      toast(t('omp.gitInitFailed', { reason: result.output }), { type: 'error' })
      return
    }
    toast(t('omp.gitInitSuccess'))
    await load()
  } catch (cause) {
    toast(
      t('omp.gitInitFailed', { reason: cause instanceof Error ? cause.message : String(cause) }),
      { type: 'error' },
    )
  } finally {
    initializing.value = false
  }
}

function manage(): void {
  open.value = false
  emit('manage')
}
</script>

<template>
  <MyPopover
    v-model="open"
    trigger="click"
    placement="bottom-start"
    :width="320"
    :popper-style="{ padding: '8px' }"
  >
    <button
      type="button"
      class="branch-chip"
      :class="{ 'is-empty': !modelValue, 'is-busy': loading }"
      :disabled="!workspace"
      :aria-label="`${t('omp.gitBranchPick')}：${chipLabel}`"
      :title="modelValue?.name || chipLabel"
    >
      <MyIcon name="Share" class="branch-chip-icon" />
      <span class="branch-chip-label">{{ chipLabel }}</span>
      <span v-if="modelValue?.isNew" class="branch-chip-badge">{{ t('omp.gitBranchNewBadge') }}</span>
      <MyIcon name="ChevronDown" class="branch-chip-arrow" />
    </button>
    <template #content>
      <div class="branch-panel">
        <p v-if="error" class="branch-state is-error">{{ t('omp.gitBranchLoadFailed', { reason: error }) }}</p>
        <p v-else-if="loading && !status" class="branch-state">{{ t('omp.gitBranchLoading') }}</p>

        <template v-else-if="status && !status.gitAvailable">
          <p class="branch-state">{{ t('omp.gitUnavailable') }}</p>
        </template>

        <template v-else-if="status && !status.isRepository">
          <p class="branch-state">{{ t('omp.gitBranchNoRepo') }}</p>
          <MyButton
            size="small"
            variant="secondary"
            class="branch-panel-action"
            :loading="initializing"
            @click="initialize"
          >
            {{ t('omp.gitInitRepo') }}
          </MyButton>
        </template>

        <template v-else>
          <MyInput
            v-model="keyword"
            size="small"
            clearable
            class="branch-search"
            :placeholder="t('omp.gitBranchSearch')"
            :aria-label="t('omp.gitBranchSearch')"
          />
          <p class="branch-group-label">{{ t('omp.gitBranchGroup') }}</p>
          <div class="branch-list">
            <button
              v-for="branch in filtered"
              :key="branch.name"
              type="button"
              class="branch-item"
              :class="{ 'is-active': branch.name === modelValue?.name && !modelValue?.isNew }"
              :disabled="!!occupied.get(branch.name)?.broken"
              :title="branchTitle(branch)"
              @click="pick(branch)"
            >
              <MyIcon name="Share" class="branch-item-icon" />
              <span class="branch-item-name">{{ branch.name }}</span>
              <span v-if="branch.isCurrent" class="branch-item-badge">{{ t('omp.gitCurrentBranch') }}</span>
              <span
                v-if="occupied.get(branch.name)?.broken && !branch.isCurrent"
                class="branch-item-badge is-missing"
              >
                {{ t('omp.gitBranchWorktreeMissingBadge') }}
              </span>
              <span
                v-else-if="occupied.has(branch.name) && !branch.isCurrent"
                class="branch-item-badge is-occupied"
              >
                {{ t('omp.gitBranchOccupiedBadge') }}
              </span>
              <MyIcon
                v-if="branch.name === modelValue?.name && !modelValue?.isNew"
                name="Check"
                class="branch-item-check"
              />
            </button>
            <p v-if="!filtered.length" class="branch-state is-empty">
              {{ branches.length ? t('omp.gitBranchNoMatch') : t('omp.gitBranchNoCommits') }}
            </p>
          </div>
          <button type="button" class="branch-action" @click="createBranch">
            <MyIcon name="Plus" />
            <span>{{ t('omp.gitBranchCreate') }}</span>
          </button>
          <button
            type="button"
            class="branch-action"
            :disabled="generating"
            :title="t('omp.gitBranchAiCreate')"
            @click="aiGenerateBranch"
          >
            <MyIcon name="MagicStick" />
            <span>{{ generating ? t('omp.gitBranchAiGenerating') : t('omp.gitBranchAiCreate') }}</span>
          </button>
        </template>

        <div v-if="!error" class="branch-footer">
          <button type="button" class="branch-action" @click="manage">
            <MyIcon name="Setting" />
            <span>{{ t('omp.gitManage') }}</span>
          </button>
        </div>
      </div>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
.branch-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  height: 26px;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;
  max-width: 210px;

  &:hover:not(:disabled) {
    color: var(--accent);
    border-color: var(--accent);
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }

  &.is-empty {
    color: var(--text-tertiary);
  }
}

.branch-chip-icon,
.branch-chip-arrow {
  flex-shrink: 0;
  opacity: 0.7;
}

.branch-chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.branch-chip-badge {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 2px;
  background: var(--accent-subtle);
  color: var(--accent);
  font-size: $fs-xs;
}

.branch-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.branch-state {
  margin: 0;
  padding: $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.5;

  &.is-error {
    color: var(--danger);
  }

  &.is-empty {
    text-align: center;
  }
}

.branch-group-label {
  margin: 0;
  padding: 0 $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.branch-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 260px;
  overflow-y: auto;
}

.branch-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.45;
  }

  &.is-active {
    color: var(--accent);
    background: var(--accent-subtle);
  }
}

.branch-item-icon {
  flex-shrink: 0;
}

.branch-item-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.branch-item-badge {
  flex-shrink: 0;
  margin-left: auto;
  padding: 0 4px;
  border-radius: 2px;
  background: var(--bg-surface);
  color: var(--text-tertiary);
  font-size: $fs-xs;

  &.is-occupied {
    color: var(--warning);
  }

  &.is-missing {
    color: var(--danger);
  }
}

.branch-item-check {
  flex-shrink: 0;
  color: var(--accent);
}

.branch-action {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
}

.branch-footer {
  padding-top: $space-1;
  border-top: 1px solid var(--border-subtle);
}

.branch-panel-action {
  align-self: flex-start;
}

@media (max-width: 820px) {
  .branch-chip,
  .branch-item,
  .branch-action {
    min-height: 44px;
  }
}
</style>
