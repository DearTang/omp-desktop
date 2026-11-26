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
 * 高亮逐行做（`file-highlight.ts`）：行号槽与行内容必须一一对齐，
 * 代价是跨行 token 的着色在换行处断开（该模块的 shortcut 注释已说明）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon } from '@/components/MyUI'
import { readProjectFile } from '@/services/omp/file-tree'
import { ensureFileHighlight, highlightLanguageOf, highlightLines } from '@/services/omp/file-highlight'
import { gitDiff, gitStatus } from '@/api/omp/commands'
import type { GitChangeSection, GitDiffResult } from '@/api/omp/types'
import { escapeHtml } from '@/utils/html'
import { inlineDiffOf } from '@/services/omp/diff-lines'
import {
  GIT_PANEL_OPEN_EVENT,
  toRepoRelativePath,
  workspaceStatusOf,
  type WorkspaceChange,
} from '@/services/omp/git-workspace'
import { useSelectionDrag } from './use-text-drag'
import GitDiffView from './GitDiffView.vue'
import { formatFileSize } from '@/utils/format'

const props = defineProps<{
  /** 当前会话的工作区（文件树的根） */
  cwd?: string
  /** 相对工作区的文件路径 */
  path: string
}>()

const emit = defineEmits<{ close: [] }>()

const { t } = useLocale()

const content = ref('')
const bytes = ref(0)
const truncated = ref(false)
const isBinary = ref(false)
const failed = ref(false)
const loading = ref(false)

let loadSeq = 0

async function load(path: string): Promise<void> {
  const cwd = props.cwd
  if (!cwd) return
  const seq = ++loadSeq
  loading.value = true
  failed.value = false
  const preview = await readProjectFile(cwd, path)
  if (seq !== loadSeq) return
  loading.value = false
  if (!preview) {
    failed.value = true
    content.value = ''
    return
  }
  content.value = preview.content
  bytes.value = preview.bytes
  truncated.value = preview.truncated
  isBinary.value = preview.isBinary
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

const view = ref<'source' | 'changes'>('source')
const diff = ref<GitDiffResult | null>(null)
const diffError = ref('')
const diffLoading = ref(false)
/** diff 拉取代数：换文件时作废上一个文件在途的请求，迟到响应不得写进新文件 */
let diffSeq = 0
/** 变更页实际展示的段（多段时按优先序试，第一个有内容的胜出） */
const diffSection = ref<GitChangeSection>('unstaged')
watch(
  () => [props.cwd, props.path] as const,
  ([cwd, path]) => {
    if (cwd && path) {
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

async function loadChange(): Promise<void> {
  const cwd = props.cwd
  const seq = ++changeSeq
  change.value = null
  changeLoading.value = true
  view.value = 'source'
  diff.value = null
  diffError.value = ''
  // 上一个文件在途的 diff 作废（连同加载态），迟到响应不得写进新文件
  diffLoading.value = false
  diffSeq += 1
  repoRoot.value = ''
  if (!cwd) {
    changeLoading.value = false
    return
  }
  try {
    const status = await gitStatus(cwd)
    if (seq !== changeSeq) return
    repoRoot.value = status.repoRoot
    change.value = status.isRepository
      ? (workspaceStatusOf(status, cwd).changes.get(props.path) ?? null)
      : null
    // 有变更就直接拉 diff：源码视图要叠行级标记，不能等用户点「变更」才发请求
    if (change.value) void loadDiff()
  } catch {
    // 查不到变更只是不显示变更页，不打断源码预览
    if (seq !== changeSeq) return
    change.value = null
  } finally {
    if (seq === changeSeq) changeLoading.value = false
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

function onLinePointerDown(event: PointerEvent, line: RenderLine): void {
  const index = line.sourceIndex
  if (index === null) return
  selection.begin(event.currentTarget as HTMLElement, props.path, index + 1, lines.value.length)(event)
}

/** Git 面板开关在 workbench 手里，走 window 事件送达（与文件树按钮同惯例） */
function openGitPanel(): void {
  window.dispatchEvent(new Event(GIT_PANEL_OPEN_EVENT))
}

const diffTag = computed(() => (diff.value ? t(SECTION_TAG_KEY[diffSection.value]) : ''))

const lines = computed(() => (content.value ? content.value.split('\n') : []))
const language = computed(() => highlightLanguageOf(props.path))
/** 行号等长数组：与内容一一对应，v-for 共用 index */
const highlighted = computed(() => {
  void hljsReady.value
  return highlightLines(lines.value, language.value)
})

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

const renderLines = computed<RenderLine[]>(() => {
  const source = lines.value
  const marks = inline.value
  const out: RenderLine[] = []
  const pushRemovals = (anchor: number): void => {
    for (const line of marks?.removals.get(anchor) ?? []) {
      out.push({ kind: 'del', sourceIndex: null, no: line.oldNo, html: escapeHtml(line.text.slice(1)) })
    }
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
function onRootKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.stopPropagation()
  emit('close')
}

/** 行号文本：预览可能上万行，等宽数字才不会在滚动时左右抖 */
const gutterWidth = computed(() => {
  // 删除行显示的是旧文件行号，可能比新文件行数多一位；按两者最大值算宽度，避免截断
  const maxNo = renderLines.value.reduce((max, line) => Math.max(max, line.no ?? 0), 0)
  return `${Math.max(String(lines.value.length).length, String(maxNo).length) + 1}ch`
})

const metaText = computed(() => {
  const parts = [t('omp.rawOutputLines', { n: lines.value.length })]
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
        @click="emit('close')"
      >
        <MyIcon name="ArrowLeft" />
      </button>
      <MyIcon name="Document" class="file-view-icon" />
      <span class="file-view-path" :title="path">{{ path }}</span>
      <span class="file-view-meta">{{ metaText }}</span>
      <!-- 源码 | 变更 分段：文件有未提交变更（或正在查）才出现；无变更不占位 -->
      <div
        v-if="change || changeLoading"
        class="file-view-tabs"
        role="group"
        :aria-label="t('omp.fileViewViewToggle')"
      >
        <button
          type="button"
          class="file-view-tab"
          :class="{ active: view === 'source' }"
          :aria-pressed="view === 'source'"
          @click="view = 'source'"
        >{{ t('omp.fileViewTabSource') }}</button>
        <button
          type="button"
          class="file-view-tab"
          :class="{ active: view === 'changes' }"
          :aria-pressed="view === 'changes'"
          :disabled="changeLoading"
          @click="view = 'changes'"
        >{{ t('omp.fileViewTabChanges') }}</button>
      </div>
      <span class="file-view-flex" />
      <button
        type="button"
        class="file-view-btn"
        :title="t('omp.sideWindowClose')"
        :aria-label="t('omp.sideWindowClose')"
        @click="emit('close')"
      >
        <MyIcon name="Close" />
      </button>
    </div>
    <template v-if="view === 'source'">
      <div v-if="isBinary" class="file-view-empty">{{ t('omp.fileViewBinary') }}</div>
      <div v-else-if="failed" class="file-view-empty">{{ t('omp.fileViewFailed') }}</div>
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
            :class="`is-${line.kind}`"
            v-bind="line.sourceIndex === null ? {} : rowAttrs(line.sourceIndex)"
            @pointerdown="onLinePointerDown($event, line)"
          >
            <code class="hljs" v-html="line.html || '&#8203;'" />
          </div>
        </div>
      </div>
    </template>
    <!-- 变更页：行级 diff（GitDiffView 只做行着色，与 Git 面板同渲染）。
         全段 empty 时给空态 + 引去 Git 面板，不静默白屏。 -->
    <div v-else class="file-view-diff">
      <p v-if="diffTag" class="file-view-diff-tag">{{ diffTag }}</p>
      <div v-if="diff && diff.availability === 'empty'" class="file-view-diff-empty">
        <p class="file-view-diff-empty-text">{{ t('omp.fileViewNoChanges') }}</p>
        <MyButton size="small" variant="secondary" @click="openGitPanel">
          <MyIcon name="Share" />{{ t('omp.fileViewOpenGit') }}
        </MyButton>
      </div>
      <GitDiffView v-else :loading="diffLoading && !diff" :diff="diff" :error="diffError" />
    </div>

    <p v-if="truncated" class="file-view-note">{{ t('omp.fileViewTruncated') }}</p>
  </div>
</template>

<style scoped lang="scss">
/* 单一面板：铺满整个 tab，与副窗口同一族玻璃底（输入卡外层同 token：
   --glass-bg-float + --glass-border + --glass-highlight）。
   刻意**不叠第二层 backdrop-filter**：父层 .side-window 已经 blur(24px)，
   双层半透明叠加只会偏色、出一圈脏边（见 element-theme.scss 的同款注释）。
   玻璃质感靠「半透明底 + 1px 玻璃边」表达，与 ComposerBar 输入槽同形。 */
.file-view {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-height: 0;
  flex: 1 1 auto;
  padding: $space-2;
  border: 1px solid var(--glass-border);
  border-radius: $radius-md;
  background: var(--glass-bg-float);
  box-shadow: var(--glass-highlight);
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

.file-view-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  min-height: 22px;
  padding-bottom: $space-1;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.file-view-icon {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.file-view-path {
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

.file-view-flex {
  flex: 1;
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
  /* 深底固定（hljs github-dark 的 #0d1117），与消息流代码块同色。
     边框一圈把「嵌在外壳里的代码面板」这个关系说出来——浅色主题下尤其需要，
     否则黑块直接贴玻璃边，像贴上去的补丁。 */
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: #0d1117;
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
  background: #0d1117;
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

/* ---------- 源码 | 变更 分段控件（有变更才出现） ---------- */
.file-view-tabs {
  display: inline-flex;
  gap: 2px;
  flex-shrink: 0;
  padding: 2px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.file-view-tab {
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

.file-view-diff-tag {
  margin: 0;
  flex-shrink: 0;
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
