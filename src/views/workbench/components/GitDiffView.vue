<script setup lang="ts">
/**
 * 单文件 unified diff 渲染与行评论入口。
 *
 * 行级着色（+/-/@@/元信息）+ 按文件类型语法高亮：语法高亮复用
 * `services/omp/file-highlight.ts` 的 hljs 按需语言包，不引入 worker 池，
 * 避免 ZCode 那套 shiki + worker 基础设施把 renderer 内存撑爆的历史问题。
 */
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyResultState, MySpinner } from '@/components/MyUI'
import type { GitDiffResult } from '@/api/omp/types'
import { normalizeDiffLineRange } from '@/services/omp/diff-comment'
import { parseUnifiedDiff, type DiffLine } from '@/services/omp/diff-lines'
import { ensureFileHighlight, highlightLanguageOf, highlightLines } from '@/services/omp/file-highlight'
import {
  REVIEW_COMMENTS_CHANGED_EVENT,
  listReviewComments,
  normalizeWorkspaceKey,
  reviewCommentMatchesLine,
  updateReviewCommentsStale,
  type ReviewComment,
} from '@/services/omp/review-comments'
import DiffCommentDialog from './DiffCommentDialog.vue'

const props = defineProps<{
  loading: boolean
  diff: GitDiffResult | null
  error: string
  /** 调用方给相对路径，供评审提示引用；未传时从 diff.path 取 */
  path?: string
  /** 评论按工作区隔离；空表示只生成提示，不持久化 */
  workspace?: string
  /** git status 分组；同文件 staged/unstaged 的评论与过期判定必须分开 */
  section?: string
  /** 只读查看（远程 Git 面板）：不显示评论入口，不响应选行 */
  readOnly?: boolean
}>()
const { t } = useLocale()

const lines = computed<DiffLine[]>(() => parseUnifiedDiff(props.diff?.patch ?? ''))
const filePath = computed(() => props.path?.trim() || props.diff?.path || '')

/**
 * 语言包与 diff 并行加载：就绪后 `hljsReady` 翻一次触发 codeHtml 重算。
 * 行高亮按新旧两侧分别整块算：新侧 = ctx + add，旧侧 = del + ctx，跨行 token
 * （块注释 / 模板字符串）在各自文件序列里连续，删除块里的未闭合 token 也不会
 * 污染后面的新增行。
 */
const hljsReady = ref(false)
onMounted(() => {
  void ensureFileHighlight().then((ok) => {
    hljsReady.value = ok
  })
})
const language = computed(() => highlightLanguageOf(filePath.value))
/** unified diff 的正文前缀：add `+`、del `-`、ctx 空格；异常 ctx（无前导空格）整行按正文算 */
function signOf(line: DiffLine): string {
  return line.kind === 'ctx' && !line.text.startsWith(' ') ? '' : line.text.slice(0, 1)
}
function bodyOf(line: DiffLine): string {
  return line.kind === 'ctx' && !line.text.startsWith(' ') ? line.text : line.text.slice(1)
}
const codeHtml = computed<string[]>(() => {
  void hljsReady.value
  const rows = lines.value
  const out: string[] = rows.map(() => '')
  const newSide: number[] = []
  const oldSide: number[] = []
  rows.forEach((line, index) => {
    if (line.kind === 'add' || line.kind === 'ctx') newSide.push(index)
    if (line.kind === 'del' || line.kind === 'ctx') oldSide.push(index)
  })
  const newHtml = highlightLines(newSide.map((index) => bodyOf(rows[index]!)), language.value)
  const oldHtml = highlightLines(oldSide.map((index) => bodyOf(rows[index]!)), language.value)
  newSide.forEach((index, at) => {
    out[index] = newHtml[at] ?? ''
  })
  oldSide.forEach((index, at) => {
    if (rows[index]!.kind === 'del') out[index] = oldHtml[at] ?? ''
  })
  return out
})
const selection = ref<{ start: number; end: number } | null>(null)
const anchorIndex = ref<number | null>(null)
const activeIndex = ref<number | null>(null)
const scrollRef = useTemplateRef<HTMLElement>('scroll')
const commentOpen = ref(false)
const editingComment = ref<ReviewComment | null>(null)
const comments = ref<ReviewComment[]>([])
const sectionKey = computed(() => props.section?.trim() || 'unstaged')
const fileComments = computed(() =>
  comments.value.filter((comment) => comment.path === filePath.value && comment.section === sectionKey.value),
)
const workspaceKey = computed(() => normalizeWorkspaceKey(props.workspace ?? ''))

function reloadComments(): void {
  comments.value = props.workspace ? listReviewComments(props.workspace) : []
}

function onCommentsChanged(event: Event): void {
  if ((event as CustomEvent<string>).detail === workspaceKey.value) reloadComments()
}

function commentForLine(line: DiffLine): ReviewComment | undefined {
  if (props.readOnly) return undefined
  return fileComments.value.find((comment) => reviewCommentMatchesLine(comment, line))
}

function editComment(comment: ReviewComment): void {
  editingComment.value = comment
}

watch(
  () => [props.workspace, props.diff, sectionKey.value] as const,
  () => {
    if (!props.workspace) {
      comments.value = []
      return
    }
    comments.value = updateReviewCommentsStale(props.workspace, props.diff, sectionKey.value)
  },
  { immediate: true },
)

const selectedLines = computed(() => {
  if (!selection.value) return []
  return lines.value.slice(selection.value.start, selection.value.end + 1)
    .filter((line) => line.kind === 'add' || line.kind === 'del' || line.kind === 'ctx')
})
const selectedText = computed(() => selectedLines.value.map((line) => line.text).join('\n'))
const selectedRange = computed(() => {
  const numbers = selectedLines.value
    .map((line) => line.kind === 'del' ? line.oldNo : line.newNo)
    .filter((value): value is number => typeof value === 'number')
  return normalizeDiffLineRange(numbers[0] ?? 1, numbers.at(-1) ?? 1)
})
const canComment = computed(() => !props.readOnly && !!selection.value && !!filePath.value)

/** 浏览器文本选区的端点 → diff 行下标；选区跨出 diff 时忽略。 */
function indexOfNode(node: Node | null): number | null {
  if (!node) return null
  let element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
  while (element && !element.hasAttribute('data-diff-row')) element = element.parentElement
  const raw = element?.getAttribute('data-diff-row')
  if (raw === null || raw === undefined) return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value < lines.value.length ? value : null
}

function onSelectionChange(): void {
  const current = document.getSelection()
  if (!current || current.isCollapsed || current.rangeCount === 0) return
  const start = indexOfNode(current.anchorNode)
  const end = indexOfNode(current.focusNode)
  if (start === null || end === null) return
  // 多个 diff 同时展开时，选区必须属于当前组件，否则会把 A 文件的行号
  // 套到 B 文件的评论按钮上。
  if (!scrollRef.value?.contains(current.anchorNode) || !scrollRef.value?.contains(current.focusNode)) return
  selection.value = { start: Math.min(start, end), end: Math.max(start, end) }
}

function setSelection(start: number, end: number): void {
  const last = Math.max(0, lines.value.length - 1)
  const lo = Math.min(Math.max(0, start), last)
  const hi = Math.min(Math.max(0, end), last)
  selection.value = { start: Math.min(lo, hi), end: Math.max(lo, hi) }
}

/** 修饰键点行：第一行定锚点，再点一行扩成区间；单击仍只选中文本。 */
function onLinePointerDown(event: PointerEvent, index: number): void {
  if (event.button !== 0 || props.readOnly) return
  const line = lines.value[index]
  if (!line || line.kind === 'meta' || line.kind === 'hunk') return
  const extend = event.shiftKey || event.ctrlKey || event.metaKey
  if (!extend) {
    anchorIndex.value = null
    selection.value = null
    activeIndex.value = null
    return
  }
  event.preventDefault()
  event.stopPropagation()
  const anchor = anchorIndex.value ?? index
  const start = Math.min(anchor, index)
  const end = Math.max(anchor, index)
  selection.value = { start, end }
  activeIndex.value = index
  anchorIndex.value = anchor
}

function onDiffKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null
  const current = target?.closest<HTMLElement>('[data-diff-row]')
  if (!current) return
  const index = Number(current.dataset.diffRow)
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    let next = index + delta
    // meta / hunk 不可聚焦，方向键跳过它们，不停在伪行上
    while (next >= 0 && next < lines.value.length) {
      const kind = lines.value[next]?.kind
      if (kind !== 'meta' && kind !== 'hunk') break
      next += delta
    }
    const row = scrollRef.value?.querySelector<HTMLElement>(`[data-diff-row="${next}"]`)
    if (!row) return
    row.focus()
    if (event.shiftKey) {
      const anchor = anchorIndex.value ?? index
      setSelection(anchor, next)
      anchorIndex.value = anchor
      activeIndex.value = next
    } else {
      anchorIndex.value = null
      selection.value = null
      activeIndex.value = null
    }
    return
  }
  if (event.key === 'Enter' && selection.value && canComment.value) {
    event.preventDefault()
    commentOpen.value = true
    return
  }
  if (event.key === ' ' && (event.shiftKey || event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    event.stopPropagation()
    onLinePointerDown({
      button: 0,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      preventDefault() {},
      stopPropagation() {},
    } as PointerEvent, index)
  }
}

function focusDiff(event: Event): void {
  (event.currentTarget as HTMLElement).focus()
}

onMounted(() => {
  document.addEventListener('selectionchange', onSelectionChange)
  window.addEventListener(REVIEW_COMMENTS_CHANGED_EVENT, onCommentsChanged)
})
onBeforeUnmount(() => {
  document.removeEventListener('selectionchange', onSelectionChange)
  window.removeEventListener(REVIEW_COMMENTS_CHANGED_EVENT, onCommentsChanged)
})
</script>

<template>
  <div class="git-diff">
    <div v-if="loading" class="git-diff-state">
      <MySpinner />
    </div>
    <div v-else-if="error" class="git-diff-state is-error">{{ error }}</div>
    <MyResultState
      v-else-if="!diff || diff.availability === 'empty'"
      type="empty"
      :title="t('omp.gitDiffNoChange')"
      compact
    />
    <div v-else-if="diff.availability === 'binary'" class="git-diff-state">
      {{ diff.summary || t('omp.gitDiffBinary') }}
    </div>
    <div v-else class="git-diff-body">
      <header class="git-diff-toolbar">
        <p v-if="diff?.summary" data-select-all-exclude class="git-diff-note">{{ diff.summary }}</p>
        <MyButton v-if="!props.readOnly" size="small" variant="secondary" :disabled="!canComment" @click="commentOpen = true">
          <MyIcon name="ChatLineSquare" />{{ t('omp.diffCommentAction') }}
        </MyButton>
      </header>
      <p class="git-diff-hint">{{ t('omp.diffCommentHint') }}</p>
      <div
        v-local-select-all="'.git-diff-text'"
        class="git-diff-scroll"
        ref="scroll"
        role="group"
        :aria-label="t('omp.diffCommentGroupLabel')"
        tabindex="0"
        @pointerdown="focusDiff"
        @keydown="onDiffKeydown"
      >
        <div
          v-for="(line, index) in lines"
          :key="index"
          class="git-diff-line"
          :class="[`is-${line.kind}`, {
            'has-syntax': line.kind !== 'meta' && line.kind !== 'hunk' && hljsReady && !!language,
            'is-comment-range': selection && index >= selection.start && index <= selection.end,
            'is-comment-active': index === activeIndex,
          }]"
          :data-diff-row="String(index)"
          :tabindex="line.kind === 'meta' || line.kind === 'hunk' ? undefined : 0"
          @pointerdown="onLinePointerDown($event, index)"
        >
          <span class="git-diff-no" data-select-all-exclude>{{ line.oldNo ?? '' }}</span>
          <span class="git-diff-no" data-select-all-exclude>{{ line.newNo ?? '' }}</span>
          <span class="git-diff-cell">
            <span v-if="line.kind === 'meta' || line.kind === 'hunk'" class="git-diff-text">{{ line.text }}</span>
            <span v-else class="git-diff-text"><span class="git-diff-sign">{{ signOf(line) }}</span><span v-html="codeHtml[index]" /></span>
            <button
              v-if="commentForLine(line)"
              type="button"
              class="git-diff-comment-marker"
              :class="{ 'is-stale': commentForLine(line)?.stale }"
              :title="`${commentForLine(line)?.stale ? t('omp.reviewCommentStale') + ' · ' : ''}${commentForLine(line)?.comment ?? ''}`"
              :aria-label="`${t('omp.reviewCommentEdit')}：${commentForLine(line)?.comment ?? ''}`"
              @pointerdown.stop
              @click.stop="editComment(commentForLine(line)!)"
            >
              <MyIcon name="ChatLineSquare" />
            </button>
          </span>
        </div>
      </div>
    </div>
    <DiffCommentDialog
      v-if="editingComment"
      :path="editingComment.path"
      :start-line="editingComment.startLine"
      :end-line="editingComment.endLine"
      :text="editingComment.text"
      :workspace="workspace"
      :section="sectionKey"
      :diff-text="diff?.patch"
      :existing="editingComment"
      @close="editingComment = null"
      @saved="reloadComments"
      @deleted="reloadComments"
    />
    <DiffCommentDialog
      v-else-if="commentOpen && selection"
      :path="filePath"
      :start-line="selectedRange.start"
      :end-line="selectedRange.end"
      :text="selectedText"
      :workspace="workspace"
      :section="sectionKey"
      :diff-text="diff?.patch"
      @close="commentOpen = false"
      @saved="reloadComments"
      @deleted="reloadComments"
    />
  </div>
</template>

<style scoped lang="scss">
.git-diff { min-height: 0; }
.git-diff-state { min-height: 80px; display: grid; place-items: center; color: var(--text-tertiary); font-size: $fs-sm; }
.git-diff-state.is-error { color: var(--danger); }
.git-diff-toolbar { display: flex; align-items: center; gap: $space-2; margin-bottom: 4px; }
.git-diff-note { margin: 0; flex: 1; color: var(--text-tertiary); font-size: $fs-xs; }
.git-diff-hint { margin: 0 0 6px; color: var(--text-tertiary); font-size: $fs-xs; }
/* 深底（与 FileViewPane 源码视图、聊天代码块同款 github-dark 底色）：
   语法 token 色来自 github-dark 调色板，浅色主题下压在浅底上对比度不够 */
.git-diff-scroll { max-height: 420px; overflow: auto; border: 1px solid var(--glass-border); border-radius: $radius-md; background: rgb(13 17 23 / 0.82); color: #c9d1d9; }
.git-diff-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.git-diff-line { display: grid; grid-template-columns: 44px 44px minmax(0, 1fr); font: $fs-xs var(--font-mono); line-height: 1.6; }
.git-diff-line.is-comment-active { box-shadow: inset 3px 0 var(--accent); }
.git-diff-line:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
.git-diff-line.is-comment-range { box-shadow: inset 3px 0 var(--accent); background-color: color-mix(in srgb, var(--accent) 10%, transparent); }
.git-diff-no { padding: 0 6px; text-align: right; color: #8b949e; user-select: none; }
.git-diff-cell { position: relative; min-width: 0; padding-right: 26px; }
.git-diff-comment-marker {
  position: absolute;
  top: 1px;
  right: 1px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: $radius-sm;
  background: color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--accent);
  cursor: pointer;
  :deep(.my-icon) { width: 13px; height: 13px; }
  &.is-stale { opacity: 0.55; }
  &:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
}
.git-diff-text { padding: 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
.git-diff-sign { white-space: pre; }
.git-diff-line.is-meta, .git-diff-line.is-hunk { color: #8b949e; background: rgb(255 255 255 / 4%); }
.git-diff-line.is-add { background: color-mix(in srgb, var(--success) 12%, transparent); }
.git-diff-line.is-del { background: color-mix(in srgb, var(--danger) 12%, transparent); }
/* 无语言可高亮时整行保持绿/红；有语法高亮时只给 +/- 前缀和行号保留行级色 */
.git-diff-line.is-add:not(.has-syntax) { color: var(--success); }
.git-diff-line.is-del:not(.has-syntax) { color: var(--danger); }
.git-diff-line.is-add .git-diff-sign { color: var(--success); }
.git-diff-line.is-del .git-diff-sign { color: var(--danger); }
</style>
