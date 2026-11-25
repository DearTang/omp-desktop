<script setup lang="ts">
/**
 * 正文代码块的编辑器式外壳：标题栏（语言色点 + 语言名 + 规模 + 复制/换行）
 * + 行号槽 + 等宽高亮正文。
 *
 * 此前长块套 `<details>`、短块是个裸深色方块，正文里两种观感割裂；外壳统一
 * 由本组件渲染后，长短块一致，折叠/换行也变成组件内状态而不是 DOM 技巧。
 * 折叠用按钮 + aria-expanded 而不是 `<details>`：标题栏里还有复制/换行两个
 * 按钮，塞进 `<summary>` 是无效嵌套。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, toast } from '@/components/MyUI'
import { formatFileSize } from '@/utils/format'
import type { CodeSegment } from '@/services/omp/markdown'

const props = defineProps<{ block: CodeSegment }>()

const { t } = useLocale()

/** 超阈值默认收起；短块默认展开但同样可以手动收起 */
const collapsed = ref(props.block.folded)
const wrap = ref(false)

/**
 * `folded` 只在 setup 读一次是不够的：流式输出时同一段代码会长过折叠阈值，
 * 而 splitMarkdown 每次都产出新段对象、组件实例被复用，展开态会被旧值钉死，
 * 于是「超长自动收起」在唯一真正会跨阈值的场景里一次都不会触发。
 * 用户手动点过之后就交给他自己，不再被阈值覆盖。
 */
const userToggled = ref(false)
watch(
  () => props.block.folded,
  (folded) => {
    if (!userToggled.value) collapsed.value = folded
  },
)

function toggleCollapsed(): void {
  userToggled.value = true
  collapsed.value = !collapsed.value
}

/** 行号槽上限：几千行的代码块在聊天里已是异常，多生成几千个 span 不划算 */
const GUTTER_MAX_LINES = 2000
const gutterLines = computed(() =>
  Math.min(props.block.lines, GUTTER_MAX_LINES) > 0
    ? Array.from({ length: Math.min(props.block.lines, GUTTER_MAX_LINES) }, (_, index) => index + 1)
    : [],
)

const metaText = computed(() => {
  const lines = t('omp.rawOutputLines', { n: props.block.lines })
  return props.block.bytes > 0 ? `${lines} · ${formatFileSize(props.block.bytes)}` : lines
})

/** 展开后正文最高高度：再长的块也只滚一屏，不把整条消息撑到几屏高 */
const bodyId = `md-code-${Math.random().toString(36).slice(2, 9)}`

async function copyCode(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.block.code)
    toast(t('message.copyOk'), { type: 'success' })
  } catch {
    toast(t('message.copyFail'), { type: 'warning' })
  }
}
</script>

<template>
  <div class="code-block" :class="{ 'is-collapsed': collapsed, 'is-wrap': wrap }">
    <div class="code-block-head">
      <button
        type="button"
        class="code-block-caret"
        :aria-expanded="!collapsed"
        :aria-controls="bodyId"
        :aria-label="collapsed ? t('omp.codeBlockExpand') : t('omp.codeBlockCollapse')"
        :title="collapsed ? t('omp.codeBlockExpand') : t('omp.codeBlockCollapse')"
        @click="toggleCollapsed"
      >
        <MyIcon :name="collapsed ? 'ChevronRight' : 'ChevronDown'" />
      </button>
      <span class="code-block-dot" :data-dot="block.dot" aria-hidden="true" />
      <span class="code-block-lang">{{ block.label }}</span>
      <span class="code-block-meta">{{ metaText }}</span>
      <span class="code-block-tools">
        <button
          type="button"
          class="code-block-btn"
          :class="{ 'is-on': wrap }"
          :aria-pressed="wrap"
          :aria-label="t('omp.codeBlockWrap')"
          :title="t('omp.codeBlockWrap')"
          @click="wrap = !wrap"
        >
          <MyIcon name="Fold" />
        </button>
        <button
          type="button"
          class="code-block-btn"
          :aria-label="t('omp.copyRawOutput')"
          :title="t('omp.copyRawOutput')"
          @click="copyCode"
        >
          <MyIcon name="CopyDocument" />
        </button>
      </span>
    </div>

    <!-- 收起时用 v-show 保住 aria-controls 指向的 id，但正文内部整棵不建：
         折叠态下重建上千个行号 span 和一次 highlighted 重解析纯属白做 -->
    <div v-show="!collapsed" :id="bodyId" class="code-block-body">
      <template v-if="!collapsed">
        <!-- 行号槽：与正文同行高，横向滚动时吸附在左侧；换行模式下隐藏（换行后对不齐） -->
        <div v-if="!wrap && gutterLines.length" class="code-block-gutter" aria-hidden="true">
          <span v-for="n in gutterLines" :key="n">{{ n }}</span>
        </div>
        <pre class="code-block-pre"><code :class="block.language ? `hljs language-${block.language}` : 'hljs'" v-html="block.highlighted" /></pre>
      </template>
    </div>
  </div>
</template>

<style scoped lang="scss">
/* 代码块固定深底（hljs github-dark 的 #0d1117），深浅主题下都可读 */
.code-block {
  margin: 0 0 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: #0d1117;
  overflow: hidden;
}

/* 标题栏：比正文略亮的深色带，视觉上与代码区分开（VS Code 标题栏的做法） */
.code-block-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 30px;
  padding: 0 $space-2 0 $space-1;
  background: #161b22;
  font-size: $fs-xs;
  color: #8b949e;
}

.code-block-caret,
.code-block-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: #8b949e;
  font-size: 13px;
  cursor: pointer;

  &:hover {
    background: #21262d;
    color: #c9d1d9;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
}

.code-block-btn.is-on {
  color: var(--accent);
}

/* 语言色点：按语言族上色，一眼区分 ts / py / json */
.code-block-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #8b949e;

  &[data-dot='blue'] { background: #79c0ff; }
  &[data-dot='green'] { background: #7ee787; }
  &[data-dot='yellow'] { background: #f2cc60; }
  &[data-dot='orange'] { background: #ffa657; }
  &[data-dot='red'] { background: #ff7b72; }
  &[data-dot='purple'] { background: #d2a8ff; }
  &[data-dot='cyan'] { background: #56d4dd; }
}

.code-block-lang {
  font-family: $font-mono;
  font-weight: 600;
  color: #c9d1d9;
}

.code-block-meta {
  font-family: $font-mono;
  color: #6e7681;
}

.code-block-tools {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}

/* 收起时标题栏按钮仍可达（复制/换行照样生效），正文不建 DOM */
.code-block-body {
  display: flex;
  max-height: 420px;
  overflow: auto;
}

/* 行号槽：与正文同一 line-height 与纵向内边距，逐行对齐；横向滚动时吸附左侧 */
.code-block-gutter {
  position: sticky;
  left: 0;
  z-index: 1;
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  padding: $space-3 $space-2 $space-3 $space-3;
  border-right: 1px solid #21262d;
  background: #0d1117;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  color: #484f58;
  text-align: right;
  user-select: none;
}

.code-block-pre {
  flex: 1;
  min-width: 0;
  margin: 0;
  padding: $space-3;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  color: #c9d1d9;
  white-space: pre;

  :deep(code) {
    padding: 0;
    border: none;
    border-radius: 0;
    background: transparent;
    font-family: inherit;
    font-size: inherit;
    color: inherit;
    /* hljs 主题给 code.hljs 加了 overflow-x:auto，会在行号槽之外多出一层
       横向滚动条；横向滚动统一交给 .code-block-body，吸附的槽才跟着走 */
    overflow: visible;
  }
}

/* 换行模式：行号槽与换行后的行不再一一对应，索性隐藏 */
.code-block.is-wrap .code-block-pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
