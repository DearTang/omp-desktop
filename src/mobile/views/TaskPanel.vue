<script setup lang="ts">
/**
 * 任务面板（手机端）：桌面对话窗右上角 TaskHudPanel 的三块——进程 / 终端 / 智能体。
 *
 * 数据与聚合与桌面同源：TranscriptState（todos / subagents / messages[].tools）
 * + task-hud.ts 的纯函数（currentTurnTools / summarizeTools），不复制口径。
 * 手机页固定中文：状态词汇表与耗时格式就地内联，不引桌面 i18n 与 MyUI。
 *
 * idle 口径与桌面 hasLiveWork 的差异：桌面还看注册表运行记录与消息流细节，
 * 手机只有 status 快照——用 streaming / awaitingResponse / hasPendingAsyncWork /
 * 子智能体在跑 四个信号近似。宁可把「已结束」迟一点收，也不能把在跑的判成
 * 已中断（那是用户看得见的错，反方向最多是状态晚几秒收敛）。
 */
import { computed, onUnmounted, ref } from 'vue'
import { remote } from '../store'
import {
  agentElapsedMs,
  currentTurnTools,
  summarizeTools,
  type AgentRunState,
} from '@/views/workbench/components/task-hud'

const props = defineProps<{ tab: string }>()

const state = computed(() => remote.sessions.get(props.tab))
const phases = computed(() => state.value?.todos ?? [])
const subagents = computed(() => state.value?.subagents ?? [])

const tools = computed(() => currentTurnTools(state.value?.messages ?? []))

/** 桌面 hasLiveWork 的手机近似（见文件头注释） */
const idle = computed(() => {
  const status = state.value?.status
  if (!status) return true
  if (status.exitCode != null) return true
  if (status.streaming || status.awaitingResponse || status.hasPendingAsyncWork) return false
  return !subagents.value.some((agent) => agent.status === 'running')
})

const summary = computed(() => summarizeTools(tools.value, { idle: idle.value, subagents: subagents.value }))
const runs = computed(() => summary.value.terminal.runs)
const agents = computed(() => summary.value.agents)

/** 三块各自折叠；面板本身的开关在 ChatView 的 status-strip 上 */
const open = ref({ process: true, terminal: true, agents: true })
function toggle(key: 'process' | 'terminal' | 'agents'): void {
  open.value = { ...open.value, [key]: !open.value[key] }
}

const STATE_TEXT: Record<AgentRunState, string> = {
  running: '运行中',
  success: '完成',
  failed: '失败',
  cancelled: '取消',
  interrupted: '中断',
  unknown: '未知',
}

function dur(ms?: number): string {
  if (typeof ms !== 'number') return ''
  if (ms < 1000) return '<1s'
  const seconds = Math.floor(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${(seconds % 60).toString().padStart(2, '0')}s`
}

/** 运行中条目的耗时每秒走一格（与桌面 useNow 同粒度） */
const now = ref(Date.now())
const clock = window.setInterval(() => {
  now.value = Date.now()
}, 1000)
onUnmounted(() => window.clearInterval(clock))
</script>

<template>
  <div class="task-panel">
    <!-- 进程：AI 的多阶段任务清单 -->
    <section v-if="phases.length" class="block">
      <button type="button" class="block-head" @click="toggle('process')">
        <span class="block-title">进程</span>
        <span class="block-count">{{ phases.length }}</span>
        <span class="block-arrow" :class="{ open: open.process }">▾</span>
      </button>
      <template v-if="open.process">
        <div v-for="(phase, index) in phases" :key="index" class="phase">
          <p class="phase-name">{{ phase.name }}</p>
          <p v-for="(task, taskIndex) in phase.tasks" :key="taskIndex" class="task" :class="task.status">
            <span class="task-mark">{{ task.status === 'completed' ? '✓' : task.status === 'in_progress' ? '◐' : '○' }}</span>
            <span class="task-text">{{ task.content }}</span>
            <span v-if="task.blocker" class="task-blocker">{{ task.blocker }}</span>
          </p>
        </div>
      </template>
    </section>

    <!-- 终端：bash 调用清单（命令 · 状态 · 耗时 · 后台标记） -->
    <section v-if="runs.length" class="block">
      <button type="button" class="block-head" @click="toggle('terminal')">
        <span class="block-title">终端</span>
        <span class="block-count">{{ summary.terminal.running ? `${summary.terminal.running}/` : '' }}{{ runs.length }}</span>
        <span class="block-arrow" :class="{ open: open.terminal }">▾</span>
      </button>
      <template v-if="open.terminal">
        <p v-for="run in runs" :key="run.id" class="run" :class="run.state">
          <span class="run-state">{{ STATE_TEXT[run.state] }}</span>
          <span class="run-command">{{ run.command }}</span>
          <span class="run-meta">
            <span v-if="run.background" class="run-bg">后台</span>
            <span v-if="dur(run.state === 'running' ? agentElapsedMs(run, now) : run.durationMs)" class="run-dur">{{
              dur(run.state === 'running' ? agentElapsedMs(run, now) : run.durationMs)
            }}</span>
          </span>
        </p>
      </template>
    </section>

    <!-- 智能体：task 工具派发的子智能体（六态，含后台/批量展开） -->
    <section v-if="agents.length" class="block">
      <button type="button" class="block-head" @click="toggle('agents')">
        <span class="block-title">智能体</span>
        <span class="block-count">{{ agents.filter((agent) => agent.state === 'running').length }}/{{ agents.length }}</span>
        <span class="block-arrow" :class="{ open: open.agents }">▾</span>
      </button>
      <template v-if="open.agents">
        <p v-for="agent in agents" :key="agent.id" class="run agent" :class="agent.state">
          <span class="run-state">{{ STATE_TEXT[agent.state] }}</span>
          <span class="run-command">{{ agent.label }}</span>
          <span class="run-meta">
            <span v-if="agent.background" class="run-bg">后台</span>
            <span v-if="dur(agent.state === 'running' ? agentElapsedMs(agent, now) : agent.durationMs)" class="run-dur">{{
              dur(agent.state === 'running' ? agentElapsedMs(agent, now) : agent.durationMs)
            }}</span>
          </span>
        </p>
      </template>
    </section>
  </div>
</template>

<style scoped lang="scss">
.task-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.block {
  border: 1px solid var(--border-color, rgba(255, 255, 255, 0.12));
  border-radius: $radius-md;
  padding: $space-2 $space-3;
}

.block-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  background: none;
  border: none;
  padding: 0;
  color: inherit;
  font-size: $fs-sm;
  text-align: left;
}

.block-title {
  font-weight: 600;
}

.block-count {
  opacity: 0.7;
  font-variant-numeric: tabular-nums;
}

.block-arrow {
  margin-left: auto;
  opacity: 0.5;
  transition: transform 0.15s ease;

  &.open {
    transform: rotate(180deg);
  }
}

.phase-name {
  margin: $space-2 0 $space-1;
  font-size: $fs-sm;
  opacity: 0.75;
}

.task {
  display: flex;
  gap: $space-2;
  margin: 0 0 $space-1;
  font-size: $fs-sm;
  line-height: 1.45;

  &.completed .task-text {
    opacity: 0.55;
    text-decoration: line-through;
  }

  &.in_progress .task-mark {
    color: var(--accent, #4c9ffe);
  }
}

.task-mark {
  flex: none;
}

.task-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.task-blocker {
  flex: none;
  font-size: $fs-xs;
  color: #e67;
}

.run {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  margin: 0 0 $space-1;
  font-size: $fs-sm;

  &:last-child {
    margin-bottom: 0;
  }

  &.running .run-state {
    color: var(--success, #3ecf6e);
  }

  &.failed .run-state,
  &.interrupted .run-state {
    color: #e67;
  }
}

.run-state {
  flex: none;
  min-width: 3em;
}

.run-command {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono, monospace);
  font-size: $fs-xs;
  word-break: break-all;
  opacity: 0.85;
}

.run-meta {
  flex: none;
  display: flex;
  gap: $space-1;
  font-size: $fs-xs;
  opacity: 0.7;
  font-variant-numeric: tabular-nums;
}

.run-bg {
  border: 1px solid currentColor;
  border-radius: $radius-sm;
  padding: 0 4px;
}
</style>
