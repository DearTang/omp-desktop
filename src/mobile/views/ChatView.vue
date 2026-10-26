<script setup lang="ts">
/**
 * 会话页：实时转录 + 输入区。
 *
 * 渲染层**不再自己实现**——消息行、工具卡、任务面板、上下文面板、审批弹窗
 * 全部直接复用桌面工作台的组件（`@/views/workbench/components/*`），于是
 * 「电脑上看到什么，浏览器里就是什么」。帧归并仍在共享状态机
 * `@/services/omp/transcript`（两端同一份），这里只做展示与滚动。
 *
 * 复用成立的前提：这些组件的数据源只有 `TranscriptState` 与纯函数聚合，
 * 不碰 Pinia store、不碰 Tauri；Tauri 才有的三个动作（开外链 / 本地打开 /
 * 超长输出落盘）由 `src/api/omp/web-bridge.ts` 换成浏览器替身。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyPopover, MySelect, MyTooltip, confirmDialog, toast } from '@/components/MyUI'
import type { SelectOption } from '@/components/MyUI'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import TaskHudPanel from '@/views/workbench/components/TaskHudPanel.vue'
import ExtensionWidgetCards from '@/views/workbench/components/ExtensionWidgetCards.vue'
import ContextPanel from '@/views/workbench/components/ContextPanel.vue'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import SlashCommandMenu from '@/views/workbench/components/SlashCommandMenu.vue'
import {
  slashCommandListboxId,
  slashCommandOptionId,
  useSlashCommands,
} from '@/views/workbench/components/use-slash-commands'
import {
  AGENT_STATE_LABEL_KEYS,
  currentTurnTools,
  summarizeTools,
  type AgentRun,
  type TerminalRun,
} from '@/views/workbench/components/task-hud'
import {
  averageTokensPerSecond,
  computeTurnSummaries,
  findPendingPlanId,
  formatDurationLong,
  sumTurnDuration,
  type TurnSummary,
} from '@/services/omp/turn-stats'
import { useNow } from '@/composables/useNow'
import {
  CHAT_MODES,
  CHAT_MODE_META,
  isPlanApprovalText,
  normalizeChatMode,
  type OmpChatMode,
} from '@/config/ompPrompts'
import type { OmpImageContent } from '@/api/omp/types'
import { remote } from '../store'
import { fileToMobileImage, type MobileImage } from '../utils/image'

const props = withDefaults(defineProps<{ tab: string; showBack?: boolean }>(), { showBack: true })
const emit = defineEmits<{ back: [] }>()

const { t } = useLocale()

const draft = ref('')
const sending = ref(false)
const scroller = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLTextAreaElement | null>(null)
const cursorPos = ref<number | null>(null)
/** 贴底跟随：用户上翻看历史时必须关掉，否则会被强行拽回底部 */
const stickToBottom = ref(true)

/**
 * 可见行数上限。
 *
 * 桌面端整列渲染（电脑性能够）；同一份产物也要跑在手机浏览器里，一屏挂几百个
 * MessageRow（每个都带 markdown 渲染 effect）会卡住首屏。store 侧历史本身按
 * 40 条 × 10 页封顶（≈400 条），这里再收一道，只渲染最近 120 行。
 * shortcut: 定长窗口；若要求「Web 端也能滚到会话第一条」需换成虚拟滚动。
 */
const RENDER_WINDOW = 120

/** 宿主会话：桌面组件按 `TranscriptHost`（state + respondUi）消费 */
const host = computed(() => remote.host(props.tab))

const state = computed(() => remote.sessions.get(props.tab))
const messages = computed(() => state.value?.messages ?? [])
const status = computed(() => state.value?.status)
const visible = computed(() => messages.value.slice(-RENDER_WINDOW))

const busy = computed(() => Boolean(status.value?.streaming || status.value?.awaitingResponse))
const live = computed(() => remote.isLive(props.tab))
const canWrite = computed(() => remote.canWrite() && live.value)
const title = computed(() => remote.tabs.value.find((item) => item.id === props.tab)?.title ?? t('mobile.home.title'))

/* ---------- 每问小结 / 计划卡（与桌面 TranscriptPane 同一批纯函数） ---------- */

const now = useNow(1000)
const turnSummaries = computed<TurnSummary[]>(() =>
  computeTurnSummaries(messages.value, now.value, { live: busy.value }),
)
const pendingPlanId = computed(() => findPendingPlanId(messages.value))
const rows = computed(() => {
  const byAnchor = new Map<string, TurnSummary>()
  for (const turn of turnSummaries.value) byAnchor.set(turn.anchorId, turn)
  const lastAnchor = turnSummaries.value.length ? turnSummaries.value[turnSummaries.value.length - 1].anchorId : ''
  return visible.value.map((message) => ({
    message,
    summary: byAnchor.get(message.id) ?? null,
    // 老轮次的工具卡默认收起，最新一轮展开：判据是「是不是最新一轮」。
    // 按滚动位置折叠会把用户正在读的内容收走。
    collapsedByDefault: message.role === 'assistant' && message.id !== lastAnchor,
  }))
})

/** 「全部展开 / 全部折叠」与「只看对话」净屏（与桌面同一组动作） */
const forceExpanded = ref<boolean | null>(null)
const proseOnly = ref(false)

/* ---------- 任务面板（进程 / 终端 / 智能体） ---------- */

const hudTools = computed(() => currentTurnTools(messages.value))
/**
 * 空闲判定：桌面用 `hasLiveWork`（还要看本机注册表的运行记录），Web 端没有注册表，
 * 用状态快照四个信号近似。宁可把「已结束」判晚一点，也不能把在跑的判成已中断
 * ——后者是用户看得见的错。
 */
const hudIdle = computed(() => {
  const s = status.value
  if (!s) return true
  if (s.exited || s.exitCode != null) return true
  if (s.streaming || s.awaitingResponse || s.hasPendingAsyncWork) return false
  return !(state.value?.subagents ?? []).some((agent) => agent.status === 'running')
})
const hudSummary = computed(() =>
  summarizeTools(hudTools.value, { idle: hudIdle.value, subagents: state.value?.subagents ?? [] }),
)

/**
 * 详情抽屉：点面板行展开。
 *
 * 桌面端这块是右侧副窗口 + `get_subagent_messages` 增量拉子会话转录。本次范围只
 * 对齐「展示」，抽屉里给的是快照已有的内容（任务描述 / 实时明细 / 输出尾窗）——
 * 拉子会话文件需要在 Web 端再加一条 RPC 通道，属新增协议面。
 */
const detail = ref<{ kind: 'agent' | 'run'; id: string } | null>(null)
const detailAgent = computed<AgentRun | null>(() =>
  detail.value?.kind === 'agent'
    ? hudSummary.value.agents.find((item) => item.id === detail.value?.id) ?? null
    : null,
)
const detailRun = computed<TerminalRun | null>(() =>
  detail.value?.kind === 'run'
    ? hudSummary.value.terminal.runs.find((item) => item.id === detail.value?.id) ?? null
    : null,
)
const detailTitle = computed(() => detailAgent.value?.label ?? detailRun.value?.commandFull ?? '')
const detailStateKey = computed(() => {
  const entry = detailAgent.value ?? detailRun.value
  return entry ? AGENT_STATE_LABEL_KEYS[entry.state] : ''
})
const detailText = computed(
  () => detailAgent.value?.output || detailAgent.value?.progress?.lastIntent || detailRun.value?.output || '',
)

function elapsedOf(startedAt?: number, durationMs?: number): string {
  if (typeof durationMs === 'number') return formatDurationLong(durationMs, t)
  if (typeof startedAt === 'number') return formatDurationLong(Math.max(0, now.value - startedAt), t)
  return ''
}

async function stopAgent(id: string): Promise<void> {
  const agent = hudSummary.value.agents.find((item) => item.id === id)
  if (!agent?.subagentId || !canWrite.value) return
  const confirmed = await confirmDialog({
    title: t('omp.hudStopAgent'),
    message: t('omp.hudStopAgentConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    const cancelled = await remote.cancelSubagent(props.tab, agent.subagentId)
    toast(cancelled ? t('omp.hudStopAgentDone') : t('omp.hudStopAgentNoop'), { type: cancelled ? 'success' : 'info' })
    // 状态不手动改：omp 推 subagent_lifecycle 帧，补拉快照兜住竞态
    await remote.refreshSubagents(props.tab).catch(() => undefined)
  } catch (error) {
    toast(`${t('omp.hudStopAgentFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  }
}

async function stopTerminal(): Promise<void> {
  if (!canWrite.value) return
  const confirmed = await confirmDialog({
    title: t('omp.hudStopTerminal'),
    message: t('omp.hudStopTerminalConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await remote.abortBash(props.tab)
    toast(t('omp.hudStopTerminalDone'), { type: 'success' })
  } catch (error) {
    toast(`${t('omp.hudStopTerminalFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  }
}

/* ---------- 上下文占用 ---------- */

/** 进度条口径与桌面 ContextPanel 一致：优先 omp 直报，其次 tokens / window 自算 */
const contextPercent = computed(() => {
  const s = status.value
  if (!s) return 0
  if (s.contextTokens > 0 && s.contextWindow > 0) {
    return Math.min(100, Math.round((s.contextTokens / s.contextWindow) * 100))
  }
  return Math.min(100, Math.max(0, Math.round(s.contextPercent)))
})
/** 窗口大小未知时不画进度条（画一条满格等于谎报溢出） */
const contextKnown = computed(() =>
  Boolean(status.value && status.value.contextWindow > 0 && status.value.contextTokens > 0),
)
const contextOpen = ref(false)
const averageSpeed = computed(() =>
  averageTokensPerSecond(status.value?.sessionTokens.total ?? 0, sumTurnDuration(turnSummaries.value)),
)

async function toggleEngineCompaction(enabled: boolean): Promise<void> {
  try {
    await remote.setAutoCompaction(props.tab, enabled)
  } catch (error) {
    toast(t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  }
}

/* ---------- 模型 / 思考 / 模式 ---------- */

const models = computed(() => state.value?.models ?? [])
const currentModel = computed(() => status.value?.model ?? '')
const thinkingLevel = computed(() => status.value?.thinkingLevel ?? '')
/** `status.model` 是 `provider/id` 选择器（与桌面 ModelPicker 同口径），按裸 id 比一个都匹配不上 */
const currentSpec = computed(() =>
  models.value.find((model) => (model.provider ? `${model.provider}/${model.id}` : model.id) === currentModel.value),
)
const thinkingOptions = computed<string[]>(() => {
  const levels = [...(currentSpec.value?.thinking?.efforts ?? [])]
  // 当前生效档永远可见：模型清单缺这一档时，下拉不能显示成空壳
  if (thinkingLevel.value && !levels.includes(thinkingLevel.value)) levels.unshift(thinkingLevel.value)
  return levels
})

const modelOptions = computed<SelectOption[]>(() =>
  models.value.map((model) => ({
    value: model.provider ? `${model.provider}/${model.id}` : model.id,
    label: `${model.name || model.id}${model.provider ? ` · ${model.provider}` : ''}`,
  })),
)
const thinkingSelectOptions = computed<SelectOption[]>(() =>
  thinkingOptions.value.map((level) => ({ value: level, label: level })),
)
const modeOptions = computed<SelectOption[]>(() =>
  CHAT_MODES.map((mode) => ({ value: mode, label: t(CHAT_MODE_META[mode].labelKey) })),
)

/** 当前档位：本地刚切过的优先，其次桌面端上报值；未运行会话回落默认档 edit */
const chatMode = computed<OmpChatMode>(() => remote.modeOf(props.tab) || 'edit')

// MySelect 的 update:modelValue 载荷是 unknown（桌面 ContextFilesPanel 的
// onPickProject 同一写法），这里统一收成字符串再判空。
async function chooseModel(value: unknown): Promise<void> {
  const selector = String(value)
  if (!selector || selector === currentModel.value) return
  try {
    await remote.setModel(props.tab, selector)
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  }
}

async function chooseThinking(value: unknown): Promise<void> {
  const level = String(value)
  if (!level || level === thinkingLevel.value) return
  try {
    await remote.setThinkingLevel(props.tab, level)
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  }
}

/** 进 plan 档前记一笔原档位：批准后要把执行档位还回去（与桌面 planLinkPrevMode 同义） */
const prevModeBeforePlan = ref<OmpChatMode | null>(null)

async function chooseMode(value: unknown): Promise<void> {
  const mode = normalizeChatMode(String(value))
  if (mode === chatMode.value) return
  // 恢复目标取 edit 而不是 full：批准一份计划不等于授予全部权限（桌面 2026-10-17 的教训）
  if (mode === 'plan') prevModeBeforePlan.value = chatMode.value === 'plan' ? 'edit' : chatMode.value
  try {
    await remote.setMode(props.tab, mode)
  } catch (error) {
    remote.link.detail = error instanceof Error ? error.message : String(error)
  }
}

/**
 * 「按计划执行」：恢复进入 plan 前的档位，再下发确认消息。
 *
 * 与桌面 `runPlanConfirm` 同一套语义。恢复的是引擎审批档位（overlay 热生效），
 * 模型上下文里留着的仍是 plan 档指令，所以确认消息必须强制重发新档位指令
 * （`sendPlanApproval` 内部处理，并剔掉与执行矛盾的 plan 指令）。
 */
async function runPlanConfirm(): Promise<void> {
  if (!canWrite.value || sending.value) return
  if (status.value?.exitCode != null) return
  const restore = prevModeBeforePlan.value ?? 'edit'
  sending.value = true
  stickToBottom.value = true
  try {
    if (chatMode.value === 'plan') await remote.setMode(props.tab, restore)
    await remote.sendPlanApproval(props.tab, t('omp.planRun'))
    prevModeBeforePlan.value = null
  } catch (error) {
    toast(t('omp.sendFailed', { error: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  } finally {
    sending.value = false
  }
}

function adjustPlan(): void {
  inputRef.value?.focus()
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

/* ---------- 斜杠命令补全（复用桌面菜单与匹配逻辑） ---------- */

const commandList = computed(() => state.value?.commands ?? [])
const {
  matches: slashMatches,
  matchCount: slashMatchCount,
  index: slashIndex,
  visible: slashVisible,
  sub: slashSub,
  accept: acceptSlashAt,
  handleKeydown: slashKeydown,
  caretAfterAccept,
} = useSlashCommands(draft, commandList, cursorPos)
const slashListboxId = slashCommandListboxId('remote-slash-commands')
const slashActiveOptionId = computed(() =>
  slashVisible.value ? slashCommandOptionId(slashListboxId, slashIndex.value) : undefined,
)

// 补全回填后把光标放回 token 之后：v-model 回写是异步的，必须等下一帧
watch(caretAfterAccept, (position) => {
  if (position === null) return
  caretAfterAccept.value = null
  void nextTick(() => inputRef.value?.setSelectionRange(position, position))
})

/** 同步 textarea 光标：keyup/click 都会改变它，只监听 input 覆盖不到鼠标移动 */
function syncCursor(event: Event): void {
  const target = event.target as HTMLTextAreaElement | null
  if (!target || typeof target.selectionStart !== 'number') return
  cursorPos.value = target.selectionStart
}

function acceptSlash(index: number): void {
  acceptSlashAt(index)
}

/** 上下文面板的「/命令」入口：斜杠命令原样下发（store 不拼指令前缀） */
function runSlashCommand(command: string): void {
  contextOpen.value = false
  void sendText(command)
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
 * 贴底跟随跟的是**内容高度**，不是消息条数：流式期间 applyFrame 是就地改写
 * `message.text`，数组长度不变，watch length 会让视图在几百个 delta 期间一动不动。
 */
const contentSize = computed(() => {
  let total = 0
  for (const message of messages.value) total += message.text.length
  return total
})
watch(contentSize, () => void scrollToBottom(), { immediate: true })

/* ---------- 生命周期 ---------- */

/**
 * 切会话必须重新拉取：宽屏下左栏常驻，组件实例不重建、onMounted 不会再跑。
 * 只靠 onMounted 的话新会话永远不会被 openTab，界面一直空着且没有恢复入口。
 */
watch(
  () => props.tab,
  async (tab) => {
    detail.value = null
    forceExpanded.value = null
    proseOnly.value = false
    prevModeBeforePlan.value = null
    stickToBottom.value = true
    await remote.openTab(tab)
    // 头部三块增强信息（模型下拉 / 上下文条 / 斜杠补全）互不依赖，并行发起
    void remote.loadModels(tab)
    void remote.loadStats(tab)
    void remote.loadCommands(tab)
    await scrollToBottom(true)
  },
  { immediate: true },
)

/** 会话被桌面端恢复起来（历史条目 → 运行中条目）后补拉一次，否则一直显示「未知模型」 */
watch(live, (value, previous) => {
  if (!value || previous) return
  const tab = props.tab
  void remote.loadModels(tab)
  void remote.loadStats(tab)
  void remote.loadCommands(tab)
})

/* ---------- 发送 ---------- */

async function sendText(text: string): Promise<void> {
  if (!text.trim() || sending.value || !canWrite.value) return
  const payloadImages = buildImages()
  sending.value = true
  stickToBottom.value = true
  try {
    await remote.send(props.tab, text, payloadImages.length ? payloadImages : undefined)
    images.value = []
  } catch (error) {
    toast(t('omp.sendFailed', { error: error instanceof Error ? error.message : String(error) }), { type: 'error' })
    throw error
  } finally {
    sending.value = false
  }
}

async function send(): Promise<void> {
  const text = draft.value.trim()
  if (!text || sending.value || !canWrite.value) return
  draft.value = ''
  try {
    await sendText(text)
  } catch {
    // 发送失败把草稿还回去：清空后失败 = 用户辛苦打的内容直接消失
    draft.value = text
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

/**
 * 批准后打字续跑：与点按钮同一条路径（恢复档位 + 强制重发档位指令），
 * 只是正文用用户自己写的那句。
 */
async function approvePlanByTyping(text: string): Promise<void> {
  const restore = prevModeBeforePlan.value ?? 'edit'
  sending.value = true
  stickToBottom.value = true
  try {
    await remote.setMode(props.tab, restore)
    await remote.sendPlanApproval(props.tab, text)
    prevModeBeforePlan.value = null
  } catch (error) {
    draft.value = text
    toast(t('omp.sendFailed', { error: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  } finally {
    sending.value = false
  }
}

/**
 * 键盘入口：补全菜单打开时先让菜单吃掉方向键/Tab/Enter/Esc（`slashKeydown`
 * 返回 true 即已处理），否则 Enter 发送、Shift+Enter 换行。
 * 中文输入法合成期间的 Enter 不发送（与桌面 ComposerBar 同一道守卫）。
 *
 * 打字批准计划：与桌面同一判据——必须是指名批准，说「这里改成 X」是调整计划，
 * 那种情况留在 plan 档让模型重新出计划才是对的。
 */
function onKeydown(event: KeyboardEvent): void {
  if (slashKeydown(event)) return
  if (event.isComposing || event.keyCode === 229) return
  if (event.key !== 'Enter' || event.shiftKey) return
  event.preventDefault()
  const text = draft.value.trim()
  if (!text || !canWrite.value || sending.value) return
  if (pendingPlanId.value && chatMode.value === 'plan' && isPlanApprovalText(text)) {
    draft.value = ''
    void approvePlanByTyping(text)
    return
  }
  void send()
}
</script>

<template>
  <div class="chat">
    <header class="chat-head">
      <!-- 宽屏左栏就在旁边，返回键是多余的 -->
      <button v-if="props.showBack" type="button" class="back" @click="emit('back')">{{ t('mobile.chat.back') }}</button>
      <div class="chat-title">
        <span class="chat-name">{{ title }}</span>
        <span class="head-sub">{{ currentModel || t('mobile.chat.unknownModel') }}</span>
      </div>
      <MyButton v-if="busy && canWrite" size="small" variant="secondary" outline @click="abort">
        {{ t('mobile.chat.stop') }}
      </MyButton>
    </header>

    <!-- 模型 / 思考 / 模式常驻：远程控制最常见的三个动作，藏进标题栏等于没有 -->
    <div class="picker">
      <label class="picker-label">{{ t('mobile.chat.model') }}</label>
      <MySelect
        class="picker-select"
        :model-value="currentModel"
        :options="modelOptions"
        :disabled="!canWrite"
        size="small"
        :placeholder="t('mobile.chat.unknownModel')"
        @update:model-value="chooseModel"
      />
      <label class="picker-label">{{ t('mobile.chat.thinking') }}</label>
      <MySelect
        class="picker-select"
        :model-value="thinkingLevel"
        :options="thinkingSelectOptions"
        :disabled="!canWrite"
        size="small"
        :placeholder="t('mobile.chat.unsupported')"
        @update:model-value="chooseThinking"
      />
      <label class="picker-label">{{ t('mobile.chat.modeLabel') }}</label>
      <MySelect
        class="picker-select"
        :model-value="chatMode"
        :options="modeOptions"
        :disabled="!canWrite"
        size="small"
        @update:model-value="chooseMode"
      />
    </div>

    <!-- 状态条：上下文占用 + 展开控制 + 净屏（与桌面 TranscriptPane 同一组动作） -->
    <div class="status-strip">
      <MyPopover
        v-model="contextOpen"
        trigger="click"
        placement="bottom-start"
        :width="320"
        :show-arrow="false"
        popper-class="remote-context-popper"
      >
        <template #reference>
          <button type="button" class="strip-btn">
            <span v-if="contextKnown" class="ctx">
              <span class="ctx-bar">
                <span
                  class="ctx-fill"
                  :class="{ warn: contextPercent >= 90 }"
                  :style="{ width: `${contextPercent}%` }"
                />
              </span>
              <span class="ctx-text">{{ t('mobile.chat.context', { n: contextPercent }) }}</span>
            </span>
            <span v-else class="ctx-text">{{ t('mobile.chat.contextUnknown') }}</span>
            <MyIcon :name="contextOpen ? 'ArrowUp' : 'ArrowDown'" class="strip-caret" />
          </button>
        </template>
        <ContextPanel
          v-if="status"
          :status="status"
          :avg-speed="averageSpeed"
          :now-speed="status.tokensPerSecond ?? 0"
          @run-slash="runSlashCommand"
          @toggle-engine-compaction="toggleEngineCompaction"
        />
      </MyPopover>
      <span class="strip-flex" />
      <MyTooltip :content="t(forceExpanded === false ? 'omp.expandAllBlocks' : 'omp.collapseAllBlocks')" placement="top">
        <button
          type="button"
          class="strip-icon"
          :class="{ 'is-on': forceExpanded === false }"
          :aria-label="t(forceExpanded === false ? 'omp.expandAllBlocks' : 'omp.collapseAllBlocks')"
          @click="forceExpanded = forceExpanded === false ? true : false"
        >
          <MyIcon :name="forceExpanded === false ? 'ArrowDown' : 'ArrowUp'" />
        </button>
      </MyTooltip>
      <MyTooltip :content="t(proseOnly ? 'omp.proseOnlyOff' : 'omp.proseOnlyOn')" placement="top">
        <button
          type="button"
          class="strip-icon"
          :class="{ 'is-on': proseOnly }"
          :aria-label="t(proseOnly ? 'omp.proseOnlyOff' : 'omp.proseOnlyOn')"
          @click="proseOnly = !proseOnly"
        >
          <MyIcon :name="proseOnly ? 'View' : 'Hide'" />
        </button>
      </MyTooltip>
    </div>

    <!-- 扩展状态卡（setStatus / setWidget）：插件在说话就有地方看 -->
    <ExtensionWidgetCards :statuses="state?.extStatuses ?? []" :widgets="state?.extWidgets ?? []" />

    <div class="stream-wrap">
      <div ref="scroller" class="stream" @scroll.passive="onScroll">
        <p v-if="!messages.length" class="empty">{{ t('mobile.chat.empty') }}</p>

        <!-- 行渲染复用桌面 MessageRow：思考折叠、工具卡分组、计划卡、每问小结
             都在它内部，两端口径因此不可能漂移。
             key 带会话身份：历史消息 id 由 mergeHistoryPage 合成 `hist-<序号>`，
             两个会话必然重名，只按 id 做 key 会跨会话复用行实例。 -->
        <MessageRow
          v-for="row in rows"
          :key="`${props.tab}:${row.message.id}`"
          :message="row.message"
          :summary="row.summary"
          :busy="busy"
          :pending-plan-id="pendingPlanId"
          :force-expanded="forceExpanded"
          :collapsed-by-default="row.collapsedByDefault"
          :hide-tools="proseOnly"
          @plan-run="runPlanConfirm"
          @plan-adjust="adjustPlan"
        />

        <!-- 提问已发出、omp 还没有任何回应：给「思考中」占位，否则看不出任务在不在跑 -->
        <div v-if="status?.awaitingResponse && !status?.exited" class="pending-row">
          <MyIcon name="Loading" class="pending-icon" />
          <span>{{ t('omp.thinkingPending') }}</span>
        </div>
      </div>

      <!-- 任务面板：进程 / 终端 / 智能体（桌面对话窗右上角那一块）。
           宽屏贴右上浮层（与桌面 session-hud-rail 同位置）；窄屏随流滚动，
           否则浮层会盖住消息流——手机上消息流才是主体。 -->
      <div class="hud-rail">
        <TaskHudPanel
          :tab-id="props.tab"
          :phases="state?.todos ?? []"
          :tools="hudTools"
          :subagents="state?.subagents ?? []"
          :idle="hudIdle"
          :active-agent-id="detail?.kind === 'agent' ? detail.id : null"
          :active-run-id="detail?.kind === 'run' ? detail.id : null"
          @select-agent="(id: string) => (detail = { kind: 'agent', id })"
          @select-run="(id: string) => (detail = { kind: 'run', id })"
          @stop-agent="stopAgent"
          @stop-terminal="stopTerminal"
        />
      </div>

      <!-- 详情抽屉：点面板行开，只给快照已有的内容（见脚本注释） -->
      <aside v-if="detailAgent || detailRun" class="detail">
        <header class="detail-head">
          <span class="detail-title">{{ detailTitle }}</span>
          <span v-if="detailStateKey" class="detail-state">{{ t(detailStateKey) }}</span>
          <span class="detail-time">
            {{
              elapsedOf(
                detailAgent?.startedAt ?? detailRun?.startedAt,
                detailAgent?.durationMs ?? detailRun?.durationMs,
              )
            }}
          </span>
          <button type="button" class="detail-close" :aria-label="t('common.close')" @click="detail = null">
            <MyIcon name="Close" />
          </button>
        </header>
        <p v-if="detailAgent?.prompt" class="detail-prompt">{{ detailAgent.prompt }}</p>
        <pre class="detail-body">{{ detailText || t('mobile.code.noOutput') }}</pre>
      </aside>
    </div>

    <!-- 审批 / ask / 选择 / 输入：桌面同一个弹窗，阻塞态位置固定 -->
    <UiRequestDialog :session="host" />

    <footer class="composer">
      <p v-if="!canWrite" class="readonly">
        {{ live ? t('mobile.approve.readOnly') : t('mobile.chat.waitResume') }}
      </p>
      <!-- 待发送图片：缩略图 + 单张删除；发送成功才清空 -->
      <div v-if="images.length" class="composer-images">
        <span v-for="image in images" :key="image.id" class="image-chip">
          <img :src="image.preview" :alt="image.name" />
          <button
            type="button"
            class="image-remove"
            :aria-label="t('mobile.chat.removeImage', { name: image.name })"
            @click="removeImage(image.id)"
          >
            ×
          </button>
        </span>
      </div>
      <SlashCommandMenu
        v-if="slashVisible"
        :commands="slashMatches"
        :active-index="slashIndex"
        :total="slashMatchCount"
        :sub="slashSub"
        :id="slashListboxId"
        :aria-label="t('mobile.chat.inputPlaceholder')"
        @accept="acceptSlash"
        @hover="slashIndex = $event"
      />
      <div class="composer-row">
        <input
          ref="fileInput"
          type="file"
          accept="image/*"
          multiple
          class="file-input"
          @change="addImageFiles(($event.target as HTMLInputElement).files)"
        />
        <MyTooltip :content="imageBusy ? t('mobile.chat.processingImage') : t('mobile.chat.addImage')" placement="top">
          <button
            type="button"
            class="attach"
            :disabled="!canWrite || imageBusy"
            :aria-label="imageBusy ? t('mobile.chat.processingImage') : t('mobile.chat.addImage')"
            @click="fileInput?.click()"
          >
            <MyIcon name="Picture" />
          </button>
        </MyTooltip>
        <textarea
          ref="inputRef"
          v-model="draft"
          class="input"
          rows="1"
          :placeholder="canWrite ? t('mobile.chat.inputPlaceholder') : t('mobile.chat.readOnlyPlaceholder')"
          :disabled="!canWrite"
          :aria-label="t('mobile.chat.inputPlaceholder')"
          role="combobox"
          :aria-expanded="slashVisible"
          :aria-controls="slashListboxId"
          :aria-activedescendant="slashActiveOptionId"
          @keydown="onKeydown"
          @keyup="syncCursor"
          @click="syncCursor"
        />
        <MyButton
          v-if="busy"
          size="small"
          variant="secondary"
          outline
          :disabled="!canWrite"
          @click="abort"
        >
          {{ t('mobile.chat.stop') }}
        </MyButton>
        <MyButton
          v-else
          size="small"
          variant="primary"
          :disabled="!canWrite || !draft.trim() || sending"
          @click="send"
        >
          {{ t('mobile.chat.send') }}
        </MyButton>
      </div>
    </footer>
  </div>
</template>

<style scoped lang="scss">
.chat {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-base);
  color: var(--text-primary);
}

.chat-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.back {
  border: 0;
  background: none;
  color: var(--accent);
  font-size: $fs-sm;
  cursor: pointer;
  padding: $space-1;
}

.chat-title {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.chat-name {
  font-size: $fs-sm;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.head-sub {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  font-family: $font-mono;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.picker {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: $space-1 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  flex-wrap: wrap;
  flex-shrink: 0;
}

.picker-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.picker-select {
  width: 116px;

  @media (min-width: 900px) {
    width: 170px;
  }
}

.status-strip {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.strip-btn,
.strip-icon {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  border: 0;
  border-radius: $radius-sm;
  background: none;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;
  padding: 2px $space-1;

  &:hover {
    background: var(--bg-elevated);
  }

  &.is-on {
    color: var(--accent);
  }
}

.strip-flex {
  flex: 1;
}

.strip-caret {
  font-size: $fs-xs;
}

.ctx {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
}

.ctx-bar {
  width: 46px;
  height: 4px;
  border-radius: 2px;
  background: var(--bg-elevated);
  overflow: hidden;
}

.ctx-fill {
  display: block;
  height: 100%;
  background: var(--accent);

  &.warn {
    background: var(--warning);
  }
}

.ctx-text {
  font-size: $fs-xs;
  font-family: $font-mono;
  color: var(--text-secondary);
}

.stream-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}

.stream {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  overscroll-behavior: contain;
}

.empty {
  margin: $space-6 0;
  text-align: center;
  color: var(--text-tertiary);
  font-size: $fs-sm;
}

.pending-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  align-self: flex-start;
  padding: $space-2 $space-3;
  border-radius: $radius-md;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: $fs-sm;
}

.pending-icon {
  color: var(--accent);
}

.hud-rail {
  display: none;

  @media (min-width: 900px) {
    display: block;
    position: absolute;
    top: $space-2;
    right: $space-2;
    width: min(320px, 40%);
    max-height: calc(100% - #{$space-4});
    overflow-y: auto;
    z-index: 3;
  }
}

.detail {
  position: absolute;
  inset: auto 0 0 0;
  max-height: 55%;
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2 $space-3;
  background: var(--bg-surface);
  border-top: 1px solid var(--border-base);
  z-index: 4;

  @media (min-width: 900px) {
    inset: 0 0 0 auto;
    width: min(420px, 60%);
    max-height: 100%;
    border-top: 0;
    border-left: 1px solid var(--border-base);
  }
}

.detail-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
}

.detail-title {
  flex: 1;
  min-width: 0;
  font-size: $fs-sm;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-state,
.detail-time {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  font-family: $font-mono;
}

.detail-close {
  border: 0;
  background: none;
  color: var(--text-tertiary);
  cursor: pointer;
  padding: $space-1;
  display: inline-flex;
}

.detail-prompt {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.detail-body {
  margin: 0;
  flex: 1;
  overflow: auto;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.55;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.composer {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2 $space-3 calc(#{$space-2} + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  position: relative;
}

.readonly {
  margin: 0;
  font-size: $fs-xs;
  color: var(--warning);
}

.composer-images {
  display: flex;
  gap: $space-1;
  flex-wrap: wrap;
}

.image-chip {
  position: relative;
  display: inline-block;

  img {
    width: 52px;
    height: 52px;
    object-fit: cover;
    border-radius: $radius-sm;
    border: 1px solid var(--border-base);
  }
}

.image-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  line-height: 16px;
  border-radius: 50%;
  border: 0;
  background: var(--danger);
  color: var(--bg-base);
  cursor: pointer;
  font-size: $fs-xs;
}

.composer-row {
  display: flex;
  align-items: flex-end;
  gap: $space-1;
}

.file-input {
  display: none;
}

.attach {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: $radius-sm;
  border: 1px solid var(--border-base);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.input {
  flex: 1;
  min-width: 0;
  resize: none;
  border-radius: $radius-sm;
  border: 1px solid var(--border-base);
  background: var(--bg-base);
  color: var(--text-primary);
  font-size: $fs-sm;
  font-family: inherit;
  line-height: 1.5;
  padding: $space-2;
  max-height: 160px;
}
</style>
