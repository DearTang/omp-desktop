<script setup lang="ts">
/**
 * 子智能体运行详情（会话窗口右侧，与任务面板同列）。
 * 由输入栏的运行数角标或任务面板的智能体条目点开。
 *
 * 展示四段：状态行（名 + 六态 + 类型/后台标记）→ 时间行（开始 / 结束 / 耗时）→
 * 任务描述 → **会话记录**（子智能体自己的子会话转录，用 MessageMarkdown + ToolCard
 * 渲染，与主窗口消息流同一种呈现）。
 *
 * 为什么要接真转录：子智能体实际是另起了一个会话，父工具卡在后台/批量派发时
 * **派发即返回**，其 output 恒为空——此前面板对一只跑了几分钟的子智能体只能显示
 * 「running」和 8 行尾窗（omp 侧的 capped tail），看不到它到底做了什么。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useNow } from '@/composables/useNow'
import { useViewActive } from '@/composables/useViewActive'
import { MyIcon, MyTag, MyTooltip } from '@/components/MyUI'
import type { OmpSession } from '@/services/omp/rpc-client'
import { agentElapsedMs, formatClockTime, AGENT_STATE_LABEL_KEYS, type AgentRun, type AgentRunState } from './task-hud'
import { formatDurationLong } from '@/services/omp/turn-stats'
import { useSubagentTranscript, useWorkflowTranscript } from './use-subagent-transcript'
import MessageMarkdown from './MessageMarkdown.vue'
import ToolCard from './ToolCard.vue'

const props = defineProps<{
  agent: AgentRun
  /** 归属会话：转录走 get_subagent_messages，没有它只能显示尾窗 */
  session: OmpSession | null
}>()
const emit = defineEmits<{ close: [] }>()

const { t } = useLocale()
/** 只有运行中的智能体耗时才会变，已结束的耗时是常量（视图被缓存时同样停表） */
const viewActive = useViewActive()
const now = useNow(1000, () => viewActive.value && props.agent.state === 'running')

const STATE_ICON: Record<AgentRunState, string> = {
  running: 'Loading',
  success: 'CircleCheck',
  failed: 'CircleClose',
  cancelled: 'VideoPause',
  interrupted: 'Warning',
  unknown: 'Clock',
}

const elapsed = computed(() => agentElapsedMs(props.agent, now.value))

/** 运行中「已运行 1分35秒」、已结束「耗时 2秒」：文案随状态走，两者在同一位置读数不同 */
const elapsedLabel = computed(() => {
  if (elapsed.value === undefined) return ''
  return props.agent.state === 'running'
    ? t('omp.agentElapsedRunning', { time: formatDurationLong(elapsed.value, t) })
    : t('omp.agentElapsedDone', { time: formatDurationLong(elapsed.value, t) })
})

const statusLabel = computed(() => t(AGENT_STATE_LABEL_KEYS[props.agent.state]))

const promptExpanded = ref(false)

/** 当前活动：模型给的意图说明优先，其次「工具名 + 参数摘要」 */
const activity = computed(() => {
  const progress = props.agent.progress
  if (!progress) return ''
  const intent = progress.lastIntent?.trim()
  if (intent) return intent
  if (!progress.currentTool) return ''
  const args = progress.currentToolArgs?.replace(/\s+/g, ' ').trim()
  return args ? `${progress.currentTool} ${args}` : progress.currentTool
})

/* ---------- 子会话转录 ---------- */

const sessionRef = computed(() => props.session)
// 快照 id 缺失（历史恢复 / 子会话已从快照清理）时没有转录键，退回尾窗展示
const transcriptId = computed(() => props.agent.subagentId ?? '')
const transcriptFile = computed(() => props.agent.sessionFile)
const transcriptRunning = computed(() => props.agent.state === 'running')
const { messages: transcript, loading: transcriptLoading, error: transcriptError, reload: pullTranscript } = useSubagentTranscript(
  sessionRef,
  transcriptId,
  transcriptFile,
  transcriptRunning,
)

// 工作流子智能体不在 omp 子会话注册表里，改按落盘的 sessionFile 读本地转录
const workflowFile = computed(() => (props.agent.source === 'workflow' ? props.agent.sessionFile : undefined))
const localTranscript = useWorkflowTranscript(workflowFile, transcriptRunning)
const usingLocalTranscript = computed(() => !!workflowFile.value)
const activeTranscript = computed(() => (usingLocalTranscript.value ? localTranscript.messages.value : transcript.value))
const activeTranscriptLoading = computed(() => (usingLocalTranscript.value ? localTranscript.loading.value : transcriptLoading.value))
const activeTranscriptError = computed(() => (usingLocalTranscript.value ? localTranscript.error.value : transcriptError.value))
const reloadTranscript = (): void => {
  if (usingLocalTranscript.value) void localTranscript.reload()
  else void pullTranscript()
}

/** 能不能接真转录：工作流看落盘文件；普通子智能体要有会话 + 快照 id */
const hasTranscript = computed(() => usingLocalTranscript.value || (!!props.session && !!transcriptId.value))

/** 尾窗兜底：子智能体自身的输出尾窗（omp 侧 capped tail，最多 8 行） */
const liveOutput = computed(() => props.agent.output || props.agent.progress?.recentOutput.join('\n') || '')

const bodyRef = ref<HTMLElement | null>(null)
/** 兜底分支的容器：真转录与尾窗是两个互斥的 DOM 节点，各自挂 ref 才能都贴底 */
const tailRef = ref<HTMLElement | null>(null)

/**
 * 内容增长时贴底（跟随流式），仅在用户未上滑时滚动。
 * 真转录与尾窗兜底是两个互斥分支，取当前挂载的那个容器。
 */
watch(
  () => [activeTranscript.value.length, liveOutput.value],
  async () => {
    const element = bodyRef.value ?? tailRef.value
    if (!element) return
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 40
    if (!nearBottom) return
    await nextTick()
    element.scrollTop = element.scrollHeight
  },
)

/** 切换智能体（id 变化）时重置展开态（转录由 composable 自行清态重拉） */
watch(
  () => props.agent.id,
  () => {
    promptExpanded.value = false
  },
)
</script>

<template>
  <section class="agent-panel">
    <header class="agent-head">
      <MyIcon name="Robot" class="agent-head-icon" :class="{ 'is-busy': agent.state === 'running' }" />
      <span class="agent-name" :title="agent.label">{{ agent.label }}</span>
      <span class="agent-flex" />
      <MyTooltip v-if="hasTranscript" :content="t('omp.subagentTranscriptReload')" placement="top">
        <button type="button" class="agent-btn" :disabled="activeTranscriptLoading" @click="reloadTranscript">
          <MyIcon name="RefreshRight" :class="{ 'is-busy': activeTranscriptLoading }" />
        </button>
      </MyTooltip>
      <MyTooltip :content="t('omp.agentClose')" placement="top">
        <button type="button" class="agent-btn" @click="emit('close')">
          <MyIcon name="Close" />
        </button>
      </MyTooltip>
    </header>

    <div class="agent-meta">
      <span class="agent-status" :class="`hud-state-${agent.state}`">
        <MyIcon :name="STATE_ICON[agent.state]" :class="{ 'is-busy': agent.state === 'running' }" />
        {{ statusLabel }}
      </span>
      <MyTag v-if="agent.type" size="small" effect="plain">{{ agent.type }}</MyTag>
      <span v-if="agent.background" class="agent-flag">{{ t('omp.agentBackground') }}</span>
    </div>

    <!-- 时间行：开始 / 结束 / 耗时。缺证据的字段整项不渲染，不用 0 值冒充。
         末格已含「已运行 / 耗时」前缀（随状态走），不再单挂一个 dt 标签。 -->
    <dl v-if="agent.startedAt || agent.endedAt || elapsedLabel" class="agent-times">
      <div v-if="agent.startedAt" class="agent-time">
        <dt>{{ t('omp.runStartedAt') }}</dt>
        <dd>{{ formatClockTime(agent.startedAt) }}</dd>
      </div>
      <div v-if="agent.endedAt" class="agent-time">
        <dt>{{ t('omp.runEndedAt') }}</dt>
        <dd>{{ formatClockTime(agent.endedAt) }}</dd>
      </div>
      <div v-if="elapsedLabel" class="agent-time">
        <dd class="agent-time-sole">{{ elapsedLabel }}</dd>
      </div>
    </dl>

    <div v-if="agent.state === 'running' && activity" class="agent-activity">
      <MyIcon name="RefreshRight" class="agent-activity-icon is-spin" />
      <span class="agent-activity-text" :title="activity">{{ activity }}</span>
    </div>

    <div v-if="agent.prompt" class="agent-block">
      <button type="button" class="agent-block-head" @click="promptExpanded = !promptExpanded">
        <MyIcon :name="promptExpanded ? 'ChevronDown' : 'ChevronRight'" class="agent-chevron" />
        <span>{{ t('omp.agentPrompt') }}</span>
      </button>
      <p class="agent-prompt" :class="{ 'is-clamped': !promptExpanded }">{{ agent.prompt }}</p>
    </div>

    <!-- 会话记录：子智能体的子会话转录，渲染方式与主窗口消息流一致 -->
    <div v-if="hasTranscript" class="agent-block agent-block--grow">
      <div class="agent-block-head is-static">
        <MyIcon name="Document" class="agent-chevron" />
        <span>{{ t('omp.agentTranscript') }}</span>
      </div>
      <div ref="bodyRef" class="agent-transcript">
        <div v-if="activeTranscriptError" class="agent-transcript-state agent-transcript-error">
          {{ t('omp.subagentTranscriptError') }}{{ activeTranscriptError }}
        </div>
        <div v-else-if="activeTranscript.length === 0 && !activeTranscriptLoading" class="agent-transcript-state">
          {{ t('omp.subagentTranscriptEmptyRun') }}
        </div>
        <div v-for="message in activeTranscript" :key="message.id" class="agent-msg">
          <div v-if="message.role === 'user'" class="agent-msg-user">
            <span class="agent-user-mark">&gt;</span>
            <span class="agent-user-text">{{ message.text }}</span>
          </div>
          <div v-else-if="message.role === 'system'" class="agent-msg-system">{{ message.text }}</div>
          <div v-else class="agent-msg-assistant">
            <MessageMarkdown v-if="message.text" :text="message.text" :debounce-ms="0" />
            <div v-if="message.tools.length" class="agent-msg-tools">
              <ToolCard v-for="tool in message.tools" :key="tool.id" :tool="tool" :live="false" />
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 兜底：没有会话 / 没有快照 id → 尾窗。终态后内容已定格，标题仍说「实时输出」
         会让用户以为还在跑（此前跑完的条目也顶着「实时输出」）。 -->
    <div v-else class="agent-block agent-block--grow">
      <div class="agent-block-head is-static">
        <MyIcon name="Document" class="agent-chevron" />
        <span>{{ agent.state === 'running' ? t('omp.agentLiveOutput') : t('omp.agentOutput') }}</span>
      </div>
      <pre ref="tailRef" class="agent-output">{{ liveOutput || t('omp.agentOutputEmpty') }}</pre>
    </div>
  </section>
</template>

<style scoped lang="scss">
.agent-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-height: 0;
  flex: 1 1 auto;
  /* 宽度交给父容器：原本固定 320px，嵌进右侧详情窗口（TaskSidePanel 已定 4 份宽）
     会溢出并挤出外层滚动条。 */
  width: auto;
  max-width: 100%;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  /* 浮层面板：跟随「弹窗不透明度」（压在消息流之上） */
  background: var(--glass-bg-popup, var(--bg-surface));
  box-shadow: var(--shadow-md);
  backdrop-filter: blur(var(--glass-blur, 8px));
  font-size: $fs-xs;
}

.agent-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.agent-head-icon {
  display: inline-flex;
  color: var(--accent);
}

.agent-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--text-primary);
}

.agent-flex {
  flex: 1;
}

.agent-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-disabled);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.agent-meta {
  display: flex;
  align-items: center;
  gap: $space-2;
  color: var(--text-tertiary);
}

.agent-status {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
}

.agent-status.hud-state-running {
  color: var(--accent);
}

.agent-status.hud-state-success {
  color: var(--success);
}

.agent-status.hud-state-failed {
  color: var(--danger);
}

.agent-flag {
  color: var(--text-disabled);
  font-size: 10px;
}

/* 时间行：三列标签 + 值，缺失项整块不渲染（见模板 v-if） */
.agent-times {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(88px, 1fr));
  gap: $space-1 $space-2;
  margin: 0;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.agent-time {
  display: flex;
  align-items: baseline;
  gap: $space-1;
  min-width: 0;

  dt {
    flex-shrink: 0;
    color: var(--text-disabled);
    font-size: 10px;
  }

  dd {
    margin: 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-secondary);
    font-family: $font-mono;
    font-size: 10px;
  }
}

/* 末格自带「已运行 / 耗时」前缀，独占一格（不挂 dt） */
.agent-time-sole {
  color: var(--text-tertiary);
}

.agent-activity {
  display: flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
  color: var(--text-tertiary);
}

.agent-activity-icon {
  display: inline-flex;
  color: var(--accent);
  flex-shrink: 0;
}

.agent-activity-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-block {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-height: 0;
}

.agent-block--grow {
  flex: 1 1 auto;
}

.agent-block-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  border: none;
  background: transparent;
  padding: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  text-align: left;
  cursor: pointer;
}

.agent-block-head.is-static {
  cursor: default;
}

.agent-chevron {
  display: inline-flex;
  color: var(--text-disabled);
}

.agent-prompt {
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;

  &.is-clamped {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    overflow: hidden;
  }
}

/* 会话记录：与主窗口同款消息排版，窄栏下缩到与正文同字号 */
.agent-transcript {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-1;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
}

.agent-transcript-state {
  padding: $space-2;
  color: var(--text-disabled);
  text-align: center;
}

.agent-transcript-error {
  color: var(--danger);
  word-break: break-word;
}

.agent-msg {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.agent-msg-user {
  display: flex;
  gap: $space-1;
  color: var(--text-secondary);
}

.agent-user-mark {
  color: var(--accent);
  flex-shrink: 0;
}

.agent-user-text {
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.agent-msg-system {
  color: var(--text-disabled);
  text-align: center;
}

.agent-msg-assistant {
  min-width: 0;
}

.agent-msg-tools {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-top: $space-1;
}

/* 兜底尾窗：纯文本 pre，不再接流式贴底（无 ref） */
.agent-output {
  flex: 1 1 auto;
  min-height: 0;
  margin: 0;
  padding: $space-1 $space-2;
  overflow-y: auto;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
