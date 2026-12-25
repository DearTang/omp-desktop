<script setup lang="ts">
/**
 * 会话内后台工作流（pi-dynamic-workflows 插件）进度卡：挂在消息流末尾。
 *
 * 数据来自 session.state.workflowRuns（get_entries 增量归并），只读展示：
 * 运行名、状态、阶段、子任务完成度、tokens（插件在 provider 不报 usage 时按字符估算）、
 * 耗时，以及各智能体（可展开看提示词与输出）。不提供停止入口——工作流由插件
 * 自身生命周期管理，停止按钮属于新的可操作语义，不属于这次只读展示。
 */
import { computed, nextTick, onScopeDispose, ref, watch, watchEffect } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useViewActive } from '@/composables/useViewActive'
import { MyIcon } from '@/components/MyUI'
import { agentRunStateSemantics, statusCssStyle } from '@/services/omp/status-semantics'
import { formatDurationLong } from '@/services/omp/turn-stats'
import { formatTokenCount } from '@/utils/format'
import {
  hasRunningWorkflow,
  pickWorkflowRun,
  workflowRunDisplayState,
  type WorkflowAgentProgress,
  type WorkflowRunDisplayState,
  type WorkflowRunProgress,
} from '@/services/omp/workflow-progress'
import { workflowAgentStateOf, workflowRunStateOf, type AgentRunState } from './task-hud'

const props = defineProps<{
  runs: readonly WorkflowRunProgress[]
  /** 会话进程启动时刻：早于它的 running 条目是上次进程的残留，展示为已中断 */
  processStartedAt: number
  /** 会话进程已退出/已释放：残留的 running/paused 一律展示为已中断，也不再计时 */
  processExited?: boolean
  /** 任务面板点选的工作流智能体 id */
  focusAgentId?: string
  /** 每次点选递增：重复点同一智能体也要重新展开/滚动 */
  focusTick?: number
}>()

const { t } = useLocale()
const viewActive = useViewActive()
const rootRef = ref<HTMLElement | null>(null)
/** 展开的智能体 id 集合；每次替换成新 Set 触发响应式 */
const expanded = ref<ReadonlySet<string>>(new Set())

const RUN_STATUS_KEYS: Record<WorkflowRunDisplayState, string> = {
  running: 'omp.workflowStatusRunning',
  paused: 'omp.workflowStatusPaused',
  completed: 'omp.workflowStatusCompleted',
  failed: 'omp.workflowStatusFailed',
  aborted: 'omp.workflowStatusCancelled',
  interrupted: 'omp.workflowStatusInterrupted',
  unknown: 'omp.workflowStatusUnknown',
}

const AGENT_STATUS_KEYS: Record<string, string> = {
  running: 'omp.workflowStatusRunning',
  done: 'omp.workflowStatusCompleted',
  error: 'omp.workflowStatusFailed',
  skipped: 'omp.workflowStatusSkipped',
  pending: 'omp.workflowStatusPending',
}

/**
 * 只有「本进程启动后且仍新鲜的 running」需要秒级时钟：陈旧 running 会在 1 小时后
 * 转成已中断，到点后 watchEffect 自动停表；paused、终态与进程已退出的残留都不占定时器。
 */
const now = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null
function stopTick(): void {
  if (tickTimer === null) return
  clearInterval(tickTimer)
  tickTimer = null
}
watchEffect(() => {
  const active =
    viewActive.value &&
    !props.processExited &&
    hasRunningWorkflow(props.runs, props.processStartedAt, now.value)
  if (!active) {
    stopTick()
    return
  }
  if (tickTimer !== null) return
  now.value = Date.now()
  tickTimer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
})
onScopeDispose(stopTick)

const run = computed(() =>
  pickWorkflowRun(props.runs, props.processStartedAt, now.value, props.processExited === true),
)
const displayState = computed<WorkflowRunDisplayState>(() =>
  run.value
    ? workflowRunDisplayState(run.value, props.processStartedAt, now.value, props.processExited === true)
    : 'unknown',
)
const runState = computed<AgentRunState>(() => workflowRunStateOf(displayState.value))
const runSemantics = computed(() => agentRunStateSemantics(runState.value))
const statusLabel = computed(() => t(RUN_STATUS_KEYS[displayState.value]))
const name = computed(() => run.value?.name || run.value?.runId || '')

const phaseText = computed(() => {
  const phase = run.value?.currentPhase
  return phase ? t('omp.workflowProgressPhase', { phase }) : ''
})
const progressText = computed(() => {
  const current = run.value
  if (!current || current.agentCount <= 0) return ''
  return t('omp.workflowProgressAgents', { done: current.doneCount, total: current.agentCount })
})
const runningText = computed(() => {
  const count = run.value?.runningCount ?? 0
  return count > 0 ? t('omp.workflowProgressRunning', { n: count }) : ''
})
const errorText = computed(() => {
  const count = run.value?.errorCount ?? 0
  return count > 0 ? t('omp.workflowProgressErrors', { n: count }) : ''
})
const tokenText = computed(() => {
  const current = run.value
  if (!current || typeof current.tokens !== 'number' || current.tokens <= 0) return ''
  const base = t('omp.turnTokens', { n: formatTokenCount(current.tokens) })
  return current.estimatedTokens ? `${base} (${t('omp.workflowProgressEstimated')})` : base
})
const costText = computed(() => {
  const cost = run.value?.cost
  if (typeof cost !== 'number' || cost <= 0) return ''
  return `$${cost.toFixed(cost < 0.01 ? 4 : 2)}`
})
const durationText = computed(() => {
  const ms = run.value?.durationMs
  return typeof ms === 'number' && ms > 0 ? formatDurationLong(ms, t) : ''
})
const agents = computed<WorkflowAgentProgress[]>(() => run.value?.agents ?? [])

function agentStatusLabel(agent: WorkflowAgentProgress): string {
  return t(AGENT_STATUS_KEYS[agent.status] ?? 'omp.workflowStatusUnknown')
}

function agentStateOf(agent: WorkflowAgentProgress): AgentRunState {
  return workflowAgentStateOf(agent.status, runState.value)
}

function agentSemantics(agent: WorkflowAgentProgress) {
  return agentRunStateSemantics(agentStateOf(agent))
}

function agentTokens(agent: WorkflowAgentProgress): string {
  if (typeof agent.tokens !== 'number' || agent.tokens <= 0) return ''
  const base = t('omp.turnTokens', { n: formatTokenCount(agent.tokens) })
  return agent.estimatedTokens ? `${base} (${t('omp.workflowProgressEstimated')})` : base
}

function isExpanded(id: string): boolean {
  return expanded.value.has(id)
}

function expand(id: string): void {
  if (expanded.value.has(id)) return
  const next = new Set(expanded.value)
  next.add(id)
  expanded.value = next
}

function toggleAgent(id: string): void {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

/** 任务面板点选某个工作流智能体 → 展开该条并滚到可见位置 */
watch(
  () => [props.focusAgentId, props.focusTick] as const,
  async ([id]) => {
    if (!id) return
    if (agents.value.some((agent) => agent.id === id)) expand(id)
    await nextTick()
    const target = rootRef.value
      ? [...rootRef.value.querySelectorAll<HTMLElement>('[data-agent-id]')].find((el) => el.dataset.agentId === id)
      : undefined
    target?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  },
)
</script>

<template>
  <section v-if="run" ref="rootRef" class="workflow-card" :style="statusCssStyle(runSemantics)">
    <header class="wf-head">
      <MyIcon
        :name="runSemantics.icon"
        class="wf-status-icon"
        :class="{ 'is-spin': runState === 'running' }"
        :title="statusLabel"
      />
      <div class="wf-title-wrap">
        <div class="wf-title-line">
          <span class="wf-kicker">{{ t('omp.workflowProgressTitle') }}</span>
          <span class="wf-name" :title="name">{{ name }}</span>
          <span class="wf-status">{{ statusLabel }}</span>
        </div>
        <div v-if="phaseText || progressText || runningText || errorText || tokenText || costText || durationText" class="wf-meta">
          <span v-if="phaseText" class="wf-meta-item">{{ phaseText }}</span>
          <span v-if="progressText" class="wf-meta-item">{{ progressText }}</span>
          <span v-if="runningText" class="wf-meta-item is-running">{{ runningText }}</span>
          <span v-if="errorText" class="wf-meta-item is-error">{{ errorText }}</span>
          <span v-if="tokenText" class="wf-meta-item">{{ tokenText }}</span>
          <span v-if="costText" class="wf-meta-item">{{ costText }}</span>
          <span v-if="durationText" class="wf-meta-item">{{ durationText }}</span>
        </div>
      </div>
    </header>

    <p v-if="run.error" class="wf-run-error">{{ run.error }}</p>

    <ul v-if="agents.length > 0" class="wf-agents">
      <li
        v-for="agent in agents"
        :key="agent.id"
        class="wf-agent"
        :data-agent-id="agent.id"
        :style="statusCssStyle(agentSemantics(agent))"
      >
        <button type="button" class="wf-agent-head" :aria-expanded="isExpanded(agent.id)" @click="toggleAgent(agent.id)">
          <MyIcon
            :name="agentSemantics(agent).icon"
            class="wf-agent-icon"
            :class="{ 'is-spin': agentStateOf(agent) === 'running' }"
            :title="agentStatusLabel(agent)"
          />
          <span class="wf-agent-label" :title="agent.label || `#${agent.id}`">{{ agent.label || `#${agent.id}` }}</span>
          <span class="wf-agent-status">{{ agentStatusLabel(agent) }}</span>
          <span v-if="agent.phase" class="wf-agent-meta">{{ agent.phase }}</span>
          <span v-if="agent.model" class="wf-agent-meta">{{ agent.model }}</span>
          <span v-if="agentTokens(agent)" class="wf-agent-meta">{{ agentTokens(agent) }}</span>
          <MyIcon :name="isExpanded(agent.id) ? 'ChevronDown' : 'ChevronRight'" class="wf-agent-chevron" />
        </button>
        <div v-if="isExpanded(agent.id)" class="wf-agent-body">
          <template v-if="agent.promptPreview">
            <div class="wf-block-label">{{ t('omp.agentPrompt') }}</div>
            <pre class="wf-block-text">{{ agent.promptPreview }}</pre>
          </template>
          <template v-if="agent.error">
            <div class="wf-block-label">{{ t('omp.workflowProgressError') }}</div>
            <pre class="wf-block-text is-error">{{ agent.error }}</pre>
          </template>
          <template v-if="agent.resultPreview">
            <div class="wf-block-label">{{ t('omp.agentOutput') }}</div>
            <pre class="wf-block-text">{{ agent.resultPreview }}</pre>
          </template>
          <div v-if="!agent.promptPreview && !agent.error && !agent.resultPreview" class="wf-empty">
            {{ t('omp.workflowProgressEmpty') }}
          </div>
        </div>
      </li>
    </ul>
    <div v-else class="wf-empty">{{ t('omp.workflowProgressEmpty') }}</div>
  </section>
</template>

<style scoped lang="scss">
.workflow-card {
  margin: $space-3 0 $space-4;
  padding: $space-3 $space-4;
  border: 1px solid var(--border-subtle);
  border-left: 3px solid var(--status-color, var(--border-strong));
  border-radius: $radius-md;
  background: var(--bg-surface);
  font-size: $fs-sm;
}

.wf-head {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
}

.wf-status-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--status-color, var(--text-tertiary));
  font-size: $icon-size;
}

.wf-title-wrap {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.wf-title-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: $space-2;
  min-width: 0;
}

.wf-kicker {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.wf-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--text-primary);
}

.wf-status {
  font-size: $fs-xs;
  color: var(--status-color, var(--text-secondary));
}

.wf-meta {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1 $space-3;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.wf-meta-item {
  white-space: nowrap;
}

.wf-meta-item.is-running {
  color: var(--status-color, var(--text-secondary));
}

.wf-meta-item.is-error,
.wf-run-error {
  color: var(--danger);
}

.wf-run-error {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  white-space: pre-wrap;
  word-break: break-word;
}

.wf-agents {
  list-style: none;
  margin: $space-3 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.wf-agent {
  border-top: 1px solid var(--border-subtle);
  &:first-child {
    border-top: none;
  }
}

.wf-agent-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  min-width: 0;
  padding: $space-1 $space-1;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
}

.wf-agent-icon {
  flex-shrink: 0;
  color: var(--status-color, var(--text-tertiary));
  font-size: $fs-md;
}

.wf-agent-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}

.wf-agent-status {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--status-color, var(--text-secondary));
}

.wf-agent-meta {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.wf-agent-chevron {
  flex-shrink: 0;
  margin-left: auto;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.wf-agent-body {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-1 $space-2 $space-2 26px;
}

.wf-block-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.wf-block-text {
  margin: 0;
  padding: $space-2;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;

  &.is-error {
    color: var(--danger);
  }
}

.wf-empty {
  padding: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
