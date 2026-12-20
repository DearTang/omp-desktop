<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import { useLocale } from '@/composables/useLocale'
import {
  MyButton,
  MyCheckbox,
  MyDialog,
  MyDropdown,
  MyIcon,
  MyInput,
  MyResultState,
  MyTextArea,
  confirmDialog,
  toast,
} from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import {
  gitBranchChanges,
  gitBranchDelete,
  gitBranches,
  gitCheckoutRemoteBranch,
  gitCommit,
  gitCreateBranch,
  gitDiff,
  gitDiscard,
  gitFetch,
  gitInit,
  installPortableGit,
  gitLog,
  gitOperation,
  gitPull,
  gitPush,
  gitStage,
  gitStatus,
  gitSwitchBranch,
  ompCommitGenerate,
} from '@/api/omp/commands'
import type { GitInstallProgress } from '@/api/omp/commands'
import type {
  GitBranchEntry,
  GitChangeSection,
  GitCommandOutput,
  GitDiffResult,
  GitFileChange,
  GitLogEntry,
  GitStatus,
} from '@/api/omp/types'
import { GIT_WORKSPACE_CHANGED_EVENT } from '@/services/omp/git-workspace'
import { formatRelativeTime } from '@/utils/format'
import GitDiffView from './GitDiffView.vue'
import GitCommitGraph from './GitCommitGraph.vue'

/**
 * preselectPath：打开后要定位并展开的文件（来自工具卡上的路径按钮）。
 * 非空时面板自动切到「变更」页并展开该文件的 diff；文件不在变更列表里
 * （已被提交、或已被回滚）会提示一句——静默什么都不发生最让人以为功能坏了。
 */
const props = defineProps<{ workspace: string; preselectPath?: string }>()
const { t } = useLocale()

const tab = ref<'changes' | 'branches' | 'history'>('changes')

const loading = ref(false)
const error = ref('')
const status = ref<GitStatus | null>(null)
const branches = ref<GitBranchEntry[]>([])
const commits = ref<GitLogEntry[]>([])
const historyHasMore = ref(false)
const historyLoading = ref(false)
const branchChanges = ref<GitFileChange[]>([])
const branchChangesError = ref('')
const branchChangesLoaded = ref(false)

const commitMessage = ref('')
const includeUnstaged = ref(false)
const pushAfterCommit = ref(false)
const committing = ref(false)
/** omp commit --dry-run 在跑：要读全量 diff 再让模型写，秒级到分钟级都可能 */
const messageGenerating = ref(false)
const pulling = ref(false)
const pushing = ref(false)
const fetching = ref(false)
const initializing = ref(false)
const installingGit = ref(false)
const gitInstallProgress = ref<GitInstallProgress | null>(null)
const busyPath = ref('')
const branchFilter = ref('')
const deletingBranch = ref('')
/** 合并 / 变基 / 续作进行中：菜单与顶部按钮共用，避免并发操作 */
const operating = ref(false)

const expanded = ref<string[]>([])
const diffs = ref<Record<string, GitDiffResult | null>>({})
const diffErrors = ref<Record<string, string>>({})
const diffLoadingKey = ref('')

const branchDialogOpen = ref(false)
const branchName = ref('')
const branchCreating = ref(false)

/** 面板打开时的轮询间隔：agent 一直在写文件，静态列表几秒就过期。
 *  不用 fs.watch：写入根本碰不到 .git 元数据，watch 工作区在 Windows 上
 *  又要处理海量事件，20s 轮询的成本可以忽略。 */
const AUTO_REFRESH_MS = 20_000

/** 拉取代数：面板常驻且刷新入口多，迟到的响应必须丢弃而不是覆盖新状态 */
let generation = 0
let refreshTimer: ReturnType<typeof setInterval> | null = null

const SECTION_ORDER: GitChangeSection[] = ['conflicted', 'staged', 'unstaged', 'untracked']
const SECTION_KEY: Record<GitChangeSection, string> = {
  conflicted: 'omp.gitSectionConflicted',
  staged: 'omp.gitSectionStaged',
  unstaged: 'omp.gitSectionUnstaged',
  untracked: 'omp.gitSectionUntracked',
  branch: 'omp.gitSectionBranch',
}
const KIND_CLASS: Record<GitFileChange['kind'], string> = {
  modified: 'is-modified',
  added: 'is-added',
  deleted: 'is-deleted',
  renamed: 'is-renamed',
}

const usable = computed(() => !!props.workspace && !!status.value?.isRepository && !!status.value?.gitAvailable)

const sections = computed(() => {
  const all = status.value?.changes ?? []
  return SECTION_ORDER.map((id) => ({
    id,
    label: t(SECTION_KEY[id]),
    changes: all.filter((change) => change.section === id),
  })).filter((group) => group.changes.length > 0)
})

const filteredBranches = computed(() => {
  const query = branchFilter.value.trim().toLowerCase()
  const list = query
    ? branches.value.filter((branch) => branch.name.toLowerCase().includes(query))
    : branches.value
  return {
    // 旧桌面端不返回 kind：未标记的一律按本地分支显示，不能让整个列表消失
    local: list.filter((branch) => (branch.kind ?? 'local') === 'local'),
    remote: list.filter((branch) => branch.kind === 'remote'),
  }
})

/** 本地分支短名集合：远程分支「检出」要判断是否已有同名本地分支 */
const localBranchNames = computed(
  () => new Set(branches.value.filter((branch) => branch.kind === 'local').map((branch) => branch.name)),
)

/** `origin/feature/x` → `feature/x`：远程分支检出后落在本地的名字 */
function remoteShortName(name: string): string {
  return name.slice(name.indexOf('/') + 1)
}

function canCheckoutRemote(branch: GitBranchEntry): boolean {
  return !busyPath.value && !localBranchNames.value.has(remoteShortName(branch.name))
}

const stagedPaths = computed(() =>
  (status.value?.changes ?? []).filter((change) => change.section === 'staged').map((change) => change.path),
)
const unstageablePaths = computed(() =>
  (status.value?.changes ?? [])
    .filter((change) => change.section === 'unstaged' || change.section === 'untracked')
    .map((change) => change.path),
)
const canCommit = computed(
  () => !!status.value?.identityConfigured && !committing.value && commitMessage.value.trim().length > 0,
)
/** detached HEAD 没有可推的分支，提前禁用而不是让 git 拒绝 */
const canPush = computed(() => usable.value && !status.value?.detached && !pushing.value)

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

function fail(cause: unknown): void {
  toast(t('omp.gitActionFailed', { reason: messageOf(cause) }), { type: 'error' })
}

/** 写操作后把 git 的原话交给用户：git 的报错比任何自造文案都有信息量 */
function reportMutation(result: GitCommandOutput): boolean {
  if (result.ok) return true
  toast(t('omp.gitActionFailed', { reason: result.output || t('omp.gitExitCode', { code: result.exitCode ?? '?' }) }), {
    type: 'error',
  })
  return false
}

/** 写操作成功：广播给文件树 / 分支条的状态源立即重拉，不等它们的 20s 轮询 */
function notifyGitChanged(): void {
  window.dispatchEvent(new Event(GIT_WORKSPACE_CHANGED_EVENT))
}

async function refresh(invalidateDiffs = false): Promise<void> {
  if (!props.workspace) {
    status.value = null
    return
  }
  const current = ++generation
  loading.value = true
  error.value = ''
  try {
    // 写操作后的刷新必须绕过在途去重，否则可能共享写前发出的旧请求
    const next = invalidateDiffs
      ? await gitStatus(props.workspace, true)
      : await gitStatus(props.workspace)
    if (current !== generation) return
    status.value = next
    // 工作区变了，已展开的 diff 全部作废；只有写操作才需要，轮询刷新不该打断阅读
    if (invalidateDiffs) {
      diffs.value = {}
      diffErrors.value = {}
    }
  } catch (cause) {
    if (current !== generation) return
    error.value = messageOf(cause)
    status.value = null
  } finally {
    if (current === generation) loading.value = false
  }
}

/** 当前 tab 才拉对应数据：三个 tab 一起请求会让打开面板变成一堆 git 进程 */
async function loadTab(force = false): Promise<void> {
  if (!usable.value) return
  if (tab.value === 'branches' && (force || !branches.value.length)) {
    const current = generation
    try {
      // force = 写后 / 切 tab 的强制刷新：同上，不能吃在途旧结果
      const next = force
        ? await gitBranches(props.workspace, true, true)
        : await gitBranches(props.workspace, true)
      // 迟到的旧工作区响应必须丢弃：面板开着切工作区时，旧仓库的分支列表
      // 覆盖新面板（refresh/loadHistory 已有同款守卫，这里漏了）
      if (current !== generation) return
      branches.value = next
    } catch (cause) {
      if (current === generation) fail(cause)
    }
  }
  if (tab.value === 'history' && (force || !commits.value.length)) {
    await loadHistory(true)
  }
  if (tab.value === 'changes' && (force || !branchChangesLoaded.value)) {
    await loadBranchChanges()
  }
}

async function loadBranchChanges(): Promise<void> {
  if (!props.workspace) return
  const current = generation
  branchChangesError.value = ''
  if (!status.value?.upstream) {
    branchChanges.value = []
    branchChangesLoaded.value = true
    return
  }
  try {
    const next = await gitBranchChanges(props.workspace)
    if (current !== generation) return
    branchChanges.value = next
  } catch (cause) {
    if (current !== generation) return
    // 没有上游 / 首次提交等都属于正常情况，不弹 toast，只是不显示这个区段
    branchChanges.value = []
    branchChangesError.value = messageOf(cause)
  } finally {
    if (current === generation) branchChangesLoaded.value = true
  }
}

async function loadHistory(reset: boolean): Promise<void> {
  if (!props.workspace || historyLoading.value) return
  const current = generation
  historyLoading.value = true
  try {
    const page = await gitLog(props.workspace, reset ? 0 : commits.value.length, 50)
    if (current !== generation) return
    commits.value = reset ? page.commits : [...commits.value, ...page.commits]
    historyHasMore.value = page.hasMore
  } catch (cause) {
    if (current !== generation) return
    fail(cause)
  } finally {
    if (current === generation) historyLoading.value = false
  }
}

async function mutate(run: () => Promise<GitCommandOutput>): Promise<boolean> {
  try {
    const result = await run()
    if (!reportMutation(result)) return false
    await refresh(true)
    notifyGitChanged()
    if (tab.value === 'branches') {
      const current = generation
      const next = await gitBranches(props.workspace, true, true)
      if (current === generation) branches.value = next
    }
    if (tab.value === 'history') await loadHistory(true)
    if (tab.value === 'changes') await loadBranchChanges()
    return true
  } catch (cause) {
    fail(cause)
    return false
  }
}

async function setStaged(paths: string[], staged: boolean): Promise<void> {
  if (!paths.length || busyPath.value) return
  busyPath.value = paths[0] ?? ''
  try {
    await mutate(() => gitStage(props.workspace, paths, staged))
  } finally {
    busyPath.value = ''
  }
}

/** 丢弃是破坏性操作：必须先确认，且把「不可撤销」和范围说清楚 */
async function discard(group: { id: GitChangeSection; changes: GitFileChange[] }): Promise<void> {
  if (busyPath.value || !group.changes.length) return
  const untracked = group.id === 'untracked'
  const confirmed = await confirmDialog({
    title: untracked ? t('omp.gitDiscardUntrackedTitle') : t('omp.gitDiscardTitle'),
    message: t('omp.gitDiscardConfirm', {
      n: group.changes.length,
      files: group.changes.slice(0, 3).map((change) => change.path).join('、'),
    }),
    type: 'warning',
  })
  if (!confirmed) return

  busyPath.value = 'discard'
  try {
    // 「已暂存」分组必须连 index 一起还原：只丢工作区等于什么都没做。
    // 改名记录还要带上原路径，否则原文件留在删除态。
    await mutate(() =>
      gitDiscard(
        props.workspace,
        group.changes.map((change) => change.path),
        untracked,
        group.id === 'staged',
        group.changes.map((change) => change.originalPath).filter((path): path is string => !!path),
      ),
    )
  } finally {
    busyPath.value = ''
  }
}

async function commit(): Promise<void> {
  if (committing.value) return
  if (!status.value?.identityConfigured) {
    toast(t('omp.gitIdentityMissing'), { type: 'error' })
    return
  }
  // 勾了「一并提交未暂存的改动」时，暂存区为空恰恰是这个选项的目标场景
  // （暂存为空 + 有未暂存改动）：先 stage 再提交，不能在这里按「没有暂存」拦下。
  const includedUnstaged = includeUnstaged.value && unstageablePaths.value.length > 0
  if (!stagedPaths.value.length && !includedUnstaged) {
    toast(t('omp.gitCommitNothingStaged'), { type: 'error' })
    return
  }
  const message = commitMessage.value.trim()
  if (!message) return

  committing.value = true
  try {
    // 勾了「一并提交」才动 index：默认不替用户暂存任何东西
    if (includeUnstaged.value && unstageablePaths.value.length) {
      const staged = await gitStage(props.workspace, unstageablePaths.value, true)
      if (!reportMutation(staged)) return
    }
    const result = await gitCommit(props.workspace, message)
    if (!reportMutation(result)) return
    commitMessage.value = ''
    includeUnstaged.value = false
    notifyGitChanged()
    toast(t('omp.gitCommitSuccess'))
    await refresh(true)
    if (tab.value === 'history') await loadHistory(true)
    if (tab.value === 'changes') await loadBranchChanges()
    if (pushAfterCommit.value) await doPush()
    else pushAfterCommit.value = false
  } catch (cause) {
    fail(cause)
  } finally {
    committing.value = false
  }
}

/**
 * 从 `omp commit --dry-run` 的输出里抽出提交信息正文。
 *
 * 实测（v18.12.2）输出不是干净的 commit message，而是**混合流**：进度行、工具名、
 * agent 自述、changelog 应用回显，最后才是正文计划：
 * ```
 * ● Resolving model...
 * No staged changes detected, staging all changes...
 *   └─ glm-5.3-flash
 * ● Starting commit agent...
 *   GitFileDiff
 *   ⎿ files: RELEASE_NOTES_STAGING.md, src-tauri/src/lib.rs
 * ● agent finished (8 messages, 8 tools)
 * ● Applying changelog entries...
 *   ├─ Applying entries for F:\repo\CHANGELOG.md…
 *   └─ (no changes)
 *
 * Split commit plan (dry run):
 * Commit 1:
 * fix(skill-security): …
 *
 * - …
 * Changes: src-tauri/src/skill_security.rs (all)
 * ```
 * 整段塞进提交框等于让用户自己删十几行垃圾，所以取**最后一行进度/工具回显之后**的全文。
 *
 * shortcut: 靠行前缀启发式抽取。两个已知残留：omp 自己的小标题（如
 * 「Split commit plan (dry run):」）和各 commit 末尾的 `Changes: …` 文件清单会一起带进来。
 * 它们在正文之外，用户在框里删掉即可。
 */
function extractCommitMessage(raw: string): string {
  const lines = raw.split(/\r?\n/)
  // 优先按正文起点切：正文首行是常规提交主题（`fix(scope): …`），
  // 它上面的进度回显一律丢弃。**不能**只看「最后一个噪声行」——正文自身
  // 也可能命中噪声模式（如 "2 files affected"、行尾 `\S*Git[A-Z]\w*`），
  // 那会把该行以上的正文整段吞掉。
  const subject = /^\s*(?:feat|fix|chore|docs|refactor|test|perf|build|ci|style|revert)(?:\([^)]*\))?!?: /
  const bodyStart = lines.findIndex((line) => subject.test(line))
  if (bodyStart >= 0) return lines.slice(bodyStart).join('\n').trim()
  // 没有常规主题（自由格式）时退回「最后一行噪声之后」：此时只能相信
  // 进度回显都在正文之前，且正文不含噪声模式。
  const noise = /^\s*(?:[●⎿├└│]|\d+\s*files?\b|\S*Git[A-Z]\w*\s*$)/
  let lastNoise = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (noise.test(lines[i])) lastNoise = i
  }
  return lines
    .slice(lastNoise + 1)
    .join('\n')
    .trim()
}

/**
 * 用 omp 生成提交信息（`omp commit --dry-run`）。
 *
 * 三个刻意为之的约束：
 * 1. **二次确认**：会调模型产生费用，用户此前没授权这一次调用。
 * 2. **只填文本框，不自动提交**：Rust 侧恒带 --dry-run，提交与否由用户点。
 *    已填内容时先问再覆盖——抹掉用户手写的说明是不可逆的信息损失。
 * 3. **只填抽取出的正文**：`--dry-run` 仍会改 index（实测会把未暂存的改动全部
 *    stage，`git reset` 可逆），所以按钮文案与确认话术都写明「不提交、可用 git reset 撤销」。
 */
async function generateCommitMessage(): Promise<void> {
  if (messageGenerating.value || !props.workspace) return
  const hasText = !!commitMessage.value.trim()
  const confirmed = await confirmDialog({
    title: t('omp.gitAiGenerateTitle'),
    message: hasText ? t('omp.gitAiOverwriteConfirm') : t('omp.gitAiGenerateConfirm'),
    type: 'warning',
    confirmButtonText: hasText ? t('omp.gitAiOverwriteAction') : t('omp.gitAiGenerateAction'),
    cancelButtonText: t('common.cancel'),
  })
  if (!confirmed) return

  messageGenerating.value = true
  // 生成可能到分钟级；期间用户继续在输入框里打字是常态。归来时若内容已被改过，
  // 就不能无条件覆盖——那正是本函数约束 2 说的「抹掉手写说明是不可逆的信息损失」。
  const before = commitMessage.value
  try {
    const result = await ompCommitGenerate(props.workspace)
    if (!result.ok) {
      toast(`${t('omp.gitAiGenerateFailed')}${result.error}`, { type: 'error' })
      return
    }
    const generated = extractCommitMessage(result.output)
    if (!generated) {
      toast(t('omp.gitAiEmpty'), { type: 'error' })
      return
    }
    if (commitMessage.value !== before) {
      toast(t('omp.gitAiDiscarded'), { type: 'warning' })
      return
    }
    commitMessage.value = generated
    toast(t('omp.gitAiFilled'))
  } catch (cause) {
    fail(cause)
  } finally {
    messageGenerating.value = false
  }
}

async function doFetch(): Promise<void> {
  if (fetching.value) return
  fetching.value = true
  try {
    const result = await gitFetch(props.workspace)
    if (!reportMutation(result)) return
    notifyGitChanged()
    toast(t('omp.gitFetchSuccess'))
    await refresh(true)
    if (tab.value === 'branches') await loadTab(true)
    if (tab.value === 'changes') await loadBranchChanges()
  } catch (cause) {
    fail(cause)
  } finally {
    fetching.value = false
  }
}

/** 非仓库空态的初始化入口：init 成功后立即刷新，空仓库由分支页提示先提交 */
async function initializeRepo(): Promise<void> {
  if (initializing.value) return
  initializing.value = true
  try {
    const result = await gitInit(props.workspace)
    if (!reportMutation(result)) return
    notifyGitChanged()
    toast(t('omp.gitInitSuccess'))
    await refresh(true)
    await loadTab(true)
  } catch (cause) {
    fail(cause)
  } finally {
    initializing.value = false
  }
}

/** 下载、校验并启用应用私有 Git；只允许桌面端，不修改系统 PATH。 */
async function installGit(): Promise<void> {
  if (installingGit.value) return
  installingGit.value = true
  gitInstallProgress.value = { phase: 'downloading', downloaded: 0, total: 0 }
  let unlisten: (() => void) | undefined
  try {
    unlisten = await listenChannel('git-install-progress', (payload) => {
      if (!payload || typeof payload !== 'object') return
      const value = payload as Partial<GitInstallProgress>
      if (!value.phase || !(value.phase in gitInstallPhaseKey)) return
      gitInstallProgress.value = {
        phase: value.phase,
        downloaded: typeof value.downloaded === 'number' ? value.downloaded : 0,
        total: typeof value.total === 'number' ? value.total : 0,
      }
    })
    await installPortableGit()
    notifyGitChanged()
    toast(t('omp.gitInstallSuccess'))
    await refresh(true)
  } catch (cause) {
    fail(cause)
  } finally {
    unlisten?.()
    installingGit.value = false
  }
}

const gitInstallPhaseKey: Record<GitInstallProgress['phase'], string> = {
  downloading: 'omp.gitInstallPhaseDownloading',
  verifying: 'omp.gitInstallPhaseVerifying',
  extracting: 'omp.gitInstallPhaseExtracting',
  starting: 'omp.gitInstallPhaseStarting',
  done: 'omp.gitInstallDone',
}

function gitInstallText(): string {
  const progress = gitInstallProgress.value
  if (!progress) return t('omp.gitInstalling')
  if (progress.phase === 'downloading' && progress.total > 0) {
    const downloaded = (progress.downloaded / 1024 / 1024).toFixed(1)
    const total = (progress.total / 1024 / 1024).toFixed(1)
    return `${t(gitInstallPhaseKey[progress.phase])} ${downloaded} / ${total} MiB`
  }
  return t(gitInstallPhaseKey[progress.phase])
}

/**
 * 删除本地分支：先 `-d`，git 明确报「未完全合并」才提供强制删除。
 * 其他失败（分支正被其他 worktree 检出等）直接透出，不要拿 -D 再试一次。
 */
async function deleteBranch(branch: GitBranchEntry): Promise<void> {
  if (branch.isCurrent || deletingBranch.value) return
  deletingBranch.value = branch.name
  try {
    let result = await gitBranchDelete(props.workspace, branch.name, false)
    if (!result.ok && /not fully merged|未合并|未完全合并/i.test(result.output)) {
      const force = await confirmDialog({
        title: t('omp.gitBranchDeleteTitle'),
        message: t('omp.gitBranchDeleteUnmerged', { name: branch.name }),
        type: 'error',
        confirmButtonText: t('omp.gitBranchDeleteForce'),
        cancelButtonText: t('common.cancel'),
      })
      if (!force) return
      result = await gitBranchDelete(props.workspace, branch.name, true)
    }
    if (!reportMutation(result)) return
    notifyGitChanged()
    toast(t('omp.gitBranchDeleted', { name: branch.name }))
    await loadTab(true)
  } catch (cause) {
    fail(cause)
  } finally {
    deletingBranch.value = ''
  }
}

/** 本地与远端各有新提交时 ff-only 必失败：给一次改用变基的机会，而不是只丢一句英文报错 */
function isDivergedPull(output: string): boolean {
  return /not possible to fast-forward|diverging|cannot fast-forward|无法快进/i.test(output)
}

async function doPull(): Promise<void> {
  if (pulling.value) return
  pulling.value = true
  try {
    let result = await gitPull(props.workspace)
    if (!result.ok && isDivergedPull(result.output)) {
      const rebase = await confirmDialog({
        title: t('omp.gitPullRebaseTitle'),
        message: t('omp.gitPullRebaseMessage'),
        confirmButtonText: t('omp.gitPullRebaseConfirm'),
        cancelButtonText: t('common.cancel'),
      })
      if (rebase) result = await gitPull(props.workspace, 'rebase')
    }
    if (!reportMutation(result)) return
    notifyGitChanged()
    toast(t('omp.gitPullSuccess'))
    await refresh(true)
    if (tab.value === 'branches') await loadTab(true)
    if (tab.value === 'changes') await loadBranchChanges()
  } catch (cause) {
    fail(cause)
  } finally {
    pulling.value = false
  }
}

/** 远端有本地没有的提交时普通推送会被拒绝：确认后用 --force-with-lease 重试 */
function isRejectedPush(output: string): boolean {
  return /non-fast-forward|fetch first|\[rejected\]|failed to push some refs/i.test(output)
}

async function doPush(): Promise<void> {
  if (pushing.value) return
  pushing.value = true
  try {
    let result = await gitPush(props.workspace)
    if (!result.ok && isRejectedPush(result.output)) {
      const force = await confirmDialog({
        title: t('omp.gitPushForceTitle'),
        message: t('omp.gitPushForceMessage'),
        type: 'error',
        confirmButtonText: t('omp.gitPushForceConfirm'),
        cancelButtonText: t('common.cancel'),
      })
      if (force) result = await gitPush(props.workspace, true)
    }
    if (!reportMutation(result)) return
    notifyGitChanged()
    toast(t('omp.gitPushSuccess'))
    await refresh(true)
  } catch (cause) {
    fail(cause)
  } finally {
    pushing.value = false
  }
}

/** 远程分支 → 本地跟踪分支。同名本地分支存在时按钮已禁用，Rust 侧也会再挡一次 */
async function checkoutRemote(branch: GitBranchEntry): Promise<void> {
  if (!canCheckoutRemote(branch)) return
  busyPath.value = branch.name
  try {
    const ok = await mutate(() => gitCheckoutRemoteBranch(props.workspace, branch.name))
    if (ok) toast(t('omp.gitBranchCheckedOut', { name: remoteShortName(branch.name) }))
  } finally {
    busyPath.value = ''
  }
}

async function switchTo(branch: GitBranchEntry): Promise<void> {
  if (branch.isCurrent) return
  // 仓库有未完成的 merge/rebase 时切分支必然留下更烂的状态，直接拦下
  if (status.value?.operation) {
    toast(t('omp.gitSwitchBlocked', { name: status.value.operation }), { type: 'error' })
    return
  }
  await mutate(() => gitSwitchBranch(props.workspace, branch.name))
}

function openBranchDialog(): void {
  branchName.value = ''
  branchDialogOpen.value = true
}

async function createBranch(): Promise<void> {
  const name = branchName.value.trim()
  if (!name || branchCreating.value) return
  branchCreating.value = true
  try {
    const result = await gitCreateBranch(props.workspace, name)
    if (!reportMutation(result)) return
    notifyGitChanged()
    branchDialogOpen.value = false
    branchName.value = ''
    await refresh(true)
    branches.value = await gitBranches(props.workspace, true, true)
  } catch (cause) {
    fail(cause)
  } finally {
    branchCreating.value = false
  }
}

/**
 * 分支行「更多」菜单：合并 / 变基都是把**别的分支**作用到当前分支上，
 * 与 VSCode 的分支菜单同语义。删除也收进来——面板窄，行内再放一个
 * 删除按钮会把分支名和落后读数挤到换行。
 */
function branchOperationItems(branch: GitBranchEntry): MyDropdownItem[] {
  const current = status.value?.branch ?? ''
  const blocked = operating.value || !!status.value?.operation || !!status.value?.detached
  return [
    {
      command: 'rebase',
      label: t('omp.gitBranchRebaseOnto', { current, branch: branch.name }),
      disabled: blocked,
    },
    {
      command: 'merge',
      label: t('omp.gitBranchMergeInto', { branch: branch.name, current }),
      disabled: blocked,
    },
    {
      command: 'delete',
      label: t('omp.gitBranchDelete'),
      disabled: operating.value || deletingBranch.value === branch.name,
      danger: true,
      divided: true,
    },
  ]
}

/** 合并 / 变基 / 续作后统一重拉：状态、分支、历史与分支对比都可能变 */
async function refreshAfterOperation(): Promise<void> {
  await refresh(true)
  notifyGitChanged()
  if (tab.value === 'branches') await loadTab(true)
  if (tab.value === 'history') await loadHistory(true)
  if (tab.value === 'changes') await loadBranchChanges()
}

/**
 * 冲突时 git 退出码非 0，但仓库已经进入 merge/rebase 状态——这不是普通失败。
 * 给一句可执行的提示，后续由顶部横幅的「继续 / 中止」接住。
 */
function reportOperationFailure(result: GitCommandOutput, operation?: string): void {
  if (operation === 'merge' || operation === 'rebase') {
    toast(t('omp.gitOperationConflict', { name: operation }), { type: 'warning' })
    return
  }
  toast(
    t('omp.gitActionFailed', {
      reason: result.output || t('omp.gitExitCode', { code: result.exitCode ?? '?' }),
    }),
    { type: 'error' },
  )
}

async function runBranchOperation(action: 'merge' | 'rebase', branch: GitBranchEntry): Promise<void> {
  if (operating.value || branch.isCurrent) return
  operating.value = true
  busyPath.value = branch.name
  try {
    const result = await gitOperation(props.workspace, action, branch.name)
    await refreshAfterOperation()
    if (result.ok) {
      toast(
        action === 'merge'
          ? t('omp.gitMergeSuccess', { branch: branch.name })
          : t('omp.gitRebaseSuccess', { branch: branch.name }),
      )
      return
    }
    reportOperationFailure(result, status.value?.operation ?? undefined)
  } catch (cause) {
    fail(cause)
  } finally {
    operating.value = false
    busyPath.value = ''
  }
}

async function onBranchOperationCommand(item: MyDropdownItem, branch: GitBranchEntry): Promise<void> {
  if (item.command === 'delete') {
    await deleteBranch(branch)
    return
  }
  if (item.command === 'merge' || item.command === 'rebase') {
    await runBranchOperation(item.command, branch)
  }
}

async function continueOperation(): Promise<void> {
  const operation = status.value?.operation
  if (operating.value || (operation !== 'merge' && operation !== 'rebase')) return
  operating.value = true
  try {
    const result = await gitOperation(props.workspace, 'continue')
    await refreshAfterOperation()
    if (!result.ok) {
      // 仍有未解决冲突：仓库仍是 merge/rebase，提示继续处理
      reportOperationFailure(result, status.value?.operation ?? operation)
      return
    }
    toast(t('omp.gitOperationContinued', { name: operation }))
  } catch (cause) {
    fail(cause)
  } finally {
    operating.value = false
  }
}

async function abortOperation(): Promise<void> {
  const operation = status.value?.operation
  if (operating.value || (operation !== 'merge' && operation !== 'rebase')) return
  const confirmed = await confirmDialog({
    title: t('omp.gitOperationAbortTitle', { name: operation }),
    message: t('omp.gitOperationAbortConfirm', { name: operation }),
    type: 'error',
    confirmButtonText: t('omp.gitOperationAbort'),
    cancelButtonText: t('common.cancel'),
  })
  if (!confirmed) return
  operating.value = true
  try {
    const result = await gitOperation(props.workspace, 'abort')
    await refreshAfterOperation()
    if (!result.ok) {
      // 中止失败要看 git 原文（例如索引锁），别用冲突提示盖掉
      reportOperationFailure(result)
      return
    }
    toast(t('omp.gitOperationAborted', { name: operation }))
  } catch (cause) {
    fail(cause)
  } finally {
    operating.value = false
  }
}

function diffKey(section: string, path: string): string {
  return `${section}:${path}`
}

function isExpanded(section: string, path: string): boolean {
  return expanded.value.includes(diffKey(section, path))
}

async function toggleDiff(section: GitChangeSection, path: string): Promise<void> {
  const key = diffKey(section, path)
  const next = expanded.value.includes(key)
    ? expanded.value.filter((item) => item !== key)
    : [...expanded.value, key]
  expanded.value = next
  if (next.length === 0 || diffs.value[key] !== undefined) return
  diffLoadingKey.value = key
  try {
    const result = await gitDiff(props.workspace, path, section)
    diffs.value = { ...diffs.value, [key]: result }
    diffErrors.value = { ...diffErrors.value, [key]: '' }
  } catch (cause) {
    diffErrors.value = { ...diffErrors.value, [key]: messageOf(cause) }
  } finally {
    if (diffLoadingKey.value === key) diffLoadingKey.value = ''
  }
}

/**
 * 把工具参数里的路径归一到「仓库相对」形态。
 *
 * 工具参数常是绝对路径（`F:/proj/src/a.ts`），而 git status 给的一律是仓库相对
 * （`src/a.ts`）——只统一分隔符的话，绝对路径永远匹配不上，用户点「看这个文件」
 * 只会拿到一句「当前没有未提交的改动」。
 */
function toRepoRelative(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '')
  const root = props.workspace.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!root) return normalized
  // 大小写不敏感：Windows 盘符与路径段大小写常与 git 记录的不一致
  const lower = normalized.toLowerCase()
  const rootLower = root.toLowerCase()
  if (lower === rootLower) return ''
  if (lower.startsWith(`${rootLower}/`)) return normalized.slice(root.length + 1)
  return normalized
}

/**
 * 定位并展开 preselectPath 指向的文件。
 *
 * 必须在 status 就绪之后调用：变更分组与 section 都来自 git status 的结果，
 * 拿不到就无从判断这个文件在哪一段（staged / unstaged / untracked）。
 * 定位不到时提示一句而不是静默返回——用户点了「看这个文件」却毫无反应，
 * 会直接判定整个功能坏了。
 */
async function applyPreselect(): Promise<void> {
  const wanted = props.preselectPath?.trim()
  if (!wanted || !status.value) return
  const target = toRepoRelative(wanted)
  const match = (status.value.changes ?? []).find((change) => toRepoRelative(change.path) === target)
  if (!match) {
    toast(t('omp.gitPreselectMissing', { path: target }), { type: 'info' })
    return
  }
  tab.value = 'changes'
  // toggleDiff 是「切换」语义：目标已经展开时再点会把用户想看的那一份收起来。
  // 已经展开就直接返回，让定位是幂等的。
  if (isExpanded(match.section, match.path)) return
  await toggleDiff(match.section, match.path)
}

function shortPath(path: string): string {
  const parts = path.split('/')
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path
}

function startAutoRefresh(): void {
  stopAutoRefresh()
  refreshTimer = setInterval(() => {
    // 只在面板可见时拉：后台开着面板白跑 git，agent 正在批量写文件时尤其吵
    if (!document.hidden) void refresh()
  }, AUTO_REFRESH_MS)
}

function stopAutoRefresh(): void {
  if (refreshTimer !== null) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
}

function onFocus(): void {
  if (isActive && !document.hidden) void refresh()
}

/**
 * 激活 / 失活对（KeepAlive 形态下的「打开 / 关闭」）：git tab 切走只失活
 * 不卸载——提交信息草稿与已展开 diff 留住；轮询与 focus 监听随失活停掉。
 * onMounted / onActivated 首挂会连着各跑一次，isActive 守卫保证幂等
 * （对应弹窗时代 watch(modelValue) 的两分支语义）。
 */
let isActive = false

async function activate(): Promise<void> {
  if (isActive) return
  isActive = true
  await refresh()
  // 等待期间可能已被切走 / 卸载（deactivate 已停掉轮询与监听）：再往下走会把
  // 它们重新挂上，而失活不会再触发一次来收
  if (!isActive) return
  // 定位必须在 refresh 之后（要读 status.changes 定 section）、loadTab 之前
  await applyPreselect()
  if (!isActive) return
  void loadTab()
  startAutoRefresh()
  window.addEventListener('focus', onFocus)
}

function deactivate(): void {
  if (!isActive) return
  isActive = false
  generation += 1
  // 世代变了，loadHistory 的 finally 不会回来复位；这里必须手动解锁，
  // 否则下次激活时 historyLoading 仍是 true，被首行守卫挡成永久加载中
  historyLoading.value = false
  stopAutoRefresh()
  window.removeEventListener('focus', onFocus)
}

onMounted(activate)
onActivated(activate)
onDeactivated(deactivate)
onBeforeUnmount(deactivate)

/**
 * 面板**已激活**时又点了一个工具卡路径：tab 没动，activate 不会跑，新路径
 * 就永远不会被定位（界面看着像点了没反应）。这里补一次。
 *
 * 只在激活时处理：失活期间的写入属于「下次激活要定位的目标」，由
 * activate 负责，这里抢跑会白拉一次 git status。
 */
watch(
  () => props.preselectPath,
  async () => {
    if (!isActive) return
    await refresh()
    await applyPreselect()
  },
)

watch(tab, () => void loadTab())

watch(
  () => props.workspace,
  () => {
    generation += 1
    historyLoading.value = false
    status.value = null
    branches.value = []
    commits.value = []
    branchChanges.value = []
    branchChangesError.value = ''
    branchChangesLoaded.value = false
    historyHasMore.value = false
    error.value = ''
    expanded.value = []
    diffs.value = {}
    diffErrors.value = {}
    if (isActive) {
      void refresh(true).then(() => loadTab())
    }
  },
)
</script>

<template>
  <!-- 副窗口 git tab 的面板本体（v2.x 弹窗形态退役，见 docs/12 判例）：
       铺满 tab、无弹窗外壳；「新建分支」仍是居中 MyDialog（表单需要模态）。 -->
  <div class="git-panel">
      <header class="git-toolbar">
        <div class="git-tabs">
          <button type="button" :class="{ active: tab === 'changes' }" @click="tab = 'changes'">
            {{ t('omp.gitTabChanges') }}
          </button>
          <button type="button" :class="{ active: tab === 'branches' }" @click="tab = 'branches'">
            {{ t('omp.gitTabBranches') }}
          </button>
          <button type="button" :class="{ active: tab === 'history' }" @click="tab = 'history'">
            {{ t('omp.gitTabHistory') }}
          </button>
        </div>
        <span class="git-flex" />

        <div v-if="usable" class="git-branch-pill" :title="status?.repoRoot">
          <MyIcon name="Share" />
          <span class="git-branch-name">{{ status?.branch || t('omp.gitDetached') }}</span>
          <span v-if="status?.ahead" class="git-sync is-ahead">{{ t('omp.gitAhead', { n: status.ahead }) }}</span>
          <span v-if="status?.behind" class="git-sync is-behind">{{ t('omp.gitBehind', { n: status.behind }) }}</span>
        </div>

        <MyButton size="small" variant="secondary" :disabled="!usable" :loading="fetching" @click="doFetch">
          <MyIcon name="Download" />{{ t('omp.gitFetch') }}
        </MyButton>
        <MyButton size="small" variant="secondary" :disabled="!usable" :loading="pulling" @click="doPull">
          <MyIcon name="RefreshLeft" />{{ t('omp.gitPull') }}
        </MyButton>
        <MyButton
          size="small"
          variant="secondary"
          :disabled="!canPush"
          :loading="pushing"
          :title="status?.detached ? t('omp.gitDetached') : ''"
          @click="doPush"
        >
          <MyIcon name="ArrowUp" />{{ t('omp.gitPush') }}
        </MyButton>
        <MyButton
          size="small"
          variant="ghost"
          :loading="loading"
          :disabled="!props.workspace"
          :title="t('omp.gitRefresh')"
          @click="refresh(true)"
        >
          <MyIcon name="RefreshRight" />
        </MyButton>
      </header>

      <p v-if="status?.operation" class="git-operation">
        <MyIcon name="Warning" />
        <span>{{ t('omp.gitOperationInProgress', { name: status.operation }) }}</span>
        <span class="git-flex" />
        <template v-if="status.operation === 'merge' || status.operation === 'rebase'">
          <MyButton size="small" variant="secondary" :loading="operating" @click="continueOperation">
            {{ t('omp.gitOperationContinue') }}
          </MyButton>
          <MyButton size="small" variant="ghost-danger" :disabled="operating" @click="abortOperation">
            {{ t('omp.gitOperationAbort') }}
          </MyButton>
        </template>
      </p>

      <div v-if="!workspace" class="git-state">{{ t('omp.gitNeedWorkspace') }}</div>
      <div v-else-if="error" class="git-state is-error">{{ error }}</div>
      <div v-else-if="loading && !status" class="git-state">{{ t('omp.gitLoading') }}</div>
      <div v-else-if="status && !status.gitAvailable" class="git-state is-error">
        <p>{{ t('omp.gitUnavailable') }}</p>
        <template v-if="isTauriRuntime()">
          <p class="git-empty-text">{{ t('omp.gitInstallOfficial') }}</p>
          <MyButton size="small" variant="primary" :loading="installingGit" @click="installGit">
            {{ installingGit ? gitInstallText() : t('omp.gitInstallPortable') }}
          </MyButton>
        </template>
      </div>
      <div v-else-if="status && !status.isRepository" class="git-state git-empty">
        <p class="git-empty-text">{{ t('omp.gitNotRepository') }}</p>
        <MyButton size="small" variant="primary" :loading="initializing" @click="initializeRepo">
          {{ t('omp.gitInitRepo') }}
        </MyButton>
      </div>

      <template v-else-if="status">
        <!-- 变更 -->
        <div v-if="tab === 'changes'" class="git-body">
          <div class="git-changes">
            <MyResultState
              v-if="!sections.length && !branchChanges.length"
              type="empty"
              :title="t('omp.gitNoChanges')"
              compact
            />
            <section v-for="group in sections" :key="group.id" class="git-group">
              <header class="git-group-head">
                <span class="git-group-label">{{ group.label }}</span>
                <span class="git-group-count">{{ group.changes.length }}</span>
                <span class="git-flex" />
                <MyButton
                  v-if="group.id === 'staged' || group.id === 'unstaged' || group.id === 'untracked'"
                  size="small"
                  variant="ghost"
                  :disabled="!!busyPath"
                  @click="setStaged(group.changes.map((item) => item.path), group.id !== 'staged')"
                >
                  {{ group.id === 'staged' ? t('omp.gitUnstageAll') : t('omp.gitStageAll') }}
                </MyButton>
                <MyButton
                  v-if="group.id !== 'conflicted'"
                  size="small"
                  variant="ghost-danger"
                  :disabled="!!busyPath"
                  @click="discard(group)"
                >
                  {{ t('omp.gitDiscard') }}
                </MyButton>
              </header>
              <div v-for="change in group.changes" :key="`${change.section}:${change.path}`" class="git-change">
                <button
                  type="button"
                  class="git-change-main"
                  :aria-expanded="isExpanded(change.section, change.path)"
                  @click="toggleDiff(change.section, change.path)"
                >
                  <MyIcon
                    :name="isExpanded(change.section, change.path) ? 'ChevronDown' : 'ChevronRight'"
                    class="git-chevron"
                  />
                  <span class="git-kind" :class="KIND_CLASS[change.kind]">
                    {{ change.kind.charAt(0).toUpperCase() }}
                  </span>
                  <span class="git-path" :title="change.path">
                    <template v-if="change.originalPath">{{ change.originalPath }} → </template>{{ shortPath(change.path) }}
                  </span>
                  <span class="git-stats">
                    <span v-if="change.added" class="is-added">+{{ change.added }}</span>
                    <span v-if="change.removed" class="is-removed">-{{ change.removed }}</span>
                  </span>
                </button>
                <MyButton
                  v-if="change.section !== 'conflicted'"
                  size="small"
                  variant="ghost"
                  :disabled="!!busyPath"
                  @click="setStaged([change.path], change.section !== 'staged')"
                >
                  {{ change.section === 'staged' ? t('omp.gitUnstage') : t('omp.gitStage') }}
                </MyButton>
                <GitDiffView
                  v-if="isExpanded(change.section, change.path)"
                  class="git-change-diff"
                  :loading="diffLoadingKey === diffKey(change.section, change.path)"
                  :diff="diffs[diffKey(change.section, change.path)] ?? null"
                  :error="diffErrors[diffKey(change.section, change.path)] ?? ''"
                  :workspace="workspace"
                  :section="change.section"
                  :path="change.path"
                />
              </div>
            </section>

            <section v-if="branchChanges.length" class="git-group">
              <header class="git-group-head">
                <span class="git-group-label">
                  {{ t('omp.gitCompareUpstream', { name: status.upstream ?? '' }) }}
                </span>
                <span class="git-group-count">{{ branchChanges.length }}</span>
              </header>
              <div
                v-for="change in branchChanges"
                :key="`branch:${change.path}`"
                class="git-change"
              >
                <button
                  type="button"
                  class="git-change-main"
                  :aria-expanded="isExpanded('branch', change.path)"
                  @click="toggleDiff('branch', change.path)"
                >
                  <MyIcon
                    :name="isExpanded('branch', change.path) ? 'ChevronDown' : 'ChevronRight'"
                    class="git-chevron"
                  />
                  <span class="git-kind" :class="KIND_CLASS[change.kind]">
                    {{ change.kind.charAt(0).toUpperCase() }}
                  </span>
                  <span class="git-path" :title="change.path">{{ shortPath(change.path) }}</span>
                  <span class="git-stats">
                    <span v-if="change.added" class="is-added">+{{ change.added }}</span>
                    <span v-if="change.removed" class="is-removed">-{{ change.removed }}</span>
                  </span>
                </button>
                <GitDiffView
                  v-if="isExpanded('branch', change.path)"
                  class="git-change-diff"
                  :loading="diffLoadingKey === diffKey('branch', change.path)"
                  :diff="diffs[diffKey('branch', change.path)] ?? null"
                  :error="diffErrors[diffKey('branch', change.path)] ?? ''"
                  :workspace="workspace"
                  section="branch"
                  :path="change.path"
                />
              </div>
            </section>
          </div>

          <div class="git-commit">
            <p v-if="!status.identityConfigured" class="git-hint is-error">{{ t('omp.gitIdentityMissing') }}</p>
            <div class="git-commit-input">
              <MyTextArea
                v-model="commitMessage"
                :rows="4"
                resize="vertical"
                :placeholder="t('omp.gitCommitMessagePlaceholder')"
              />
              <!--
                放在输入框内而非提交按钮旁：它是「填内容」的辅助，不是「提交」的
                另一条路径。按下后文本出现在框里，用户看得见、改得动、也能一键清掉。
              -->
              <MyButton
                class="git-commit-ai"
                size="small"
                variant="secondary"
                :disabled="!usable"
                :loading="messageGenerating"
                :title="messageGenerating ? t('omp.gitAiGenerating') : ''"
                @click="generateCommitMessage"
              >
                <MyIcon name="MagicStick" />{{ t('omp.gitAiGenerate') }}
              </MyButton>
              <!--
                loading 只转圈不说时长，用户会以为卡死。实测大改动要跑近十分钟，
                这行提示把量级说清楚。
              -->
              <p v-if="messageGenerating" class="git-commit-ai-running">{{ t('omp.gitAiGenerating') }}</p>
            </div>
            <div class="git-commit-actions">
              <MyCheckbox v-model="includeUnstaged" size="small">
                {{ t('omp.gitIncludeUnstaged') }}
              </MyCheckbox>
              <MyCheckbox v-if="canPush" v-model="pushAfterCommit" size="small">
                {{ t('omp.gitPushAfterCommit') }}
              </MyCheckbox>
              <span class="git-flex" />
              <MyButton variant="primary" :disabled="!canCommit" :loading="committing" @click="commit">
                {{ t('omp.gitCommit') }}
              </MyButton>
            </div>
          </div>
        </div>

        <!-- 分支 -->
        <div v-else-if="tab === 'branches'" class="git-body">
          <div class="git-toolbar">
            <MyInput
              v-model="branchFilter"
              size="small"
              clearable
              class="git-branch-search"
              :placeholder="t('omp.gitBranchSearch')"
              :aria-label="t('omp.gitBranchSearch')"
            />
            <span class="git-flex" />
            <MyButton size="small" variant="secondary" @click="openBranchDialog">
              <MyIcon name="Plus" />{{ t('omp.gitCreateBranch') }}
            </MyButton>
          </div>
          <div class="git-list">
            <MyResultState
              v-if="!branches.length"
              type="empty"
              :title="t('omp.gitBranchNoCommits')"
              compact
            />
            <p
              v-else-if="!filteredBranches.local.length && !filteredBranches.remote.length"
              class="git-hint git-branch-empty"
            >
              {{ t('omp.gitBranchNoMatch') }}
            </p>

            <section v-if="filteredBranches.local.length" class="git-branch-group">
              <header class="git-branch-group-head">
                <span class="git-group-label">{{ t('omp.gitBranchesLocal') }}</span>
                <span class="git-group-count">{{ filteredBranches.local.length }}</span>
              </header>
              <div
                v-for="branch in filteredBranches.local"
                :key="branch.name"
                class="git-list-item"
                :class="{ active: branch.isCurrent }"
              >
                <button
                  type="button"
                  class="git-list-main"
                  :disabled="busyPath === branch.name"
                  @click="switchTo(branch)"
                >
                  <MyIcon name="Share" />
                  <span class="git-list-title">{{ branch.name }}</span>
                  <span v-if="branch.isCurrent" class="git-badge">{{ t('omp.gitCurrentBranch') }}</span>
                  <span class="git-flex" />
                  <span v-if="branch.ahead" class="git-sync is-ahead">{{ t('omp.gitAhead', { n: branch.ahead }) }}</span>
                  <span v-if="branch.behind" class="git-sync is-behind">{{ t('omp.gitBehind', { n: branch.behind }) }}</span>
                  <span v-if="branch.upstream" class="git-list-meta">{{ branch.upstream }}</span>
                  <span v-if="branch.timestamp" class="git-list-meta">
                    {{ formatRelativeTime(branch.timestamp * 1000) }}
                  </span>
                </button>
                <MyDropdown
                  v-if="!branch.isCurrent"
                  :items="branchOperationItems(branch)"
                  trigger="click"
                  placement="bottom-end"
                  :disabled="operating || !!deletingBranch"
                  @command="(item: MyDropdownItem) => onBranchOperationCommand(item, branch)"
                >
                  <MyButton
                    size="small"
                    variant="ghost"
                    :loading="deletingBranch === branch.name"
                    :title="t('omp.gitBranchOperations')"
                  >
                    <MyIcon name="More" />
                  </MyButton>
                </MyDropdown>
              </div>
            </section>

            <section v-if="filteredBranches.remote.length" class="git-branch-group">
              <header class="git-branch-group-head">
                <span class="git-group-label">{{ t('omp.gitBranchesRemote') }}</span>
                <span class="git-group-count">{{ filteredBranches.remote.length }}</span>
              </header>
              <div v-for="branch in filteredBranches.remote" :key="branch.name" class="git-list-item">
                <button
                  type="button"
                  class="git-list-main"
                  :disabled="!canCheckoutRemote(branch)"
                  :title="
                    localBranchNames.has(remoteShortName(branch.name))
                      ? t('omp.gitBranchCheckoutExists', { name: remoteShortName(branch.name) })
                      : branch.name
                  "
                  @click="checkoutRemote(branch)"
                >
                  <MyIcon name="Connection" />
                  <span class="git-list-title">{{ branch.name }}</span>
                  <span class="git-flex" />
                  <span v-if="branch.timestamp" class="git-list-meta">
                    {{ formatRelativeTime(branch.timestamp * 1000) }}
                  </span>
                </button>
                <MyButton
                  size="small"
                  variant="ghost"
                  :disabled="!canCheckoutRemote(branch)"
                  :loading="busyPath === branch.name"
                  @click="checkoutRemote(branch)"
                >
                  {{ t('omp.gitBranchCheckout') }}
                </MyButton>
              </div>
            </section>
          </div>
        </div>

        <!-- 历史 -->
        <div v-else class="git-history">
          <GitCommitGraph
            :workspace="workspace"
            :commits="commits"
            :loading="historyLoading"
          />
          <MyButton
            v-if="historyHasMore"
            size="small"
            variant="secondary"
            :loading="historyLoading"
            @click="loadHistory(false)"
          >
            {{ t('omp.gitLoadMore') }}
          </MyButton>
        </div>
      </template>
    </div>

    <MyDialog
      :model-value="branchDialogOpen"
      :title="t('omp.gitCreateBranch')"
      size="sm"
      :confirm-text="t('omp.gitCreateBranch')"
      :cancel-text="t('omp.workflowCancel')"
      :confirm-loading="branchCreating"
      @update:model-value="branchDialogOpen = $event"
      @confirm="createBranch"
    >
      <div class="git-branch-form">
        <label>
          <span>{{ t('omp.gitBranchName') }}</span>
          <MyInput
            v-model="branchName"
            :placeholder="t('omp.gitBranchNamePlaceholder')"
            @keyup.enter="createBranch"
          />
        </label>
        <p class="git-hint">{{ t('omp.gitCreateBranchFrom') }}</p>
      </div>
    </MyDialog>
</template>

<style scoped lang="scss">
.git-panel { display: flex; flex-direction: column; gap: 12px; flex: 1 1 auto; min-height: 0; min-width: 0; }
.git-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.git-tabs { display: flex; gap: 4px; padding: 3px; border: 1px solid var(--border-base); border-radius: $radius-md; }
.git-tabs button { border: 0; background: transparent; color: var(--text-secondary); padding: 6px 12px; border-radius: calc($radius-md - 2px); cursor: pointer; }
.git-tabs button.active { color: var(--text-primary); background: var(--bg-elevated); box-shadow: var(--shadow-sm); }
.git-flex { flex: 1; }
.git-branch-pill { display: flex; align-items: center; gap: 6px; max-width: 300px; padding: 4px 10px; border: 1px solid var(--glass-border); border-radius: 999px; background: var(--glass-bg-float); font-size: $fs-sm; }
.git-branch-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.git-sync { font-size: $fs-xs; }
.git-sync.is-ahead { color: var(--success); }
.git-sync.is-behind { color: var(--danger); }
.git-operation { display: flex; align-items: center; gap: 6px; margin: 0; padding: 8px 10px; border: 1px solid var(--glass-border); border-radius: $radius-md; background: var(--glass-bg-float); color: var(--text-secondary); font-size: $fs-sm; }
.git-state { min-height: 240px; display: grid; place-items: center; color: var(--text-secondary); }
.git-state.is-error { color: var(--danger); }
.git-state.git-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; text-align: center; }
.git-empty-text { margin: 0; color: var(--text-secondary); }
.git-body { display: flex; flex-direction: column; gap: 12px; min-height: 0; flex: 1; }
.git-changes { flex: 1; min-height: 0; overflow: auto; border: 1px solid var(--glass-border); border-radius: $radius-lg; }
.git-group-head { display: flex; align-items: center; gap: 8px; position: sticky; top: 0; z-index: 1; padding: 8px 10px; background: var(--glass-bg-strong); border-bottom: 1px solid var(--glass-border); }
.git-group-label { font-weight: 600; font-size: $fs-sm; }
.git-group-count { color: var(--text-tertiary); font-size: $fs-xs; }
.git-change { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 7px 10px; border-bottom: 1px solid var(--border-base); }
.git-change:last-child { border-bottom: 0; }
.git-change-main { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.git-chevron { flex: none; color: var(--text-tertiary); }
.git-kind { width: 18px; height: 18px; display: grid; place-items: center; flex: none; border-radius: $radius-sm; font: 600 10px/1 var(--font-mono); }
.git-kind.is-modified { color: var(--warning); background: color-mix(in srgb, var(--warning) 16%, transparent); }
.git-kind.is-added { color: var(--success); background: color-mix(in srgb, var(--success) 16%, transparent); }
.git-kind.is-deleted { color: var(--danger); background: color-mix(in srgb, var(--danger) 16%, transparent); }
.git-kind.is-renamed { color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, transparent); }
.git-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: $fs-sm var(--font-mono); }
.git-stats { display: flex; gap: 6px; margin-left: auto; font: $fs-xs var(--font-mono); }
.git-stats .is-added { color: var(--success); }
.git-stats .is-removed { color: var(--danger); }
.git-change-diff { flex-basis: 100%; }
.git-commit { display: grid; gap: 8px; }
.git-commit-input { position: relative; display: flex; flex-direction: column; gap: 6px; }
/* 生成按钮靠右下方，浮在输入框留白的角上：它是辅助动作，不该跟主提交按钮抢注意力 */
.git-commit-ai { align-self: flex-end; }
.git-commit-ai-running { margin: 0; color: var(--text-tertiary); font-size: $fs-xs; }
.git-commit-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.git-hint { margin: 0; color: var(--text-tertiary); font-size: $fs-xs; }
.git-hint.is-error { color: var(--danger); }
.git-list { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
.git-branch-group { display: flex; flex-direction: column; gap: 2px; }
.git-branch-group + .git-branch-group { margin-top: 10px; }
.git-branch-group-head { display: flex; align-items: center; gap: 8px; padding: 4px 10px; color: var(--text-tertiary); }
.git-branch-group-head .git-group-label { color: var(--text-secondary); }
.git-list-item { display: flex; align-items: center; gap: 4px; width: 100%; border: 1px solid transparent; border-radius: $radius-md; background: transparent; color: var(--text-primary); }
.git-list-item:hover { background: var(--surface-translucent-hover); }
.git-list-item.active { background: var(--bg-elevated); border-color: var(--accent); }
.git-list-main { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; padding: 9px 10px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.git-list-main:disabled { cursor: not-allowed; opacity: 0.6; }
.git-branch-search { width: 200px; }
.git-branch-empty { padding: 8px 10px; }
.git-list-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.git-list-meta { color: var(--text-tertiary); font-size: $fs-xs; white-space: nowrap; }
.git-badge { flex: none; padding: 1px 6px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border-base); color: var(--text-secondary); font-size: $fs-xs; }
.git-history { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 8px; }
.git-history > button { align-self: center; }
.git-branch-form { display: grid; gap: 10px; }
.git-branch-form label { display: grid; gap: 6px; }
.git-branch-form label > span { color: var(--text-secondary); font-size: $fs-sm; }
</style>
