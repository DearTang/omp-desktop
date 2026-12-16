<script setup lang="ts">
/**
 * 助手消息 Markdown 渲染：流式增量下 120ms 防抖重渲染；
 * 历史恢复的消息一次性完整出现（debounceMs=0），跳过防抖立即渲染，加快打开速度。
 *
 * 渲染结果按「正文段 / 代码块段」交替（见 splitMarkdown）：正文走 v-html，
 * 代码块交给 MarkdownCodeBlock 渲染成编辑器式外壳——长短块观感统一，
 * 复制/换行/折叠也才有地方挂。
 *
 * **超长正文默认折叠**：工具输出有落盘兜底，正文没有——把几百行 grep/read
 * 输出原样粘进回复时（实测单条 21k 字符），markdown 会把它当普通段落铺开，
 * 整条回答被顶出视野且无从收起。代码块有折叠，正文此前没有，是同一类噪音的漏网路径。
 */
import { computed, ref, shallowRef, watch, onBeforeUnmount } from 'vue'
import { openExternalUrl, openInApp, readImageFile } from '@/api/omp/commands'
import { toast, MyIcon } from '@/components/MyUI'
import AppImageViewer from '@/components/AppImageViewer.vue'
import { useI18n } from 'vue-i18n'
import { renderMarkdown, isSvgChartSegment, type MarkdownSegment } from '@/services/omp/markdown'
import { numberPlanSegments, PLAN_BLOCK_ATTR, type NumberedSegment } from '@/services/omp/plan-annotations'
import { FILE_PREVIEW_OPEN_EVENT } from '@/services/omp/file-tree'
import MarkdownCodeBlock from './MarkdownCodeBlock.vue'
import SvgChartBlock from './SvgChartBlock.vue'

/**
 * 本地图片 data URL 缓存（按解析后的绝对路径缓存，限制 60 条防内存无限增长）。
 * 流式渲染每 120ms 重建 HTML 段，缓存可避免重复经 IPC 读同一张本地截图。
 */
const LOCAL_IMAGE_CACHE_LIMIT = 60
const localImageCache = new Map<string, string>()

function cacheLocalImage(path: string, dataUrl: string): void {
  if (localImageCache.size >= LOCAL_IMAGE_CACHE_LIMIT) {
    const oldest = localImageCache.keys().next().value
    if (oldest !== undefined) localImageCache.delete(oldest)
  }
  localImageCache.set(path, dataUrl)
}

function resolveLocalImagePath(src: string, cwd: string): string {
  const trimmed = src.trim()
  if (!trimmed || /^(?:data:|https?:|blob:)/i.test(trimmed)) return ''
  let raw = trimmed
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '')
    if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1)
  }
  try {
    raw = decodeURIComponent(raw)
  } catch {
    // 非法百分号编码保持原样，交给后端报错
  }
  // `X:` 是 Windows 盘符而不是协议：`F:/tmp/a.png` 与 `C:\pics\a.jpg`（markdown-it
  // 把反斜杠写成 `%5C`，所以必须解码后再判）都要落到下面的本地路径分支
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw)) return ''
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) return raw
  const base = cwd.trim()
  if (!base) return ''
  const rel = raw.replace(/^\.[\\/]/, '')
  return `${base.replace(/[\\/]+$/, '')}/${rel}`
}

const { t } = useI18n()

const props = withDefaults(
  defineProps<{
    text: string
    debounceMs?: number
    streaming?: boolean
    force?: boolean | null
    /** 计划正文块可点（写批注）。默认关：普通回复与手机端不需要这笔注入开销 */
    annotatable?: boolean
    /** 已写过批注的块序号（用于高亮） */
    notedBlocks?: number[]
    /** 长文默认折叠。文件阅读视图与计划消息关掉它 */
    foldLongText?: boolean
    /** 当前会话工作区目录（用于解析 Markdown 中的相对路径本地截图） */
    cwd?: string
    /** 远程会话：禁止把服务器路径交给本机默认程序或本地读图命令 */
    remoteSession?: boolean
    /** 虚拟滚动恢复的手动折叠选择 */
    controlledCollapsed?: { collapsed: boolean; userToggled: boolean }
  }>(),
  {
    debounceMs: 120,
    streaming: false,
    // 显式 undefined 而非留空：withDefaults 里不写这个键时 Vue 用 prop 类型的
    // 布尔推断（default: false），于是「没传 force」会变成 force=false，
    // `?? collapsed.value` 永远走不到，每段长正文都被强行展开。
    force: undefined,
    annotatable: false,
    notedBlocks: () => [],
    foldLongText: true,
    cwd: '',
    remoteSession: false,
  },
)

const emit = defineEmits<{
  'plan-block-click': [block: number, excerpt: string]
  'collapse-change': [state: { collapsed: boolean; userToggled: boolean }]
}>()

const segments = ref<MarkdownSegment[]>([])

/**
 * 块编号：只在可批注时重建 DOM 注入 `data-plan-block`（见 plan-annotations）。
 * 不可批注时原样透传——长会话里为每条消息付一次序列化不划算。
 */
const numbered = computed<{ items: NumberedSegment[]; excerpts: Map<number, string> }>(() => {
  if (!props.annotatable) {
    return { items: segments.value.map((segment) => ({ segment, block: null })), excerpts: new Map() }
  }
  return numberPlanSegments(segments.value, new Set(props.notedBlocks))
})

/** 可批注块的正文摘录：点击时随事件交给宿主（宿主据此填批注条目） */
const blockExcerpts = computed(() => numbered.value.excerpts)

/**
 * 超长纯正文折叠阈值（仅衡量剥除代码块与 SVG 后的散文部分）：
 * 代码块有独立的 12 行折叠外壳，SVG 会渲染为图形，二者不应把普通回答拖进整条折叠。
 * 阈值只兜底真正刷屏的超长裸日志/原始输出，不再误伤常规深度问答。
 */
const LONG_TEXT_CHARS = 8000
const LONG_TEXT_LINES = 120
/** 折叠态仅渲染前 2 个分段作为首部预览，既直接露出结论，又省去海量刷屏 DOM 建树 */
const COLLAPSED_PREVIEW_SEGMENTS = 2

const collapsed = ref(false)
const userToggled = ref(false)
watch(() => props.controlledCollapsed, (state) => {
  if (!state) return
  collapsed.value = state.collapsed
  userToggled.value = state.userToggled
}, { immediate: true })

/**
 * 围栏代码块剥离（含流式未闭合的那一段）。
 * 两个都要认：```` ``` ```` 与 `~~~`；未闭合的围栏一路吃到结尾。
 */
const FENCE_RE = /^(?:[ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\1[^\n]*(?:\n|$)|$)/gm
function stripCodeFences(text: string): string {
  return text.includes('```') || text.includes('~~~') ? text.replace(FENCE_RE, '') : text
}

const proseOutsideFences = computed(() => stripCodeFences(props.text))

const isLong = computed(() => {
  if (!props.foldLongText) return false
  const prose = proseOutsideFences.value
  if (prose.length > LONG_TEXT_CHARS) return true
  let lines = 1
  for (let i = 0; i < prose.length; i += 1) {
    if (prose.charCodeAt(i) === 10) {
      lines += 1
      if (lines > LONG_TEXT_LINES) return true
    }
  }
  return false
})

/**
 * 实施计划 / 审查报告 / 分节问答这类**结构化长文**默认不折叠：
 * - 含 1~3 级标题且伴随列表或表格行；或
 * - 含至少 2 个 1~3 级标题（清晰分节的说明与解答）。
 */
const STRUCTURED_LIST_RE = /^[ \t]*(?:[-*+][ \t]+\S|\d+[.)][ \t]+\S|\|[^\n]*\|)/m
const STRUCTURED_HEADING_RE = /^#{1,3}[ \t]+\S/gm
function isStructuredDoc(outside: string): boolean {
  const headings = outside.match(STRUCTURED_HEADING_RE)
  if (!headings || headings.length === 0) return false
  if (headings.length >= 2) return true
  return STRUCTURED_LIST_RE.test(outside)
}

watch(
  [proseOutsideFences, isLong],
  () => {
    if (!userToggled.value) collapsed.value = isLong.value && !isStructuredDoc(proseOutsideFences.value)
  },
  { immediate: true },
)

const isCollapsedPreview = computed(() => isLong.value && effectiveCollapsed.value)
const visibleItems = computed(() =>
  isCollapsedPreview.value ? numbered.value.items.slice(0, COLLAPSED_PREVIEW_SEGMENTS) : numbered.value.items,
)

/* ---------- 正文图片点击放大预览 ---------- */
const rootRef = ref<HTMLElement | null>(null)
const imagePreviewOpen = ref(false)
const imagePreviewUrls = ref<string[]>([])
const imagePreviewIndex = ref(0)
const imagePreviewTrigger = shallowRef<HTMLElement | null>(null)

/**
 * 消息流的「全部展开 / 全部折叠」下压值。ownForce 是本地覆盖：用户手动点过
 * 某一处之后，这一处就脱离全局控制（ownForce 变 null）。
 *
 * 用普通 prop 而非 defineModel：值只由消息流单向持有，回写没有意义；
 * 而且 force 并不在 defineProps 的类型里，defineModel 读不到它（恒为 undefined），
 * `?? collapsed.value` 于是恒成立——全局折叠会静默失效。
 */
const ownForce = ref<boolean | null | undefined>(undefined)
const effectiveCollapsed = computed(() => {
  // props.force 与 ToolCard 同义（true = 全部展开），而这里要的是**折叠**值，
  // 所以必须取反：不取反的话按「全部折叠」正文反而铺开，与工具卡方向相反。
  // null/undefined 原样透传，让下面的 `?? collapsed.value` 继续兜底。
  const external = props.force === null || props.force === undefined ? null : !props.force
  const forced = ownForce.value !== undefined ? ownForce.value : external
  return forced ?? collapsed.value
})

/**
 * 手动切换。先退出强制态（否则「全部展开」之后点某一段收不起来），
 * 再按**当前可见态**翻转：`force` 覆盖期间 collapsed 可能与界面相反
 * （collapsed=false 而 force 让它显示为折叠），按 `!collapsed` 翻的结果与
 * 用户预期相反——点一下看着像没反应。
 */
function toggleCollapsed(): void {
  const wasCollapsed = effectiveCollapsed.value
  ownForce.value = null
  userToggled.value = true
  collapsed.value = !wasCollapsed
  emit('collapse-change', { collapsed: collapsed.value, userToggled: true })
}

let timer: ReturnType<typeof setTimeout> | null = null

/**
 * 渲染代数：异步渲染（`renderMarkdown` 首次要加载渲染器）晚到时不能覆盖更新的正文。
 *
 * 两种真实路径：流式期间 120ms 防抖赶不上新分片；以及**切换会话**时消息流是单实例
 * 复用，`hist-N` 这类历史 id 在两个会话里必然重名（`mergeHistoryPage` 合成），
 * Vue 会复用行实例——旧会话那次渲染晚到，就把上一个会话的正文贴在了新会话的行上。
 */
let renderGeneration = 0

/**
 * 将 Markdown HTML 段中的本地图片路径经 `readImageFile` 转为 data URL。
 * 远程会话跳过（不读本机磁盘）。读不到或内容非法时换成明确占位——保留原节点
 * 只会让 webview 去请求 `F:…` 这个不存在的相对地址，用户看到的仍是一张破图，
 * 点开查看器才报「图片加载失败」。
 */
async function resolveSegmentImages(
  rendered: MarkdownSegment[],
  generation: number,
): Promise<MarkdownSegment[]> {
  if (props.remoteSession || typeof DOMParser === 'undefined') return rendered
  if (!rendered.some((seg) => seg.kind === 'html' && seg.html.includes('<img'))) return rendered
  const cwd = props.cwd || ''
  const next: MarkdownSegment[] = []
  let changed = false
  for (const seg of rendered) {
    if (seg.kind !== 'html' || !seg.html.includes('<img')) {
      next.push(seg)
      continue
    }
    const doc = new DOMParser().parseFromString(seg.html, 'text/html')
    const imgs = Array.from(doc.body.querySelectorAll('img'))
    let segChanged = false
    for (const img of imgs) {
      const rawSrc = img.getAttribute('src') ?? ''
      const localPath = resolveLocalImagePath(rawSrc, cwd)
      if (!localPath) continue
      let dataUrl = localImageCache.get(localPath)
      if (!dataUrl) {
        try {
          const file = await readImageFile(localPath)
          if (generation !== renderGeneration) return rendered
          dataUrl = `data:${file.mimeType};base64,${file.data}`
          cacheLocalImage(localPath, dataUrl)
        } catch (error) {
          if (generation !== renderGeneration) return rendered
          const reason = error instanceof Error ? error.message : String(error)
          const placeholder = doc.createElement('span')
          placeholder.className = 'local-image-error'
          placeholder.setAttribute('data-local-src', localPath)
          placeholder.setAttribute('title', localPath)
          placeholder.textContent = t('omp.localImageLoadFailed', { reason })
          img.replaceWith(placeholder)
          segChanged = true
          continue
        }
      }
      img.setAttribute('src', dataUrl)
      img.setAttribute('data-local-src', localPath)
      segChanged = true
    }
    if (segChanged) {
      changed = true
      next.push({ kind: 'html', html: doc.body.innerHTML })
    } else {
      next.push(seg)
    }
  }
  return changed ? next : rendered
}

function render(text: string) {
  const generation = ++renderGeneration
  void renderMarkdown(text)
    .then(async (rendered) => {
      if (generation !== renderGeneration) return
      // 先读本地图片再写入 DOM：原始 `F:/...` src 一旦进 DOM，webview 会按相对地址请求一次
      // 并触发假的资源加载失败（同时闪一张破图）；读图失败直接以占位节点出场。
      const hydrated = await resolveSegmentImages(rendered, generation)
      if (generation !== renderGeneration) return
      segments.value = hydrated
    })
    .catch(() => {
      if (generation !== renderGeneration) return
      // 渲染器加载失败：退化为转义纯文本，内容至少不丢（也不留 unhandled rejection）
      const escape = document.createElement('div')
      escape.textContent = text
      segments.value = [{ kind: 'html', html: escape.innerHTML }]
    })
}

/**
 * 按文本长度自适应防抖：长消息整条重解析的成本随长度走，120ms 一刀切会让
 * 超长回复的流式渲染挤占主线程；超过阈值后拉长间隔，肉眼仍是"持续在出字"。
 */
function debounceFor(text: string): number {
  if (props.debounceMs <= 0) return 0
  if (text.length > 200_000) return 800
  if (text.length > 60_000) return 400
  return props.debounceMs
}

watch(
  () => props.text,
  (text) => {
    if (timer) clearTimeout(timer)
    const delay = debounceFor(text)
    if (delay <= 0) {
      render(text)
      return
    }
    timer = setTimeout(() => {
      timer = null
      render(text)
    }, delay)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  // 卸载后清掉挂起的防抖：不再触发已卸载组件的渲染
  if (timer) clearTimeout(timer)
})

/**
 * v-html 段内的链接与路径点击委托：
 * - `<a href>`：webview 里 target=_blank 不会唤起系统浏览器，统一改走 Rust
 *   open_url（http/https 白名单 → 默认浏览器）；
 * - `<a data-open-path>`：markdown.ts 识别出的明确路径 → **Ctrl/Cmd + 左键**才
 *   在系统文件管理器里打开所在文件夹（文件被选中，目录直接打开）。正文里路径
 *   密度远高于链接，单击即开会把选字、滚动时的误触变成弹窗（用户 2026-10-27
 *   要求改为组合键）。不再用默认程序打开文件本身：点路径的意图是「找到它」，
 *   不是「运行它」。
 * - `[data-plan-block]`（可批注的计划正文）：点块 → 通知宿主加一条批注。
 */
function onContentClick(event: MouseEvent) {
  const target = event.target as HTMLElement
  // 点击助手正文图片：拉起统一的大图预览器（排除 SVG 卡片内部的按钮与图）
  const img = target.closest('.message-prose img')
  if (img instanceof HTMLImageElement && img.src) {
    const allImgs = Array.from(rootRef.value?.querySelectorAll<HTMLImageElement>('.message-prose img') ?? []).filter(
      (node) => Boolean(node.src),
    )
    const urls = allImgs.map((node) => node.src)
    const idx = allImgs.indexOf(img)
    if (urls.length) {
      imagePreviewUrls.value = urls
      imagePreviewIndex.value = idx >= 0 ? idx : 0
      imagePreviewTrigger.value = img
      imagePreviewOpen.value = true
      return
    }
  }
  const anchor = target.closest('a')
  if (!anchor) {
    if (props.annotatable) onPlanBlockClick(event)
    return
  }
  const href = anchor.getAttribute('href')
  const path = anchor.getAttribute('data-open-path')
  if (!href && !path) return
  // 普通单击路径不做事也不拦截：没有默认行为可拦。计划正文里则交回块点击，
  // 否则落在路径上的那一下既不开文件也加不了批注（等于点空了）。
  if (path && !href && !event.ctrlKey && !event.metaKey) {
    if (props.annotatable) onPlanBlockClick(event)
    return
  }
  event.preventDefault()
  if (href) {
    void openExternalUrl(href).catch(() => {
      // 协议被 Rust 侧拒绝（非 http/https）或系统调用失败：无兜底动作，提示即可
      toast(t('omp.openFailed'), { type: 'warning' })
    })
    return
  }
  if (props.remoteSession) {
    toast(t('omp.remoteDev.openWithLocalOnly'), { type: 'info' })
    return
  }
  void openInApp('explorer', path!).catch((error: unknown) => {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'warning' })
  })
}

/**
 * 双击路径 → 在右侧详情窗口的「项目文件」里打开预览。
 *
 * 单击路径必须保持无动作：正文路径密度远高于链接，单击即跳会让滚动、选字时
 * 的误触变成弹面板（Ctrl/Cmd + 单击打开文件夹是既有约定）。双击由工作台
 * 统一处理：它持有当前会话的工作区与副窗口状态，正文组件拿不到 tabId。
 *
 * detail 带行号：`path:12` / `path:12-34` 由 markdown.ts 拆成属性，预览据此
 * 滚动定位；没有行号时 line / endLine 都是 0。
 */
function onContentDblClick(event: MouseEvent): void {
  const anchor = (event.target as HTMLElement).closest('a[data-open-path]')
  if (!anchor) return
  const path = anchor.getAttribute('data-open-path')
  if (!path) return
  event.preventDefault()
  const line = Number(anchor.getAttribute('data-open-line') ?? 0)
  const endLine = Number(anchor.getAttribute('data-open-end-line') ?? 0)
  window.dispatchEvent(
    new CustomEvent(FILE_PREVIEW_OPEN_EVENT, {
      detail: {
        path,
        line: Number.isSafeInteger(line) && line > 0 ? line : 0,
        endLine: Number.isSafeInteger(endLine) && endLine > 0 ? endLine : 0,
      },
    }),
  )
}

/**
 * 计划块点击 → 写批注。
 *
 * 有选区时**放行不拦**：用户在选字复制/核对，这时弹批注就是在抢操作
 * （与输入框方向键不劫持选区的同一条原则）。链接已在调用方优先判定，不会被吞。
 */
function onPlanBlockClick(event: MouseEvent) {
  const selection = window.getSelection()
  if (selection && selection.toString().trim() && !selection.isCollapsed) return
  const hit = (event.target as HTMLElement).closest(`[${PLAN_BLOCK_ATTR}]`)
  if (!hit) return
  const block = Number(hit.getAttribute(PLAN_BLOCK_ATTR))
  if (!Number.isSafeInteger(block) || block <= 0) return
  emit('plan-block-click', block, blockExcerpts.value.get(block) ?? '')
}
</script>

<template>
  <div
    ref="rootRef"
    class="message-markdown"
    :class="{ annotatable: props.annotatable, 'is-collapsed-preview': isCollapsedPreview }"
    data-testid="message-markdown"
    @click="onContentClick"
    @dblclick="onContentDblClick"
  >
    <div class="message-markdown-body" :class="{ 'is-preview': isCollapsedPreview }">
      <template v-for="(item, index) in visibleItems" :key="index">
        <div
          v-if="item.segment.kind === 'html'"
          class="message-prose markdown-body"
          :class="{
            'is-first': index === 0,
            'is-last': index === visibleItems.length - 1,
            'is-caret': !isCollapsedPreview && props.streaming && index === segments.length - 1,
          }"
          v-html="item.segment.html"
        />
        <div
          v-else-if="item.segment.kind === 'code' && item.block !== null"
          class="code-segment"
          :class="{ 'is-noted': notedBlocks.includes(item.block) }"
          :data-plan-block="item.block"
        >
          <SvgChartBlock v-if="isSvgChartSegment(item.segment)" :block="item.segment" />
          <MarkdownCodeBlock v-else :block="item.segment" />
        </div>
        <template v-else-if="item.segment.kind === 'code'">
          <SvgChartBlock v-if="isSvgChartSegment(item.segment)" :block="item.segment" />
          <MarkdownCodeBlock v-else :block="item.segment" />
        </template>
      </template>
      <div v-if="isCollapsedPreview" class="long-text-fade" aria-hidden="true" />
    </div>
    <!-- 超长正文：折叠态保留首部预览 + 底部展开按钮；展开态提供收起抓手 -->
    <button
      v-if="isCollapsedPreview"
      type="button"
      class="long-text-toggle"
      :aria-expanded="false"
      @click.stop="toggleCollapsed"
    >
      <MyIcon name="ArrowRight" />
      <span>{{ t('omp.longTextCollapsed', { n: segments.length }) }}</span>
    </button>
    <button
      v-if="isLong && !effectiveCollapsed"
      type="button"
      class="long-text-toggle is-collapse"
      :aria-expanded="true"
      @click.stop="toggleCollapsed"
    >
      <MyIcon name="ArrowDown" />
      <span>{{ t('omp.longTextCollapse') }}</span>
    </button>
    <AppImageViewer
      v-if="imagePreviewOpen && imagePreviewUrls.length"
      :urls="imagePreviewUrls"
      :initial-index="imagePreviewIndex"
      :opener="imagePreviewTrigger"
      @close="imagePreviewOpen = false"
    />
  </div>
</template>

<style scoped lang="scss">
/* 助手正文排版：纯文本流观感（对齐 ZCode transcript），宽松行距 + 克制的块级元素样式。
 * 数值口径取自 ZCode 实测（app.asar 内 renderer chunk）：
 *   正文 text-ui-base 14px / leading-[1.75] / tracking-wide
 *   标题 mt-6 mb-4，行内代码 12px，代码块 my-4，引用 my-4 pl-3，列表 my-3 pl-5 */
.message-markdown {
  font-size: $fs-md;
  line-height: 1.75;
  /* ZCode 正文带 tracking-wide：13px 中文不加字距会显挤，14px 配 0.025em 才够松 */
  letter-spacing: 0.025em;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

/* 流式光标：挂在**最后一个块级子元素**内部，而不是容器上。
 * 容器的子节点是 markdown 出来的块级元素（<p> / <ul> / <pre>…），::after 若作为
 * 容器的子盒排在块级兄弟之后，会被匿名块盒包住——渲染成文字下方**另起一行**的
 * 孤立光标，还多出一行高度。挂到 :last-child 内部才落在正文末尾。
 * 必须经 :deep()：子节点是 v-html 出来的，不带本组件作用域属性，直接写
 * `> :last-child` 会被编译成 `:last-child[data-v]` 而永远匹配不到。 */
.message-prose.is-caret > :deep(*:last-child)::after {
  content: '';
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 2px;
  vertical-align: text-bottom;
  background: var(--accent);
  animation: motion-blink 1s step-end infinite;
}

/* 正文段的所有块级规则都收在这里，不挂在 .message-markdown 上：
 * 父组件的 :deep() 会一路伸进**后代**的 DOM，挂在 .message-markdown 上的
 * :deep(pre) 会命中 MarkdownCodeBlock 内部的 <pre>/<code>。段与代码块是兄弟节点，
 * 隔着这一层包裹就够不着了。段内是 v-html 出来的节点、不带本组件作用域属性，
 * 所以每条规则仍要带 :deep()。
 *
 * 与正文字体风格（mweb-themes）的分工：下面这些是**结构规则**（留白、字号、
 * 行高、光标、代码块外壳），外部主题不该改；而标题/加粗/表头/行内代码的**配色**
 * 归主题管（默认 system = 不着色，与引入主题能力之前一致）。因此配色规则集中
 * 在文件末尾的「可被主题覆盖的配色」一节，且一律不写 !important——主题的
 * `.markdown-body h2 {color:#xxx}` 与它们同级，后注入的 <style> 在文档流末尾
 * 自然胜出，切换主题即刻生效，切回 system 又回到这里的基线。 */
.message-prose {
  /* 容器级结构复位：主题 CSS 的根级 `.markdown-body { … }` 块会带
   * max-width / margin / padding / font-size / background 这些**页面级**属性，
   * 直接落到正文段容器上——正文被压成 760px 窄列居中、四周多出一圈留白、
   * 深浅底色与界面外壳打架（实测 29/31 套主题的根块都带这几项）。
   *
   * 这里逐项复位成「由正文段自己决定」：宽度与留白归外壳（消息列宽），
   * 字号与行高归应用（$fs-* 阶梯 + --fs-scale 缩放），底色归界面。
   * 主题要管的只有**配色**——那是下一节的事。
   *
   * 必须写在 .message-prose 自身（不是 :deep）：`:deep()` 只影响后代，
   * 管不到容器自己被主题的根级规则改掉。
   *
   * 这些声明带 !important：主题的根块里确实有 !important（mweb-vue 的
   * `margin:0 auto!important`），同优先级下靠特异性决胜——本规则是 scoped
   * （0,2,0）压得住主题的（0,1,0），但双方都带 !important 时才比特异性，
   * 少了它主题的 !important 会赢。这里是「应用的结构压过主题的结构」，
   * 与配色基线（不许 !important，主题要能翻过身）是相反的方向。
   */
  max-width: none !important;
  min-width: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  font-size: inherit !important;
  line-height: inherit !important;
  letter-spacing: inherit !important;
  font-weight: inherit !important;
  text-align: inherit !important;
  background: none !important;
  background-color: transparent !important;
  background-image: none !important;
  word-break: normal !important;
  overflow-x: visible !important;

  &.is-first :deep(> *:first-child) {
    margin-top: 0;
  }

  &.is-last :deep(> *:last-child) {
    margin-bottom: 0;
  }

  :deep(p) {
    margin: 0 0 $space-3;
  }

  :deep(h1),
  :deep(h2),
  :deep(h3),
  :deep(h4),
  :deep(h5),
  :deep(h6) {
    margin: $space-6 0 $space-4;
    font-weight: 600;
    line-height: 1.4;
  }

  :deep(h1) {
    font-size: 1.3em;
  }

  :deep(h2) {
    font-size: 1.15em;
  }

  :deep(h3),
  :deep(h4),
  :deep(h5),
  :deep(h6) {
    font-size: 1em;
  }

  :deep(ul),
  :deep(ol) {
    margin: 0 0 $space-3;
    padding-left: $space-5;
  }

  :deep(li) {
    margin: $space-1 0;
  }

  /* 行内代码：等宽 + 淡底小胶囊（ZCode 同款：只底色不描边）。
     底色归主题管（见文件末尾「可被主题覆盖的配色」），这里只留等宽与字号。 */
  :deep(code) {
    padding: 2px 6px;
    border-radius: $radius-sm;
    font-family: $font-mono;
    font-size: $fs-xs;
  }

  /* 兜底：没被切段取走的 <pre>（引用 / 列表项里的缩进代码块）仍要有代码块观感。
     code 要一并压掉 hljs 主题给的 overflow-x:auto，否则 pre 和 code 各有一层
     横向滚动条——与 MarkdownCodeBlock 里的同名处理是同一个坑。 */
  :deep(pre) {
    margin: 0 0 $space-4;
    padding: $space-3;
    border: 1px solid var(--border-subtle);
    border-radius: $radius-md;
    background: #0d1117;
    overflow-x: auto;
    line-height: 1.6;

    code {
      display: block;
      padding: 0;
      border: none;
      border-radius: 0;
      background: transparent;
      font-size: $fs-xs;
      line-height: inherit;
      color: #c9d1d9;
      white-space: pre;
      overflow: visible;
    }
  }

  :deep(blockquote) {
    margin: 0 0 $space-4;
    padding: 0 0 0 $space-3;
    border-left: 2px solid var(--border-strong);
    color: var(--text-secondary);
  }

  /* `:::` 指令块（语法对齐 omp）：提示块 = 左侧色条 + 标题 + 正文；details = 可折叠容器 */
  :deep(.md-block) {
    margin: 0 0 $space-4;
    padding: $space-2 $space-3;
    border: 1px solid var(--border-subtle);
    border-left: 3px solid var(--text-tertiary);
    border-radius: $radius-md;
    background: var(--bg-elevated);

    /* 块内最后一个元素不再带底边距，免得容器下方空出一截 */
    > :last-child {
      margin-bottom: 0;
    }
  }

  :deep(.md-block__title) {
    margin-bottom: $space-1;
    color: var(--text-primary);
    font-weight: 600;
  }

  :deep(.md-block--tip),
  :deep(.md-block--insight) {
    border-left-color: var(--success);
  }

  :deep(.md-block--warning),
  :deep(.md-block--caution) {
    border-left-color: var(--warning);
  }

  :deep(.md-block--important) {
    border-left-color: var(--accent);
  }

  :deep(.md-block--details) {
    padding: 0;
    border-left-width: 2px;
    background: transparent;

    > summary {
      padding: $space-2 $space-3;
      color: var(--text-primary);
      font-weight: 600;
      cursor: pointer;
    }

    > :not(summary) {
      margin-left: $space-3;
      margin-right: $space-3;
    }
  }

  :deep(table) {
    margin: 0 0 $space-3;
    border-collapse: collapse;
    font-size: $fs-xs;
    max-width: 100%;
    display: block;
    overflow-x: auto;

    th,
    td {
      padding: $space-1 $space-2;
      border: 1px solid var(--border-subtle);
      text-align: left;
      vertical-align: top;
    }

    th {
      font-weight: 600;
      white-space: nowrap;
    }
  }

  :deep(a) {
    color: var(--accent);
    text-decoration: none;

    &:hover {
      text-decoration: underline;
    }
  }

  :deep(hr) {
    margin: $space-3 0;
    border: none;
    border-top: 1px solid var(--border-subtle);
  }

  :deep(img) {
    max-width: 100%;
    border-radius: $radius-md;
    cursor: zoom-in;
  }

  /* 本地图片读不到 / 内容非法时的就地占位：不再留破图，也不给一个点开才报错的入口 */
  :deep(.local-image-error) {
    display: inline-block;
    padding: $space-1 $space-2;
    border: 1px dashed var(--border-strong);
    border-radius: $radius-md;
    color: var(--text-secondary);
    font-size: $fs-sm;
    cursor: default;
  }
}

/* 计划批注：可点块在悬停时描一圈虚线，告诉用户「这一段能单独提意见」。
 * 属性由 plan-annotations 注入到 v-html 顶层元素上，不带本组件作用域属性，
 * 因此必须 :deep；已批注的块用实线 + 强调色区分「这条已经写过」。 */
.message-markdown.annotatable {
  :deep([data-plan-block]) {
    border-radius: $radius-sm;
    cursor: pointer;
    outline: 1px dashed transparent;
    outline-offset: 2px;

    &:hover {
      outline-color: var(--border-strong);
      background: var(--bg-surface);
    }

    &.is-noted {
      outline-color: var(--accent);
      outline-style: solid;
    }
  }
}

/* 代码段包装层：只承担批注锚点，不参与代码块自身的排版 */
.code-segment {
  border-radius: $radius-sm;
  outline: 1px dashed transparent;
  outline-offset: 2px;
  cursor: pointer;

  &:hover {
    outline-color: var(--border-strong);
  }

  &.is-noted {
    outline-color: var(--accent);
    outline-style: solid;
  }
}

.message-markdown-body.is-preview {
  position: relative;
  max-height: 260px;
  overflow: hidden;
}

.long-text-fade {
  position: absolute;
  inset: auto 0 0 0;
  height: 56px;
  pointer-events: none;
  background: linear-gradient(to bottom, transparent, var(--bg-base));
}

/* 超长正文的折叠条：首部预览下方的展开入口 / 展开态末尾的收起抓手 */
.long-text-toggle {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  margin: $space-2 0 0;
  padding: 2px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  font-size: $fs-xs;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--accent);
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* 展开态的收起按钮在正文末尾：靠下边距与正文拉开，不贴在最后一段后面 */
  &.is-collapse {
    margin: $space-3 0 0;
  }
}

/* 配色基线不在这里：它在 src/styles/prose-baseline.scss（全局 + :where()）。
 *
 * 原因是特异性：scoped 编译出来是 `.message-prose[data-v-xxx] h2`（0,2,1），
 * 压得住主题的 `.markdown-body h2`（0,1,1），选了主题也看不到标题变色——
 * 实测 dracula / lark / vue 三套全部被基线盖住。改用全局 :where() 基线
 * （0,0,0）后主题才真正翻得过身。 */
</style>
