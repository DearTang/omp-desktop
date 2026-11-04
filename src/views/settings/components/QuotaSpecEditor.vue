<script setup lang="ts">
/**
 * 提取脚本编辑器（配额查询对话框里替换旧的「字段映射」路径表）。
 *
 * 标准叠层结构：高亮 `<pre>` 在底、透明文字 `textarea` 在上，两层同字号同行高
 * 同 padding，滚动同步。textarea 只负责输入与光标，视觉完全由 pre 决定——
 * 所以高亮是「真」的（能选中能复制），不是贴图。
 *
 * 高亮走 `highlight.js/lib/core` + `javascript` 语言包**动态 import**，与
 * `services/omp/markdown.ts` 同模式：core 只含 JS 一个语言，落懒加载 chunk，
 * 不进入口 gzip 预算。没加载完之前正文就是纯文本（等宽可读），不阻塞输入。
 *
 * 行号槽与正文同字号同行高，滚动位置三处同步（textarea 滚、高亮层与
 * 行号槽跟手）。当前行只在**行号槽**提亮：正文层要画当前行底色就得往
 * hljs 的 token 流里插 span，会把高亮切碎，代价不成比例。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon } from '@/components/MyUI'

const props = defineProps<{
  /** 脚本正文（v-model） */
  modelValue: string
  /** 该 preset 的默认脚本：非空时显示「恢复默认」 */
  defaultScript?: string
  /** 试查询失败时 Rust 返回的错误文本，展示在编辑器下方 */
  error?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [string]
  /** 用户点「恢复默认」：父组件把默认脚本写回草稿 */
  reset: []
}>()

const { t } = useLocale()

const textarea = ref<HTMLTextAreaElement | null>(null)
const gutter = ref<HTMLDivElement | null>(null)
const pre = ref<HTMLPreElement | null>(null)

/* ---------- 语法高亮（懒加载，未就绪前纯文本） ---------- */

/** 高亮后的 HTML；加载失败或未加载完时为空串，模板回落纯文本 */
const highlighted = ref('')
/** 当前光标所在行号（0 起算）：行号槽与正文都按它画当前行高亮 */
const activeLine = ref(0)

/** hljs 实例：模块级缓存。只用到 `highlight` 与 `registerLanguage` 两个方法，
 *  类型按这两个签名手写，避免 import highlight.js 的类型路径（它没有具名导出）。
 *  null = 尚未加载或加载失败（失败时正文回落纯文本，脚本照样能改能存） */
type HljsLike = {
  highlight: (code: string, options: { language: string }) => { value: string }
  registerLanguage: (name: string, fn: unknown) => void
}
let hljs: HljsLike | null = null
let loading: Promise<void> | null = null

/** 动态加载 highlight.js core + javascript 语言包，只加载一次 */
function loadHighlight(): Promise<void> {
  if (hljs) return Promise.resolve()
  if (loading) return loading
  loading = Promise.all([
    import('highlight.js/lib/core'),
    import('highlight.js/lib/languages/javascript'),
    import('highlight.js/styles/github-dark.css'),
  ])
    .then(([core, javascript]) => {
      // core.default 的真实类型比我们用到的宽；按上面 HljsLike 收窄，
      // 签名不匹配时这里是编译期第一个报错点
      hljs = core.default as unknown as HljsLike
      hljs.registerLanguage('javascript', javascript.default)
    })
    .catch(() => {
      hljs = null
    })
  return loading
}

/**
 * 把正文过一遍高亮。**每次输入都跑**：脚本一般几十行，hljs 的 JS 文法
 * 在这个量级是亚毫秒级；为了省这一次而加缓存，缓存键（整段源码）本身
 * 就要花相当的比较成本，不划算。
 */
function highlight(): void {
  const code = props.modelValue ?? ''
  if (!hljs) {
    highlighted.value = escapeHtml(code)
    return
  }
  try {
    highlighted.value = hljs.highlight(code, { language: 'javascript' }).value
  } catch {
    // 文法解析炸了（理论上 hljs 不抛）就退回纯文本，别让编辑器白屏
    highlighted.value = escapeHtml(code)
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

// 懒加载与首次高亮；之后每次正文变化重跑
void loadHighlight().then(highlight)
watch(
  () => props.modelValue,
  () => highlight(),
)

const lineCount = computed(() => {
  const text = props.modelValue ?? ''
  // 末尾的换行不产生新行号：否则永远多出一个空行号挂在最后
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.length === 0 ? 1 : body.split('\n').length
})

/** 行号槽内容：超过 2000 行就不再逐个渲染（配置脚本到不了这个量级，
 *  真到了也只显示前 2000 个号，正文照常滚动） */
const GUTTER_MAX_LINES = 2000
const gutterLines = computed(() => {
  const count = Math.min(lineCount.value, GUTTER_MAX_LINES)
  return Array.from({ length: count }, (_, index) => index + 1)
})

/**
 * Tab 键插入两个空格而不是跳焦点：脚本里缩进全是手写的，
 * 每次按 Tab 飞出编辑器再点回来很打断思路。
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.shiftKey) return
  const node = event.target as HTMLTextAreaElement
  event.preventDefault()
  const { selectionStart, selectionEnd } = node
  const next = `${props.modelValue.slice(0, selectionStart)}  ${props.modelValue.slice(selectionEnd)}`
  emit('update:modelValue', next)
  // 插入后选区落到插入内容之后：Vue 的 v-model 是异步刷的，这里手动归位
  requestAnimationFrame(() => {
    node.selectionStart = node.selectionEnd = selectionStart + 2
  })
}

/** 当前光标所在行（0 起算）：行号槽与正文都按它画当前行高亮 */
function onCursorMove(): void {
  const node = textarea.value
  if (!node) return
  const upto = node.value.slice(0, node.selectionStart)
  activeLine.value = upto.split('\n').length - 1
}

/** 三处滚动位置统一：textarea 滚动时，高亮层与行号槽跟到同一位置 */
function onScroll(): void {
  const top = textarea.value?.scrollTop ?? 0
  const left = textarea.value?.scrollLeft ?? 0
  if (pre.value) {
    pre.value.scrollTop = top
    pre.value.scrollLeft = left
  }
  if (gutter.value) gutter.value.scrollTop = top
}

/** 恢复默认：交给父组件（默认脚本由 Rust 按 preset 生成，前端不存一份） */
function resetScript(): void {
  emit('reset')
}

/** 草稿被外部重置（切 preset / 重新打开对话框）时把滚动位置归零 */
watch(
  () => props.modelValue,
  () => {
    if (textarea.value) textarea.value.scrollTop = 0
    if (gutter.value) gutter.value.scrollTop = 0
    if (pre.value) pre.value.scrollTop = 0
    onCursorMove()
  },
)

onBeforeUnmount(() => {
  hljs = null
  loading = null
})
</script>

<template>
  <div class="qe-editor">
    <div class="qe-toolbar">
      <span class="qe-title">{{ t('omp.quotaScriptTitle') }}</span>
      <span class="qe-hint">{{ t('omp.quotaScriptHint') }}</span>
      <MyButton v-if="defaultScript" variant="secondary" size="small" @click="resetScript">
        <template #prefix><MyIcon name="Refresh" /></template>
        {{ t('omp.quotaScriptReset') }}
      </MyButton>
    </div>

    <div class="qe-body">
      <div ref="gutter" class="qe-gutter" aria-hidden="true">
        <span
          v-for="(line, index) in gutterLines"
          :key="line"
          class="qe-line-no"
          :class="{ 'qe-line-no-active': index === activeLine }"
          >{{ line }}</span
        >
      </div>
      <div class="qe-stack">
        <!-- 高亮层在底：v-html 是 hljs 自己的转义输出（不引入 DOMPurify，
             这里的输入是用户自己在编辑器里敲的脚本，渲染环境就是本地应用，
             且 hljs 对所有文本做了实体转义） -->
        <pre ref="pre" class="qe-layer qe-highlight" aria-hidden="true"><code v-html="highlighted" /></pre>
        <!-- 输入层在上：文字全透明，只留光标与选区 -->
        <textarea
          ref="textarea"
          class="qe-layer qe-input"
          :value="modelValue"
          spellcheck="false"
          autocomplete="off"
          :aria-label="t('omp.quotaScriptTitle')"
          @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
          @scroll="onScroll"
          @keydown="onKeydown"
          @click="onCursorMove"
          @keyup="onCursorMove"
          @select="onCursorMove"
        />
      </div>
    </div>

    <p v-if="error" class="qe-error">{{ error }}</p>
  </div>
</template>

<style scoped lang="scss">
.qe-editor {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.qe-toolbar {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.qe-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.qe-hint {
  flex: 1;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 正文与行号槽共用一个滚动条高度的容器：textarea 自己滚，
   高亮层与行号槽跟走，三层字号行高 padding 必须完全一致 */
.qe-body {
  display: flex;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-inset);
}

.qe-gutter {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  padding: $space-2 $space-1 $space-2 $space-2;
  overflow: hidden;
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  font-family: var(--font-mono, monospace);
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
  text-align: right;
  user-select: none;
}

.qe-line-no {
  display: block;
  height: 1.6em;
}

/* 当前行高亮：行号槽这一行提亮，配合正文层的当前行底色 */
.qe-line-no-active {
  color: var(--text-primary);
  font-weight: 600;
}

/* 叠层容器：两层绝对定位完全重合，滚动由各自的 scrollTop/Left 同步 */
.qe-stack {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 220px;
  max-height: 46vh;
}

/* 两层共用的度量：任何一处改了这三项，两层就会错行 */
.qe-layer {
  position: absolute;
  inset: 0;
  margin: 0;
  padding: $space-2 $space-3;
  border: 0;
  font-family: var(--font-mono, monospace);
  font-size: $fs-xs;
  line-height: 1.6;
  tab-size: 2;
  white-space: pre;
  word-break: normal;
  overflow-wrap: normal;
  overflow: auto;
}

.qe-highlight {
  background: transparent;
  color: var(--text-primary);
  pointer-events: none;

  /* hljs github-dark 主题给 .hljs 设了自己的背景与 padding，
     这里压回透明，让编辑器底色统一走 --bg-inset */
  code,
  &.hljs {
    background: transparent !important;
    padding: 0 !important;
  }
}

.qe-input {
  background: transparent;
  color: transparent;
  caret-color: var(--text-primary);
  resize: none;
  outline: none;

  /* 选区要能看见：文字透明会让 ::selection 也透明 */
  &::selection {
    background: var(--accent);
    opacity: 0.3;
  }
}

/* 容器聚焦时整体描边：与 MyUI 输入框的焦点观感一致 */
.qe-body:focus-within {
  border-color: var(--accent);
}

.qe-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
  white-space: pre-wrap;
}
</style>
