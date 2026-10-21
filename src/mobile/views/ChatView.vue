<script setup lang="ts">
/**
 * 会话页：实时 transcript + 输入框。
 *
 * 数据全部来自 `@/services/omp/transcript` 的共享状态机（store 里那个
 * shallowRef map），渲染层只做展示与滚动，不重复实现任何帧归并逻辑。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { remote } from '../store'
import ApproveView from './ApproveView.vue'
import { renderMarkdown, type MarkdownSegment } from '@/services/omp/markdown'
import type { ChatMessage } from '@/services/omp/transcript'
import type { OmpImageContent } from '@/api/omp/types'
import { CHAT_MODES, stripModeDirective, stripSkillExpansion, type OmpChatMode } from '@/config/ompPrompts'
import TaskPanel from './TaskPanel.vue'
import { currentTurnTools, summarizeTools } from '@/views/workbench/components/task-hud'
import { fileToMobileImage, type MobileImage } from '../utils/image'
import { logWarn } from '@/services/logger'

const props = withDefaults(defineProps<{ tab: string; showBack?: boolean }>(), { showBack: true })
const emit = defineEmits<{ back: [] }>()

const draft = ref('')
const sending = ref(false)
const scroller = ref<HTMLElement | null>(null)
/** 贴底跟随：用户上翻看历史时必须关掉，否则会被强行拽回底部 */
const stickToBottom = ref(true)
/** 上下文/计划面板默认收起：手机上首屏该给消息流 */
const panelOpen = ref(false)

/**
 * markdown 渲染完成信号在这里无条件读一次。
 *
 * 早先只在 segmentsFor() 里读——而 segmentsFor 是 v-for 的数据源，
 * 它返回空数组时循环体根本不执行，那次读取也就没发生，
 * 渲染 effect 从未订阅 renderTick，于是 markdown 就绪后界面永远不更新，
 * 表现为流式回复是个空气泡（不报错、不空白，只是不动）。
 *
 * 关键是要挂在 **state**（模板必读）上而不是 visible：
 * visible 一旦也依赖 renderTick，watcher 就会被自己的输出唤醒，
 * 形成 renderOne → renderTick → visible → watcher → renderOne 的死循环，
 * 表现为标签页吃满一个核。
 */
const state = computed(() => {
  void renderTick.value
  return remote.sessions.get(props.tab)
})

const messages = computed<ChatMessage[]>(() => state.value?.messages ?? [])

const busy = computed(() => Boolean(state.value?.status.streaming || state.value?.status.awaitingResponse))

/** 会话是否在桌面端运行中（历史会话没有 stdin，任何命令都发不出去） */
const live = computed(() => remote.isLive(props.tab))

const canWrite = computed(() => remote.canWrite() && live.value)

const title = computed(() => remote.tabs.value.find((item) => item.id === props.tab)?.title ?? '会话')

/* ---------- 上下文占用 / 计划任务 ---------- */

const status = computed(() => state.value?.status)

/** 上下文占用百分比。优先 omp 直报的 percent，其次 tokens/window 自算。 */
const contextPercent = computed(() => {
  const s = status.value
  if (!s) return 0
  if (s.contextTokens > 0 && s.contextWindow > 0) {
    return Math.min(100, Math.round((s.contextTokens / s.contextWindow) * 100))
  }
  return Math.min(100, Math.max(0, Math.round(s.contextPercent)))
})

/** 上限为 0 表示 omp 没给窗口大小，此时不画进度条（画一条满格等于谎报溢出） */
const contextKnown = computed(() => {
  const s = status.value
  return Boolean(s && s.contextWindow > 0 && s.contextTokens > 0)
})

const todos = computed(() => state.value?.todos ?? [])

/* ---------- 任务面板计数：与 TaskPanel 同源聚合（总量与 idle 无关，不需近似口径） ---------- */
const taskTools = computed(() => currentTurnTools(messages.value))
const taskSummary = computed(() => summarizeTools(taskTools.value, {}))
const terminalTotal = computed(() => taskSummary.value.terminal.runs.length)
const agentTotal = computed(() => taskSummary.value.agents.length)
const todoDone = computed(() =>
  todos.value.reduce((sum, phase) => sum + phase.tasks.filter((task) => task.status === 'completed').length, 0),
)
const todoTotal = computed(() => todos.value.reduce((sum, phase) => sum + phase.tasks.length, 0))

/* ---------- 模型 / 思考等级 ---------- */

const models = computed(() => state.value?.models ?? [])
const currentModel = computed(() => status.value?.model ?? '')
const thinkingLevel = computed(() => status.value?.thinkingLevel ?? '')

/**
 * 当前模型条目。`status.model` 是 `provider/id` 选择器（桌面端 ModelPicker 同口径），
 * 按裸 id 去比一个都匹配不上——思考等级下拉会静默退化成只显示当前值。
 */
const currentSpec = computed(() =>
  models.value.find(
    (model) => (model.provider ? `${model.provider}/${model.id}` : model.id) === currentModel.value,
  ),
)

/** omp 逐模型上报的思考强度清单是权威来源；拿不到时至少显示当前档 */
const thinkingOptions = computed(() => {
  const efforts = currentSpec.value?.thinking?.efforts ?? []
  const levels = efforts.length ? [...efforts] : []
  // 当前生效档永远可见：模型清单缺这一档时，下拉不能显示成空壳
  if (thinkingLevel.value && !levels.includes(thinkingLevel.value)) levels.unshift(thinkingLevel.value)
  return levels
})

async function chooseModel(selector: string): Promise<void> {
  if (!selector || selector === currentModel.value) return
  try {
    await remote.setModel(props.tab, selector)
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  }
}

async function chooseThinking(level: string): Promise<void> {
  if (!level || level === thinkingLevel.value) return
  try {
    await remote.setThinkingLevel(props.tab, level)
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  }
}

/* ---------- 对话模式 ---------- */

/**
 * 当前档位。历史会话（没在跑）没有上报值，回落 `edit`（桌面端默认档），
 * 但选择器禁用——模式切换要靠桌面端改写 overlay，进程不在时改了也没有承载者。
 */
const chatMode = computed<OmpChatMode>(() => remote.modeOf(props.tab) || 'edit')

/** 档位 → 中文标签（手机页固定中文，与 index.html 的 lang 一致） */
const MODE_LABELS: Record<OmpChatMode, string> = {
  plan: '计划',
  confirm: '确认',
  edit: '自动编辑',
  full: '完全访问',
}

async function chooseMode(value: string): Promise<void> {
  const mode = value as OmpChatMode
  if (!mode || mode === chatMode.value) return
  try {
    await remote.setMode(props.tab, mode)
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  }
}

/* ---------- 图片附件 ---------- */

const images = ref<MobileImage[]>([])
const fileInput = ref<HTMLInputElement | null>(null)
const imageBusy = ref(false)

async function addImageFiles(files: FileList | null): Promise<void> {
  if (!files?.length) return
  imageBusy.value = true
  try {
    for (const file of Array.from(files)) {
      if (!file.type.startsWith('image/')) continue
      images.value.push(await fileToMobileImage(file))
    }
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  } finally {
    imageBusy.value = false
  }
}

function removeImage(id: string): void {
  images.value = images.value.filter((image) => image.id !== id)
}

/** 界面形态 → omp 的 images 载荷（剥掉 id/name/preview） */
function buildImages(): OmpImageContent[] {
  return images.value.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))
}

/* ---------- 斜杠命令补全 ---------- */

/** 输入以 `/` 开头且没空格时给出候选；omp 上报的 name 不带前导斜杠 */
const commandQuery = computed(() => {
  const text = draft.value
  if (!text.startsWith('/') || text.includes(' ')) return null
  return text.slice(1).toLowerCase()
})

const commandMatches = computed(() => {
  if (commandQuery.value === null) return []
  const commands = state.value?.commands ?? []
  const hits = commands.filter(
    (command) =>
      command.name.toLowerCase().startsWith(commandQuery.value!) ||
      command.aliases.some((alias) => alias.toLowerCase().startsWith(commandQuery.value!)),
  )
  return hits.slice(0, 8)
})

function useCommand(name: string): void {
  draft.value = `/${name} `
  void remote.loadCommands(props.tab)
}


/* ---------- markdown 渲染 ---------- */

/**
 * 渲染结果存普通 Map，另用一个计数器驱动视图更新。
 *
 * 早先用 `shallowRef<Map>` + `new Map(rendered.value)` 整体替换，看着原子，
 * 实际是读-改-写竞态：watch 回调是 async 的，流式期间会重入多次，
 * 两次都快照到同一份旧 Map，后写的把先写的条目整个盖掉。
 * 普通 Map 不会被快照，永远是最新值。
 *
 * **值里必须带文本长度**：早先只存 `MarkdownSegment[]`，用
 * `rendered.get(id)?.length === message.text.length` 判缓存命中——
 * 前者是分段数（1~5），后者是字符数（几百上千），两者恒不相等，
 * 于是每次 revision 变化都会对整段历史重跑一遍渲染调度。
 */
const rendered = new Map<string, { length: number; segments: MarkdownSegment[] }>()
const renderTick = ref(0)

/** 只渲染最后若干条：手机上一次性渲染几百条长回复会卡住首屏 */
const RENDER_WINDOW = 40

const visible = computed(() => messages.value.slice(-RENDER_WINDOW))

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>')
}

/**
 * 正在渲染中的消息 id → 该次渲染开始时的文本长度。
 *
 * 流式期间每一帧都会触发一次重渲染，若不加约束，这些 renderMarkdown 会
 * **并发执行并乱序完成**，最后写进 rendered 的可能是较早（较短）的那次，
 * 于是界面停在半截内容上。这里用「尾随合并」：渲染期间再来新内容只记下
 * 最新长度，等当前这次结束再补一次。
 */
const rendering = new Map<string, number>()

async function renderOne(message: ChatMessage): Promise<void> {
  const length = message.text.length
  if (!length) return
  if (rendered.get(message.id)?.length === length) return
  if (rendering.has(message.id)) {
    rendering.set(message.id, length)
    return
  }
  rendering.set(message.id, length)
  try {
    const segments = await renderMarkdown(message.text)
    // 写回时用**实际渲染的**那一份文本长度，不是刚进来时的 length：
    // await 期间内容可能又长了，写早了就让下次多跑一遍
    rendered.set(message.id, { length: message.text.length, segments })
    renderTick.value += 1
  } catch (error) {
    // 单条渲染失败退回纯文本兜底即可，不该把整页带崩
    logWarn('remote', 'markdown 渲染失败，退回纯文本', { message: String(error) })
  } finally {
    const latest = rendering.get(message.id)
    rendering.delete(message.id)
    // 渲染期间内容又长了：补一次，拿到最新的一版
    if (latest !== undefined && latest !== message.text.length) {
      void renderOne(message)
    }
  }
}

function scheduleRender(list: ChatMessage[]): void {
  for (const message of list) {
    if (message.role !== 'assistant' || !message.text) continue
    if (rendered.get(message.id)?.length === message.text.length) continue
    void renderOne(message)
  }
}

/**
 * 订阅 store 的 revision（每落一批帧自增），而不是 watch 消息数组。
 *
 * 前两条路都试过，都不稳：watch 消息数组只在新消息**追加**时触发，
 * applyFrame 后续就地改写 `message.text` 就不再触发；换成 computed 去追踪
 * 每条的 `.text.length` 同样会漏。把信号放到真正发生变更的 store 那一侧，
 * 组件直接 watch 它，行为才是确定的。
 *
 * 直接渲染、不做防抖合并：合并定时器会被每一帧重置，而流式帧间隔
 * （实测 120ms）小于合并窗口（200ms），定时器永远等不到触发 ——
 * 表现为回复永远停在纯文本兜底。store 侧已按 rAF 逐帧批处理，
 * 这里的触发频率天然被限住了，再加一层合并只会饿死自己。
 */
watch(
  () => remote.revision.value,
  () => scheduleRender(messages.value),
  { immediate: true },
)

function segmentsFor(message: ChatMessage): MarkdownSegment[] {
  if (message.role === 'assistant') {
    // 缓存只在文本长度一致时有效：流式期间 text 一直在长，
    // 拿着过期的 segments 显示会停在半截
    const ready = rendered.get(message.id)
    if (ready && ready.length === message.text.length) return ready.segments
    // markdown 还没渲染完时先显示原文：带符号的原文只是短暂难看，
    // 空气泡会让人以为功能坏了 —— 后者不能接受
    return message.text ? [{ kind: 'html', html: escapeHtml(message.text) }] : []
  }
  // 用户与系统行是纯文本，escape 后直接用，不必拉起 markdown-it。
  // 用户行还要剥掉模式指令前缀：它是给模型的静默设定，不是他打字的内容，
  // 桌面端（MessageRow）也在展示层剥掉，手机端不同步的话会看到一大段
  // 自己没写过的文字凭空冒出来。
  const text = message.role === 'user' ? stripSkillExpansion(stripModeDirective(message.text)) : message.text
  return text ? [{ kind: 'html', html: escapeHtml(text) }] : []
}

/* ---------- 滚动 ---------- */

function onScroll(): void {
  const el = scroller.value
  if (!el) return
  // 只看方向不看距离：异步派发 + 内容继续增长会把「仍在底部」误判成用户上翻
  stickToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

async function scrollToBottom(force = false): Promise<void> {
  if (!force && !stickToBottom.value) return
  await nextTick()
  const el = scroller.value
  if (el) el.scrollTop = el.scrollHeight
}

/**
 * 贴底跟随要跟的是**内容高度**，不是消息条数。
 *
 * 早先 watch 的是 `messages.length`，而 applyFrame 在流式期间是就地改写
 * `message.text`（`transcript.ts` 里 push / 赋值），数组长度永不变 ——
 * 于是只有新消息追加时才滚动，几百个 text_delta 期间视图一动不动，
 * 表现为「回复永远停在第一段」。远程控制的主要用法就是看着它跑。
 *
 * 改成 watch 可见区的总字符数：流式每帧 text 都在变，这个量每次都变，
 * 而用户上翻时 stickToBottom 为 false，scrollToBottom 会自己短路。
 */
const contentSize = computed(() => {
  let total = 0
  for (const message of messages.value) total += message.text.length
  return total
})

watch(contentSize, () => void scrollToBottom(), { immediate: true })

/* ---------- 交互 ---------- */

/**
 * 切换会话必须重新拉取。
 *
 * 宽屏（≥900px）下左栏常驻，`v-if="currentTab"` 从 t1 切到 t2 时一直为真，
 * **组件实例不会重建，onMounted 也不会再跑**。只靠 onMounted 的话，
 * 新会话永远不会被 openTab，sessions 里连条目都没有，界面就一直空着
 * 且没有任何恢复入口。用 watch 覆盖 immediate，切会话必走同一条路径。
 */
watch(
  () => props.tab,
  async (tab) => {
    if (!tab) return
    stickToBottom.value = true
    await remote.openTab(tab)
    // 头部三块增强信息（模型下拉 / 上下文条 / 斜杠补全）都靠这三次拉取。
    // 并行发起：它们互不依赖，且各自失败都只是少一块显示。
    void remote.loadModels(tab)
    void remote.loadStats(tab)
    void remote.loadCommands(tab)
    await scrollToBottom(true)
  },
  { immediate: true },
)

/**
 * 会话被桌面端恢复起来（历史条目 → 运行中条目）后要补拉一次。
 *
 * 打开历史会话时它还没有 stdin，那三次拉取全部失败；等 index 把它带成
 * 运行中，模型下拉与上下文条才第一次拿得到数据。不补这一次，用户会一直
 * 看着「未知模型」与空上下文条，除非退出再进来。
 */
watch(live, (value, previous) => {
  if (!value || previous) return
  const tab = props.tab
  void remote.loadModels(tab)
  void remote.loadStats(tab)
  void remote.loadCommands(tab)
})

async function send(): Promise<void> {
  const text = draft.value.trim()
  if (!text || sending.value || !canWrite.value) return
  const payloadImages = buildImages()
  sending.value = true
  draft.value = ''
  stickToBottom.value = true
  try {
    await remote.send(props.tab, text, payloadImages.length ? payloadImages : undefined)
    images.value = []
  } catch (error) {
    // 发送失败要把草稿与图片还回去：清空后失败 = 用户辛苦打的内容直接消失
    draft.value = text
    remote.link.detail = error instanceof Error ? error.message : String(error)
  } finally {
    sending.value = false
  }
}

async function abort(): Promise<void> {
  if (!canWrite.value) return
  try {
    await remote.abort(props.tab)
  } catch {
    /* 打断失败没有可恢复的动作，静默即可 */
  }
}

const TOOL_STATUS: Record<string, string> = {
  running: '运行中',
  success: '完成',
  error: '失败',
}

/**
 * 图片载荷 → 可显示 URL。
 *
 * 与桌面端 `image-src.ts` 的 `imageSrcOf` 同一口径，但少了 blob 分支：
 * `blob:sha256:<hash>` 指向电脑本地 blobs 目录，桌面端靠 asset protocol
 * 映射，手机端没有那个文件系统入口，只能由模板显示一句来源说明。
 */
function imageSrc(image: { data: string; mimeType: string }): string {
  if (/^(data|https?):/i.test(image.data)) return image.data
  return `data:${image.mimeType};base64,${image.data}`
}

</script>

<template>
  <div class="chat">
    <header class="chat-head">
      <!-- 宽屏左栏就在旁边，返回键是多余的 -->
      <button v-if="props.showBack" type="button" class="back" @click="emit('back')">‹ 返回</button>
      <div class="chat-title">
        <span class="chat-name">{{ title }}</span>
        <span class="head-sub">{{ currentModel || '未知模型' }}</span>
      </div>
      <button
        v-if="busy && canWrite"
        type="button"
        class="abort"
        @click="abort"
      >
        停止
      </button>
    </header>

    <!-- 模型 / 思考 / 模式常驻：远程控制最常见的三个动作，藏进标题栏等于没有 -->
    <div class="picker">
      <label class="picker-label">模型</label>
      <select
        class="picker-select"
        :value="currentModel"
        :disabled="!canWrite"
        @change="chooseModel(($event.target as HTMLSelectElement).value)"
      >
        <option
          v-for="model in models"
          :key="model.id"
          :value="model.provider ? `${model.provider}/${model.id}` : model.id"
        >
          {{ model.name || model.id }}{{ model.provider ? ` · ${model.provider}` : '' }}
        </option>
        <option v-if="!models.length" :value="currentModel">{{ currentModel || '未知模型' }}</option>
      </select>
      <label class="picker-label">思考</label>
      <select
        class="picker-select"
        :value="thinkingLevel"
        :disabled="!canWrite"
        @change="chooseThinking(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="level in thinkingOptions" :key="level" :value="level">{{ level }}</option>
        <option v-if="!thinkingOptions.length" :value="thinkingLevel">{{ thinkingLevel || '不支持' }}</option>
      </select>
      <label class="picker-label">模式</label>
      <select
        class="picker-select"
        :value="chatMode"
        :disabled="!canWrite"
        @change="chooseMode(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="mode in CHAT_MODES" :key="mode" :value="mode">
          {{ MODE_LABELS[mode] }}
        </option>
      </select>
    </div>

    <!-- 上下文占用 + 计划任务：同一行点开，节省手机纵向空间 -->
    <div class="status-strip">
      <button type="button" class="strip-btn" @click="panelOpen = !panelOpen">
        <span v-if="contextKnown" class="ctx">
          <span class="ctx-bar">
            <span class="ctx-fill" :class="{ warn: contextPercent >= 90 }" :style="{ width: `${contextPercent}%` }" />
          </span>
          <span class="ctx-text">上下文 {{ contextPercent }}%</span>
        </span>
        <span v-else class="ctx-text">上下文未知</span>
        <span v-if="todoTotal" class="todo-count">计划 {{ todoDone }}/{{ todoTotal }}</span>
        <span v-if="terminalTotal" class="todo-count">终端 {{ terminalTotal }}</span>
        <span v-if="agentTotal" class="todo-count">智能体 {{ agentTotal }}</span>
        <span class="strip-arrow" :class="{ open: panelOpen }">▾</span>
      </button>
    </div>

    <div v-if="panelOpen && (todoTotal || terminalTotal || agentTotal)" class="todos">
      <TaskPanel :tab="props.tab" />
    </div>

    <div ref="scroller" class="stream" @scroll.passive="onScroll">
      <div v-if="!messages.length" class="empty">还没有消息。</div>

      <article
        v-for="message in visible"
        :key="message.id"
        class="msg"
        :class="[message.role, { streaming: message.streaming }]"
      >
        <p v-if="message.role === 'system' || message.role === 'command'" class="line plain">
          {{ message.text }}
        </p>

        <template v-else>
          <div class="bubble">
            <!-- 图片：data: / 纯 base64 直出；blob:sha256 引用指向电脑本地 blobs 目录，
                 手机端没有它的文件系统权限，只能说明来源（桌面端的 asset protocol 映射在此不可用） -->
            <span v-for="(image, imageIndex) in message.images ?? []" :key="imageIndex" class="img">
              <img
                v-if="!image.data.startsWith('blob:')"
                :src="imageSrc(image)"
                :alt="image.mimeType"
                loading="lazy"
              />
              <span v-else class="img-missing">图片已存到电脑本地，手机端无法显示</span>
            </span>
            <template v-for="(segment, index) in segmentsFor(message)" :key="index">
              <pre v-if="segment.kind === 'code'" class="code"><code>{{ segment.code }}</code></pre>
              <!-- eslint-disable-next-line vue/no-v-html -->
              <div v-else class="rich" v-html="segment.html" />
            </template>
            <span v-if="message.streaming" class="caret" />
          </div>

          <details v-for="tool in message.tools" :key="tool.id" class="tool">
            <summary>
              <span class="tool-name">{{ tool.name }}</span>
              <span class="tool-status" :class="tool.status">{{ TOOL_STATUS[tool.status] ?? '未知' }}</span>
            </summary>
            <pre class="tool-body">{{ tool.argsText || tool.output }}</pre>
          </details>
        </template>
      </article>
    </div>

    <!-- 审批面板贴在输入区上方：它是阻塞态，位置必须固定而不是混在消息流里 -->
    <ApproveView :tab="props.tab" />

    <footer class="composer">
      <p v-if="!canWrite" class="readonly">
        {{ live ? '当前链接是只读的，无法发送消息。' : '会话未在电脑上运行：已请求电脑端恢复，稍候即可发送。' }}
      </p>
      <!-- 待发送图片：缩略图 + 单张删除；发送成功才清空 -->
      <div v-if="images.length" class="composer-images">
        <span v-for="image in images" :key="image.id" class="image-chip">
          <img :src="image.preview" :alt="image.name" />
          <button type="button" class="image-remove" :aria-label="`移除 ${image.name}`" @click="removeImage(image.id)">
            ×
          </button>
        </span>
      </div>
      <!-- 斜杠命令补全：只在 `/` 开头且没空格时出现 -->
      <ul v-if="commandMatches.length" class="cmds">
        <li v-for="command in commandMatches" :key="command.name">
          <button type="button" class="cmd" @click="useCommand(command.name)">
            <span class="cmd-name">/{{ command.name }}</span>
            <span v-if="command.description" class="cmd-desc">{{ command.description }}</span>
          </button>
        </li>
      </ul>
      <div class="composer-row">
        <!-- 附件入口：accept=image/* 让手机直接给相册/拍照选择器 -->
        <input
          ref="fileInput"
          type="file"
          accept="image/*"
          multiple
          class="file-input"
          @change="addImageFiles(($event.target as HTMLInputElement).files)"
        />
        <button
          type="button"
          class="attach"
          :disabled="!canWrite || imageBusy"
          :aria-label="imageBusy ? '处理图片中' : '添加图片'"
          @click="fileInput?.click()"
        >
          {{ imageBusy ? '…' : '＋图' }}
        </button>
        <textarea
          v-model="draft"
          class="input"
          rows="1"
          :placeholder="canWrite ? '输入消息…（/ 开头是命令）' : '只读模式'"
          :disabled="!canWrite"
          @keydown.enter.exact.prevent="send"
        />
        <button
          v-if="!busy"
          type="button"
          class="send"
          :disabled="!canWrite || !draft.trim() || sending"
          @click="send"
        >
          发送
        </button>
      </div>
    </footer>
  </div>
</template>

<style scoped lang="scss">
.chat {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  /* 宽屏限宽居中：整屏铺满的文本行太长，读起来眼睛要横跨整个显示器。
     手机窄屏下 max-width 不生效，行为与之前一致。 */
  max-width: 920px;
  width: 100%;
  margin: 0 auto;
}

.chat-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  /* env(safe-area-inset-top)：刘海屏否则顶栏被遮 */
  padding-top: calc(#{$space-2} + env(safe-area-inset-top));
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.back {
  flex: none;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: $fs-md;
  cursor: pointer;
}

.chat-title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
}

.chat-name {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.head-sub {
  max-width: 100%;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  font-weight: 400;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.abort {
  flex: none;
  padding: $space-1 $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--danger);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;
}

/* 模型/思考/模式：标签列 + 控件列，三行等高；窄屏也不挤 */
.picker {
  flex: none;
  display: grid;
  grid-template-columns: auto 1fr;
  gap: $space-1 $space-2;
  align-items: center;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.picker-label {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.picker-select {
  min-width: 0;
  min-height: 32px;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-base);
  color: var(--text-primary);
  font: inherit;
  font-size: $fs-sm;
}

/* 上下文条 + 计划计数挤在一行：手机上每多一行就少两行消息 */
.status-strip {
  flex: none;
  padding: 0 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.strip-btn {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  min-height: 30px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-tertiary);
  font: inherit;
  font-size: $fs-xs;
  cursor: pointer;
}

.ctx {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ctx-bar {
  flex: 1;
  max-width: 120px;
  height: 4px;
  border-radius: $radius-full;
  background: var(--bg-overlay);
  overflow: hidden;
}

.ctx-fill {
  display: block;
  height: 100%;
  background: var(--accent);

  &.warn {
    background: var(--danger);
  }
}

.todo-count {
  flex: none;
}

.strip-arrow {
  flex: none;
  display: inline-block;
  transform: rotate(-90deg);

  &.open {
    transform: none;
  }
}

.todos {
  flex: none;
  max-height: 30vh;
  overflow-y: auto;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

/* 图片：限高避免一张竖图吃掉整屏；blob: 引用取不到原件，只给一行说明 */
.img {
  display: block;
  margin-bottom: $space-2;

  img {
    display: block;
    max-width: 100%;
    max-height: 320px;
    border-radius: $radius-md;
  }
}

.img-missing {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

/* 斜杠命令补全：贴在输入框上方，最多多 8 条 */
.cmds {
  margin: 0 0 $space-2;
  padding: 0;
  list-style: none;
  max-height: 160px;
  overflow-y: auto;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-base);
}

.cmd {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  width: 100%;
  padding: $space-2 $space-3;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-size: $fs-sm;
  text-align: left;
  cursor: pointer;

  &:active {
    background: var(--bg-elevated);
  }
}

.cmd-name {
  flex: none;
  font-family: $font-mono;
  color: var(--accent);
}

.cmd-desc {
  flex: 1;
  min-width: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stream {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: $space-3;
}

.msg {
  margin-bottom: $space-4;
}

.line.plain {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  white-space: pre-wrap;
}

.bubble {
  padding: $space-3;
  border-radius: $radius-lg;
  background: var(--bg-surface);
  font-size: $fs-md;
  line-height: 1.7;
  word-break: break-word;
}

.msg.user .bubble {
  background: var(--accent-subtle);
}

/*
 * 打字光标用静态方块，不做闪烁动画。
 * 无限 CSS 动画会强制合成器按 60fps 持续出帧——本项目实测过桌面端空闲 29% CPU
 * 就是被一个无限动画拖上来的（见性能记录）。光标闪烁的收益远小于这个代价，
 * 真要提示「在输出」，让下面那个 dot 元素常驻就够了。
 */
.caret {
  display: inline-block;
  width: 7px;
  height: 1em;
  margin-left: 2px;
  vertical-align: text-bottom;
  background: var(--accent);
}

.rich :deep(p) {
  margin: 0 0 $space-2;
}

.rich :deep(p:last-child) {
  margin-bottom: 0;
}

.rich :deep(ul),
.rich :deep(ol) {
  margin: $space-2 0;
  padding-left: $space-5;
}

.rich :deep(h1),
.rich :deep(h2),
.rich :deep(h3) {
  margin: $space-3 0 $space-2;
  font-size: $fs-lg;
}

.rich :deep(a) {
  color: var(--accent);
}

.code {
  margin: $space-2 0;
  padding: $space-2 $space-3;
  border-radius: $radius-md;
  background: var(--bg-base);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  overflow-x: auto;
}

.tool {
  margin-top: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  font-size: $fs-xs;
}

.tool summary {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  cursor: pointer;
  list-style: none;

  &::-webkit-details-marker {
    display: none;
  }
}

.tool-name {
  flex: 1;
  font-family: $font-mono;
  color: var(--text-secondary);
}

.tool-status {
  color: var(--text-tertiary);

  &.running {
    color: var(--accent);
  }

  &.error {
    color: var(--danger);
  }

  &.success {
    color: var(--success);
  }
}

.tool-body {
  margin: 0;
  padding: $space-2 $space-3;
  border-top: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
  font-family: $font-mono;
  font-size: $fs-xs;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 240px;
  overflow: auto;
}

.composer {
  flex: none;
  padding: $space-2 $space-3;
  padding-bottom: calc(#{$space-2} + env(safe-area-inset-bottom));
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.readonly {
  margin: 0 0 $space-2;
  color: var(--warning);
  font-size: $fs-xs;
}

.composer-row {
  display: flex;
  align-items: flex-end;
  gap: $space-2;
}

/* 原生 file input 只做触发源：display:none 会让部分安卓 WebView 的
   click() 失效，改成视觉上收起但仍可点击 */
.file-input {
  position: absolute;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}

.attach {
  flex: none;
  min-height: 40px;
  padding: 0 $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-base);
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

/* 待发送图片：横排缩略图，超出可横向滚动 */
.composer-images {
  display: flex;
  gap: $space-2;
  margin-bottom: $space-2;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.image-chip {
  position: relative;
  flex: none;

  img {
    display: block;
    width: 64px;
    height: 64px;
    object-fit: cover;
    border-radius: $radius-md;
    border: 1px solid var(--border-subtle);
  }
}

.image-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--bg-overlay);
  color: var(--text-primary);
  font-size: $fs-xs;
  line-height: 20px;
  cursor: pointer;
}

.input {
  flex: 1;
  min-height: 40px;
  max-height: 140px;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-base);
  color: var(--text-primary);
  font: inherit;
  /* iOS 上字号 <16px 会触发聚焦时自动放大页面 */
  font-size: 16px;
  resize: none;

  &:focus {
    outline: none;
    border-color: var(--accent);
  }

  &:disabled {
    color: var(--text-disabled);
  }
}

.send {
  flex: none;
  min-height: 40px;
  padding: 0 $space-4;
  border: 0;
  border-radius: $radius-md;
  background: var(--accent);
  color: var(--accent-fg);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

.empty {
  padding: $space-10 0;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  text-align: center;
}
</style>
