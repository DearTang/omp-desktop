<script setup lang="ts">
/**
 * 项目会话统计弹窗：某项目下**全部会话**的 token 用量汇总。
 *
 * 数据来自 Rust get_usage_stats（扫描 ~/.omp/agent/sessions 聚合），
 * 按 project（会话头 cwd 全路径）过滤后求和。入口：会话顶部项目名旁按钮
 * 与侧栏项目右键菜单，两个入口共用本组件。
 *
 * 展示与上下文面板**完全一致**：汇总指标（UsageSummaryRows）与按模型分布
 * （ModelBreakdownList）都用共用组件，指标口径来自 stats-summary。
 * 两处唯一差别是数据来源 —— 这里聚合项目下全部会话，面板只算当前会话，
 * 来源写在各自标题右侧的 scope 上。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog } from '@/components/MyUI'
import { getUsageStats } from '@/api/omp/commands'
import ModelBreakdownList from './ModelBreakdownList.vue'
import UsageBreakdownGrid from './UsageBreakdownGrid.vue'
import UsageSummaryRows from './UsageSummaryRows.vue'
import { sumTokens, type ModelBreakdownEntry } from './stats-breakdown'
import { cacheHitRateOf, type UsageSummary } from './stats-summary'
import type { UsageStats } from '@/api/omp/types'

defineOptions({ name: 'SessionStatsDialog' })

const props = defineProps<{ modelValue: boolean; projectPath: string; projectName: string }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>()

const { t } = useLocale()

const loading = ref(false)
const errorText = ref('')
const stats = ref<UsageStats | null>(null)

/** 该项目的聚合桶 */
const projectBuckets = computed(() =>
  (stats.value?.buckets ?? []).filter((bucket) => bucket.project === props.projectPath),
)

/** 该项目下的会话（去重由 Rust 保证，这里只筛项目） */
const projectSessions = computed(() =>
  (stats.value?.sessions ?? []).filter((session) => session.project === props.projectPath),
)

const tokens = computed(() => sumTokens(projectBuckets.value))

const totals = computed(() => {
  const buckets = projectBuckets.value
  const sum = (pick: (bucket: (typeof buckets)[number]) => number) =>
    buckets.reduce((acc, bucket) => acc + pick(bucket), 0)
  return {
    reasoning: sum((bucket) => bucket.reasoning),
    total: sum((bucket) => bucket.total),
    cost: sum((bucket) => bucket.cost),
  }
})

/**
 * 汇总指标：与上下文面板同口径（stats-summary 唯一定义）。
 *
 * 费用只有全部桶都是 0 时才当「无数据」——上报过成本却恰好是 0（如免费额度）
 * 显示 '—' 会误导成「没统计到」，所以判据是「有没有任何桶带过成本」。
 */
const summary = computed<UsageSummary>(() => {
  const buckets = projectBuckets.value
  return {
    total: totals.value.total,
    cacheHitRate: cacheHitRateOf(tokens.value),
    turns: buckets.reduce((acc, bucket) => acc + bucket.messages, 0),
    sessions: projectSessions.value.length,
    cost: buckets.some((bucket) => bucket.cost > 0) ? totals.value.cost : null,
    durationMs: projectSessions.value.reduce((acc, session) => acc + session.durationMs, 0),
  }
})

/** 按模型分线的占比（哪个模型吃得最多，一眼可见） */
const byModel = computed<ModelBreakdownEntry[]>(() => {
  const map = new Map<string, ModelBreakdownEntry>()
  for (const bucket of projectBuckets.value) {
    const entry = map.get(bucket.model) ?? {
      model: bucket.model,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      total: 0,
    }
    entry.input += bucket.input
    entry.output += bucket.output
    entry.cacheRead += bucket.cacheRead
    entry.cacheWrite += bucket.cacheWrite
    entry.reasoning += bucket.reasoning
    entry.total += bucket.total
    map.set(bucket.model, entry)
  }
  return [...map.values()]
})

async function load(): Promise<void> {
  loading.value = true
  errorText.value = ''
  try {
    stats.value = await getUsageStats()
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : t('omp.detectFail')
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) void load()
  },
  // 侧栏入口用 v-if 挂载、挂载时 modelValue 已是 true：必须 immediate 才会触发加载
  { immediate: true },
)

function close(): void {
  emit('update:modelValue', false)
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.sessionStatsTitle')"
    size="sm"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p v-loading="loading" class="stats-sub">{{ projectName }}</p>

    <p v-if="errorText" class="stats-error">{{ errorText }}</p>
    <p v-else-if="!loading && projectBuckets.length === 0" class="stats-empty">{{ t('omp.statsEmpty') }}</p>

    <template v-else>
      <UsageSummaryRows :summary="summary" :title="t('omp.statsTotalLabel')" :scope="t('omp.statsProjectScope')" />

      <div class="stats-divider" />

      <UsageBreakdownGrid :tokens="tokens" />

      <div class="stats-divider" />

      <ModelBreakdownList :entries="byModel" :scope="t('omp.statsProjectScope')" />
    </template>

    <template #footer>
      <MyButton variant="secondary" size="small" @click="close">{{ t('omp.aboutClose') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.stats-sub {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  min-height: 18px;
}

.stats-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
}

.stats-empty {
  margin: $space-2 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 与上下文面板的 .panel-divider 同一条线，跨弹窗/浮层保持同一分隔观感 */
.stats-divider {
  height: 1px;
  margin: $space-2 0;
  background: var(--border-subtle);
}
</style>