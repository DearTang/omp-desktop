<script setup lang="ts">
/**
 * 循环模式（omp RPC loop / loop_updated 帧，19.8.7+）。
 *
 * 只读芯片：循环由 `/loop` 命令开启与调整（在输入框直接输入 `/loop <count|duration> [prompt]`），
 * 这里只展示当前状态，避免重复一套控制入口。omp 侧语义：
 * - `waiting` 等首条消息 / `running` 正在跑提示词 / `paused` 已暂停（Esc 或 abort 暂停，
 *   下一条宿主消息会恢复）；
 * - `limit.kind === 'iterations'` 按剩余次数，`'duration'` 按截止时间（epoch 毫秒）；
 * - `condition` 是 `--until`（命令失败才继续）或 `--while`（命令成功才继续）门禁。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon } from '@/components/MyUI'
import type { OmpSession } from '@/services/omp/rpc-client'

const props = defineProps<{ session?: OmpSession | null }>()
const { t } = useLocale()

const loop = computed(() => props.session?.state.loop ?? null)
const paused = computed(() => loop.value?.state === 'paused')

const STATUS_KEY: Record<string, string> = {
  waiting: 'omp.loopStatusWaiting',
  running: 'omp.loopStatusRunning',
  paused: 'omp.loopStatusPaused',
}

/** 剩余时长要跟着钟走：只有 duration 限定时才起定时器，其余状态不占定时器 */
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null
watch(
  () => loop.value?.limit?.kind === 'duration',
  (hasDuration) => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (hasDuration) timer = setInterval(() => (now.value = Date.now()), 1000)
  },
  { immediate: true },
)
onUnmounted(() => {
  if (timer) clearInterval(timer)
})

function durationLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return t('omp.loopDurationSeconds', { n: total })
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  return hours > 0 ? t('omp.loopDurationHours', { hours, minutes }) : t('omp.loopDurationMinutes', { n: minutes })
}

/** 限制摘要：次数 / 剩余时长；无限制返回空串 */
const limitLabel = computed(() => {
  const limit = loop.value?.limit
  if (!limit) return ''
  if (limit.kind === 'iterations') {
    return t('omp.loopIterations', { remaining: limit.remaining, initial: limit.initial })
  }
  return durationLabel(limit.deadlineMs - now.value)
})

const conditionLabel = computed(() => {
  const condition = loop.value?.condition
  if (!condition) return ''
  return condition.until
    ? t('omp.loopUntil', { command: condition.command })
    : t('omp.loopWhile', { command: condition.command })
})

const statusLabel = computed(() => {
  const state = loop.value?.state
  return state ? t(STATUS_KEY[state] ?? 'omp.loopStatusUnknown') : ''
})

const title = computed(() => {
  const parts = [t('omp.loopTitle'), statusLabel.value, limitLabel.value, conditionLabel.value, t('omp.loopHint')]
  return parts.filter(Boolean).join(' · ')
})
</script>

<template>
  <span v-if="loop" class="loop-chip" :class="{ 'is-paused': paused }" :title="title" :aria-label="title">
    <MyIcon name="RefreshRight" class="loop-chip-icon" />
    <span class="loop-chip-status">{{ statusLabel }}</span>
    <span v-if="limitLabel" class="loop-chip-limit">{{ limitLabel }}</span>
    <span v-if="conditionLabel" class="loop-chip-condition">{{ conditionLabel }}</span>
  </span>
</template>

<style scoped lang="scss">
/* 与 GoalChip 同形的只读芯片；两者同在输入卡顶部一行 */
.loop-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  max-width: 100%;
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: $fs-xs;
  width: fit-content;

  &.is-paused {
    border-style: dashed;
    color: var(--text-tertiary);
  }
}

.loop-chip-icon {
  flex-shrink: 0;
  color: var(--accent);
}

.is-paused .loop-chip-icon {
  color: var(--text-tertiary);
}

.loop-chip-status {
  flex-shrink: 0;
}

.loop-chip-limit,
.loop-chip-condition {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  color: var(--text-tertiary);
}
</style>
