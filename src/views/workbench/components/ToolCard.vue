<script setup lang="ts">
/**
 * 工具调用行（对齐 ZCode 终端式 transcript）：图标 + 随状态变化的动词文案（正在执行 → 已执行 /
 * 执行失败）+ 等宽摘要，单行折叠；右侧编辑行数 +N 与耗时，点击展开参数与输出。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useNow } from '@/composables/useNow'
import { useViewActive } from '@/composables/useViewActive'
import { MyIcon, MyTooltip } from '@/components/MyUI'
import AppImageViewer from '@/components/AppImageViewer.vue'
import type { BrowserDetailsView, ToolCallView } from '@/services/omp/transcript'
import type { ToolCollapseState } from '@/services/omp/transcript-collapse'
import { useImageSrcs } from '@/composables/useImageSrcs'
import { statusCssStyle, toolStatusSemantics } from '@/services/omp/status-semantics'
import TranscriptRawOutput from './TranscriptRawOutput.vue'

import { toolCategoryOf, type ToolCategory } from '@/services/omp/tool-category'
import { countSloppyAddedLines, extractEditInputPaths } from '@/services/omp/session-changes'

const props = withDefaults(
  defineProps<{
    tool: ToolCallView
    /**
     * 该会话当前是否在流式输出。区分「工具真的在跑」与「上次中断遗留的 running」：
     * 后者不会再变状态，不该继续走秒表（live 为假时时钟停摆，显示冻结在最后读数）。
     */
    live?: boolean
    /**
     * 折叠态初值（默认 false = 收起）。消息流给「最新一轮」传 true 让它在展开态起步，
     * 老轮次保持收起；只读一次，用户点过之后不再被影响。
     */
    defaultExpanded?: boolean
    /**
     * 「全部展开 / 全部折叠」下压值；null（默认）= 交给本卡自己的状态。
     * 单向 prop：值由消息流持有，本卡脱离全局控制时不回写（见 ownForce）。
     */
    force?: boolean | null
    remoteSession?: boolean
    /** 虚拟滚动恢复的用户选择；存在时优先于全局 force 与默认折叠 */
    controlledExpanded?: boolean
  }>(),
  {
    // 两个都必须显式写：Boolean 类型的可选 prop，Vue 在 withDefaults 里会按
    // 「未传即 false」推断。defaultExpanded 漏写与写 false 效果相同，但显式写出来
    // 是为了和 force 的 undefined 一并说明——后者漏写会让全局折叠永远不生效
    //（`?? ownExpanded` 走不到，因为 force 恒是 false 而不是空）。
    defaultExpanded: false,
    force: undefined,
    controlledExpanded: undefined,
    remoteSession: false,
  },
)
const emit = defineEmits<{ 'open-file': [path: string]; 'expanded-change': [expanded: boolean]; 'open-preview': [details: BrowserDetailsView] }>()
const { t } = useLocale()

/** 视图激活态：切走的视图被 keep-alive 缓存，卡片不该继续每秒跳动 */
const viewActive = useViewActive()

/** 只有「正在执行、没拿到最终耗时、且会话真在跑」的卡片需要时钟 */
const now = useNow(
  1000,
  () => viewActive.value && props.live !== false && props.tool.status === 'running' && typeof props.tool.durationMs !== 'number',
)

/**
 * 「全部展开 / 全部折叠」下压值。ownForce 是本地覆盖：手动点过这一处之后
 * 就脱离全局控制（ownForce 变 null）。
 *
 * 用普通 prop 而非 defineModel：值只由消息流单向持有；且 force 不在
 * defineProps 的类型里时 defineModel 读不到它（恒 undefined），全局折叠会静默失效。
 */
const ownForce = ref<boolean | null | undefined>(undefined)
/** 自身状态的初值取自 defaultExpanded（老轮次默认收起来），只读一次 */
const ownExpanded = ref(props.defaultExpanded)
const expanded = computed(() => {
  if (props.controlledExpanded !== undefined) return props.controlledExpanded
  const forced = ownForce.value !== undefined ? ownForce.value : props.force
  return forced ?? ownExpanded.value
})

/**
 * 手动切换。先退出强制态（否则「全部展开」之后点某一张收不起来），
 * 再按**当前可见态**翻转：`force` 覆盖期间 ownExpanded 可能与界面相反
 * （ownExpanded=false 而 force 让它显示为展开），按 `!ownExpanded` 翻的结果
 * 与用户预期相反——点一下看着像没反应。
 */
function toggleExpanded(): void {
  const wasExpanded = expanded.value
  ownForce.value = null
  ownExpanded.value = !wasExpanded
  emit('expanded-change', !wasExpanded)
}

/* ---------- 工具结果图片（read/inspect_image 读图、bash 终端图形、generate_image） ---------- */

/**
 * allowRemote: false —— 工具结果内容由模型/agent 决定，展开卡片即会请求任意远端 URL
 * （CSP 的 img-src 放行了 https:），可当作追踪像素/指纹探针。工具图来自本机 agent，
 * 只可能是 data: 或 blob 引用。消息图片不受此限（见 MessageRow）。
 */
const {
  urls: toolImageUrls,
  previewOpen,
  previewIndex,
  previewTrigger,
  openImagePreview,
} = useImageSrcs(() => props.tool.images, { allowRemote: false })

/** 解析后的参数对象（非 JSON 参数时为 null，退化为原文展示） */
const parsedArgs = computed<Record<string, unknown> | null>(() => {
  const args = props.tool.argsText.trim()
  if (!args) return null
  try {
    const parsed: unknown = JSON.parse(args)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // 非 JSON 参数：按原文展示
  }
  return null
})

const category = computed<ToolCategory>(() => toolCategoryOf(props.tool.name))

const CATEGORY_META: Record<ToolCategory, { icon: string; runningKey: string; doneKey: string }> = {
  terminal: { icon: 'Terminal', runningKey: 'omp.toolVerbExecRunning', doneKey: 'omp.toolVerbExecDone' },
  edit: { icon: 'EditPen', runningKey: 'omp.toolVerbWriteRunning', doneKey: 'omp.toolVerbWriteDone' },
  read: { icon: 'Document', runningKey: 'omp.toolVerbReadRunning', doneKey: 'omp.toolVerbReadDone' },
  search: { icon: 'Search', runningKey: 'omp.toolVerbSearchRunning', doneKey: 'omp.toolVerbSearchDone' },
  web: { icon: 'Globe', runningKey: 'omp.toolVerbWebRequest', doneKey: 'omp.toolVerbWebDone' },
  agent: { icon: 'Ai', runningKey: 'omp.toolVerbAgentRunning', doneKey: 'omp.toolVerbAgentDone' },
  other: { icon: 'Tools', runningKey: 'omp.toolVerbOtherRunning', doneKey: 'omp.toolVerbOtherDone' },
}

/**
 * 输出是「素材」而非「结论」——素材默认折叠，结论默认展开。
 *
 * 读文件 / 搜索 / 抓网页的输出是原料：几百行文件正文、成片的命中行、
 * 整页 HTML。摊开它们就是把消息流撑成几十屏，而用户多数只想知道「读到了什么、
 * 命中在哪几行」，那正是折叠条上的一行摘要。
 *
 * edit / terminal / agent 的输出是结论：diff 片段、命令退出码、子智能体产出，
 * 摊开才是用户点开这张卡的理由。other 一律按结论处理 —— 未知工具宁可多展开一次，
 * 也不该替用户猜「这个输出是原料」。
 *
 * 判据放在渲染层而不是 CATEGORY_RULES：分类是「工具是什么」，这里是「输出该怎么
 * 展示」，两件事会各自演进（加一类工具未必沿用同一种展示策略）。
 */
const contentIsMaterial = computed(() => {
  const kind = category.value
  return kind === 'read' || kind === 'search' || kind === 'web'
})

const categoryMeta = computed(() => CATEGORY_META[category.value])

/** 各类别最关心的参数字段 → 摘要（取第一个命中的字符串值） */
const HEADLINE_KEYS: Record<ToolCategory, string[]> = {
  terminal: ['command', 'cmd', 'script'],
  edit: ['file_path', 'filePath', 'path', 'filename', 'file'],
  read: ['file_path', 'filePath', 'path', 'pattern', 'glob', 'url'],
  search: ['query', 'pattern', 'q', 'search', 'path', 'glob'],
  web: ['url', 'uri', 'link', 'query', 'prompt'],
  agent: ['description', 'prompt', 'subagent_type', 'agent_type', 'task'],
  other: [],
}

function basename(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const name = normalized.split('/').filter(Boolean).pop() ?? ''
  return name || path
}

/**
 * ask 工具的问答回显：参数是问题清单、输出是答案清单，原先两边都是 JSON 原文——
 * 回看会话只知道「问过一次」，不知道问了什么、答了什么。这里解析成问答对
 * （对齐 omp TUI 把 AskToolDetails 渲染成 prose）；解析不出（形态漂移）回退
 * 原有的参数/输出块，信息不丢。
 */
interface AskPair {
  question: string
  answer: string
}

const isAskTool = computed(() => props.tool.name.toLowerCase() === 'ask')

const askPairs = computed<AskPair[] | null>(() => {
  if (!isAskTool.value) return null
  const parse = (text: string): Record<string, unknown> | null => {
    if (!text.trim()) return null
    try {
      const parsed: unknown = JSON.parse(text)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  const args = parse(props.tool.argsText)
  const result = parse(props.tool.output)
  if (!args) return null
  // 参数侧：多问 {questions:[{id,question}]} 或单问 {question}
  const rawQuestions = Array.isArray(args.questions) ? args.questions : args.question ? [args] : []
  const questions = rawQuestions
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object' && typeof (item as Record<string, unknown>).question === 'string')
    .map((item, index) => ({
      id: typeof item.id === 'string' ? item.id : String(index),
      question: item.question as string,
    }))
  if (!questions.length) return null
  // 输出侧：{answers:[{id,selectedOptions,customInput}]} 或 {results:[{question,selectedOptions,customInput}]}
  const answers = new Map<string, { selected: string[]; custom?: string }>()
  const collect = (entry: Record<string, unknown>) => {
    const selected = Array.isArray(entry.selectedOptions)
      ? entry.selectedOptions.filter((item): item is string => typeof item === 'string')
      : []
    const custom = typeof entry.customInput === 'string' ? entry.customInput : undefined
    const idFromQuestion = typeof entry.question === 'string' ? entry.question : ''
    const id = typeof entry.id === 'string' ? entry.id : idFromQuestion
    if (id) answers.set(id, { selected, custom })
  }
  const answersField = Array.isArray(result?.answers) ? result.answers : null
  const answerList = answersField ?? (Array.isArray(result?.results) ? result.results : [])
  for (const entry of answerList) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) collect(entry as Record<string, unknown>)
  }
  // 输出非空但解析不出任何答案（报错文本、`{error:…}`、形态漂移）→ 返回 null
  // 走原有的参数/输出块：问答回显只认「答案确实解析出来了」或「还没有输出」
  // （运行中 / 被取消）这两种情形，否则会把工具的真实错误信息整段换掉，
  // 用户看不到失败原因。
  if (props.tool.output.trim() !== '' && answers.size === 0) return null
  // 位置兜底只在答案侧**没有任何 id 域**时启用。
  //
  // 有 id 域时按键匹配、配不上就显示「未作答」：此时答案数组的顺序由 omp 决定
  // （按 id 排序），与问题数组的顺序不保证一致，按下标配对会把「问题 A 的答案」
  // 安到问题 B 上——静默的错误归属比「未作答」更糟。
  // 无 id 域（两侧都是裸数组、顺序天然一致）才允许按位置兜底。
  const hasAnswerIds = answerList.some(
    (entry) => !!entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).id === 'string',
  )
  return questions.map(({ id, question }, index) => {
    const positional = hasAnswerIds ? null : answerList[index]
    const positionalEntry =
      positional && typeof positional === 'object' && !Array.isArray(positional)
        ? (positional as Record<string, unknown>)
        : null
    const positionalAnswer = positionalEntry
      ? {
          selected: Array.isArray(positionalEntry.selectedOptions)
            ? positionalEntry.selectedOptions.filter((item): item is string => typeof item === 'string')
            : [],
          custom: typeof positionalEntry.customInput === 'string' ? positionalEntry.customInput : undefined,
        }
      : undefined
    const hit = answers.get(id) ?? answers.get(question) ?? positionalAnswer
    const answer = hit
      ? [hit.selected.join('、'), hit.custom].filter((part) => part && part.trim()).join(' ｜ ') || ''
      : ''
    return { question, answer }
  })
})


/** 单行摘要：类别相关字段优先，兜底第一个字符串值 / 参数原文。
  * 失败时改用输出首行错误摘要——收起态就得看出错在哪，不必展开翻原文
  * （对齐 opencode 失败行内联错误展示）。 */
/** 编辑类工具自由格式载荷（omp 19.5 默认 sloppy / apply_patch / hashline）里的目标文件列表 */
const editInputPaths = computed<string[]>(() => {
  if (category.value !== 'edit') return []
  const record = parsedArgs.value
  if (!record) return []
  let payload = ''
  if (typeof record.input === 'string') payload = record.input
  else if (typeof record.patch === 'string') payload = record.patch
  return payload ? extractEditInputPaths(payload) : []
})

const headline = computed(() => {
  // 失败优先：错误摘要必须压过一切类别摘要，否则 ask 之类的卡片收起时
  // 只看得到问题、看不到它挂了（与 opencode 失败行内联错误一致）
  if (props.tool.status === 'error') {
    const firstLine = props.tool.output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    if (firstLine) return firstLine.slice(0, 120)
  }
  // ask：收起态直接给首个问题——比类别字段摘要有用得多
  if (askPairs.value?.length) return askPairs.value[0].question.slice(0, 120)
  const args = props.tool.argsText.trim()
  if (!args) return ''
  const record = parsedArgs.value
  if (record) {
    for (const key of HEADLINE_KEYS[category.value]) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return basename(value).slice(0, 120)
    }
    if (editInputPaths.value.length > 0) {
      const first = basename(editInputPaths.value[0])
      const summary = editInputPaths.value.length > 1 ? `${first} (+${editInputPaths.value.length - 1})` : first
      return summary.slice(0, 120)
    }
    for (const value of Object.values(record)) {
      if (typeof value === 'string' && value.trim()) return basename(value).slice(0, 120)
    }
    return ''
  }
  return args.slice(0, 120)
})

/**
 * 路径类工具参数里的**完整**文件路径（供「点开看 diff」用）。
 *
 * 与 headline 的差别是这里不截断到 basename——basename 只够显示，多个同名文件
 * （a/index.ts 与 b/index.ts）在面板里定位不到。留空表示这次调用没有可定位的路径。
 * 只认 edit / read / search 三类：它们的路径参数指向工作区内的真实文件，
 * 而 web 类的 url 与 terminal 类的命令行不是路径，误当路径点开会跳空。
 *
 * 键表**不能复用 HEADLINE_KEYS**：那张表是「这张卡该显示什么摘要」，search 的首选是
 * `query`（用户搜的关键词），拿来当路径会点开一个不存在的文件
 * （`{"query":"useState","path":"src"}` → 误取 "useState"）。
 */
const PATH_KEYS: Partial<Record<ToolCategory, string[]>> = {
  edit: ['file_path', 'filePath', 'path', 'filename', 'file'],
  read: ['file_path', 'filePath', 'path'],
  // 搜索类：path 是搜索范围（可能是目录或 glob），query 完全不是路径
  search: ['path', 'file_path', 'filePath'],
}

const filePath = computed<string>(() => {
  const keys = PATH_KEYS[category.value]
  if (!keys) return ''
  const record = parsedArgs.value
  if (!record) return ''
  for (const key of keys) {
    const value = record[key]
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    // URL / glob 模式不是单个文件：点开定位不到，不给按钮
    if (!trimmed || trimmed.includes('://') || trimmed.includes('*')) continue
    return trimmed
  }
  for (const candidate of editInputPaths.value) {
    const trimmed = candidate.trim()
    if (!trimmed || trimmed.includes('://') || trimmed.includes('*')) continue
    return trimmed
  }
  return ''
})

/** 编辑类新增行数（new_string / content / edits[].new_text 或 sloppy 替换块总行数）→ 绿色 +N */
const addedLines = computed<number | null>(() => {
  if (category.value !== 'edit') return null
  const record = parsedArgs.value
  if (!record) return null
  const countLines = (value: unknown): number => (typeof value === 'string' && value ? value.split('\n').length : 0)
  let total = countLines(record.new_string) + countLines(record.newText) + countLines(record.content)
  const edits = record.edits
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (edit && typeof edit === 'object') total += countLines((edit as Record<string, unknown>).new_text)
    }
  }
  if (total === 0 && typeof record.input === 'string') {
    total = countSloppyAddedLines(record.input)
  }
  return total > 0 ? total : null
})

/**
 * 执行时间：紧跟「已执行 / 正在执行」标签展示。
 * 运行中 = 实时累计（黄色），结束 = 最终用时（绿色/红色），完成后不消失 ——
 * 亚秒级也展示（0.3s），否则「刚看它在计时、跑完反而没了」。
 */
const elapsedText = computed(() => {
  if (typeof props.tool.durationMs === 'number') {
    return formatMs(props.tool.durationMs)
  }
  if (props.tool.status === 'running' && typeof props.tool.startedAt === 'number') {
    return formatMs(Math.max(0, now.value - props.tool.startedAt))
  }
  return ''
})

function formatMs(ms: number): string {
  // 先按秒整体取整再拆分：分别取整会在 59.5s 以上的毫秒值把秒位滚成 60，
  // 显示出 "60.0s" / "1m60s"
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m${seconds.toString().padStart(2, '0')}s`
}

const statusSemantics = computed(() => toolStatusSemantics(props.tool.status))

/** 字节数的人读形态（1024 进制，与文件大小一致） */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 裁剪徽标的两态文案：收起时只给数量（「已省略 7709 行」），悬停给完整口径。
 *
 * 中部省略与列宽超限是两件独立的事，都要说——只报一个会让用户以为另一种没发生。
 * 都没有时返回空串，模板据此不渲染（老版本 omp 不发这些字段）。
 */
const truncationText = computed(() => {
  const tr = props.tool.truncation
  if (!tr) return ''
  const parts: string[] = []
  if (tr.elidedLines && tr.elidedLines > 0) parts.push(t('omp.toolTruncatedLines', { n: tr.elidedLines }))
  if (tr.columnTruncatedLines && tr.columnTruncatedLines > 0) {
    parts.push(t('omp.toolTruncatedColumns', { n: tr.columnTruncatedLines }))
  }
  if (tr.minimized && tr.minimized.inputBytes && tr.minimized.outputBytes !== undefined) {
    parts.push(t('omp.toolTruncatedMinimized'))
  }
  return parts.join(' · ')
})

const truncationTip = computed(() => {
  const tr = props.tool.truncation
  if (!tr) return ''
  const lines: string[] = []
  if (tr.elidedLines && tr.elidedLines > 0) {
    lines.push(
      t('omp.toolTruncationElided', {
        lines: tr.elidedLines,
        bytes: tr.elidedBytes ? formatBytes(tr.elidedBytes) : '',
      }),
    )
  }
  if (tr.totalLines && tr.outputLines !== undefined) {
    lines.push(t('omp.toolTruncationShown', { shown: tr.outputLines, total: tr.totalLines }))
  }
  if (tr.columnTruncatedLines && tr.columnTruncatedLines > 0) {
    lines.push(
      t('omp.toolTruncationColumns', {
        n: tr.columnTruncatedLines,
        max: tr.columnMax ?? 0,
      }),
    )
  }
  if (tr.minimized && tr.minimized.inputBytes && tr.minimized.outputBytes !== undefined) {
    lines.push(
      t('omp.toolTruncationMinimized', {
        filter: tr.minimized.filter || '',
        from: formatBytes(tr.minimized.inputBytes),
        to: formatBytes(tr.minimized.outputBytes),
      }),
    )
  }
  return lines.join('\n')
})

/** 动词文案随状态变化（对齐 ZCode：正在执行 → 已执行，失败 → 执行失败） */
const stateLabel = computed(() => {
  if (props.tool.status === 'error') return t('omp.toolError')
  if (props.tool.status === 'running') return t(categoryMeta.value.runningKey)
  if (props.tool.status === 'success') return t(categoryMeta.value.doneKey)
  return t('omp.toolUnknown')
})
</script>

<template>
  <div
    class="tool-row"
    :class="[`is-${category}`, `is-${props.tool.status}`, statusSemantics.className]"
    :style="statusCssStyle(statusSemantics)"
  >
    <button
      type="button"
      class="tool-head"
      :aria-expanded="expanded"
      @click="toggleExpanded"
    >
      <span class="tool-caret" :class="{ 'is-open': expanded }">
        <MyIcon :name="expanded ? 'ChevronDown' : 'ChevronRight'" />
      </span>
      <MyIcon :name="categoryMeta.icon" class="tool-icon" />
      <span class="tool-label" :class="`is-${props.tool.status}`">
        <span v-if="props.tool.status === 'running'" class="status-dot is-pulse" />
        {{ stateLabel }}
      </span>
      <!-- 执行时间紧跟动词标签：执行中黄色实时计时，完成后绿色最终用时 -->
      <span
        v-if="elapsedText"
        class="tool-duration"
        :class="`is-${props.tool.status}`"
      >{{ elapsedText }}</span>
      <span class="tool-headline" :title="headline">{{ headline }}</span>
      <span class="tool-meta">
        <span v-if="props.tool.status !== 'error' && addedLines" class="tool-lines">+{{ addedLines }}</span>
        <!-- 输出被 omp 裁剪：必须让人看见「这段不完整」，否则 8709 行只显示 1001 行
             会被当成命令的全部输出 -->
        <MyTooltip v-if="truncationText" :content="truncationTip" placement="top">
          <span class="tool-truncated" :aria-label="truncationTip">{{ truncationText }}</span>
        </MyTooltip>
      </span>
    </button>
    <!-- 打开按钮与头部平级而非嵌在 button 里：<button> 不可嵌套，
         嵌进去既是非法结构也会让点击冒泡把卡片同时展开。 -->
    <button
      v-if="filePath"
      type="button"
      class="tool-open"
      :title="t('omp.toolOpenFileTip', { path: filePath })"
      :aria-label="t('omp.toolOpenFile')"
      @click="emit('open-file', filePath)"
    >
      <MyIcon name="Share" />
    </button>
    <button
      v-if="props.tool.browserDetails && !props.remoteSession"
      type="button"
      class="tool-open"
      :title="t('omp.browserPreviewOpen')"
      :aria-label="t('omp.browserPreviewOpen')"
      @click="emit('open-preview', props.tool.browserDetails)"
    >
      <MyIcon name="Globe" />
    </button>
    <div v-if="expanded" class="tool-body">
      <template v-if="askPairs">
        <!-- ask 专用回显：问答对取代参数/输出 JSON（用户答过什么一目了然） -->
        <div class="ask-qa">
          <div v-for="(pair, index) in askPairs" :key="index" class="ask-qa-item">
            <div class="ask-qa-question">{{ pair.question }}</div>
            <div class="ask-qa-answer" :class="{ 'is-empty': !pair.answer }">
              {{ pair.answer || t('omp.askUnanswered') }}
            </div>
          </div>
        </div>
      </template>
      <template v-else>
        <TranscriptRawOutput
          v-if="props.tool.argsText"
          :text="props.tool.argsText"
          :label="t('omp.toolArgs')"
          :file-stem="`${props.tool.name}-${props.tool.id}-args`"
          :streaming="props.tool.status === 'running'"
        />
        <TranscriptRawOutput
          v-if="props.tool.output"
          :text="props.tool.output"
          :label="t('omp.toolOutput')"
          :file-stem="`${props.tool.name}-${props.tool.id}-output`"
          :streaming="props.tool.status === 'running'"
          :default-collapsed="contentIsMaterial"
        />
      </template>
      <!-- 工具结果携带的图片（read/inspect_image 读图、bash 提取的终端图形、generate_image）：
           此前这类内容会被序列化成 JSON 塞进输出块，用户看到一坨 base64 而不是图 -->
      <div v-if="toolImageUrls.length" class="tool-images">
        <span class="tool-images-label">{{ t('omp.toolImages', { n: toolImageUrls.length }) }}</span>
        <div class="tool-images-grid">
          <button
            v-for="(url, index) in toolImageUrls"
            :key="index"
            type="button"
            class="tool-image-thumb"
            :aria-label="t('omp.toolImageOpen', { n: index + 1 })"
            @click="openImagePreview(index, $event.currentTarget)"
          >
            <img :src="url" :alt="t('omp.toolImageAlt', { n: index + 1 })" loading="lazy" />
          </button>
        </div>
        <AppImageViewer
          v-if="previewOpen"
          :urls="toolImageUrls"
          :initial-index="previewIndex"
          :opener="previewTrigger"
          @close="previewOpen = false"
        />
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
/*
 * 头部与「打开文件」按钮同行，展开的正文另起一行。
 *
 * 必须 flex-wrap + 给 .tool-body 一个 100% 的 basis：只用 `display: flex`
 * 的话展开态会把正文排到头部右侧同一行（.tool-head 虽有 width:100% 但会被压缩），
 * 而 .tool-body 的左侧缩进（对齐 caret）只在纵向堆叠下才有意义。
 */
.tool-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  border-radius: $radius-md;
  /* 常态即带整行底色（原为 :hover 才出现）：展开态内部的参数 / 原始输出卡
     靠这层底衬出整行边界，hover 前后视觉不跳（用户 2026-10-17 反馈
     「卡片位置看着不一样，放上去才对齐」——本质是常态缺背景导致的错位感）。 */
  background: var(--bg-surface);

  /* 失败时摘要也跟着转红：动词标签与耗时由 --status-color 驱动，
     唯独摘要此前漏了，看着像两套状态各说各话 */
  &.status-danger .tool-headline {
    color: var(--status-color);
  }
}

/* 打开按钮与头部平级：tool-row 改横向 flex 后，头部占满剩余宽度、
   按钮靠右只在 hover 时显形（与 caret 同一套静默语言，不抢常态注意力）。 */
.tool-open {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: center;
  width: 22px;
  height: 22px;
  margin-right: $space-1;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  opacity: 0;

  .tool-row:hover &,
  &:focus-visible {
    opacity: 1;
  }

  &:hover {
    background: var(--bg-hover);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.tool-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: auto;
  max-width: 100%;
  padding: 3px $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  cursor: pointer;
  text-align: left;

  &:hover {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.tool-caret {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-disabled);
  font-size: 12px;
  transition: transform 0.15s ease;

  &.is-open {
    color: var(--text-tertiary);
  }
}

.tool-icon {
  flex-shrink: 0;
  font-size: 14px;
  color: var(--text-tertiary);
}

.tool-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-secondary);

  color: var(--status-color, var(--text-secondary));
}

.tool-headline {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.tool-meta {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: $space-2;
}

/* 编辑类行数统计：绿色 +N，扫一眼知道改动量 */
.tool-lines {
  font-family: $font-mono;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--success);
}

/* 输出被裁剪的标记：与 +N 同级的行内徽标。用 text-tertiary 而非 warning 色——
   裁剪是正常行为（omp 的默认输出上限），不是错误；但必须可见，否则用户会把
   不完整的输出当成全部。等宽字体与 +N 对齐，两者常同时出现。 */
.tool-truncated {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  cursor: help;
  border-bottom: 1px dashed currentcolor;
}

/* 执行时间：紧跟动词标签。执行中黄色（实时计时），完成绿色（最终用时），失败红色 */
.tool-duration {
  flex-shrink: 0;
  margin-left: -$space-1;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--status-color, var(--text-tertiary));
}

/* 执行中的状态点：呼吸而非常亮（动效词汇表见 utilities.scss）。工具调用通常
   几秒就结束，常亮会错过；呼吸让「正在跑」在一屏工具卡里也能被余光捕捉。
   动画由模板上的 .is-pulse 提供，这里只负责尺寸与颜色——不要在本文件重写
   @keyframes：scoped 会给同名关键帧加 hash 后缀，与全局定义对不上。 */
.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-color);
  flex-shrink: 0;
}

.tool-body {
  /* 独占一行：flex-wrap 之后靠 100% 的 basis 把正文挤到第二行 */
  flex-basis: 100%;
  /* min-width:0 是必需项，不是保险：flex 项默认 min-width:auto（内容 min-content），
     本卡里有一处内容 min-content 远大于容器——文件卡的 .raw-output-path 是
     white-space:nowrap 的完整绝对路径（工具输出落盘名带内容哈希，很长）。
     块级的 overflow:hidden 不改变内在尺寸，于是 .tool-body 被顶到比 .tool-row 还宽，
     把卡片推出消息列右边界（.message-list 只声明 overflow-y，横向只能靠猜的那条 auto）。
     置 0 后收缩权交回 flex，卡内 .raw-output-file-main 的 min-width:0 接手省略号。 */
  min-width: 0;
  margin: 2px 0 $space-2 22px;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

/* ---------- 工具结果图片 ---------- */
.tool-images {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-top: $space-2;
}

.tool-images-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.tool-images-grid {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.tool-image-thumb {
  padding: 0;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  cursor: zoom-in;
  overflow: hidden;
  line-height: 0;
}

.tool-image-thumb:hover {
  border-color: var(--accent);
}

.tool-image-thumb img {
  display: block;
  max-width: 220px;
  max-height: 160px;
  object-fit: contain;
}

/* ask 问答回显：问题弱化、答案强调，一问一答成对扫读 */
.ask-qa {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  width: 100%;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.ask-qa-question {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.ask-qa-answer {
  margin-top: $space-1;
  padding: $space-1 $space-2;
  border-left: 2px solid var(--accent);
  border-radius: 0 $radius-sm $radius-sm 0;
  background: var(--accent-subtle);
  color: var(--text-primary);
  font-size: $fs-sm;

  &.is-empty {
    border-left-color: var(--text-disabled);
    background: transparent;
    color: var(--text-tertiary);
  }
}

</style>
