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
  /** 出错行号（1 起算）：有值时该行标红并自动滚到可见位置 */
  errorLine?: number | null
}>()

const emit = defineEmits<{
  'update:modelValue': [string]
  /** 用户点「恢复默认」：父组件把默认脚本写回草稿 */
  reset: []
  /** 用户点「变量」：父组件打开变量弹窗（数据在 Rust 侧，编辑器不持有） */
  vars: []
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
  // 红带在 .qe-stack 里（自身不滚）：不记 scrollTop 就会停在「未滚动」的位置，
  // 与真正标红的行差一整个滚动量
  scrollTopPx.value = top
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

/** 行高（em）与正文层顶部 padding：与 `.qe-layer` / `.qe-gutter` 的度量必须一致 */
const LINE_HEIGHT_EM = 1.6
/** 正文层顶部 padding，等于 `$space-2`。写成常量是因为这段在 JS 里算样式，
 *  SCSS 的 `#{$space-2}` 在这里不会被插值，会原样进 `calc()` 并整条失效 */
const BODY_PADDING_TOP_PX = 8
/** 正文层滚动量：红带定位要减掉它（见 errorLineStyle） */
const scrollTopPx = ref(0)

/**
 * 出错行的底色带位置。
 *
 * 用 `calc(行号 × 行高 + 顶部 padding − 滚动量)` 定位：`.qe-layer` 是
 * `white-space: pre` 不折行，所以行号与像素位置严格线性对应，不需要测量 DOM。
 * 减去 scrollTop 是因为红带挂在 `.qe-stack`（position: relative、自身不滚动）
 * 上，与两个 `overflow: auto` 的内容层平级——不减就与正文错开一整个滚动量。
 */
const errorLineStyle = computed(() => {
  const line = props.errorLine
  if (!line || line < 1) return null
  // em 按元素自身的字号算：`.qe-error-band` 的 font-size 必须与正文层一致
  // （样式里已声明 $fs-xs），否则行数一多就累积偏移
  return {
    top: `calc(${BODY_PADDING_TOP_PX}px + ${(line - 1) * LINE_HEIGHT_EM}em - ${scrollTopPx.value}px)`,
    height: `${LINE_HEIGHT_EM}em`,
  }
})

/** 错误行出现时滚到视口中央偏上，避免贴边看不见上下文 */
watch(
  () => props.errorLine,
  (line) => {
    const node = textarea.value
    if (!node || !line || line < 1) return
    // 字号的像素值从计算样式取：字号随「界面字号」缩放而变，写死会算偏
    const style = getComputedStyle(node)
    const fontSize = Number.parseFloat(style.fontSize) || 12
    const paddingTop = Number.parseFloat(style.paddingTop) || 0
    const lineTop = paddingTop + (line - 1) * fontSize * LINE_HEIGHT_EM
    // 落在视口 1/3 处比居中更好读：下方能看到接下来几行
    node.scrollTop = Math.max(0, lineTop - node.clientHeight / 3)
    scrollTopPx.value = node.scrollTop
    if (pre.value) pre.value.scrollTop = node.scrollTop
    if (gutter.value) gutter.value.scrollTop = node.scrollTop
    activeLine.value = line - 1
  },
  { flush: 'post' },
)

/** 草稿被外部重置（切 preset / 重新打开对话框）时把滚动位置归零 */
watch(
  () => props.modelValue,
  () => {
    if (textarea.value) textarea.value.scrollTop = 0
    if (gutter.value) gutter.value.scrollTop = 0
    if (pre.value) pre.value.scrollTop = 0
    scrollTopPx.value = 0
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
      <MyButton variant="secondary" size="small" @click="emit('vars')">
        <template #prefix><MyIcon name="InfoFilled" /></template>
        {{ t('omp.quotaScriptVars') }}
      </MyButton>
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
          :class="{ 'qe-line-no-active': index === activeLine, 'qe-line-no-error': line === errorLine }"
          >{{ line }}</span
        >
      </div>
      <div class="qe-stack">
        <!-- 出错行底色：绝对定位一条横带，位置按行高算。
             不往 hljs 的 token 流里插 span——那会切碎高亮，代价不成比例。 -->
        <div v-if="errorLineStyle" class="qe-error-band" :style="errorLineStyle" aria-hidden="true" />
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

    <p v-if="error" class="qe-error">
      <span v-if="errorLine" class="qe-error-line">{{ t('omp.quotaScriptErrorLine', { line: errorLine }) }}</span>
      {{ error }}
    </p>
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

/* 高度落在外壳上而不是正文叠层：行号槽的内容是「全部行号」，让它按内容
   撑高时编辑器会跟着脚本行数一起长（51 行的脚本实测 996px），行号还会
   伸出代码视口、与滚动的正文彻底对不上。固定外壳高度后，行号槽与正文
   同高，槽内只靠 scrollTop 跟随（见 onScroll）。 */
.qe-body {
  display: flex;
  height: 220px;
  max-height: 46vh;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  /* 代码区比卡片底再沉一档：--bg-inset 这个 token 全仓未定义，
     声明出来是透明的，深色主题下 github-dark 的浅色 token 直接压在
     卡片底色上，代码发灰（实测 background 为 rgba(0,0,0,0)）。
     改取已存在的层级 token：暗色 base 比 surface 深、浅色比纯白卡片暗。 */
  background: var(--bg-base);
}

.qe-gutter {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  /* 与外壳等高：超出部分被 overflow:hidden 裁掉，只靠 scrollTop 跟正文滚 */
  height: 100%;
  padding: $space-2 $space-1 $space-2 $space-2;
  overflow: hidden;
  border-right: 1px solid var(--border-subtle);
  /* --bg-subtle 同样是全仓未定义的 token（此前为透明） */
  background: var(--bg-elevated);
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

/* 出错行：行号与正文层同时标红，颜色比「当前行」更醒目 */
.qe-line-no-error {
  color: var(--danger);
  font-weight: 700;
}

/* 出错行底色带：盖在高亮层之上、输入层之下（输入层文字透明，红色底会透出来）。
   不接收事件，不影响选中与点击。 */
.qe-error-band {
  position: absolute;
  left: 0;
  right: 0;
  /* 与正文层同字号：`top` 里的 em 按自身字号换算，不同字号会累积偏移 */
  font-size: $fs-xs;
  /* 用相对颜色语法而不是 color-mix：`--danger` 是 oklch 色值，混透明度时
     某些浏览器会把分量算成负数（实测得到 srgb 下的 -0.11 红分量） */
  background: oklch(from var(--danger) l c h / 0.16);
  border-left: 2px solid var(--danger);
  pointer-events: none;
  z-index: 1;
}

/* 叠层容器：两层绝对定位完全重合，滚动由各自的 scrollTop/Left 同步 */
.qe-stack {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 100%;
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

  /* 底层不画滚动条：两层盒子完全重合，`overflow: auto` 会让 pre 与 textarea
     各画一条滚动条、叠在同一处（用户看到的是一条更粗的灰条），而 pre 那条
     永远滚不动（pointer-events: none）——它只能靠 JS 同步 scrollTop/Left。
     改 hidden 后 JS 仍可设置 scrollTop/Left（内容溢出即可），滚动条只留
     textarea 那一条，用户滚的正是它。 */
  overflow: hidden;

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

  /* 选区背景必须带透明度：输入层在上、文字又全透明，不透明的底色会整块
     盖住底下高亮层的文字，选中后一个字都看不见。opacity 对 ::selection
     不生效，透明度只能写进颜色本身。 */
  &::selection {
    background: color-mix(in srgb, var(--accent) 35%, transparent);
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

/* 错误文案前的「第 N 行」徽标：比正文更醒目，扫一眼就知道去哪找 */
.qe-error-line {
  display: inline-block;
  margin-right: $space-1;
  padding: 0 $space-1;
  border-radius: $radius-sm;
  background: oklch(from var(--danger) l c h / 0.18);
  font-weight: 600;
}
</style>
