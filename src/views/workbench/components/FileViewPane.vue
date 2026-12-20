<script setup lang="ts">
/**
 * 文件预览（副窗口「项目文件」tab 的单一面板）：行号 + 语法高亮 + 划选拖拽。
 *
 * 布局（2026-11-20 改）：2026-11-19 起它是右侧浮层，与树并置成两个区域——
 * 副窗本身只有 320-520px，各分一半后树点不动、代码行也要横向滚，副窗再高
 * 树体也只到 420px（myui 的 max-height），下半部一片空白。现在改为**铺满
 * 整个 tab 的单一面板**：双击文件时它整块接管 tab，左上角「返回」按钮回到
 * 目录树。树与预览不再同时出现，也就不需要 @container 断点与浮层定位。
 *
 * 划选拖动：在正文上按住并移动超过阈值，把「选中的那几行」连同路径与行号
 * 拖进会话输入框（`use-text-drag`）。行容器登记起点行、区间与选中文本快照，
 * pointerdown 即交给拖拽模块——单击仍是单击（只移动光标，不打开任何东西）。
 *
 * 高亮见 `file-highlight.ts`：整块高亮后按行拆开，行号槽与行内容一一对齐，
 * 跨行 token（块注释 / 模板字符串）的着色不断开。
 *
 * 编辑态与源码视图同一套渲染：透明 textarea 叠在高亮层上，两层同字体同行高；
 * 滚动只由 textarea 驱动，高亮层与行号反向平移跟随。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyAlert, confirmDialog, toast } from '@/components/MyUI'
import { readProjectFile, writeProjectFile } from '@/services/omp/file-tree'
import { readRemoteFile, remoteGitDiff, remoteGitStatus, sameRemoteScope, writeRemoteFile, type RemoteFileScope } from '@/services/omp/remote-dev'
import { ensureFileHighlight, highlightDraft, highlightLanguageOf, highlightLines } from '@/services/omp/file-highlight'
import { gitDiff, gitDiscard, gitStage, gitStatus, readImageFile } from '@/api/omp/commands'
import type { GitChangeSection, GitCommandOutput, GitDiffResult, GitStatus } from '@/api/omp/types'
import { inlineDiffOf } from '@/services/omp/diff-lines'
import {
  GIT_PANEL_OPEN_EVENT,
  GIT_WORKSPACE_CHANGED_EVENT,
  toRepoRelativePath,
  toWorkspaceRelative,
  workspaceStatusOf,
  type WorkspaceChange,
} from '@/services/omp/git-workspace'
import { useSelectionDrag } from './use-text-drag'
import GitDiffView from './GitDiffView.vue'
import MessageMarkdown from './MessageMarkdown.vue'
import { formatFileSize } from '@/utils/format'

const props = defineProps<{
  /** 当前会话的工作区（文件树的根） */
  cwd?: string
  remoteScope?: RemoteFileScope
  /** 相对工作区的文件路径 */
  path: string
  /** 要定位的起始行（1 基）；0 = 不带行号，按普通预览打开 */
  targetLine?: number
  /** 要定位的结束行（1 基）；小于起始行或未给时按单行处理 */
  targetEndLine?: number
  /** 从会话变更入口打开时优先展示差异；没有差异仍显示文件内容。 */
  initialView?: 'source' | 'changes'
}>()

const emit = defineEmits<{ close: []; 'dirty-change': [dirty: boolean] }>()

const { t } = useLocale()

const content = ref('')
const bytes = ref(0)
const truncated = ref(false)
const isBinary = ref(false)
/** 图片预览的 data URL；空串 = 不是图片 / 读取失败 / 远程文件 */
const imageUrl = ref('')
const failed = ref(false)
const loadError = ref('')
const loading = ref(false)
/** 原文是否合法 UTF-8：非 UTF-8 文本写回会损坏文件，编辑入口据此关闭 */
const utf8Valid = ref(true)

/** 编辑草稿（textarea 的值）。load 时以文件内容为基线，保存成功后才回写 content */
const draft = ref('')
/** 本机读取基线的内容 SHA-256；保存后更新为当前原文 */
const localRevision = ref('')
/** 原文件的换行风格：textarea 会把 CRLF 归一成 LF，保存时必须还原，否则整文件变 LF */
const lineEnding = ref<'\n' | '\r\n'>('\n')
const saving = ref(false)
const remoteRevision = ref('')
const remoteBusy = ref(false)
const saveError = ref('')
let loadSeq = 0

/** Web Crypto 只在安全上下文可用（Tauri 与 localhost 都满足）；失败时留空，由 Rust 继续兜底校验。 */
async function fileRevision(text: string): Promise<string> {
  try {
    const bytes = new TextEncoder().encode(text)
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return ''
  }
}

async function load(path: string): Promise<void> {
  const cwd = props.cwd
  if (!cwd) return
  const seq = ++loadSeq
  loading.value = true
  failed.value = false
  loadError.value = ''
  saveError.value = ''
  remoteBusy.value = false
  imageUrl.value = ''
  // 图片走 base64 data URL：远程端读不到远端二进制，仍按原逻辑出「二进制文件」提示
  if (imagePreview.value) {
    try {
      const { data, mimeType } = await readImageFile(`${cwd.replace(/[\\/]+$/, '')}/${path}`)
      if (seq !== loadSeq) return
      imageUrl.value = `data:${mimeType};base64,${data}`
      content.value = ''
      draft.value = ''
      isBinary.value = false
      truncated.value = false
      utf8Valid.value = true
      // base64 反推体积只用于头部展示（约数，含填充偏差）
      bytes.value = Math.round((data.length * 3) / 4)
    } catch (cause) {
      if (seq !== loadSeq) return
      failed.value = true
      loadError.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      if (seq === loadSeq) loading.value = false
    }
    return
  }
  if (props.remoteScope) {
    const scope = props.remoteScope
    try {
      const preview = await readRemoteFile(scope, path)
      if (seq !== loadSeq || !sameRemoteScope(scope, props.remoteScope)) return
      content.value = preview.content.replace(/\r\n/g, '\n')
      draft.value = content.value
      bytes.value = preview.bytes
      truncated.value = preview.truncated
      isBinary.value = preview.isBinary
      utf8Valid.value = preview.utf8Valid
      remoteRevision.value = preview.revision
      lineEnding.value = preview.content.includes('\r\n') ? '\r\n' : '\n'
    } catch (cause) {
      if (seq !== loadSeq || !sameRemoteScope(scope, props.remoteScope)) return
      failed.value = true
      loadError.value = cause instanceof Error ? cause.message : String(cause)
      content.value = ''
      draft.value = ''
      bytes.value = 0
      truncated.value = false
      isBinary.value = false
      utf8Valid.value = true
      remoteRevision.value = ''
    } finally {
      if (seq === loadSeq) loading.value = false
    }
    return
  }
  const preview = await readProjectFile(cwd, path)
  if (seq !== loadSeq) return
  loading.value = false
  if (!preview) {
    failed.value = true
    content.value = ''
    draft.value = ''
    return
  }
  content.value = preview.content.replace(/\r\n/g, '\n')
  bytes.value = preview.bytes
  truncated.value = preview.truncated
  isBinary.value = preview.isBinary
  utf8Valid.value = preview.utf8Valid
  // 编辑草稿以读到的内容为基线；换行风格在保存时按原文件还原
  // （textarea 的 value 恒为 LF，基线也统一成 LF，否则 CRLF 文件一打开就被判「已修改」）
  draft.value = content.value
  localRevision.value = preview.revision ?? ''
  lineEnding.value = preview.content.includes('\r\n') ? '\r\n' : '\n'
}

/**
 * 语言包与首次读取并行拉取：预览一就绪就能直接出高亮，不闪一次纯文本。
 * `hljsReady` 是重算的触发器——hljs 装进模块级变量时不会通知任何 computed，
 * 必须有个响应式量在它就绪后翻一次，否则正文会停在纯文本态。
 */
const hljsReady = ref(false)
onMounted(() => {
  void ensureFileHighlight().then((ok) => {
    hljsReady.value = ok
  })
})

/* ---------- git 变更页：该文件未提交改动的行级 diff ---------- */

/**
 * 该文件的未提交变更：与正文同一快照语义（打开时查一次，不轮询）——
 * 预览本身也是打开瞬间的内容，两者新旧一致。
 */
const change = ref<WorkspaceChange | null>(null)
const changeLoading = ref(false)
const repoRoot = ref('')
let changeSeq = 0

/**
 * 视图：阅读 / 源码 / 编辑 / 变更。
 *
 * `.md` 默认阅读（渲染后的正文），非 md 默认源码。本机与远程的文本文件
 * 都可编辑（非二进制、未截断、原文是 UTF-8）。
 */
const isMarkdown = computed(() => /\.(?:md|markdown)$/i.test(props.path))
/** 图片格式与 Rust `image_files.rs` 的 MIME 白名单同口径；远程端没有读远端二进制的通道 */
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp)$/i
const imagePreview = computed(() => IMAGE_EXT_RE.test(props.path) && !props.remoteScope)
const view = ref<'read' | 'source' | 'edit' | 'changes'>(isMarkdown.value ? 'read' : 'source')
const canEdit = computed(
  () => !isBinary.value && !truncated.value && utf8Valid.value && !failed.value && !remoteBusy.value,
)
const dirty = computed(() => draft.value !== content.value)
/** 上报草稿脏态：父级（workbench）在切文件 / 回树前据此确认，防静默丢改动 */
watch(dirty, (value) => emit('dirty-change', value), { immediate: true })
const diff = ref<GitDiffResult | null>(null)
const diffError = ref('')
const diffLoading = ref(false)
/** diff 拉取代数：换文件时作废上一个文件在途的请求，迟到响应不得写进新文件 */
let diffSeq = 0
/** 变更页实际展示的段（多段时按优先序试，第一个有内容的胜出） */
const diffSection = ref<GitChangeSection>('unstaged')
/** 同文件另有已暂存改动（MM）：回滚未暂存段退到的是暂存版本，确认文案据此二选一 */
const stagedAlso = ref(false)
/** 入口只消费一次：后续手动切页不被重新初始化覆盖。 */
let initialViewPending = props.initialView === 'changes'

watch(
  () => [props.cwd, props.path, props.remoteScope?.hostId, props.remoteScope?.workspace] as const,
  ([cwd, path]) => {
    if (cwd && path) {
      initialViewPending = props.initialView === 'changes'
      void load(path)
      void loadChange()
    }
  },
  { immediate: true },
)


const SECTION_TRY_ORDER: GitChangeSection[] = ['unstaged', 'untracked', 'staged']

const SECTION_TAG_KEY: Record<GitChangeSection, string> = {
  unstaged: 'omp.fileViewDiffUnstaged',
  staged: 'omp.fileViewDiffStaged',
  untracked: 'omp.fileViewDiffUntracked',
  conflicted: 'omp.gitSectionConflicted',
  branch: 'omp.gitSectionBranch',
}

async function loadChange(fresh = false): Promise<void> {
  const cwd = props.cwd
  const seq = ++changeSeq
  // 回滚后的刷新不清旧条目：它只会换成新条目或消失，「变更」分段不闪
  if (!fresh) change.value = null
  stagedAlso.value = false
  changeLoading.value = true
  view.value = isMarkdown.value ? 'read' : 'source'
  diff.value = null
  diffError.value = ''
  // 上一个文件在途的 diff 作废（连同加载态），迟到响应不得写进新文件
  diffLoading.value = false
  diffSeq += 1
  repoRoot.value = ''
  if (!cwd || props.remoteScope) {
    changeLoading.value = false
    if (props.remoteScope) void loadRemoteDiff()
    return
  }
  try {
    // 写操作后的刷新要绕过在途去重，否则可能共享回滚前发出的旧状态
    const status = await gitStatus(cwd, fresh)
    if (seq !== changeSeq) return
    applyChangeStatus(status, cwd)
    // 有变更就直接拉 diff：源码视图要叠行级标记，不能等用户点「变更」才发请求
    if (change.value) void loadDiff().then(() => {
      if (seq === changeSeq) applyInitialView()
    })
    else applyInitialView()
  } catch {
    // 查不到变更只是不显示变更页，不打断源码预览
    if (seq !== changeSeq) return
    change.value = null
    applyInitialView()
  } finally {
    if (seq === changeSeq) changeLoading.value = false
  }
}

/** 把一份仓库状态落到当前文件：变更条目，以及同文件是否另有已暂存改动 */
function applyChangeStatus(status: GitStatus, cwd: string): void {
  repoRoot.value = status.repoRoot
  const changes = status.isRepository ? workspaceStatusOf(status, cwd).changes : null
  change.value = changes?.get(props.path) ?? null
  stagedAlso.value = !!changes && status.changes.some(
    (item) => item.section === 'staged' && toWorkspaceRelative(status.repoRoot, cwd, item.path) === props.path,
  )
}

/**
 * 保存后的变更状态刷新：口径与打开时相同，但不重置视图——用户还在编辑态。
 * 不刷新的话，原本干净的文件保存后「变更」分段不出现，刚存的改动要关掉
 * 预览重开才找得到回滚入口，源码视图的行级标记也停在旧 diff 上。
 */
async function refreshChange(): Promise<void> {
  // 远端文件没有本机 git 仓库可查：守卫必须在取数之前，否则每次远端保存都白跑一次 IPC
  if (props.remoteScope) return
  const cwd = props.cwd
  if (!cwd) return
  const path = props.path
  const seq = ++changeSeq
  // 保存发生在文件已打开之后：在途的只可能是更早那次查询的收尾，不等它
  changeLoading.value = false
  try {
    const status = await gitStatus(cwd, true)
    if (seq !== changeSeq || path !== props.path || cwd !== props.cwd) return
    applyChangeStatus(status, cwd)
    if (change.value) void loadDiff()
    else diff.value = null
  } catch {
    // 查不到变更只是不显示变更页，不打断编辑
  }
}

/**
 * 逐段试 diff：变更条目的 section 先试，其余按序补——MM 文件（已暂存 +
 * 未暂存同文件）在这里与 Git 面板看到的是同一段优先级。availability 为
 * empty 表示该段没有内容，换下一段；全空则以 empty 空态收场（按钮引去
 * Git 面板）。git_diff 只认 SECTION_TRY_ORDER 这三段：冲突条目（conflicted）
 * 的改动落在工作区，按未暂存看。
 */
async function loadDiff(): Promise<void> {
  const cwd = props.cwd
  if (!cwd || !change.value || diffLoading.value) return
  const seq = ++diffSeq
  diffLoading.value = true
  diffError.value = ''
  const wanted = change.value.section
  const first = SECTION_TRY_ORDER.includes(wanted) ? wanted : 'unstaged'
  const order = [first, ...SECTION_TRY_ORDER.filter((section) => section !== first)]
  const repoPath = toRepoRelativePath(repoRoot.value, cwd, props.path)
  let fallback: GitDiffResult | null = null
  try {
    for (const section of order) {
      const result = await gitDiff(cwd, repoPath, section)
      if (seq !== diffSeq) return
      if (result.availability === 'empty') {
        fallback = fallback ?? result
        continue
      }
      diff.value = result
      diffSection.value = section
      return
    }
    diff.value = fallback
    diffSection.value = first
  } catch (cause) {
    if (seq === diffSeq) diffError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (seq === diffSeq) diffLoading.value = false
  }
}

function applyInitialView(): void {
  if (!initialViewPending) return
  initialViewPending = false
  if (change.value || diff.value) view.value = 'changes'
  else view.value = isMarkdown.value ? 'read' : 'source'
}

async function loadRemoteDiff(): Promise<void> {
  const scope = props.remoteScope
  if (!scope) return
  const seq = ++diffSeq
  diff.value = null
  diffLoading.value = true
  diffError.value = ''
  try {
    const status = await remoteGitStatus(scope)
    if (seq !== diffSeq || !sameRemoteScope(scope, props.remoteScope)) return
    const path = toRepoRelativePath(status.repoRoot, scope.workspace, props.path)
    const result = await remoteGitDiff(scope, path)
    if (seq !== diffSeq || !sameRemoteScope(scope, props.remoteScope)) return
    // 与本地 diff 共用 GitDiffView；远程命令已输出 unified diff / untracked patch。
    diff.value = {
      path,
      availability: result.patch ? 'patch' : 'empty',
      patch: result.patch,
      added: 0,
      removed: 0,
      summary: result.truncated ? t('omp.fileViewTruncated') : '',
    }
    if (result.patch) change.value = { path: props.path, kind: 'modified', section: 'unstaged', added: 0, removed: 0 }
    applyInitialView()
  } catch (cause) {
    if (seq === diffSeq && sameRemoteScope(scope, props.remoteScope)) {
      diffError.value = cause instanceof Error ? cause.message : String(cause)
      applyInitialView()
    }
  } finally {
    if (seq === diffSeq) diffLoading.value = false
  }
}

function onLinePointerDown(event: PointerEvent, line: RenderLine): void {
  const index = line.sourceIndex
  if (index === null) return
  selection.begin(event.currentTarget as HTMLElement, props.path, index + 1, lines.value.length)(event)
}

/** Git 面板开关在 workbench 手里，走 window 事件送达（与文件树按钮同惯例） */
function openGitPanel(): void {
  window.dispatchEvent(new Event(GIT_PANEL_OPEN_EVENT))
}

/* ---------- 变更页回滚：撤掉这个文件当前展示的那一段改动 ---------- */

type RevertAction = 'revert-unstaged' | 'delete-untracked' | 'revert-staged' | 'unstage'

/**
 * 按实际展示的段决定可做的回滚。远程会话没有写通道；冲突文件保留哪一边
 * 不止一种解法，交给 Git 面板；改名 / 删除的已暂存记录没有「上一个版本」可回。
 */
const revertAction = computed<RevertAction | null>(() => {
  if (props.remoteScope || !change.value || change.value.section === 'conflicted') return null
  if (diff.value?.availability !== 'patch') return null
  switch (diffSection.value) {
    case 'unstaged': return 'revert-unstaged'
    case 'untracked': return 'delete-untracked'
    // 新增后暂存的文件取消暂存就是未跟踪文件，不替用户删
    case 'staged': {
      if (change.value.kind === 'added') return 'unstage'
      if (change.value.kind === 'modified') return 'revert-staged'
      return null
    }
    default: return null
  }
})

const revertLabel = computed(() => {
  if (revertAction.value === 'delete-untracked') return t('omp.fileViewRevertDelete')
  if (revertAction.value === 'unstage') return t('omp.fileViewUnstage')
  return t('omp.fileViewRevert')
})

const revertTitle = computed(() => {
  if (revertAction.value === 'delete-untracked') return t('omp.fileViewRevertDeleteTitle')
  if (revertAction.value === 'unstage') return t('omp.fileViewUnstage')
  return t('omp.fileViewRevertTitle')
})

/** 有未保存的草稿时，回滚后重新读盘会把草稿冲掉：先让用户保存或放弃 */
const revertBlockedHint = computed(() => (dirty.value ? t('omp.fileViewRevertDirty') : ''))
const reverting = ref(false)

function runRevert(action: RevertAction, cwd: string, repoPath: string): Promise<GitCommandOutput> {
  if (action === 'delete-untracked') return gitDiscard(cwd, [repoPath], true)
  if (action === 'revert-unstaged') return gitDiscard(cwd, [repoPath], false)
  // git restore --worktree 只还原工作区、内容取自暂存区：改动全部已暂存时它什么都不改变，
  // 所以先取消暂存（暂存区退回上次提交），再把工作区还原过去
  return gitStage(cwd, [repoPath], false).then((unstage) => {
    if (!unstage.ok || action === 'unstage') return unstage
    return gitDiscard(cwd, [repoPath], false)
  })
}

async function revert(): Promise<void> {
  const action = revertAction.value
  const cwd = props.cwd
  if (!action || !cwd || reverting.value || diffLoading.value || dirty.value) return
  const targetPath = props.path
  const sameTarget = (): boolean => targetPath === props.path && cwd === props.cwd && !props.remoteScope
  reverting.value = true
  try {
    // 预览是打开时的快照：回滚前同时重拉仓库状态与差异，
    // 查看期间状态变化（如变冲突、新增暂存段）或新冒出来的改动不能没看过就丢
    const seen = { patch: diff.value?.patch, section: diffSection.value, action }
    try {
      const status = await gitStatus(cwd, true)
      if (!sameTarget()) return
      applyChangeStatus(status, cwd)
    } catch (cause) {
      if (!sameTarget()) return
      toast(t('omp.fileViewRevertFailed', { reason: cause instanceof Error ? cause.message : String(cause) }), { type: 'error' })
      return
    }
    if (change.value) await loadDiff()
    else diff.value = null
    if (!sameTarget()) return
    if (diffError.value) {
      toast(t('omp.fileViewRevertFailed', { reason: diffError.value }), { type: 'error' })
      return
    }
    if (
      revertAction.value !== seen.action ||
      diff.value?.availability !== 'patch' ||
      diff.value.patch !== seen.patch ||
      diffSection.value !== seen.section
    ) {
      toast(t('omp.fileViewRevertStale', { path: targetPath }), { type: 'info' })
      return
    }
    const repoPath = toRepoRelativePath(repoRoot.value, cwd, targetPath)
    const message = {
      'revert-unstaged': stagedAlso.value
        ? t('omp.fileViewRevertUnstagedKeepStaged', { path: targetPath })
        : t('omp.fileViewRevertUnstaged', { path: targetPath }),
      'delete-untracked': t('omp.fileViewRevertUntracked', { path: targetPath }),
      'revert-staged': t('omp.fileViewRevertStaged', { path: targetPath }),
      unstage: t('omp.fileViewUnstageMessage', { path: targetPath }),
    }[action]
    const confirmed = await confirmDialog({
      title: revertTitle.value,
      message,
      confirmButtonText: revertLabel.value,
      cancelButtonText: t('common.cancel'),
      type: 'warning',
    })
    if (!confirmed || !sameTarget() || dirty.value) return
    const result = await runRevert(action, cwd, repoPath)
    if (!result.ok) {
      toast(
        t('omp.fileViewRevertFailed', { reason: result.output || t('omp.gitExitCode', { code: result.exitCode ?? '?' }) }),
        { type: 'error' },
      )
    } else if (action === 'unstage') {
      toast(t('omp.fileViewUnstagedDone', { path: targetPath }), { type: 'success' })
    } else {
      toast(t('omp.fileViewRevertDone', { path: targetPath }), { type: 'success' })
    }
    // 写操作后让文件树 / Git 面板 / 本会话变更立即重拉，不等它们的轮询
    window.dispatchEvent(new Event(GIT_WORKSPACE_CHANGED_EVENT))
    if (!sameTarget()) return
    if (result.ok && action === 'delete-untracked') {
      emit('close')
      return
    }
    await Promise.all([load(targetPath), loadChange(true)])
  } finally {
    reverting.value = false
  }
}

const diffTag = computed(() => (diff.value ? t(SECTION_TAG_KEY[diffSection.value]) : ''))

const lines = computed(() => (content.value ? content.value.split('\n') : []))
const language = computed(() => highlightLanguageOf(props.path))
/** 行号等长数组：与内容一一对应，v-for 共用 index */
const highlighted = computed(() => {
  void hljsReady.value
  return highlightLines(lines.value, language.value)
})

/* ---------- 编辑态：透明 textarea 叠在语法高亮层上 ---------- */

const draftLines = computed(() => draft.value.split('\n'))
const draftHighlighted = computed(() => {
  void hljsReady.value
  return highlightDraft(draftLines.value, language.value)
})
/** 行号是一整段文本：上万行也只有一个文本节点，每键重建不心疼 */
const editorLineNumbers = computed(() => draftLines.value.map((_, index) => index + 1).join('\n'))
/** 等宽数字才不会在滚动时左右抖；+1ch 留出行号与代码的间隔 */
const editorGutterWidth = computed(() => `${String(draftLines.value.length).length + 1}ch`)
/** 输入法组合期间 textarea 的值还不进草稿（v-model 等组合结束），高亮层跟不上 */
const composing = ref(false)
const editorTextareaRef = ref<HTMLTextAreaElement>()
const editorGutterRef = ref<HTMLElement>()
const editorCanvasRef = ref<HTMLElement>()

/** 滚动只由 textarea 驱动：高亮层与行号反向平移跟随，两层始终逐像素重叠 */
function syncEditorScroll(): void {
  const scroller = editorTextareaRef.value
  if (!scroller) return
  if (editorCanvasRef.value) {
    editorCanvasRef.value.style.transform = `translate(${-scroller.scrollLeft}px, ${-scroller.scrollTop}px)`
  }
  if (editorGutterRef.value) editorGutterRef.value.style.transform = `translateY(${-scroller.scrollTop}px)`
}

// 删行后滚动位置会被浏览器夹回去，不一定派发 scroll 事件：草稿行数一变就手动对一次
watch(draftLines, () => void nextTick(syncEditorScroll))

const selection = useSelectionDrag()

/**
 * 源码视图的渲染行：源码行 + 由 diff 推出的删除行（插在原文对应位置）。
 *
 * 打开文件即带行级变更着色，不必切到「变更」分段——这是用户诉求：
 * 「具体文件需要能直接看到行级变更信息」。
 *
 * shortcut: 锚点只按新文件行号推。预览被截断（truncated）时，截断点之后的
 * 删除行会堆到末尾；此时 diff 与正文本来就不一致，不额外处理。
 */
interface RenderLine {
  kind: 'ctx' | 'add' | 'del'
  /** 源码行索引（0 基）；删除行没有源码行（不可拖拽） */
  sourceIndex: number | null
  /** 行号：源码行取新文件行号，删除行取旧文件行号 */
  no: number | null
  html: string
}

const inline = computed(() => (diff.value?.patch ? inlineDiffOf(diff.value.patch) : null))

/** 删除行按锚点分块高亮：同一删除块内跨行 token 连续，与新增行同一套 token 色 */
const removalHtml = computed(() => {
  void hljsReady.value
  const map = new Map<number, string[]>()
  for (const [anchor, rows] of inline.value?.removals ?? []) {
    map.set(anchor, highlightLines(rows.map((line) => line.text.slice(1)), language.value))
  }
  return map
})

const renderLines = computed<RenderLine[]>(() => {
  const source = lines.value
  const marks = inline.value
  const out: RenderLine[] = []
  const pushRemovals = (anchor: number): void => {
    const rows = marks?.removals.get(anchor) ?? []
    const html = removalHtml.value.get(anchor) ?? []
    rows.forEach((line, index) => {
      out.push({ kind: 'del', sourceIndex: null, no: line.oldNo, html: html[index] ?? '' })
    })
  }
  pushRemovals(0)
  source.forEach((_, index) => {
    pushRemovals(index + 1)
    out.push({
      kind: marks?.added.has(index + 1) ? 'add' : 'ctx',
      sourceIndex: index,
      no: index + 1,
      html: highlighted.value[index] ?? '',
    })
  })
  pushRemovals(source.length + 1)
  return out
})

/* ---------- 正文双击 `path:12` 进来的行定位 ---------- */

/** 当前高亮的行区间（1 基闭区间）；from = 0 表示没有定位 */
const targetRange = ref<{ from: number; to: number }>({ from: 0, to: 0 })

function isTargetLine(line: RenderLine): boolean {
  const { from, to } = targetRange.value
  return (
    line.sourceIndex !== null && line.no !== null && from > 0 && line.no >= from && line.no <= to
  )
}

/**
 * 定位到 targetLine：切源码视图（阅读视图与变更页都没有行号可滚）、把该行
 * 滚到视野中间、加高亮。只监听内容与行号：文件加载完成时 view 已由
 * loadChange 重置到默认视图，这里再切 source，保证 md 从阅读视图切到源码
 * 也能看到目标行。
 */
function revealTargetLine(): void {
  const from = props.targetLine ?? 0
  if (from <= 0 || !content.value) {
    targetRange.value = { from: 0, to: 0 }
    return
  }
  const to = Math.max(from, props.targetEndLine ?? 0)
  targetRange.value = { from, to }
  if (view.value === 'read' || view.value === 'changes') view.value = 'source'
  void nextTick(() => {
    rootRef.value?.querySelector(`[data-no="${from}"]`)?.scrollIntoView({ block: 'center' })
  })
}

watch(
  () => [content.value, props.targetLine, props.targetEndLine] as const,
  () => revealTargetLine(),
)

/**
 * 预览面板的键盘契约：Esc 关闭 + 打开时把焦点移进来（键盘用户从预览开始，
 * 而不是从被盖住的树开始）。
 *
 * 不做焦点陷阱，也就不声称 aria-modal：没有陷阱却挂 aria-modal，读屏器
 * 会向用户保证「背景不可达」，实际 Tab 却能走进被盖住的树——宁可诚实地
 * 当非模态 dialog。role/aria-label + Esc + 初始聚焦保留。
 */
const rootRef = ref<HTMLElement>()
onMounted(() => {
  rootRef.value?.focus()
})

/** 编辑入口不可用的原因（空串 = 可编辑） */
const editBlockedHint = computed(() => {
  if (isBinary.value) return t('omp.fileViewBinary')
  if (truncated.value) return t('omp.fileViewEditTruncated')
  if (!utf8Valid.value) return t('omp.fileViewEditEncoding')
  return ''
})

/** 「编辑」分段的读屏名：button 上的 aria-label 会盖住子节点，原因与未保存提示都并进来 */
const editTabLabel = computed(() =>
  [
    t('omp.fileViewTabEdit'),
    editBlockedHint.value,
    dirty.value && view.value !== 'edit' ? t('omp.fileViewUnsaved') : '',
  ].filter(Boolean).join('：'),
)

/**
 * 保存 md 编辑。
 *
 * 回写按原文件的换行风格还原（textarea 的 value 恒为 LF），并保持基线更新为
 * textarea 的 LF 形态——否则保存后下一次按键立刻又被判成「已修改」。
 * 本机保存携带读取时的 revision，由 Rust 在写盘前拒绝覆盖外部修改。
 */
async function save(): Promise<void> {
  if (!canEdit.value || !dirty.value || saving.value) return
  const cwd = props.cwd
  if (!cwd) return
  const normalized = draft.value.replace(/\r\n/g, '\n')
  const payload = lineEnding.value === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized
  // 写回对象在 await 期间可能已经变了（正文里双击了另一个文件路径）：
  // 迟到的成功不得把旧文件正文塞进新文件的读视图
  const targetPath = props.path
  saving.value = true
  saveError.value = ''
  if (props.remoteScope) {
    const scope = props.remoteScope
    remoteBusy.value = true
    try {
      await writeRemoteFile(scope, targetPath, payload, remoteRevision.value)
      if (targetPath !== props.path || !sameRemoteScope(scope, props.remoteScope)) return
      content.value = normalized
      toast(t('omp.fileViewSaved'), { type: 'success' })
      // 写入已成功；回读 revision 失败不能把「保存失败」误报给用户
      try {
        const preview = await readRemoteFile(scope, targetPath)
        if (targetPath === props.path && sameRemoteScope(scope, props.remoteScope)) {
          remoteRevision.value = preview.revision
        }
      } catch {
        // 保留旧 revision，下次保存仍会走冲突确认
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)
      saveError.value = reason
      if (!reason.includes('远端文件已被修改')) {
        toast(reason, { type: 'error' })
        return
      }
      const force = await confirmDialog({
        title: t('omp.remoteDev.conflictTitle'),
        message: reason,
        confirmButtonText: t('omp.remoteDev.forceOverwrite'),
        cancelButtonText: t('common.cancel'),
        type: 'warning',
      })
      if (force && targetPath === props.path && sameRemoteScope(scope, props.remoteScope)) {
        try {
          await writeRemoteFile(scope, targetPath, payload, '')
          if (targetPath !== props.path || !sameRemoteScope(scope, props.remoteScope)) return
          content.value = normalized
          saveError.value = ''
          toast(t('omp.fileViewSaved'), { type: 'success' })
          try {
            const preview = await readRemoteFile(scope, targetPath)
            if (targetPath === props.path && sameRemoteScope(scope, props.remoteScope)) {
              remoteRevision.value = preview.revision
            }
          } catch {
            // 文件已落盘；revision 读取失败只影响下一次冲突检测
          }
        } catch (overwriteError) {
          toast(overwriteError instanceof Error ? overwriteError.message : String(overwriteError), { type: 'error' })
        }
      }
    } finally {
      remoteBusy.value = false
      saving.value = false
    }
    return
  }
  const result = await writeProjectFile(cwd, targetPath, payload, localRevision.value || undefined)
  saving.value = false
  if (!result.ok) {
    saveError.value = result.reason
    if (result.reason.includes('外部修改')) {
      const reload = await confirmDialog({
        title: t('omp.fileViewConflictTitle'),
        message: result.reason,
        confirmButtonText: t('omp.fileViewReload'),
        cancelButtonText: t('common.cancel'),
        type: 'warning',
      })
      if (reload && targetPath === props.path) await load(targetPath)
    } else {
      toast(
        t('omp.fileViewSaveFailed', {
          reason: result.reason || t('omp.fileViewSaveUnavailable'),
        }),
        { type: 'error' },
      )
    }
    return
  }
  if (targetPath !== props.path) return
  const nextRevision = await fileRevision(payload)
  // hash 计算是异步的：期间用户可能切了文件，旧文件的 revision 不能写进新文件
  if (targetPath !== props.path) return
  content.value = normalized
  localRevision.value = nextRevision
  bytes.value = new Blob([payload]).size
  saveError.value = ''
  toast(t('omp.fileViewSaved'), { type: 'success' })
  void refreshChange()
}

/** 关闭入口统一走这里：有未保存的草稿先确认，避免误触 Esc/返回丢改动 */
async function requestClose(): Promise<void> {
  if (dirty.value) {
    const confirmed = await confirmDialog({
      title: t('omp.fileViewUnsavedTitle'),
      message: t('omp.fileViewUnsavedMessage'),
      confirmButtonText: t('omp.fileViewDiscard'),
      cancelButtonText: t('common.cancel'),
      type: 'warning',
    })
    if (!confirmed) return
  }
  emit('close')
}

function onRootKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.stopPropagation()
  void requestClose()
}

/**
 * 编辑区 Tab 缩进两格（与 tab-size 一致）、Shift+Tab 反缩进。
 * 有选区时整块处理选区覆盖的每一行；焦点留在编辑区——原生 Tab 会跳到窗口按钮。
 */
function onEditorTab(event: KeyboardEvent): void {
  const textarea = editorTextareaRef.value
  if (!textarea || composing.value) return
  const value = textarea.value
  const { selectionStart: start, selectionEnd: end } = textarea
  const blockStart = start > 0 ? value.lastIndexOf('\n', start - 1) + 1 : 0
  const lineBreak = value.indexOf('\n', end)
  const blockEnd = lineBreak === -1 ? value.length : lineBreak
  if (!event.shiftKey && start === end) {
    textarea.setRangeText('  ', start, end, 'end')
  } else if (!event.shiftKey) {
    const block = value.slice(blockStart, blockEnd).replace(/^/gm, '  ')
    textarea.setRangeText(block, blockStart, blockEnd, 'select')
  } else {
    const block = value.slice(blockStart, blockEnd).replace(/^[ \t]{1,2}/gm, '')
    textarea.setRangeText(block, blockStart, blockEnd, 'preserve')
  }
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

onBeforeUnmount(() => {
  // 组件卸载即草稿作废：清掉父级标记，避免下一次打开预览先弹确认
  emit('dirty-change', false)
})

/** 行号文本：预览可能上万行，等宽数字才不会在滚动时左右抖 */
const gutterWidth = computed(() => {
  // 删除行显示的是旧文件行号，可能比新文件行数多一位；按两者最大值算宽度，避免截断
  const maxNo = renderLines.value.reduce((max, line) => Math.max(max, line.no ?? 0), 0)
  return `${Math.max(String(lines.value.length).length, String(maxNo).length) + 1}ch`
})

const metaText = computed(() => {
  // 图片没有行数概念，只报体积
  const parts = imagePreview.value ? [] : [t('omp.rawOutputLines', { n: lines.value.length })]
  if (bytes.value > 0) parts.push(formatFileSize(bytes.value))
  return parts.join(' · ')
})

/**
 * 行容器属性：起点行 + 该行原文（兜底）。
 *
 * 划选到的多行文本由 `selection.begin` 在 pointerdown 时从 Selection 取，
 * 这里只提供「直接按住某一行」时的单行兜底——见 use-text-drag 的注释。
 */
function rowAttrs(index: number) {
  return {
    'data-text-drag': props.path,
    'data-text-drag-start': String(index + 1),
    'data-text-drag-text': lines.value[index] ?? '',
    // 正文双击 `path:12` 的定位锚点（1 基源码行号）；删除行不渲染本属性
    'data-no': String(index + 1),
  }
}
</script>

<template>
  <div
    ref="rootRef"
    class="file-view"
    role="dialog"
    :aria-label="t('omp.fileViewTitle', { path })"
    tabindex="-1"
    v-local-select-all="view === 'read' ? '.file-view-read' : view === 'source' ? '.file-view-text' : undefined"
    @keydown="onRootKeydown"
  >
    <!-- 不挂 aria-modal：没有焦点陷阱却声称模态是虚假承诺，见上方键盘契约注释。
         注释必须放在开始标签之后——写在标签内部会被 Vue 当属性解析，
         整个属性区退化成一段文本子节点（2026-11-20 实测）。 -->
    <div class="file-view-head">
      <!-- 返回树的入口：合并成单一面板后它成了唯一的「回目录」动作，
           与右侧关闭按钮分工不同（返回 = 继续浏览，关闭 = 退出预览）。 -->
      <button
        type="button"
        class="file-view-btn file-view-back"
        :title="t('omp.fileViewBack')"
        :aria-label="t('omp.fileViewBack')"
        @click="requestClose"
      >
        <MyIcon name="ArrowLeft" />
      </button>
      <MyIcon name="Document" class="file-view-icon" />
      <span class="file-view-path" :title="path">{{ props.remoteScope ? `${props.remoteScope.hostId}:${path}` : path }}</span>
      <span v-if="props.remoteScope" class="file-view-meta">{{ t('omp.remoteDev.sourceRemote') }}</span>
      <span class="file-view-meta">{{ metaText }}</span>
      <!-- 视图分段：文本给「源码 / 编辑」，md 额外给「阅读」；有未提交变更时追加「变更」。
           加载期不占位：干净文件打开时不闪一下「变更」再消失，头部也就不跳 -->
      <div
        v-if="!imagePreview && (isMarkdown || !!props.remoteScope || canEdit || change)"
        class="file-view-tabs"
        role="group"
        :aria-label="t('omp.fileViewViewToggle')"
      >
        <template v-if="isMarkdown">
          <button
            type="button"
            class="file-view-tab"
            :class="{ active: view === 'read' }"
            :aria-pressed="view === 'read'"
            @click="view = 'read'"
          >{{ t('omp.fileViewTabRead') }}</button>
        </template>
        <button
          v-if="!isMarkdown"
          type="button"
          class="file-view-tab"
          :class="{ active: view === 'source' }"
          :aria-pressed="view === 'source'"
          @click="view = 'source'"
        >{{ t('omp.fileViewTabSource') }}</button>
        <button
          type="button"
          class="file-view-tab"
          :class="{ active: view === 'edit' }"
          :aria-pressed="view === 'edit'"
          :disabled="!canEdit"
          :title="editBlockedHint"
          :aria-label="editTabLabel"
          @click="view = 'edit'"
        >
          {{ t('omp.fileViewTabEdit') }}
          <span v-if="dirty && view !== 'edit'" class="file-view-dirty-dot" aria-hidden="true" />
        </button>
        <button
          v-if="change"
          type="button"
          class="file-view-tab"
          :class="{ active: view === 'changes' }"
          :aria-pressed="view === 'changes'"
          :disabled="changeLoading"
          @click="view = 'changes'"
        >{{ t('omp.fileViewTabChanges') }}</button>
      </div>
      <!-- 保存入口：编辑态常驻，无改动时禁用；草稿没保存就切到别的视图时继续显示
           （强调色），否则用户看着旧的源码视图找不到改动去哪了 -->
      <MyButton
        v-if="canEdit && (view === 'edit' || dirty)"
        class="file-view-save"
        size="small"
        :variant="dirty ? 'primary' : 'secondary'"
        :disabled="!dirty || saving"
        :loading="saving"
        :title="t('omp.fileViewSaveHint')"
        @click="save"
      >
        {{ t('common.save') }}
      </MyButton>
      <button
        type="button"
        class="file-view-btn"
        :title="t('omp.sideWindowClose')"
        :aria-label="t('omp.sideWindowClose')"
        @click="requestClose"
      >
        <MyIcon name="Close" />
      </button>
    </div>
    <!-- 图片：本机读成 data URL 直接显示；读取中 / 失败走同一处空态 -->
    <div v-if="imagePreview" class="file-view-image">
      <img v-if="imageUrl" :src="imageUrl" :alt="path" />
      <div v-else class="file-view-empty">{{ failed ? loadError || t('omp.fileViewFailed') : t('common.loading') }}</div>
    </div>
    <!-- 阅读：md 渲染后的正文。不折叠长文——整篇文档收成一行摘要没有意义；
         链接/代码块复用消息流同一套渲染，行为与聊天正文一致。 -->
    <div v-else-if="view === 'read'" class="file-view-read">
      <div v-if="isBinary" class="file-view-empty">{{ t('omp.fileViewBinary') }}</div>
      <div v-else-if="failed" class="file-view-empty">{{ loadError || t('omp.fileViewFailed') }}</div>
      <div v-else-if="!loading && lines.length === 0" class="file-view-empty">{{ t('omp.fileViewEmpty') }}</div>
      <div v-else-if="loading && !content" class="file-view-empty">{{ t('common.loading') }}</div>
      <MessageMarkdown v-else :text="content" :debounce-ms="0" :fold-long-text="false" :remote-session="!!props.remoteScope" />
    </div>
    <template v-else-if="view === 'source'">
      <div v-if="isBinary" class="file-view-empty">{{ t('omp.fileViewBinary') }}</div>
      <div v-else-if="failed" class="file-view-empty">{{ loadError || t('omp.fileViewFailed') }}</div>
      <div v-else-if="!loading && lines.length === 0" class="file-view-empty">{{ t('omp.fileViewEmpty') }}</div>
      <div v-else class="file-view-body">
        <div class="file-view-gutter" :style="{ width: gutterWidth }" aria-hidden="true">
          <span
            v-for="(line, index) in renderLines"
            :key="`g${index}`"
            :class="`is-${line.kind}`"
          ><span v-if="line.kind !== 'ctx'" class="file-view-sign">{{ line.kind === 'add' ? '+' : '-' }}</span>{{ line.no }}</span>
        </div>
        <div class="file-view-text">
          <div
            v-for="(line, index) in renderLines"
            :key="`l${index}`"
            class="file-view-line"
            :class="[`is-${line.kind}`, { 'is-target': isTargetLine(line) }]"
            v-bind="line.sourceIndex === null ? {} : rowAttrs(line.sourceIndex)"
            @pointerdown="onLinePointerDown($event, line)"
          >
            <code class="hljs" v-html="line.html || '&#8203;'" />
          </div>
        </div>
      </div>
    </template>
    <!-- 编辑：与源码视图同一套渲染（行号 + 语法高亮），透明 textarea 叠在高亮层上。
         非二进制 / 未截断 / UTF-8 文本都可保存，本机带 revision 防覆盖 -->
    <div v-else-if="view === 'edit'" class="file-view-edit">
      <div v-if="!canEdit" class="file-view-empty">
        {{ editBlockedHint || t('omp.fileViewFailed') }}
      </div>
      <div v-else class="file-view-editor" :class="{ 'is-composing': composing }">
        <div class="file-view-gutter file-view-editor-gutter" :style="{ width: editorGutterWidth }" aria-hidden="true">
          <div ref="editorGutterRef" class="file-view-editor-offset">{{ editorLineNumbers }}</div>
        </div>
        <div class="file-view-editor-text">
          <div class="file-view-editor-layer" aria-hidden="true">
            <div ref="editorCanvasRef" class="file-view-editor-offset">
              <code v-for="(html, index) in draftHighlighted" :key="index" class="hljs" v-html="html || '&#8203;'" />
            </div>
          </div>
          <textarea
            ref="editorTextareaRef"
            v-model="draft"
            class="file-view-textarea"
            wrap="off"
            spellcheck="false"
            :aria-label="t('omp.fileViewTitle', { path })"
            @scroll="syncEditorScroll"
            @compositionstart="composing = true"
            @compositionend="composing = false"
            @keydown.ctrl.s.prevent="save"
            @keydown.meta.s.prevent="save"
            @keydown.tab.prevent="onEditorTab"
          />
        </div>
      </div>
    </div>
    <!-- 变更页：行级 diff（GitDiffView 只做行着色，与 Git 面板同渲染）。
         全段 empty 时给空态 + 引去 Git 面板，不静默白屏；
         展示中的那段有明确退路时，右上角给「回滚」。 -->
    <div v-else class="file-view-diff">
      <div v-if="diffTag || revertAction" class="file-view-diff-bar">
        <p v-if="diffTag" class="file-view-diff-tag">{{ diffTag }}</p>
        <MyButton
          v-if="revertAction"
          class="file-view-revert"
          size="small"
          :variant="revertAction === 'unstage' ? 'secondary' : 'ghost-danger'"
          :disabled="reverting || !!revertBlockedHint"
          :loading="reverting"
          :title="revertBlockedHint || undefined"
          @click="revert"
        >
          <MyIcon v-if="revertAction !== 'unstage'" name="RefreshLeft" />
          {{ revertLabel }}
        </MyButton>
      </div>
      <div v-if="diff && diff.availability === 'empty'" class="file-view-diff-empty">
        <p class="file-view-diff-empty-text">{{ t('omp.fileViewNoChanges') }}</p>
        <MyButton size="small" variant="secondary" @click="openGitPanel">
          <MyIcon name="Share" />{{ t('omp.fileViewOpenGit') }}
        </MyButton>
      </div>
      <GitDiffView v-else :loading="diffLoading && !diff" :diff="diff" :error="diffError" :path="path" />
      <p v-if="diff?.availability === 'empty' && diff?.summary" class="file-view-note">{{ diff.summary }}</p>
    </div>

    <MyAlert v-if="saveError" tone="warning" compact>{{ saveError }}</MyAlert>
    <p v-if="truncated" class="file-view-note">{{ t('omp.fileViewTruncated') }}</p>
  </div>
</template>

<style scoped lang="scss">
/* 单一面板：铺满整个 tab。**不再自带外框**（border / 背景 / 圆角 / 阴影）：
   副窗口已经是一层玻璃框，预览再套一层就是「框里再套一个框」，
   内容被一圈重复的边线压得很闷。内容直接铺在副窗口底色上，
   与文件树去框后的形态一致。
   刻意**不叠 backdrop-filter**：父层 .side-window 已带毛玻璃模糊，
  双层叠加只会偏色、出一圈脏边。 */
.file-view {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-height: 0;
  flex: 1 1 auto;
  font-size: $fs-xs;

  /* 接管 tab 时淡入（合并后没有「从右滑出」的空间因果：左侧不是树，
     而是同一块位置换了内容，滑入会读成「从旁边推来」的错觉） */
  animation: file-view-in $duration-base $ease-out;
}

@keyframes file-view-in {
  from {
    opacity: 0.4;
  }

  to {
    opacity: 1;
  }
}

/* 图片预览：铺满剩余高度并居中，宽图/长图各自等比缩进可视区 */
.file-view-image {
  flex: 1 1 auto;
  min-height: 0;
  display: grid;
  place-items: center;
  overflow: auto;
  padding: $space-2;
}

.file-view-image img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: $radius-sm;
}

.file-view-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  min-height: 30px;
  padding: $space-1;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
  /* 头部按容器宽度而不是内容宽度定尺寸：否则副窗口拖窄时内容把头部自己撑开，
     文件名没机会收缩，关闭键被挤出可视区。下面的「让位」规则靠它量宽度 */
  container-type: inline-size;
  container-name: file-view-head;
}

.file-view-icon {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.file-view-path {
  /* 吃掉剩余宽度：阅读/编辑/变更分段与保存、关闭键由它推到最右，
     位置不随文件名长度变化；窄窗口下路径自己省略 */
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  color: var(--text-primary);
}

.file-view-meta {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/*
 * 副窗口最窄 320px 时，头部放不下「分段 + 保存 + 行数体积 + 可读的文件名」，
 * 由行数与体积让位（远端来源标记不让：它是文件的出处）。容器量的是头部的内容宽度
 * （不含内边距），低于阈值就隐藏。阈值 = 固定控件 + 一段典型行数体积（66px）
 * + 44px 文件名，按标签数与有无保存按钮各取一档。
 * 固定控件实测（12px 字号）：返回 22 + 图标 12 + 每个分段 42 + 保存 51 + 关闭 22 + 间距 24。
 * 标签最多三个（阅读 / 源码 / 编辑 + 变更），所以只分「有无变更分段 × 有无保存」。
 */
@container file-view-head (width < 285px) {
  .file-view-meta:last-of-type {
    display: none;
  }
}

@container file-view-head (width < 327px) {
  .file-view-head:has(.file-view-tab:nth-child(3)) .file-view-meta:last-of-type {
    display: none;
  }
}

@container file-view-head (width < 336px) {
  .file-view-head:has(.file-view-save) .file-view-meta:last-of-type {
    display: none;
  }
}

@container file-view-head (width < 379px) {
  .file-view-head:has(.file-view-save):has(.file-view-tab:nth-child(3)) .file-view-meta:last-of-type {
    display: none;
  }
}

.file-view-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 视觉 22px、命中区 32px：触摸目标下限 44 由外层 padding 兜（head 高 22 + 上下 gap） */
  width: 22px;
  height: 22px;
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
}

/* 返回树的按钮：合并成单一面板后它从「窄副窗专用」变成常驻入口 */
.file-view-back {
  display: inline-flex;
}

.file-view-body {
  display: flex;
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  /* 深底（hljs github-dark 的 #0d1117）保持深色以保证语法高亮对比度，
     改半透明让副窗口的毛玻璃透出一点，不再是整块黑底。
     去掉边框与圆角：外框已由「面板」带到副窗口这一层，代码区只作为底色的
     分界，不再是一张嵌进去的卡片。 */
  background: rgb(13 17 23 / 0.82);
  font-family: $font-mono;
  line-height: 1.55;
}

.file-view-gutter {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  padding: $space-1 $space-1 $space-1 $space-2;
  /* 横向滚动时行号吸附在左侧（sticky 在这里比 fixed 更稳：不用算偏移） */
  position: sticky;
  left: 0;
  background: rgb(13 17 23 / 0.82);
  color: #484f58;
  text-align: right;
  user-select: none;
}

.file-view-text {
  min-width: 0;
  flex: 1 1 auto;
  padding: $space-1 $space-2 $space-1 0;
}

.file-view-line {
  padding-left: $space-1;
  white-space: pre;
  /* 拖拽发起区：整行都是，且不抢 textarea 的光标（touch-action 让触摸仍能滚） */
  touch-action: pan-y;

  &:hover {
    background: rgb(255 255 255 / 4%);
  }

  code {
    font: inherit;
    background: transparent;
    padding: 0;
  }
}

/* 行级变更：新增行绿底、被删除行以红底插在原位置（写在 :hover 之后，
   变更行的底色优先于悬停高亮） */
.file-view-line.is-add {
  background: color-mix(in srgb, var(--success) 16%, transparent);
}

.file-view-line.is-del {
  background: color-mix(in srgb, var(--danger) 18%, transparent);
  color: var(--danger);
}

/* 正文双击带行号进来的定位行（写在变更行之后：定位高亮优先于行级变更色） */
.file-view-line.is-target {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
}

.file-view-gutter span.is-add {
  color: var(--success);
}

.file-view-gutter span.is-del {
  color: var(--danger);
}

.file-view-sign {
  margin-right: 2px;
}

.file-view-empty,
.file-view-note {
  margin: 0;
  padding: $space-3 $space-2;
  text-align: center;
  color: var(--text-disabled);
}

.file-view-note {
  flex-shrink: 0;
  font-size: $fs-xs;
}

/* ---------- 阅读视图（md 渲染正文）：滚动交给它自己 ---------- */
.file-view-read {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 0 $space-1 $space-2;
  /* 阅读视图没有代码区的深底：用同族玻璃底承载正文，透出毛玻璃又不压壁纸文字 */
  background: var(--glass-bg-float);
}

/* ---------- 编辑视图：与源码视图同一套渲染（行号 + 语法高亮） ----------
   透明 textarea 叠在高亮层上：两层必须同字体、同行高、同 padding
   （.file-view-editor-offset 与 .file-view-textarea），否则文字与颜色错位。 */
.file-view-edit {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

.file-view-editor {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  /* 与源码视图同色（hljs github-dark 的 #0d1117），半透明透出副窗口玻璃 */
  background: rgb(13 17 23 / 0.82);
  color: #c9d1d9;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.55;
  tab-size: 2;
}

.file-view-editor-gutter {
  overflow: hidden;
}

.file-view-editor-offset {
  padding: $space-1 $space-2 $space-1 $space-1;
  white-space: pre;
}

.file-view-editor-gutter .file-view-editor-offset {
  padding: 0;
}

.file-view-editor-text {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}

.file-view-editor-layer {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;

  code {
    display: block;
    font: inherit;
    background: transparent;
    padding: 0;
  }
}

.file-view-textarea {
  position: absolute;
  inset: 0;
  margin: 0;
  padding: $space-1 $space-2 $space-1 $space-1;
  border: 0;
  outline: none;
  resize: none;
  overflow: auto;
  background: transparent;
  /* 文字交给下面的高亮层画，这里只留光标与选区 */
  color: transparent;
  caret-color: #c9d1d9;
  font: inherit;
  tab-size: 2;

  &::selection {
    color: transparent;
    background: color-mix(in srgb, var(--accent) 40%, transparent);
  }
}

/* 输入法组合期间 textarea 的值还没进草稿：显示它自己的文字，藏起跟不上的高亮层 */
.file-view-editor.is-composing {
  .file-view-editor-layer {
    visibility: hidden;
  }

  .file-view-textarea {
    color: #c9d1d9;
  }
}

/* ---------- 保存按钮：有未保存改动时是强调色主按钮，否则禁用的次要按钮 ---------- */
.file-view-save {
  flex-shrink: 0;
}

.file-view-dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
}

/* ---------- 源码 | 变更 分段控件（有变更才出现） ---------- */
.file-view-tabs {
  display: inline-flex;
  gap: 2px;
  flex-shrink: 0;
  padding: 2px;
  border: 1px solid var(--glass-border);
  border-radius: $radius-sm;
  background: var(--glass-bg-float);
}

.file-view-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  padding: 2px 8px;
  border-radius: calc($radius-sm - 1px);
  font-size: $fs-xs;
  cursor: pointer;

  &.active {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  &:disabled {
    cursor: default;
    opacity: 0.5;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* ---------- 变更页：diff 标签 + GitDiffView ---------- */
.file-view-diff {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

/* 文件预览里的变更页铺满面板：GitDiffView 的 420px 上限是给 Git 面板卡片用的，
   这里解除，滚动交给外层 .file-view-diff（否则 diff 只显示半截） */
.file-view-diff :deep(.git-diff-scroll) {
  max-height: none;
}

.file-view-diff-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-1;
  flex-shrink: 0;
}

.file-view-diff-tag {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.file-view-diff-empty {
  flex: 1;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: $space-2;
}

.file-view-diff-empty-text {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}
</style>
