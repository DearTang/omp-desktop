<script setup lang="ts">
/**
 * 任务面板（会话窗口右上角，默认展开）——右侧任务概览 HUD：
 * - 进程：AI 的 todoPhases（阶段 + 任务状态 + 完成度）；
 * - 终端：bash 工具调用的统计（累计耗时 · 后台数）与逐条命令；
 * - 智能体：task 工具调起的子智能体列表与执行状态（六态词汇表 + 类型/后台标记，
 *   对齐 ZCode 的子代理投影）。
 *
 * 布局（v1.28.0 调整）：冻结行只留**计数**，三个区块的标题与折叠开关都收进面板体内。
 * 此前进程清单的标题行浮在冻结行、清单在面板体，标题与内容被面板边缘割开，
 * 读起来像两个东西。现在冻结行是「概览条」（进程 x/y · 终端 n · 智能体 n），
 * 点计数可展开对应区块；区块自己的头留在内容上方。
 */
import { computed, ref, type Ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useNow } from '@/composables/useNow'
import { useViewActive } from '@/composables/useViewActive'
import { MyIcon, MyTag } from '@/components/MyUI'
import type { SubagentView, ToolCallView, TodoItemView, TodoPhaseView, TodoStatus } from '@/services/omp/transcript'
import {
  agentRunStateSemantics,
  statusCssStyle,
  todoStatusSemantics,
  type StatusSemantics,
} from '@/services/omp/status-semantics'
import {
  agentElapsedMs,
  summarizeTools,
  translateTaskText,
  AGENT_STATE_LABEL_KEYS,
  type AgentRun,
  type AgentRunState,
} from './task-hud'
import { formatDurationLong } from '@/services/omp/turn-stats'
import { useSessionUi } from './session-ui-state'


const { t } = useLocale()
const props = defineProps<{
  phases: TodoPhaseView[]
  tools: ToolCallView[]
  activeAgentId?: string | null
  /**
   * 子智能体实时快照。后台/批量派发的 task 工具派发即返回 success，
   * 工具条目上的终态是「派发成功」而非「子智能体跑完」——不接快照的话面板会把
   * 还在跑的子智能体显示成「耗时 <1s」（用户实测 01a14259）。
   */
  subagents?: SubagentView[]
  /** 会话内后台工作流的智能体投影（pi-dynamic-workflows）；只读，无停止按钮 */
  workflowAgents?: AgentRun[]
  /** 右侧详情窗口当前展开的终端条目（用于高亮选中项） */
  activeRunId?: string | null
  /** 会话空闲（回合已结束/进程已退出）：仍处 running 的调用降级为「已中断」 */
  idle?: boolean
  /** 会话历史正在重载（切分支 / 查看完整会话）：清空期沿用上一帧可见性，防面板闪退 */
  historyBusy?: boolean
  tabId?: string
  /**
   * 我自己打开的终端（PTY）运行数——与 bash 工具调用统计区分开：
   * 下面那些条目是 agent 跑的命令，这一行是用户手动开的终端 tab。
   */
  myTerminalRunning?: number
  /** 我自己打开的终端总数（含已退出的 tab） */
  myTerminalTotal?: number
}>()
const emit = defineEmits<{
  'select-agent': [id: string]
  'select-run': [id: string]
  /** 停止该智能体（传条目 id：快照 id 由宿主解析，面板不猜） */
  'stop-agent': [id: string]
  /** 停止运行中的终端命令（omp 无单条粒度，宿主按「全部」处理） */
  'stop-terminal': []
  /** 打开底部终端面板（「我的终端」行；面板已开着则由宿主聚焦） */
  'open-terminal': []
}>()

/**
 * 面板开合归会话显示状态（session-ui-state）：组件跨会话复用，ref 会串——
 * 会话 A 收起任务面板后切到会话 B 仍停着收起态（用户 2026-10-15 报的串状态）。
 * 用 computed 包装保留 Ref<boolean> 接口，调用方（计数芯片 toggleSection）不改。
 */
const sessionUi = useSessionUi(() => props.tabId)

/** 整个面板默认展开（用户可收起，收起状态跟随会话） */
const collapsed = computed({
  get: () => sessionUi.value.hudCollapsed,
  set: (value: boolean) => {
    sessionUi.value.hudCollapsed = value
  },
})
/**
 * 区块默认开合：进程是这轮的主要叙事，默认展开；终端是命令流水，默认收起——
 * 它的条目最吵（等宽长命令），默认摊开会把进程清单挤出视野。
 */
const procOpen = computed({
  get: () => sessionUi.value.hudProcOpen,
  set: (value: boolean) => {
    sessionUi.value.hudProcOpen = value
  },
})
const terminalOpen = computed({
  get: () => sessionUi.value.hudTerminalOpen,
  set: (value: boolean) => {
    sessionUi.value.hudTerminalOpen = value
  },
})
/** 「我的终端」区块开合：面板开着才算「看到了自己的终端」，默认收起（与 bash 区块同口径） */
const myTerminalOpen = computed({
  get: () => sessionUi.value.hudMyTerminalOpen,
  set: (value: boolean) => {
    sessionUi.value.hudMyTerminalOpen = value
  },
})
const agentsOpen = computed({
  get: () => sessionUi.value.hudAgentsOpen,
  set: (value: boolean) => {
    sessionUi.value.hudAgentsOpen = value
  },
})

interface CountChip {
  key: 'proc' | 'terminal' | 'myTerminal' | 'agents'
  titleKey: 'omp.hudProcessTitle' | 'omp.hudTerminalTitle' | 'omp.hudMyTerminalTitle' | 'omp.hudAgentsTitle'
  icon: string
  count: number
  text: string
  /** 运行中：靠数字闪烁表达，不写「运行」二字 */
  busy: boolean
  open: Ref<boolean>
}

/** 我的终端：宿主按当前归属（会话 / 欢迎态）算好传入，这里只展示 */
const myTerminalRunning = computed(() => props.myTerminalRunning ?? 0)
const myTerminalTotal = computed(() => props.myTerminalTotal ?? 0)
/** 会话仍在干活（未完成 / 未中断 / 未异常退出）：任务信息只在这一态展示 */
const working = computed(() => props.idle !== true)

/**
 * 概览条的四枚计数芯片：同一份描述驱动，改行为不用四处同步改。
 * 「我的终端」与 bash 终端分开：前者是用户手动开的 PTY tab，后者是 agent 跑的命令，
 * 合在一枚芯片里 done/total 与数字都对不上用户看到的东西。
 */
const countChips = computed<CountChip[]>(() => [
  {
    key: 'proc',
    titleKey: 'omp.hudProcessTitle',
    icon: 'List',
    count: working.value ? total.value : 0,
    text: working.value ? `${done.value}/${total.value}` : '',
    busy: working.value && running.value > 0,
    open: procOpen,
  },
  {
    key: 'terminal',
    titleKey: 'omp.hudTerminalTitle',
    icon: 'Terminal',
    count: working.value ? terminal.value.total : 0,
    text: working.value ? `${terminal.value.done}/${terminal.value.total}` : '',
    busy: working.value && terminal.value.running > 0,
    open: terminalOpen,
  },
  {
    key: 'myTerminal',
    titleKey: 'omp.hudMyTerminalTitle',
    icon: 'Monitor',
    count: myTerminalTotal.value,
    text: `${myTerminalRunning.value}/${myTerminalTotal.value}`,
    busy: myTerminalRunning.value > 0,
    open: myTerminalOpen,
  },
  {
    key: 'agents',
    titleKey: 'omp.hudAgentsTitle',
    icon: 'Robot',
    count: working.value ? agents.value.length : 0,
    text: working.value ? `${agentsDone.value}/${agents.value.length}` : '',
    busy: working.value && agentsRunning.value > 0,
    open: agentsOpen,
  },
])

/**
 * 点计数芯片切换区块。面板收起时点「展开」要先撑开面板：
 * 此前只翻区块开关——todo-body 是 v-show 隐藏的，点了没有任何可见变化，
 * 是一枚死按钮。展开动作永远生效；收起动作在面板收起时无从谈起，忽略。
 */
function toggleSection(chip: CountChip): void {
  chip.open.value = !chip.open.value
  if (chip.open.value) collapsed.value = false
}

/* ---------- 进程（todoPhases） ---------- */

const allTasks = computed(() => props.phases.flatMap((phase) => phase.tasks))
const total = computed(() => allTasks.value.length)
const done = computed(() => allTasks.value.filter((task) => task.status === 'completed').length)
/**
 * 执行中计数：会话空闲（回合已结束 / 进程已退出）时，in_progress 只是上一回合的残留状态，
 * 不能再算「执行中」——否则会话已经停了，面板还挂着「执行中 1」。
 */
const running = computed(() =>
  props.idle ? 0 : allTasks.value.filter((task) => task.status === 'in_progress').length,
)

/** 空闲时仍停留在 in_progress 的条目：展示为「已中断」（暂停图标），与真实执行区分 */
function isPaused(task: TodoItemView): boolean {
  return props.idle === true && task.status === 'in_progress'
}

function taskSemantics(task: TodoItemView): StatusSemantics {
  return isPaused(task) ? agentRunStateSemantics('interrupted') : todoStatusSemantics(task.status)
}

function taskIcon(task: TodoItemView): string {
  return taskSemantics(task).icon
}

/**
 * 是否给图标挂转圈：真的在执行，而不是空闲态残留的 in_progress。
 * 后者语义是「已中断」（暂停图标），让它转起来等于把停掉的活儿说成在跑。
 */
function isTodoBusy(task: TodoItemView): boolean {
  return task.status === 'in_progress' && !isPaused(task)
}

function taskIconTitle(task: TodoItemView): string {
  return isPaused(task) ? t('omp.agentStateInterrupted') : statusLabel(task.status)
}

const STATUS_LABEL_KEY: Record<TodoStatus, string> = {
  pending: 'omp.todoPending',
  in_progress: 'omp.todoInProgress',
  completed: 'omp.todoCompleted',
  blocked: 'omp.todoBlocked',
  abandoned: 'omp.todoAbandoned',
}

function statusLabel(status: TodoStatus): string {
  return t(STATUS_LABEL_KEY[status])
}

/** 任务原文（悬停 title 保留模型原文，避免术语映射后与工具输出对不上） */
function taskTitle(task: TodoItemView): string {
  return task.blocker ? `${task.content}（${task.blocker}）` : task.content
}

/**
 * 阶段名 / 任务名：渲染前做术语映射（英文 → 当前语言），未命中保留原文。
 * 只覆盖 AI 写出的计划任务文本；终端命令与智能体标签不在此列。
 */
function taskLabel(task: TodoItemView): string {
  return translateTaskText(task.content, t)
}

function phaseLabel(name: string): string {
  return translateTaskText(name, t)
}

/* ---------- 终端 / 智能体（工具调用聚合，六态展示状态） ---------- */

const summary = computed(() =>
  summarizeTools(props.tools, { idle: props.idle === true, subagents: props.subagents ?? [] }),
)
const terminal = computed(() => summary.value.terminal)
const agents = computed(() => [...summary.value.agents, ...(props.workflowAgents ?? [])])
/** 智能体：已完成（非运行中）/ 正在运行，芯片「x/y」与闪烁都取这两值 */
const agentsRunning = computed(() => agents.value.filter((agent) => agent.state === 'running').length)
const agentsDone = computed(() => agents.value.length - agentsRunning.value)


/** 每秒时钟：驱动运行中智能体的「已运行 x 分 x 秒」（无运行中智能体 / 视图被缓存时停表） */
const viewActive = useViewActive()
const now = useNow(1000, () => viewActive.value && agents.value.some((agent) => agent.state === 'running'))

function agentDuration(agent: (typeof agents.value)[number]): string {
  const ms = agentElapsedMs(agent, now.value)
  return ms === undefined ? '' : formatDurationLong(ms, t)
}

/** 终端区块头部摘要：「15秒 · 1后台」（无后台调用时只显示耗时） */
const terminalMeta = computed(() => {
  const parts: string[] = []
  if (terminal.value.totalMs > 0) parts.push(formatDurationLong(terminal.value.totalMs, t))
  if (terminal.value.background > 0) parts.push(t('omp.hudBackground', { n: terminal.value.background }))
  return parts.join(' · ')
})

/** 六态智能体/终端展示状态的唯一语义投影。 */
function stateSemantics(state: AgentRunState): StatusSemantics {
  return agentRunStateSemantics(state)
}

function stateLabel(state: AgentRunState): string {
  return t(AGENT_STATE_LABEL_KEYS[state])
}

/**
 * 能否对这条智能体发停止：运行中 + 已知子智能体快照 id。
 *
 * 没有快照 id 时按钮不渲染——cancel_subagent 只认子智能体自己的 id，
 * 拿工具调用 id 去调必然返回 cancelled=false，点了等于空转。
 */
function canStopAgent(agent: (typeof agents.value)[number]): boolean {
  return agent.state === 'running' && !!agent.subagentId
}

/**
 * 面板显隐：四个数据源（计划 / 终端 / 我的终端 / 智能体）任一非空就渲染。
 *
 * 历史重载（切分支、查看完整会话）期间 rpc-client 会把 messages 清空再翻页，
 * 终端与智能体两个源瞬间归零，`v-if` 直接把整块 section 拆掉 ——
 * 表现为「任务面板莫名其妙消失又出现」。重载是过程态不是空态，
 * 期间沿用上一帧的可见性，翻完再收敛。
 */
const lastNonEmpty = ref(false)
const visible = computed(() => {
  // 回答完成 / 中断 / 模型异常退出 → idle：进程、终端、智能体三块清空，
  // 只留用户自己的「我的终端」入口
  const nonEmpty =
    myTerminalTotal.value > 0 ||
    (working.value && (total.value > 0 || terminal.value.total > 0 || agents.value.length > 0))
  if (nonEmpty) lastNonEmpty.value = true
  // 只有确定加载完了才允许收回：清空只发生在历史重载那一刻
  return nonEmpty || (lastNonEmpty.value && props.historyBusy === true && working.value)
})
</script>

<template>
  <section v-if="visible" class="todo-panel" :class="{ collapsed }">
    <!-- 冻结行 = 概览条：只摆三个计数，点哪个展开/收起哪个区块。
         区块自己的标题行在面板体内（见下），冻结行不再重复区块名与箭头。
         计数芯片的可访问名必须是「区块名 + 数」：光秃秃的「3/5」读屏听不出管的是哪块。 -->
    <header class="todo-head">
      <span class="todo-title">{{ t('omp.hudTitle') }}</span>
      <button
        v-for="chip in countChips"
        :key="chip.key"
        v-show="chip.count > 0"
        type="button"
        class="hud-count"
        :class="{ 'is-open': chip.open.value }"
        :aria-expanded="chip.open.value"
        :aria-label="`${t(chip.titleKey)}: ${chip.text}`"
        :title="t(chip.titleKey)"
        @click="toggleSection(chip)"
      >
        <!-- 运行中靠图标与数字一起闪：不再挂「运行 n」标签，概览条一列三枚更整齐 -->
        <MyIcon :name="chip.icon" class="hud-count-icon" :class="{ 'is-busy': chip.busy, 'is-pulse': chip.busy }" />
        <span class="hud-count-num" :class="{ 'is-busy': chip.busy }">{{ chip.text }}</span>
      </button>
      <span class="todo-flex" />
      <button
        type="button"
        class="todo-toggle"
        :title="collapsed ? t('omp.todoExpand') : t('omp.todoCollapse')"
        :aria-expanded="!collapsed"
        @click="collapsed = !collapsed"
      >
        <MyIcon :name="collapsed ? 'ChevronUp' : 'ChevronDown'" />
      </button>
    </header>

    <div v-show="!collapsed" class="todo-body">
      <!-- 我的终端：用户手动开的 PTY tab。与下方 bash 调用统计分开渲染——
           那是 agent 跑的命令，这是用户自己的终端，混在一个区块里数字对不上。 -->
      <div v-if="myTerminalTotal > 0" class="hud-section">
        <button type="button" class="hud-section-head" :aria-expanded="myTerminalOpen" @click="myTerminalOpen = !myTerminalOpen">
          <MyIcon :name="myTerminalOpen ? 'ChevronDown' : 'ChevronRight'" class="hud-chevron" />
          <span class="hud-section-title">{{ t('omp.hudMyTerminalTitle') }}</span>
          <span class="hud-section-meta">{{ myTerminalRunning }}/{{ myTerminalTotal }}</span>
          <span v-if="myTerminalRunning > 0" class="hud-section-meta hud-my-terminal-running">{{ t('omp.hudMyTerminalRunning') }}</span>
        </button>
        <div v-show="myTerminalOpen" class="hud-section-body">
          <button type="button" class="todo-item hud-run" @click="emit('open-terminal')">
            <MyIcon name="Terminal" class="todo-icon" :class="{ 'is-spin': myTerminalRunning > 0 }" />
            <span class="hud-run-cmd" :title="t('omp.hudMyTerminalTitle')">{{ t('omp.hudMyTerminalOpen') }}</span>
          </button>
        </div>
      </div>

      <!-- 进程：标题行与清单同在面板体内，冻结行只留计数 -->
      <div v-if="working && total > 0" class="hud-section">
        <button type="button" class="hud-section-head" :aria-expanded="procOpen" @click="procOpen = !procOpen">
          <MyIcon :name="procOpen ? 'ChevronDown' : 'ChevronRight'" class="hud-chevron" />
          <span class="hud-section-title">{{ t('omp.hudProcessTitle') }}</span>
          <span class="hud-section-meta">{{ done }}/{{ total }}</span>
        </button>
        <div v-show="procOpen" class="hud-section-body">
          <div v-for="(phase, index) in phases" :key="`${phase.name}-${index}`" class="todo-phase">
            <div v-if="phase.name" class="todo-phase-name" :title="phase.name">{{ phaseLabel(phase.name) }}</div>
            <ul class="todo-list">
              <li
                v-for="(task, taskIndex) in phase.tasks"
                :key="`${task.content}-${taskIndex}`"
                class="todo-item"
                :class="[task.status, taskSemantics(task).className, { paused: isPaused(task) }]"
                :style="statusCssStyle(taskSemantics(task))"
              >
                <MyIcon
                  :name="taskIcon(task)"
                  class="todo-icon"
                  :class="{ 'is-spin': isTodoBusy(task) }"
                  :title="taskIconTitle(task)"
                />
                <span class="todo-text" :title="taskTitle(task)">{{ taskLabel(task) }}</span>
              </li>
            </ul>
          </div>
        </div>
      </div>

      <!-- 终端：bash 调用统计与命令清单 -->
      <div v-if="working && terminal.total > 0" class="hud-section">
        <!-- 停止按钮不能嵌进 .hud-section-head（它是 button）：并排放在同一行的容器里 -->
        <div class="hud-section-bar">
          <button type="button" class="hud-section-head" :aria-expanded="terminalOpen" @click="terminalOpen = !terminalOpen">
            <MyIcon :name="terminalOpen ? 'ChevronDown' : 'ChevronRight'" class="hud-chevron" />
            <span class="hud-section-title">{{ t('omp.hudTerminalTitle') }}</span>
            <span class="hud-section-meta">{{ terminal.done }}/{{ terminal.total }}</span>
            <span v-if="terminalMeta" class="hud-section-meta">{{ terminalMeta }}</span>
          </button>
          <button
            v-if="terminal.running > 0"
            type="button"
            class="hud-stop"
            :title="t('omp.hudStopTerminal')"
            :aria-label="t('omp.hudStopTerminal')"
            @click="emit('stop-terminal')"
          >
            <MyIcon name="VideoPause" />
          </button>
        </div>
        <div v-show="terminalOpen" class="hud-section-body">
          <ul class="todo-list">
            <!-- 点条目 → 右侧详情窗口展开该命令的输出（此前是纯 li，点不动也看不到内容） -->
            <li v-for="run in terminal.runs" :key="run.id" class="hud-run-row">
              <button
                type="button"
                class="todo-item hud-run"
                :class="[
                  `hud-state-${run.state}`,
                  stateSemantics(run.state).className,
                  { 'is-active': run.id === props.activeRunId },
                ]"
                :style="statusCssStyle(stateSemantics(run.state))"
                @click="emit('select-run', run.id)"
              >
                <MyIcon
                  :name="stateSemantics(run.state).icon"
                  class="todo-icon"
                  :class="{ 'is-spin': run.state === 'running' }"
                  :title="stateLabel(run.state)"
                />
                <code class="hud-run-cmd" :title="run.command">{{ run.command || '—' }}</code>
                <span v-if="run.background" class="hud-run-flag">{{ t('omp.agentBackground') }}</span>
                <span v-else-if="run.durationMs != null" class="hud-section-meta">{{ formatDurationLong(run.durationMs, t) }}</span>
              </button>
            </li>
          </ul>
        </div>
      </div>

      <!-- 智能体：task 工具调起的子智能体 + 后台工作流（pi-dynamic-workflows）智能体 -->
      <div v-if="working && agents.length > 0" class="hud-section">
        <button type="button" class="hud-section-head" :aria-expanded="agentsOpen" @click="agentsOpen = !agentsOpen">
          <MyIcon :name="agentsOpen ? 'ChevronDown' : 'ChevronRight'" class="hud-chevron" />
          <span class="hud-section-title">{{ t('omp.hudAgentsTitle') }}</span>
          <span class="hud-section-meta">{{ agentsDone }}/{{ agents.length }}</span>
        </button>
        <div v-show="agentsOpen" class="hud-section-body">
          <ul class="todo-list">
            <li v-for="agent in agents" :key="agent.id" class="hud-agent-row">
              <!-- 点击条目 → 右侧展开该子智能体的运行详情 -->
              <button
                type="button"
                class="todo-item agent-item"
                :class="[
                  `hud-state-${agent.state}`,
                  stateSemantics(agent.state).className,
                  { 'is-active': agent.id === props.activeAgentId },
                ]"
                :style="statusCssStyle(stateSemantics(agent.state))"
                :title="agent.prompt || agent.label"
                @click="emit('select-agent', agent.id)"
              >
                <MyIcon
                  :name="stateSemantics(agent.state).icon"
                  class="todo-icon"
                  :class="{ 'is-spin': agent.state === 'running' }"
                  :title="stateLabel(agent.state)"
                />
                <span class="todo-text">{{ agent.label }}</span>
                <MyTag v-if="agent.type" size="small" effect="plain" class="hud-agent-type">{{ agent.type }}</MyTag>
                <span v-if="agent.background" class="hud-run-flag">{{ t('omp.agentBackground') }}</span>
                <!-- 时长文案随状态走，与 AgentDetailPanel / TerminalRunPanel 同口径：
                     运行中「已运行 x」是活的读数，跑完后同一位置换成「耗时 x」。
                     此前这里无条件取「已运行」，完成的与失败的也顶着「已运行」，
                     肉眼分不出这三个状态。 -->
                <span v-if="agentDuration(agent)" class="hud-agent-time">
                  {{
                    t(agent.state === 'running' ? 'omp.agentElapsedRunning' : 'omp.agentElapsedDone', {
                      time: agentDuration(agent),
                    })
                  }}
                </span>
              </button>
              <!-- 停止按钮是条目的**兄弟**而不是子节点：button 不能嵌套 button。
                   只在运行中且快照 id 已知时出现——cancel_subagent 要的是子智能体
                   自己的 id，拿工具调用 id 去调必然 cancelled=false。 -->
              <button
                v-if="canStopAgent(agent)"
                type="button"
                class="hud-stop"
                :title="t('omp.hudStopAgent')"
                :aria-label="t('omp.hudStopAgent')"
                @click="emit('stop-agent', agent.id)"
              >
                <MyIcon name="VideoPause" />
              </button>
            </li>
          </ul>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
/* 位于会话区右侧栏（.session-hud-rail）内：详情面板展开时两者按比例分高 */
.todo-panel {
  flex: 0 1 auto;
  width: 320px;
  max-width: 100%;
  /* 高度上限双保险：60% 相对右侧栏（rail），rail 已抬到输入卡上方，
     但矮窗口下 60% 仍可能很长；再封 480px（约 18 条任务行）绝对上限，
     条目更多时内部滚动（.todo-body overflow-y: auto）。 */
  max-height: min(60%, 480px);
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  /* 与顶部信息栏 / 底部输入卡同属悬浮卡族：跟随「界面不透明度」，背景保持一致 */
  background: var(--glass-bg-float);
  box-shadow: var(--shadow-md);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  font-size: $fs-xs;

  &.collapsed {
    width: auto;
    max-height: none;
  }
}

/* 冻结行：概览条（标题 + 三个计数），不参与 body 滚动 */
.todo-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-1;
}

/* 计数芯片：图标 + 数字，点它展开对应区块。
   收起态用描边表达「有内容但没展开」，展开态填一层强调底——两态不靠颜色单独区分，
   底色与描边都在，色弱/暗色下也读得出开合。
   .is-open:hover 必须显式写：&:hover 与 &.is-open 同权重（各 0,2,0），谁后声明谁赢，
   只写 &:hover 时展开态的 hover 永远不生效，指针悬上去没有任何反馈。 */
.hud-count {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 20px;
  padding: 0 $space-1;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font: inherit;
  font-size: $fs-xs;
  cursor: pointer;
  transition: background $duration-fast ease, color $duration-fast ease,
    border-color $duration-fast ease;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-secondary);
  }

  &.is-open {
    border-color: color-mix(in srgb, var(--accent) 45%, transparent);
    background: var(--accent-subtle);
    color: var(--accent);
  }

  &.is-open:hover {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 22%, transparent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.hud-count-icon {
  display: inline-flex;
  font-size: 11px;
}

.hud-count-num {
  font-family: $font-mono;
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
}

/* 运行中的数字：与图标一起闪。不写「运行」二字，闪烁本身就是状态；
   .is-busy（全局）只着色，这里补的是「还在跑」的动态信号。
   reduced-motion 下装饰动效整体停用（utilities.scss），静止的强调色仍读得出重点。 */
.hud-count-num.is-busy {
  animation: hud-count-blink 1.2s ease-in-out infinite;
}

@keyframes hud-count-blink {
  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: 0.4;
  }
}

/* 执行中标签：概览条末尾的全局态，与三个计数不是一类东西，间距拉开一点 */
.hud-running-tag {
  margin-left: $space-1;
}

.todo-title {
  font-weight: 600;
  color: var(--text-primary);
  margin-right: $space-1;
}

.todo-flex {
  flex: 1;
}

.todo-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-disabled);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }
}

.todo-body {
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

/* 区块：可折叠的分组（进程 / 终端 / 智能体） */
.hud-section {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

/* 区块标题行与停止按钮并排：停止按钮不能嵌在 .hud-section-head 里（那是 button） */
.hud-section-bar {
  display: flex;
  align-items: center;
  gap: $space-1;
}

/* 行容器内让标题按钮吃掉剩余宽度，停止按钮靠右。
   不能直接给 .hud-section-head 加 flex:1：区块是 column 容器，那会变成纵向拉伸。 */
.hud-section-bar .hud-section-head {
  flex: 1;
}

.hud-section-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: 2px $space-1;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  text-align: left;
  min-width: 0;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-secondary);
  }
}

/* 停止按钮（终端区块头 / 智能体行共用）：小号方形图标按钮。
   危险色只出现在悬停态——常驻红按钮在只读面板里视觉噪音太大，
   但 aria-label 与 title 一直说明它做什么。 */
.hud-stop {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: 11px;
  cursor: pointer;
  transition: color $duration-fast ease, border-color $duration-fast ease,
    background $duration-fast ease;

  &:hover {
    border-color: var(--warning);
    background: color-mix(in srgb, var(--warning) 15%, transparent);
    color: var(--warning);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 智能体行：条目与停止按钮并排（条目占满剩余宽度） */
.hud-agent-row {
  display: flex;
  align-items: center;
  gap: $space-1;
  list-style: none;
  padding: 0;
  margin: 0;
}

.hud-chevron {
  display: inline-flex;
  font-size: 10px;
  color: var(--text-disabled);
}

.hud-section-title {
  font-weight: 600;
  color: var(--text-secondary);
}

.hud-section-meta {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-disabled);
}

.hud-section-body {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.todo-phase {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.todo-phase-name {
  color: var(--text-tertiary);
  font-weight: 600;
}

.todo-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.todo-item {
  display: flex;
  align-items: flex-start;
  gap: $space-1;
  padding: 2px $space-1;
  border-radius: $radius-sm;
  color: var(--text-secondary);
  line-height: 1.5;

  &.in_progress {
    background: var(--accent-subtle);
    color: var(--text-primary);
    font-weight: 600;
  }

  &.completed .todo-text {
    color: var(--text-disabled);
    text-decoration: line-through;
  }
}

/* 所有领域状态共用 helper 注入的 --status-color；这里不再按状态散落主题色。 */
.todo-icon {
  flex-shrink: 0;
  margin-top: 3px;
  color: var(--status-color, var(--text-tertiary));
}

/* 空闲态残留的 in_progress：撤销「执行中」布局高亮，语义色已由 helper 投影为 warning。 */
.todo-item.paused {
  background: transparent;
  color: var(--text-secondary);
  font-weight: 400;
}

.todo-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

/* 智能体条目：可点击（打开右侧详情），运行中高亮。
   行高统一：条目是单行（label 省略号截断），固定行高 + 垂直居中，标签与时长不许把行撑高 ——
   此前 label 折行、MyTag 20px 高、时长各自为政，一列里每行高度都不一样（用户 2026-10-16 报）。 */
.agent-item {
  width: 100%;
  /* 行内还有停止按钮：占满剩余宽度，label 的省略号才有参照宽度 */
  flex: 1;
  min-width: 0;
  min-height: 22px;
  align-items: center;
  border: none;
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
  }

  &.is-active {
    background: var(--accent-subtle);
  }
}

/* 单行条目里图标不再为折行文本预留上边距（.todo-item 的 margin-top: 3px 是给多行文本对齐的） */
.agent-item .todo-icon {
  margin-top: 0;
}

.agent-item .todo-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hud-agent-type {
  flex-shrink: 0;
  max-width: 90px;
  /* 标签自身高 20px，行高 22px 时上下只剩 1px，视觉上会顶掉行距：夹到 16px 与同行的等宽数字齐平 */
  height: 16px;

  :deep(span) {
    overflow: hidden;
    max-width: 90px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.hud-agent-time {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-disabled);
}

/* 终端命令行：等宽 + 耗时/后台标记靠右 */
.hud-run {
  align-items: baseline;
}

/* 手机 / 远程端：任务面板的计数、折叠与区块入口统一达到 44px 命中区。 */
@media (max-width: 820px) {
  .hud-count,
  .todo-toggle,
  .hud-stop {
    min-width: 44px;
    min-height: 44px;
  }

  .hud-section-head,
  .agent-item,
  .hud-run {
    min-height: 44px;
  }
}

/* 终端条目同为可点击按钮（与 .agent-item 同规格）：打开右侧详情看输出 */
.hud-run {
  width: 100%;
  border: none;
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
  }

  &.is-active {
    background: var(--accent-subtle);
  }
}

/* li 只当语义容器：条目本体已是 button，列表符要去掉、padding 交给 button */
.hud-run-row {
  list-style: none;
  padding: 0;
  margin: 0;
}

.hud-run-cmd {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-secondary);
}

.hud-run-flag {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-tertiary);
}
</style>
