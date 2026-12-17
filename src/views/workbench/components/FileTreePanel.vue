<script setup lang="ts">
/**
 * 项目文件树（副窗口「项目文件」tab 的单一面板）：懒加载目录树 + 过滤框，铺满整个 tab。
 *
 * 数据按层拉取：只在展开一个目录时才问 Rust 要它的直接子项
 * （`list_project_dir`），不做整仓遍历——重目录的跳过口径与 `@` 补全一致
 * （node_modules / target / dist 等），但仍可能有几千层的真实项目。
 *
 * 懒加载用 `lazy` 模式（`:load` 按层拉取）；筛选框非空时改为**全项目搜索**
 * （`searchProjectFiles`，与输入框 `@` 补全同一数据源）：结果以扁平路径列表
 * 呈现，文件点击打开预览、目录点击回到树中逐层展开定位；清空筛选立即恢复
 * 原树（隐藏而非卸载，展开态与已加载层都保得住）。
 * 关键细节：节点必须显式带 `isLeaf`——非 lazy 下按 children 是否为空
 * 判叶子，「已加载但还没展开」的目录会被误判成叶子、展开箭头隐藏。
 *
 * 交互（2026-11-20 改，2026-11-19 起是树铺满 + 预览右浮层并置）：树铺满 tab，
 * **双击目录展开下级、双击文件整块接管 tab 显示预览**，单击只选中。
 * 选中态是树内自持的 ref，不进 session-ui-state——它是过渡态，切会话或
 * 换工作区即应丢掉。
 *
 * 两种投放入口：
 * - 拖**文件节点**到输入框 → `@相对路径`（整份文件的引用）；
 * - 拖**文件节点**到副窗口的文件预览 → 打开并预览该文件。
 * 拖拽自己发起（不用 HTML5 DnD）：Tauri 主窗注册了原生拖放
 * （`onDragDropEvent`），WebView2 在原生拖放下不发 HTML5 drop 事件，
 * 只有 pointer 事件还可靠。拖动语义与手势实现在 `use-text-drag.ts`。
 */
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyDropdown, MyIcon, MyTree, promptDialog, toast } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { listProjectDir, type ProjectDirEntry } from '@/services/omp/file-tree'
import { searchProjectFiles, type ProjectFileHit } from '@/services/omp/file-search'
import { listRemoteDirs, remoteTreeEntry, type RemoteFileScope } from '@/services/omp/remote-dev'
import { gitBranches, gitCreateBranch, gitSwitchBranch } from '@/api/omp/commands'
import type { GitBranchEntry, GitChangeKind } from '@/api/omp/types'
import {
  GIT_WORKSPACE_CHANGED_EVENT,
  type WorkspaceChange,
} from '@/services/omp/git-workspace'
import { useTreeDrag } from './use-text-drag'
import { useWorkspaceGitStatus } from './use-git-status'

const props = defineProps<{
  /** 当前会话的工作区（文件树的根）；缺省时整棵树不渲染 */
  cwd?: string
  /** 远程文件域；存在时目录与 Git 状态都从服务器读取 */
  remoteScope?: RemoteFileScope
}>()

const emit = defineEmits<{
  /** 双击文件节点：打开预览（整块接管 tab） */
  'open-file': [path: string]
}>()

const { t } = useLocale()

/**
 * 树节点：path 既作 key 又作子目录查询参数；children 未加载为 undefined。
 *
 * `isLeaf: false` 必须显式给出：EP 只在 **lazy 模式**下尊重数据里的 isLeaf
 * （node.mjs 的 updateLeafState 首个分支），非 lazy 一律按 children 空否判，
 * 「已加载但未展开」的目录会被误判成叶子、展开箭头直接隐藏。
 */
interface TreeNode extends ProjectDirEntry {
  isLeaf: boolean
  children?: TreeNode[]
}

const nodes = ref<TreeNode[]>([])
const failed = ref(false)
const filter = ref('')
/** 树实例：双击目录要手动 expand / collapse（EP 的展开态在 Node 上），
 *  过滤要调 EP 的 filter（只切可见性）。用 MyTree 的暴露面而不是
 *  InstanceType：MyTree 是泛型 setup 组件，InstanceType 拿不到构造签名
 *  （vue-tsc 的 TS2344）。 */
const treeRef = ref<{
  getNode: (key: unknown) => { expand: () => void; collapse: () => void } | undefined
}>()

/** 每目录请求序号：同目录的慢响应不得覆盖它的更新响应 */
const loadSeqs = new Map<string, number>()
/** 文件域代数：切换 cwd/主机后，旧代数发起的在途响应一律作废。 */
let scopeGeneration = 0

/**
 * EP lazy 的加载回调：resolve 子节点，同时把它们写进前端这份树。
 *
 * 为什么两端都写：resolve 给 EP 是让它建节点；写进 nodes 是让键盘操作
 * （currentTreeNode 按 activePath 查任意层节点的 isDir）有数据可查。
 *
 * EP 传进来的是内部 Node 实例而不是原始 data（见 node.mjs 的 loadData）；
 * 根层那个 Node 的 data 是 `:data` 传进去的数组，path 取空串即项目根。
 */
async function listDir(dir: string): Promise<ProjectDirEntry[] | null> {
  const cwd = props.cwd
  const scope = props.remoteScope
  if (!cwd) return null
  if (!scope) return listProjectDir(cwd, dir)
  try {
    const target = dir ? `${cwd.replace(/\/+$/, '')}/${dir}` : cwd
    const entries = await listRemoteDirs(scope.hostId, target)
    return entries.map((entry) => remoteTreeEntry(entry, cwd))
  } catch {
    return null
  }
}

async function load(
  node: { data: TreeNode | TreeNode[] },
  resolve: (children: TreeNode[]) => void,
  reject: (reason?: unknown) => void,
) {
  const raw = Array.isArray(node.data) ? undefined : node.data
  const cwd = props.cwd
  if (!cwd || (raw && !raw.isDir)) {
    resolve([])
    return
  }
  const dir = raw?.path ?? ''
  const key = `${scopeGeneration}:${dir}`
  const seq = (loadSeqs.get(key) ?? 0) + 1
  loadSeqs.set(key, seq)
  failed.value = false
  void listDir(dir).then((entries) => {
    if (seq !== loadSeqs.get(key)) {
      // 过期响应也必须 resolve：直接 return 会让 EP 的 Node.loading 恒真，
      // 该目录永远卡在加载态。resolve([]) 只终结这次加载，不污染数据
      // （当前目录的数据由更新的那次请求负责写入）。
      resolve([])
      return
    }
    if (entries === null) {
      failed.value = true
      // 失败走 reject 而不是 resolve([])：resolve 会把 EP 节点置成
      // loaded=true，之后就再也不触发加载、这个目录永远拉不出来了；
      // reject 只清 loading，用户再点展开箭头还能重试。
      reject(new Error(t('omp.fileTreeLoadFailed')))
      return
    }
    const children = entries.map((entry) => ({ ...entry, isLeaf: !entry.isDir }))
    if (dir === '') {
      nodes.value = children
    } else {
      const target = findNode(nodes.value, dir)
      if (target) target.children = children
    }
    resolve(children)
  })
}

function findNode(list: TreeNode[], path: string): TreeNode | undefined {
  for (const node of list) {
    if (node.path === path) return node
    if (node.children) {
      const hit = findNode(node.children, path)
      if (hit) return hit
    }
  }
  return undefined
}

/* ---------- 全项目搜索（筛选框） ---------- */

/** 与 `@` 补全菜单同源：防抖 + 上限 50 条，避免每次按键都整仓遍历 */
const SEARCH_DEBOUNCE_MS = 150
const MAX_SEARCH_HITS = 50
const searchQuery = computed(() => filter.value.trim())
const searchHits = ref<ProjectFileHit[]>([])
const searching = ref(false)
let searchTimer: ReturnType<typeof setTimeout> | undefined
let searchSeq = 0

function clearSearch(): void {
  clearTimeout(searchTimer)
  searchSeq += 1
  searchHits.value = []
  searching.value = false
}

function runSearch(): void {
  const cwd = props.cwd
  const query = searchQuery.value
  if (!cwd || !query) {
    clearSearch()
    return
  }
  clearTimeout(searchTimer)
  const seq = ++searchSeq
  searching.value = true
  // 先清旧命中：新 query 的防抖/请求期间不能留着上一轮结果可被误点
  searchHits.value = []
  const scope = props.remoteScope
  searchTimer = setTimeout(() => {
    void (async () => {
      try {
        const hits = await searchProjectFiles(cwd, query, scope)
        if (seq !== searchSeq) return
        searchHits.value = Array.isArray(hits) ? hits.slice(0, MAX_SEARCH_HITS) : []
        searching.value = false
      } catch {
        if (seq !== searchSeq) return
        searchHits.value = []
        searching.value = false
      }
    })()
  }, SEARCH_DEBOUNCE_MS)
}

watch(searchQuery, (query) => {
  if (query) runSearch()
  else clearSearch()
})

watch(
  () => [props.cwd, props.remoteScope?.hostId, props.remoteScope?.workspace] as const,
  () => {
    if (searchQuery.value) runSearch()
    else clearSearch()
  },
)

onScopeDispose(() => clearTimeout(searchTimer))

function onSearchHit(hit: ProjectFileHit): void {
  if (hit.isDir) {
    void locateDirectory(hit.path)
    return
  }
  emit('open-file', hit.path)
}

/**
 * 目录结果点击：清空筛选并在树里逐层展开到该目录。
 * 先把各级祖先的子项写入 `nodes`（让 Reka 索引能按 key 找到深层节点），
 * 再依次 `expand()`；expand 未命中懒加载缓存时会再走一次 `load`，只读一层目录。
 */
async function locateDirectory(raw: string): Promise<void> {
  const full = raw.replace(/\/+$/, '')
  const cwd = props.cwd
  if (!full || !cwd) return
  const generation = scopeGeneration
  const parts = full.split('/').filter(Boolean)
  filter.value = ''
  await nextTick()
  let parent = ''
  for (const part of parts) {
    const entries = await listDir(parent)
    if (generation !== scopeGeneration) return
    if (entries === null) return
    const children = entries.map((entry) => ({ ...entry, isLeaf: !entry.isDir }))
    if (parent === '') {
      nodes.value = children
    } else {
      const target = findNode(nodes.value, parent)
      if (!target) return
      target.children = children
    }
    parent = parent ? `${parent}/${part}` : part
  }
  await nextTick()
  if (generation !== scopeGeneration) return
  let prefix = ''
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part
    treeRef.value?.getNode(prefix)?.expand()
    await nextTick()
  }
  activePath.value = full
}

const emptyText = computed(() =>
  failed.value ? t('omp.fileTreeLoadFailed') : t('omp.fileTreeEmpty'),
)

const drag = useTreeDrag()

function focusTree(event: Event): void {
  (event.currentTarget as HTMLElement).focus()
}

/**
 * 当前选中的节点（单击）：树内高亮 + 供键盘操作定位。
 *
 * 与 `focusedFilePath` 分工：单击只是选中，双击文件才 emit `open-file`
 * 让宿主把预览挂上来。目录也可选中（键盘要靠它展开），但不高亮——
 * `is-selected` 只给文件节点挂，目录选中是过渡态。
 */
const activePath = ref('')
const selectedPaths = ref(new Set<string>())

/** 单击：只选中。展开交给箭头图标或双击（与常见文件管理器一致）。
    目录也置选中态（键盘要靠 current node 定位），但**不上高亮**——
    `is-selected` 只给文件节点挂，见模板里的绑定。 */
function onNodeClick(data: TreeNode): void {
  activePath.value = data.path
  selectedPaths.value = data.isDir ? new Set() : new Set([data.path])
}

/** 双击目录：展开下一级；双击文件：整块接管 tab 显示预览 */
function onNodeDblClick(data: TreeNode): void {
  activePath.value = data.path
  if (data.isDir) {
    treeRef.value?.getNode(data.path)?.expand()
    return
  }
  emit('open-file', data.path)
}

/** 选中后等下一拍再算：EP 的 current node 在 node-click 之后才更新 */
function currentTreeNode(): TreeNode | null {
  // 不查 EP 的 current node：MyTree 的 expose 清单里没有 getCurrentNode
  // （只有 getNode / getCurrentKey / setCurrentKey），且 activePath 在
  // node-click 时就已同步写入（见 onNodeClick），两者等价。
  if (!activePath.value) return null
  return nodes.value.find((node) => node.path === activePath.value) ?? null
}

/**
 * 树内键盘：Enter 打开选中项（等价双击），← → 收起 / 展开目录，Esc 取消选中。
 *
 * 为什么不依赖 EP 自带的键盘导航：`useKeydown` 的左右键是 `currentItem.click()`，
 * 而 `expand-on-click-node=false` 下单击不展开，键盘用户将被卡在「进不去目录」。
 * 这里自行补上左右两键；↑↓ 移动焦点仍用 EP 的（那个不依赖 expandOnClickNode）。
 * 挂在 `.file-tree` 外层而不是 MyTree：MyTree 是 inheritAttrs:false 的封装，
 * 键盘事件能不能落到 EP 根元素取决于它的 attrs 合并方式，外层容器是确定路径。
 */
function onTreeKeydown(event: KeyboardEvent): void {
  // 筛选框里的按键是编辑文本，不抢
  if ((event.target as HTMLElement | null)?.closest('input, textarea, [contenteditable="true"]')) return
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a' && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    event.stopPropagation()
    const root = (event.currentTarget as HTMLElement).querySelector<HTMLElement>('.file-tree-body')
    const paths = Array.from(root?.querySelectorAll<HTMLElement>('.file-tree-node') ?? [])
      .filter((node) => {
        // 懒加载树只处理 DOM 已渲染且当前可见的文件，不遍历未加载目录。
        for (let el: Element | null = node; el && el !== root; el = el.parentElement) {
          if (el.hasAttribute('hidden') || (el instanceof HTMLElement && el.style.display === 'none')) return false
        }
        return node.dataset.isDir === 'false'
      })
      .map((node) => node.dataset.path)
      .filter((path): path is string => !!path)
    selectedPaths.value = new Set(paths)
    activePath.value = paths.length === 1 ? paths[0]! : ''
    window.getSelection()?.removeAllRanges()
    return
  }
  if (event.key === 'Escape') {
    activePath.value = ''
    selectedPaths.value.clear()
    return
  }
  const node = currentTreeNode()
  if (!node) return
  if (event.key === 'Enter') {
    event.preventDefault()
    if (node.isDir) treeRef.value?.getNode(node.path)?.expand()
    else emit('open-file', node.path)
    return
  }
  if (event.key === 'ArrowRight' && node.isDir) {
    event.preventDefault()
    treeRef.value?.getNode(node.path)?.expand()
    return
  }
  if (event.key === 'ArrowLeft' && node.isDir) {
    event.preventDefault()
    treeRef.value?.getNode(node.path)?.collapse()
  }
}
/* ---------- git 状态：节点标记 / 分支条 ---------- */

/**
 * workspace 视角的 git 快照：20s 轮询 + 写操作事件即时刷新（GitPanel 与
 * 本组件切分支成功后广播 GIT_WORKSPACE_CHANGED_EVENT，不用等下一个周期）。
 */
const { status: gitStatus, refresh: refreshGitStatus } = useWorkspaceGitStatus(() => props.cwd, () => props.remoteScope)

const KIND_LABEL_KEY: Record<WorkspaceChange['kind'], string> = {
  modified: 'omp.gitKindModified',
  added: 'omp.gitKindAdded',
  deleted: 'omp.gitKindDeleted',
  renamed: 'omp.gitKindRenamed',
}

const SECTION_LABEL_KEY: Record<WorkspaceChange['section'], string> = {
  staged: 'omp.gitSectionStaged',
  unstaged: 'omp.gitSectionUnstaged',
  untracked: 'omp.gitSectionUntracked',
  conflicted: 'omp.gitSectionConflicted',
  branch: 'omp.gitSectionBranch',
}

/** 节点 git 标记（字母 / 色 / title 一次算齐；色 + 字母双通道，不只靠色） */
function gitMarkOf(path: string): { cls: string; letter: string; title: string } | null {
  const change = gitStatus.value?.changes.get(path)
  if (!change) return null
  return {
    cls: `is-${change.kind}`,
    letter: change.kind.charAt(0).toUpperCase(),
    title: `${t(KIND_LABEL_KEY[change.kind])} · ${t(SECTION_LABEL_KEY[change.section])}`,
  }
}

/** 目录的递归变更文件数（角标）；非目录 / 无变更为 0 */
function dirCountOf(path: string): number {
  return gitStatus.value?.dirCounts.get(path) ?? 0
}

/**
 * 文件的行级变更量（+N/-N）：git status 已带 numstat，树里直接显示，
 * 不必打开文件或 Git 面板才知道改了多少行。未跟踪 / 无变更为 null。
 */
function lineStatOf(path: string): { added: number; removed: number } | null {
  const change = gitStatus.value?.changes.get(path)
  if (!change || (!change.added && !change.removed)) return null
  return change
}

/** 目录内混合状态的代表优先级：删除最要紧，其次修改，再次重命名，最后新增 */
const DIR_KIND_PRIORITY: Record<GitChangeKind, number> = {
  deleted: 0,
  modified: 1,
  renamed: 2,
  added: 3,
}

/**
 * 目录 path → 内部变更的代表 kind（按 DIR_KIND_PRIORITY 取最严重的一种）。
 * 目录本身没有单一变更类型，着色得先归并成一种；逐个文件向上展开，
 * 树里每个可见层级只算一次。
 */
const dirKinds = computed(() => {
  const kinds = new Map<string, GitChangeKind>()
  for (const [path, change] of gitStatus.value?.changes ?? []) {
    let slash = path.lastIndexOf('/')
    while (slash > 0) {
      const dir = path.slice(0, slash)
      const prev = kinds.get(dir)
      if (!prev || DIR_KIND_PRIORITY[change.kind] < DIR_KIND_PRIORITY[prev]) kinds.set(dir, change.kind)
      slash = path.lastIndexOf('/', slash - 1)
    }
  }
  return kinds
})

/** 节点名的状态色 class：文件取自身 kind，目录取内部代表 kind；无变更返回空 */
function nameClassOf(data: { path: string; isDir?: boolean }): string {
  const kind = data.isDir ? dirKinds.value.get(data.path) : gitStatus.value?.changes.get(data.path)?.kind
  return kind ? `is-${kind}` : ''
}

/**
 * 分支换了整树重建：同一路径下的内容已属于另一条线，展开态与已加载层全部
 * 作废。用递增 epoch 而不是把分支名拼进 :key——status 异步就绪时分支名从
 * 空变有值，拼 key 会让首次挂载白闪一次重建（多拉一次根层）。
 */
const treeEpoch = ref(0)
watch(
  () => gitStatus.value?.branch,
  (next, prev) => {
    if (next && prev && next !== prev) {
      treeEpoch.value += 1
      nodes.value = []
      activePath.value = ''
    }
  },
)

/**
 * 根层引导：v1.47.5 起 MyTree 换 Reka 内核，不再有 EP 的「挂载即对根层数据
 * 调一次 load」行为——根层 nodes 初始为空、展开键也为空，`lazy` 永远不会被
 * 触发。这里在 cwd 就绪 / 树重建（treeEpoch）时显式拉一次根层。
 */
async function loadRoot(): Promise<void> {
  const cwd = props.cwd
  if (!cwd) return
  const key = `${scopeGeneration}:`
  const seq = (loadSeqs.get(key) ?? 0) + 1
  loadSeqs.set(key, seq)
  failed.value = false
  const entries = await listDir('').catch(() => null)
  if (seq !== loadSeqs.get(key)) return
  if (entries === null) {
    failed.value = true
    nodes.value = []
    return
  }
  nodes.value = entries.map((entry) => ({ ...entry, isLeaf: !entry.isDir }))
}

watch(
  () => [props.cwd, props.remoteScope?.hostId, props.remoteScope?.workspace, treeEpoch.value] as const,
  () => {
    scopeGeneration += 1
    loadSeqs.clear()
    activePath.value = ''
    selectedPaths.value.clear()
    nodes.value = []
    void loadRoot()
  },
  { immediate: true },
)

const branches = ref<GitBranchEntry[]>([])
const branchBusy = ref(false)

const branchLabel = computed(() => gitStatus.value?.branch ?? t('omp.gitDetached'))

const branchTitle = computed(() =>
  gitStatus.value?.operation
    ? t('omp.gitSwitchBlocked', { name: gitStatus.value.operation })
    : t('omp.fileTreeBranchTitle'),
)

const branchItems = computed<MyDropdownItem[]>(() => [
  ...branches.value.map((branch) => ({
    command: `switch:${branch.name}`,
    label: branch.name,
    selected: branch.isCurrent,
    disabled: branchBusy.value,
  })),
  { command: 'new', label: t('omp.fileTreeNewBranch'), divided: true, disabled: branchBusy.value },
])

async function onBranchMenuToggle(visible: boolean): Promise<void> {
  // 打开时才拉：分支列表变化频率低，常驻拉取白费一次 git 进程
  if (visible) await loadBranches()
}

async function loadBranches(): Promise<void> {
  if (!props.cwd) return
  try {
    branches.value = await gitBranches(props.cwd)
  } catch {
    // 拉不到只是下拉里少几个可选项，不打断浏览；真切换时 git 自己会报错
    branches.value = []
  }
}

async function onBranchCommand(item: MyDropdownItem): Promise<void> {
  const command = String(item.command ?? '')
  if (command === 'new') {
    await createBranchFromTree()
    return
  }
  if (command.startsWith('switch:')) await switchBranchTo(command.slice('switch:'.length))
}

function reportSwitch(result: { ok: boolean; output: string; exitCode: number | null }): boolean {
  if (result.ok) return true
  toast(t('omp.gitActionFailed', { reason: result.output || `exit ${result.exitCode ?? '?'}` }), {
    type: 'error',
  })
  return false
}

async function switchBranchTo(name: string): Promise<void> {
  if (branchBusy.value) return
  // merge/rebase 进行中切分支只会留下更烂的状态，直接拦下（与 GitPanel 同判据）
  if (gitStatus.value?.operation) {
    toast(t('omp.gitSwitchBlocked', { name: gitStatus.value.operation }), { type: 'error' })
    return
  }
  branchBusy.value = true
  try {
    const result = await gitSwitchBranch(props.cwd, name)
    if (!reportSwitch(result)) return
    toast(t('omp.gitBranchSwitched', { name }))
    // 广播给本组件与 GitPanel 的状态源：标记与分支条立即跟随
    window.dispatchEvent(new Event(GIT_WORKSPACE_CHANGED_EVENT))
  } catch (cause) {
    toast(t('omp.gitActionFailed', { reason: messageText(cause) }), { type: 'error' })
  } finally {
    branchBusy.value = false
  }
}

async function createBranchFromTree(): Promise<void> {
  if (branchBusy.value) return
  const name = await promptDialog({
    title: t('omp.gitCreateBranch'),
    message: t('omp.gitCreateBranchFrom'),
    inputPlaceholder: t('omp.gitBranchNamePlaceholder'),
  })
  const trimmed = name?.trim()
  if (!trimmed) return
  branchBusy.value = true
  try {
    // Rust 侧语义即「新建并切换」，成功提示与切换一致
    const result = await gitCreateBranch(props.cwd, trimmed)
    if (!reportSwitch(result)) return
    toast(t('omp.gitBranchSwitched', { name: trimmed }))
    window.dispatchEvent(new Event(GIT_WORKSPACE_CHANGED_EVENT))
    await loadBranches()
  } catch (cause) {
    toast(t('omp.gitActionFailed', { reason: messageText(cause) }), { type: 'error' })
  } finally {
    branchBusy.value = false
  }
}

function messageText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

</script>
<template>
  <div class="file-tree" tabindex="-1" @pointerdown="focusTree" @keydown="onTreeKeydown">
    <!-- 分支条：轻量切换 / 新建；完整管理（提交、对比、历史）在 Git 面板 -->
    <div v-if="!props.remoteScope && gitStatus?.isRepository" class="file-tree-branch">
      <MyDropdown
        :items="branchItems"
        trigger="click"
        placement="bottom-start"
        :disabled="!!gitStatus?.operation || branchBusy"
        @command="onBranchCommand"
        @visible-change="onBranchMenuToggle"
      >
        <button
          type="button"
          class="file-tree-branch-btn"
          :title="branchTitle"
          :aria-label="`${t('omp.fileTreeBranchTitle')}：${branchLabel}`"
        >
          <MyIcon name="Share" class="file-tree-branch-icon" />
          <span class="file-tree-branch-name">{{ branchLabel }}</span>
          <span v-if="gitStatus?.ahead" class="file-tree-sync is-ahead">↑{{ gitStatus?.ahead }}</span>
          <span v-if="gitStatus?.behind" class="file-tree-sync is-behind">↓{{ gitStatus?.behind }}</span>
          <MyIcon name="ArrowDown" class="file-tree-branch-caret" />
        </button>
      </MyDropdown>
    </div>
    <button
      v-if="props.remoteScope"
      type="button"
      class="file-tree-branch-btn"
      :title="t('omp.gitRefresh')"
      @click="refreshGitStatus"
    >
      <MyIcon name="RefreshRight" />
    </button>
    <div class="file-tree-filter">
      <MyIcon name="Search" class="file-tree-filter-icon" />
      <input
        v-model="filter"
        type="search"
        class="file-tree-filter-input"
        :placeholder="t('omp.fileTreeFilterPlaceholder')"
        :aria-label="t('omp.fileTreeFilterPlaceholder')"
      />
    </div>
    <MyAlert v-if="failed" tone="warning" compact>{{ t('omp.fileTreeLoadFailed') }}</MyAlert>
    <MyTree
      ref="treeRef"
      v-show="!searchQuery"
      :key="`${props.cwd ?? ''}#${treeEpoch}`"
      class="file-tree-body"
      aria-multiselectable="true"
      :data="nodes"
      node-key="path"
      :empty-text="emptyText"
      :expand-on-click-node="false"
      :props="{
        label: 'name',
        children: 'children',
        // v1.47.5 起 props.isLeaf 只收函数（字段名字符串是 EP 形态）。
        // 懒加载下显式 isLeaf 必须给：未取回子项的目录不能被当成叶子。
        isLeaf: (data: Record<string, unknown>) => data.isLeaf === true,
      }"
      :lazy="true"
      :load="load"
      :default-expand-all="false"
      :highlight-current="false"
      @node-click="onNodeClick"
    >
      <template #default="{ node, data }">
        <span
          class="file-tree-node"
          :class="{ 'is-selected': selectedPaths.has(data.path) && !data.isDir }"
          :data-is-dir="String(data.isDir)"
          :data-path="data.path"
          draggable="false"
          @pointerdown="drag.start($event, { path: data.path })"
          @dblclick="onNodeDblClick(data)"
        >
          <MyIcon :name="data.isDir ? 'Folder' : 'Document'" class="file-tree-node-icon" />
          <span class="file-tree-node-name" :class="nameClassOf(data)">{{ node.label }}</span>
          <!-- git 标记：色 + 字母双通道；title 给 kind 与所在段（悬停可辨）。
               放在文件名后面：名字已按状态着色，徽标退到后缀位，行首对齐不被它挤歪。 -->
          <span
            v-if="gitMarkOf(data.path)"
            class="file-tree-git"
            :class="gitMarkOf(data.path)?.cls"
            :title="gitMarkOf(data.path)?.title"
          >{{ gitMarkOf(data.path)?.letter }}</span>
          <!-- 行级变更量：+N/-N 直接可见（不用打开文件或 Git 面板） -->
          <span v-if="!data.isDir && lineStatOf(data.path)" class="file-tree-stat" aria-hidden="true">
            <span v-if="lineStatOf(data.path)?.added" class="is-added">+{{ lineStatOf(data.path)?.added }}</span>
            <span v-if="lineStatOf(data.path)?.removed" class="is-removed">-{{ lineStatOf(data.path)?.removed }}</span>
          </span>
          <!-- 目录角标：递归变更文件数，颜色跟随目录内代表状态 -->
          <span
            v-if="data.isDir && dirCountOf(data.path) > 0"
            class="file-tree-count"
            :class="nameClassOf(data)"
            :aria-label="t('omp.fileTreeDirChanges', { n: dirCountOf(data.path) })"
          >{{ dirCountOf(data.path) }}</span>
        </span>
      </template>
    </MyTree>
    <!-- 全项目搜索结果：扁平路径列表，文件点击打开预览、目录点击回树定位 -->
    <div v-show="searchQuery" class="file-tree-results">
      <p v-if="!searching && searchHits.length === 0" class="file-tree-results-empty">{{ t('omp.fileTreeSearchEmpty') }}</p>
      <button
        v-for="hit in searchHits"
        :key="hit.path"
        type="button"
        class="file-tree-result"
        :class="{ 'is-dir': hit.isDir }"
        :title="hit.path"
        @click="onSearchHit(hit)"
      >
        <MyIcon :name="hit.isDir ? 'Folder' : 'Document'" class="file-tree-node-icon" />
        <span class="file-tree-result-path">{{ hit.path }}{{ hit.isDir ? '/' : '' }}</span>
      </button>
    </div>
    <!-- 底部常驻提示：交互从「单击打开」改成「双击」后必须告知，
         否则第一次用只会看到高亮、不知道下一步该做什么 -->
    <p class="file-tree-hint">{{ t('omp.fileTreeOpenHint') }}</p>
  </div>
</template>

<style scoped lang="scss">
.file-tree {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-height: 0;
  flex: 1 1 auto;
  width: 100%;
}

.file-tree-filter {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: 2px $space-2;
  border: 1px solid var(--glass-border);
  border-radius: $radius-sm;
  /* 与输入卡内槽同族玻璃底（--glass-bg-float + 玻璃边），不叠 backdrop-filter：
     副窗口外层已是那层半透明玻璃底（与主窗口卡片同源、无模糊），
     再叠只会偏色出脏边。 */
  background: var(--glass-bg-float);
  flex-shrink: 0;
}

.file-tree-filter-icon {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.file-tree-filter-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: $fs-xs;
  outline: none;

  &::placeholder {
    color: var(--text-disabled);
  }
}

.file-tree-body {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  font-size: $fs-xs;
  /* myui 的 .my-tree__body 自带 max-height:420px（(0,2,0) 带 scope id），
     副窗再高树体也只到 420px、下半部一片空白（用户 2026-11-20 报）。

     ⚠️ 为什么不能写 `:deep(.my-tree__body)` 或 `.file-tree-body { ... }`：
     模板上 class="file-tree-body" 由 MyTree 合进**它自己的** TreeRoot 元素，
     实测 DOM 是 `class="my-tree__body file-tree-body"`，而该元素上的
     scoped 属性只有 myui 的 data-v——父组件的 scope id 不会跟着 attr
     一起落到子组件根元素上。于是：
       :deep(.my-tree__body)  →  `.file-tree-body[data-v-本组件] .my-tree__body`
                                （后代关系，永远不命中）
       .file-tree-body       →  `.file-tree-body[data-v-本组件]`
                                （该元素没这个 scope 属性，也不命中）
     两条都静默失效，max-height 420px 一直在（2026-11-21 实测确认）。

     :global 裸类名同样不保险：`.my-tree__body` 只有 (0,1,0)，输给 myui 的
     (0,2,0)；加 `html` 前缀只到 (0,1,1)（class 1 + type 1），**仍然输**。
     v1.47.5 起 MyTree 换 Reka 内核，根元素不再有 `.el-tree`（那是 EP 时代
     的类），原 `html .el-tree.my-tree__body` 选择器整条落空。改用库自己的
     外壳类 `.my-tree` 作祖先提权到 (0,2,0)，再叠 `html` 的 type 计数压成 (0,2,1)。
     三条路径（:deep / 裸 file-tree-body / 裸 :global）都实测静默失效过，
     别再改回其中任何一条。

     max-height 之外还要两条 flex：树要「内容矮时铺满、内容高时内部滚」，
     单有 max-height:none 只能让它不被 420px 截断，flex 项默认
     flex:0 1 auto 的 basis 取内容高度——空目录时树体停在空态块那一百来
     px，副窗下半部仍是空白（用户 2026-11-21 报「只占 1/3」）。
     `.my-tree`（myui 的 flex column 外壳）同样要 flex:1，否则中间的壳
     不拉伸，TreeRoot 拿到的高度上不来。
     min-height:0 是同一处链条的另一半：flex 项的 min-height 默认 auto，
     等于「不许矮于内容高度」。少了它，目录多于面板高度时树体拒绝收缩，
     整棵内容撑出 .file-tree，被 .side-pane 的 overflow:hidden 裁掉——
     滚不动也看不见（用户 2026-11-21 报）。给了 0，shrink 才真正生效：
     树体收到面板的有限高度，由 myui .my-tree__body 自带的
     overflow-y:auto 接管滚动。
     但这半截只在「每层都是 flex 项且都被裁过」时成立：中间任一层
     overflow:visible，它就把 1651px 的内容原样递给下一层，高度链断掉，
     树体 clientHeight 仍是 1592（2026-11-21 逐层量祖先确认）。所以
     .side-files-tree 这一层（TaskSidePanel.vue）必须 overflow:hidden，
     把内容裁进父级给的有限盒子里。 */
  :global(html .my-tree .my-tree__body) {
    max-height: none;
    flex: 1 1 auto;
    min-height: 0;
    /* 取消库自带的深色方框（--bg-base + border + 8px 内边距 + 圆角）：
       树直接铺在副窗口的玻璃底上，不再套一层「框」。文字色/选中态由本组件的
       节点样式与库的 row 样式负责，不受影响。 */
    border: 0;
    border-radius: 0;
    background: transparent;
    padding: 0;
  }

  :global(html .my-tree) {
    flex: 1 1 auto;
    min-height: 0;
  }
}

.file-tree-node {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
  /* 拖拽发起区铺满整行：行尾空白处按下也能拖，与行首手感一致 */
  width: 100%;
  /* 纵向滚动让给浏览器（与 FileViewPane 正文行同口径）：none 会连触摸
     设备的滚动手势一起吃掉，树在触屏上就滚不动了 */
  touch-action: pan-y;
}

/* 选中态（单击）：实心浅底 + 左侧强调色标 + 主文字色。
   三件套都是令牌：底色 --bg-elevated 与 hover 形成层级，标线 --accent 是
   全应用唯一的「选中」语义色，文字升到 --text-primary 保证对比度。 */
.file-tree-node.is-selected {
  color: var(--text-primary);
  background: var(--bg-elevated);
  box-shadow: inset 2px 0 0 var(--accent);
}

.file-tree-node-icon {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.file-tree-node-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 名字状态色与 git 徽标同色（文件取自身状态，目录取内部代表状态）：
   M 黄 / A 绿 / D 红 / R 强调色；选中态也不压回主文字色。 */
.file-tree-node-name.is-modified { color: var(--warning); }
.file-tree-node-name.is-added { color: var(--success); }
.file-tree-node-name.is-deleted { color: var(--danger); }
.file-tree-node-name.is-renamed { color: var(--accent); }

/* 底部常驻提示：说明交互方式，弱化为三级文字色 */
.file-tree-hint {
  margin: 0;
  padding: $space-1 $space-1 0;
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* ---------- 全项目搜索结果列表：与树体同占剩余高度 ---------- */
.file-tree-results {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

.file-tree-results-empty {
  margin: 0;
  padding: $space-3 $space-2;
  text-align: center;
  color: var(--text-disabled);
}

.file-tree-result {
  display: flex;
  align-items: center;
  gap: $space-1;
  width: 100%;
  padding: 4px $space-2;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }

  &.is-dir {
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.file-tree-result-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
}

/* ---------- 分支条：与过滤框同族玻璃底，自然宽（不撑满），左对齐 ---------- */
.file-tree-branch {
  flex-shrink: 0;
}

.file-tree-branch-btn {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  max-width: 100%;
  min-height: 24px;
  padding: 2px $space-2;
  border: 1px solid var(--glass-border);
  border-radius: $radius-sm;
  background: var(--glass-bg-float);
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    border-color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.file-tree-branch-icon,
.file-tree-branch-caret {
  flex: none;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.file-tree-branch-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 领先/落后远端徽标：与 GitPanel 的 git-sync 同语义色 */
.file-tree-sync {
  flex: none;
  font: $fs-xs var(--font-mono);
}

.file-tree-sync.is-ahead { color: var(--success); }
.file-tree-sync.is-behind { color: var(--danger); }

/* ---------- 节点 git 标记：色 + 字母，与 GitPanel 的 git-kind 同色语义 ---------- */
.file-tree-git {
  flex: none;
  width: 15px;
  height: 15px;
  display: inline-grid;
  place-items: center;
  border-radius: $radius-sm;
  font: 600 9px/1 var(--font-mono);
}

.file-tree-git.is-modified { color: var(--warning); background: color-mix(in srgb, var(--warning) 16%, transparent); }
.file-tree-git.is-added { color: var(--success); background: color-mix(in srgb, var(--success) 16%, transparent); }
.file-tree-git.is-deleted { color: var(--danger); background: color-mix(in srgb, var(--danger) 16%, transparent); }
.file-tree-git.is-renamed { color: var(--accent); background: color-mix(in srgb, var(--accent) 16%, transparent); }

/* 行级变更量：与 GitPanel 的 .git-stats 同色语义，字重压低避免抢文件名 */
.file-tree-stat {
  flex: none;
  display: inline-flex;
  gap: 4px;
  font: 500 9px/1 var(--font-mono);
}

.file-tree-stat .is-added { color: var(--success); }
.file-tree-stat .is-removed { color: var(--danger); }

/* 目录角标：递归变更数，弱化底色避免与选中态打架；文字/描边跟随代表状态色 */
.file-tree-count {
  flex: none;
  min-width: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-base);
  color: var(--text-secondary);
  font: 600 9px/13px var(--font-mono);
  text-align: center;
}

.file-tree-count.is-modified { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 45%, transparent); }
.file-tree-count.is-added { color: var(--success); border-color: color-mix(in srgb, var(--success) 45%, transparent); }
.file-tree-count.is-deleted { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, transparent); }
.file-tree-count.is-renamed { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
</style>
