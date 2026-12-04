<script setup lang="ts">
/**
 * 子智能体控制台（omp RPC get_subagents / get_subagent_messages / cancel_subagent /
 * steer_subagent / subagent_* 帧）：
 * 左列子智能体快照（实时帧归并进 session.state.subagents，并保留本地已知终态），右列选中项的转录
 * （fromByte 增量轮询，运行中自动续拉；reset 时整体重建）。
 * 运行中的子代理可被单独取消或插话（不必中止整个会话）。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyInput, MyResultState, MyTooltip, confirmDialog, toast, isImeKeyEvent } from '@/components/MyUI'
import { relativeTimeKey } from '@/stores/modules/omp-tasks'
import { formatTokenCount } from '@/utils/format'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { SubagentStatus } from '@/services/omp/transcript'
import { statusCssStyle, subagentStatusSemantics, type StatusSemantics } from '@/services/omp/status-semantics'
import { useSessionUi } from './session-ui-state'
import { useSubagentTranscript } from './use-subagent-transcript'
import MessageMarkdown from './MessageMarkdown.vue'
import ToolCard from './ToolCard.vue'

const props = defineProps<{ session: OmpSession | null; modelValue: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>()
const { t } = useLocale()

const open = computed(() => props.modelValue)

const subagents = computed(() => props.session?.state.subagents ?? [])
/** 选中项归会话显示状态（session-ui-state）：切会话记住各自选中的子智能体 */
const sessionUi = useSessionUi(() => props.session?.tabId)
const selectedId = computed({
  get: () => sessionUi.value.selectedSubagentId,
  set: (id: string) => {
    sessionUi.value.selectedSubagentId = id
  },
})
const selected = computed(() => subagents.value.find((item) => item.id === selectedId.value) ?? null)

/** 面板打开即补拉一次快照（转录由 composable 自行盯着选中项与 running 态） */
watch(open, (visible) => {
  if (visible && props.session) void props.session.refreshSubagents().catch(() => undefined)
})

const STATUS_KEY: Record<SubagentStatus, string> = {
  running: 'omp.subagentStatusRunning',
  completed: 'omp.subagentStatusCompleted',
  failed: 'omp.subagentStatusFailed',
  aborted: 'omp.subagentStatusAborted',
  unknown: 'omp.subagentStatusUnknown',
}

function statusLabel(status: SubagentStatus): string {
  return t(STATUS_KEY[status])
}

function statusSemantics(status: SubagentStatus): StatusSemantics {
  return subagentStatusSemantics(status)
}

function relativeTime(ms: number): string {
  const relative = relativeTimeKey(ms / 1000)
  return t(relative.key, { n: relative.n })
}

/* ---------- 转录增量拉取 ---------- */

const sessionRef = computed(() => props.session)
// 面板关着就把目标 id 置空：弹窗合着还发 RPC 是白跑，composable 见到空目标会自清。
const transcriptId = computed(() => (open.value ? selected.value?.id ?? '' : ''))
const transcriptFile = computed(() => selected.value?.sessionFile)
const transcriptRunning = computed(() => selected.value?.status === 'running')
const { messages: transcript, loading: transcriptLoading, error: transcriptError, reload: pullTranscript } = useSubagentTranscript(
  sessionRef,
  transcriptId,
  transcriptFile,
  transcriptRunning,
)

function selectSubagent(id: string): void {
  selectedId.value = id
}

/* ---------- 控制：取消 / 插话 ---------- */

/** 正在执行控制操作的子代理 id（防重复提交；空串表示空闲） */
const actingId = ref('')
/** 插话输入框的内容（跟随选中项切换而清空） */
const steerText = ref('')

// 切换选中项时清空草稿：把 A 的指示发给 B 是危险的误操作
watch(selectedId, () => {
  steerText.value = ''
})

/**
 * 硬取消一个运行中的子智能体。
 * `false` 不算失败——通常是它刚好自己结束了；此时只需重拉快照把状态刷新回来。
 */
async function cancelSubagent(id: string): Promise<void> {
  const session = props.session
  if (!session || actingId.value) return
  const confirmed = await confirmDialog({
    title: t('omp.subagentCancel'),
    message: t('omp.subagentCancelConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  actingId.value = id
  try {
    const cancelled = await session.cancelSubagent(id)
    if (cancelled) toast(t('omp.subagentCancelled'), { type: 'success' })
    else toast(t('omp.subagentCancelNoop'), { type: 'info' })
    // 状态不手动改：omp 会推 subagent_lifecycle 帧；这里再补拉一次快照兜住竞态
    await session.refreshSubagents().catch(() => undefined)
  } catch (error) {
    toast(`${t('omp.subagentCancelFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  } finally {
    actingId.value = ''
  }
}

/** 以「用户身份」给运行中的子智能体插一条指示（不打断其当前工具执行） */
async function steerSubagent(): Promise<void> {
  const session = props.session
  const target = selected.value
  const message = steerText.value.trim()
  if (!session || !target || !message || actingId.value) return
  actingId.value = target.id
  try {
    await session.steerSubagent(target.id, message)
    steerText.value = ''
    toast(t('omp.subagentSteerSent'), { type: 'success' })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 引擎只接受 running/pending 的子智能体；结束时快照可能仍停在 running，
    // 刷新一次把面板状态纠正回来，避免用户对着已经结束的项连续重试。
    await session.refreshSubagents().catch(() => undefined)
    toast(
      /not running/i.test(message)
        ? t('omp.subagentSteerFinished')
        : `${t('omp.subagentSteerFailed')}${message}`,
      { type: 'error' },
    )
  } finally {
    actingId.value = ''
  }
}

/**
 * 回车发送，放过输入法组字中的回车。
 * 中文/日文输入法用回车选词，此时误发会把半成品指示发给正在跑的子智能体。
 */
function onSteerKeydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  event.preventDefault()
  void steerSubagent()
}

/* ---------- 引擎计量（AgentHub 的成本口径） ---------- */

/**
 * 选中子代理的引擎实测计量。
 *
 * 全部取自 omp 下发的 AgentProgress 快照，不是界面估算：并行派发时
 * 「哪只子代理在烧钱」只有引擎的实测 token / 费用 / 请求数能回答。
 * 字段缺失（老版 omp / 尚未上报）时整行不渲染，不用 0 值冒充。
 */
const usage = computed(() => {
  const progress = selected.value?.progress
  if (!progress) return null
  const parts: string[] = []
  if (progress.resolvedModelRoute) parts.push(progress.resolvedModelRoute)
  else if (progress.modelRole) parts.push(progress.modelRole)
  if (typeof progress.tokens === 'number' && progress.tokens > 0) {
    parts.push(formatTokenCount(progress.tokens))
  }
  if (typeof progress.cost === 'number' && progress.cost > 0) {
    parts.push(`$${progress.cost.toFixed(progress.cost < 0.01 ? 4 : 2)}`)
  }
  if (typeof progress.requests === 'number' && progress.requests > 0) {
    parts.push(t('omp.subagentUsageRequests', { n: progress.requests }))
  }
  if (typeof progress.toolCount === 'number' && progress.toolCount > 0) {
    parts.push(t('omp.subagentUsageToolCalls', { n: progress.toolCount }))
  }
  if (typeof progress.durationMs === 'number' && progress.durationMs > 0) {
    parts.push(formatDurationMs(progress.durationMs))
  }
  return parts.length ? parts.join(' · ') : null
})

/** 引擎墙钟时长 → 紧凑文案；过小时用秒，避免「0 分 0 秒」这种看不出在跑的显示 */
function formatDurationMs(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return t('omp.subagentUsageSeconds', { n: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('omp.subagentUsageMinutes', { n: minutes })
  return t('omp.subagentUsageHours', { n: Math.floor(minutes / 60) })
}
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.subagentConsoleTitle')"
    width="720px"
    hide-footer
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="subagent-body">
      <!-- 左列：当前快照 + 本地终态历史 -->
      <div class="subagent-list">
        <MyResultState
          v-if="subagents.length === 0"
          type="empty"
          :title="t('omp.subagentConsoleEmpty')"
          description=""
          compact
        />
        <button
          v-for="item in subagents"
          :key="item.id"
          type="button"
          class="subagent-item"
          :class="[
            statusSemantics(item.status).className,
            { 'is-selected': item.id === selectedId },
          ]"
          :style="statusCssStyle(statusSemantics(item.status))"
          @click="selectSubagent(item.id)"
        >
          <span class="subagent-dot" />
          <span class="subagent-info">
            <span class="subagent-name">{{ item.agent }}</span>
            <span class="subagent-desc">{{ item.description || item.task || item.assignment || '' }}</span>
            <span class="subagent-meta">
              <span>{{ statusLabel(item.status) }}</span>
              <span v-if="item.lastUpdate">· {{ relativeTime(item.lastUpdate) }}</span>
            </span>
          </span>
        </button>
      </div>

      <!-- 右列：选中项转录 -->
      <div class="subagent-transcript">
        <div v-if="!selected" class="transcript-state">{{ t('omp.subagentTranscriptEmpty') }}</div>
        <template v-else>
          <div class="transcript-head">
            <span class="transcript-title">{{ selected.agent }}</span>
            <span class="transcript-flex" />
            <!-- 运行中才可取消：终态子代理已不在运行，omp 会返回 cancelled=false -->
            <MyButton
              v-if="selected.status === 'running'"
              size="small"
              variant="danger"
              outline
              :loading="actingId === selected.id"
              :disabled="!!actingId && actingId !== selected.id"
              @click="cancelSubagent(selected.id)"
            >
              {{ t('omp.subagentCancel') }}
            </MyButton>
            <MyTooltip :content="t('omp.subagentTranscriptReload')" placement="left">
              <button type="button" class="transcript-reload" :disabled="transcriptLoading" @click="pullTranscript">
                <MyIcon name="RefreshRight" :class="{ 'is-busy': transcriptLoading }" />
              </button>
            </MyTooltip>
          </div>
          <!-- 引擎计量：模型 / token / 费用 / 请求数 / 工具调用数 / 时长（均为实测值） -->
          <div v-if="usage" class="transcript-usage">{{ usage }}</div>
          <div v-if="transcriptError" class="transcript-state transcript-error">
            {{ t('omp.subagentTranscriptError') }}{{ transcriptError }}
          </div>
          <div v-else-if="transcript.length === 0 && !transcriptLoading" class="transcript-state">
            {{ t('omp.subagentTranscriptEmptyRun') }}
          </div>
          <div class="transcript-list">
            <div v-for="message in transcript" :key="message.id" class="transcript-row">
              <div v-if="message.role === 'user'" class="transcript-user">
                <span class="transcript-user-mark">&gt;</span>
                <span class="transcript-user-text">{{ message.text }}</span>
              </div>
              <div v-else class="transcript-assistant">
                <MessageMarkdown v-if="message.text" :text="message.text" :debounce-ms="0" />
                <div v-if="message.tools.length" class="transcript-tools">
                  <ToolCard v-for="tool in message.tools" :key="tool.id" :tool="tool" :live="false" />
                </div>
              </div>
            </div>
          </div>
          <!-- 插话：仅运行中的子代理可接收（steer_subagent 对终态项无意义） -->
          <div v-if="selected.status === 'running'" class="steer-row">
            <MyInput
              v-model="steerText"
              size="small"
              :placeholder="t('omp.subagentSteerPlaceholder')"
              :disabled="actingId === selected.id"
              @keydown.enter="onSteerKeydown"
            />
            <MyButton
              size="small"
              variant="primary"
              :disabled="!steerText.trim() || !!actingId"
              :loading="actingId === selected.id && !!steerText.trim()"
              @click="steerSubagent"
            >
              {{ t('omp.subagentSteerSend') }}
            </MyButton>
          </div>
        </template>
      </div>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.subagent-body {
  display: flex;
  gap: $space-3;
  height: 56vh;
  min-height: 320px;
}

/* 左列：快照清单 */
.subagent-list {
  flex-shrink: 0;
  width: 240px;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.subagent-item {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  text-align: left;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
  }

  &.is-selected {
    border-color: var(--accent);
    background: var(--accent-subtle);
  }
}

.subagent-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--status-color, var(--text-tertiary));
}

.subagent-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.subagent-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.subagent-desc {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.subagent-meta {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 右列：转录 */
.subagent-transcript {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  padding: $space-2;
}

.transcript-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.transcript-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.transcript-flex {
  flex: 1;
}

/* 引擎计量行：模型 · token · 费用 · 请求数 · 工具调用数 · 时长 */
.transcript-usage {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
  font-size: $fs-xs;
  font-family: $font-mono;
  color: var(--text-tertiary);
  padding-bottom: $space-1;
}

/* 插话输入：钉在转录底部（转录列表可滚动，这一行固定） */
.steer-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);
}

.steer-row :deep(.el-input) {
  flex: 1;
  min-width: 0;
}

.transcript-reload {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;

  &:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }

  .is-busy {
    animation: subagent-spin 1s linear infinite;
  }
}

.transcript-state {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: $fs-sm;
  color: var(--text-tertiary);
  text-align: center;
  padding: $space-4;
}

.transcript-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}

.transcript-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.transcript-user {
  display: flex;
  gap: $space-2;
  align-self: flex-end;
  max-width: 92%;
  padding: $space-1 $space-3;
  border-radius: $radius-md;
  background: var(--bg-elevated);
  font-size: $fs-sm;
  color: var(--text-primary);
}

.transcript-user-mark {
  color: var(--accent);
}

.transcript-user-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.transcript-assistant {
  align-self: stretch;
  font-size: $fs-sm;
}

.transcript-tools {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-top: $space-2;
}

@keyframes subagent-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
