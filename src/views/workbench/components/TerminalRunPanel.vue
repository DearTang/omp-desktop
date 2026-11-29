<script setup lang="ts">
/**
 * 终端运行详情（右侧详情窗口的「终端」tab 内容）。
 *
 * 与 AgentDetailPanel 同构：头部（图标 + 命令摘要 + 关闭）→ 状态行 → 时间行 →
 * 命令全文 → 输出全文。差异只有两处：终端没有「任务描述」块（命令本身就是全部意图），
 * 状态行不挂类型标签。
 *
 * 布局取「四段式」：状态 / 时间 / 命令 / 输出各占一块可独立滚动的区域。命令**全文**
 * 单列一块——此前的头部只带 60 字摘要，多行脚本与带长参数的命令在详情里看不到
 * （用户在面板里看不到「到底执行了什么」）。
 *
 * 输出取自 tool_execution_update 的累积文本，随帧增长自动贴底。
 */
import { computed, nextTick, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useNow } from '@/composables/useNow'
import { useViewActive } from '@/composables/useViewActive'
import { MyIcon, MyTag } from '@/components/MyUI'
import {
  agentElapsedMs,
  formatClockTime,
  AGENT_STATE_LABEL_KEYS,
  type AgentRunState,
  type TerminalRun,
} from './task-hud'
import { formatDurationLong } from '@/services/omp/turn-stats'

const props = defineProps<{ run: TerminalRun }>()
const emit = defineEmits<{ close: [] }>()

const { t } = useLocale()
/** 只有运行中的命令耗时才会变，已结束的是常量（视图被缓存时同样停表） */
const viewActive = useViewActive()
const now = useNow(1000, () => viewActive.value && props.run.state === 'running')

const STATE_ICON: Record<AgentRunState, string> = {
  running: 'Loading',
  success: 'CircleCheck',
  failed: 'CircleClose',
  cancelled: 'VideoPause',
  interrupted: 'Warning',
  unknown: 'Clock',
}

const elapsed = computed(() => agentElapsedMs(props.run, now.value))

/** 运行中「已运行 1分35秒」、已结束「耗时 2秒」：文案随状态走，两者在同一位置读数不同 */
const elapsedLabel = computed(() => {
  if (elapsed.value === undefined) return ''
  return props.run.state === 'running'
    ? t('omp.agentElapsedRunning', { time: formatDurationLong(elapsed.value, t) })
    : t('omp.agentElapsedDone', { time: formatDurationLong(elapsed.value, t) })
})

const statusLabel = computed(() => t(AGENT_STATE_LABEL_KEYS[props.run.state]))

const outputRef = ref<HTMLElement | null>(null)

/** 输出增长时贴底（跟随流式），仅在用户未上滑时滚动 */
watch(
  () => props.run.output,
  async () => {
    const element = outputRef.value
    if (!element) return
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 40
    if (!nearBottom) return
    await nextTick()
    element.scrollTop = element.scrollHeight
  },
)

/** 切换命令（id 变化）时重置滚动位置 */
watch(
  () => props.run.id,
  () => {
    if (outputRef.value) outputRef.value.scrollTop = 0
  },
)
</script>

<template>
  <section class="run-panel">
    <header class="run-head">
      <MyIcon name="Terminal" class="run-head-icon" :class="{ 'is-busy': run.state === 'running' }" />
      <span class="run-name" :title="run.commandFull">{{ run.command || '—' }}</span>
      <button type="button" class="run-btn" :title="t('omp.agentClose')" :aria-label="t('omp.agentClose')" @click="emit('close')">
        <MyIcon name="Close" />
      </button>
    </header>

    <!-- 状态行：终态词汇表 + 后台标记 -->
    <div class="run-meta">
      <span class="run-status" :class="`hud-state-${run.state}`">
        <MyIcon :name="STATE_ICON[run.state]" :class="{ 'is-busy': run.state === 'running' }" />
        {{ statusLabel }}
      </span>
      <MyTag v-if="run.background" size="small" effect="plain">{{ t('omp.agentBackground') }}</MyTag>
    </div>

    <!-- 时间行：开始 / 结束 / 耗时。缺证据的字段整项不渲染，不用 0 值冒充。
         末格已含「已运行 / 耗时」前缀（随状态走），不再单挂一个 dt 标签。 -->
    <dl v-if="run.startedAt || run.endedAt || elapsedLabel" class="run-times">
      <div v-if="run.startedAt" class="run-time">
        <dt>{{ t('omp.runStartedAt') }}</dt>
        <dd>{{ formatClockTime(run.startedAt) }}</dd>
      </div>
      <div v-if="run.endedAt" class="run-time">
        <dt>{{ t('omp.runEndedAt') }}</dt>
        <dd>{{ formatClockTime(run.endedAt) }}</dd>
      </div>
      <div v-if="elapsedLabel" class="run-time">
        <dd class="run-time-sole">{{ elapsedLabel }}</dd>
      </div>
    </dl>

    <!-- 命令全文：详情窗口回答「实际执行了什么」，清单行的 60 字摘要回答不了 -->
    <div class="run-block run-block--cmd">
      <div class="run-block-head is-static">
        <MyIcon name="Document" class="run-chevron" />
        <span>{{ t('omp.runCommand') }}</span>
      </div>
      <pre class="run-cmd">{{ run.commandFull || '—' }}</pre>
    </div>

    <div class="run-block run-block--grow">
      <div class="run-block-head is-static">
        <MyIcon name="Document" class="run-chevron" />
        <span>{{ t('omp.runOutput') }}</span>
      </div>
      <pre ref="outputRef" class="run-output">{{ run.output || t('omp.runOutputEmpty') }}</pre>
    </div>
  </section>
</template>

<style scoped lang="scss">
.run-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-height: 0;
  flex: 1 1 auto;
  padding: $space-2 $space-3;
  font-size: $fs-xs;
  /* 窗口高度不足整块内容的最小高度时整块滚动：不加这条，多出来的部分被
     .side-pane 裁掉，命令 / 输出在下方看不见也滚不到。 */
  overflow-y: auto;
}

.run-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.run-head-icon {
  display: inline-flex;
  color: var(--accent);
  flex-shrink: 0;
}

.run-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
}

.run-btn {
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
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.run-meta {
  display: flex;
  align-items: center;
  gap: $space-2;
  color: var(--text-tertiary);
}

.run-status {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
}

.run-status.hud-state-running {
  color: var(--accent);
}

.run-status.hud-state-success {
  color: var(--success);
}

.run-status.hud-state-failed {
  color: var(--danger);
}

/* 时间行：三列标签 + 值，缺失项整块不渲染（见模板 v-if） */
.run-times {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(88px, 1fr));
  gap: $space-1 $space-2;
  margin: 0;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.run-time {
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
.run-time-sole {
  color: var(--text-tertiary);
}

.run-block {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-height: 0;
}

.run-block--grow {
  flex: 1 1 auto;
  /* 输出区保底：窗口再矮也留两行可读。低于这个高度由 .run-panel 滚动兜底 */
  min-height: 56px;
}

/* 命令块：内容长时自身滚动，不把输出区挤没 */
.run-block--cmd {
  /* 高度不足时**不许收缩**：flex 默认 shrink=1，窗口一矮 <pre> 就被压到
     几像素，只剩一条横向滚动条（用户实测 2026-11-28 的截图）。 */
  flex: 0 0 auto;
}

.run-block--cmd .run-cmd {
  max-height: 96px;
  flex: 0 0 auto;
}

.run-block-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.run-chevron {
  display: inline-flex;
  color: var(--text-disabled);
}

.run-cmd,
.run-output {
  margin: 0;
  padding: $space-1 $space-2;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}

.run-cmd {
  overflow-y: auto;
  color: var(--text-primary);
}

.run-output {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
</style>
