<script setup lang="ts">
/**
 * 上下文容量面板（会话状态条 popover 内容）：
 * 窗口已用占比 + 分段占用条 + 分类明细（消息/系统工具/MCP 工具/技能/系统提示词/其他）
 * + 平均缓存命中率 + 本会话累计 token 用量 + 按模型分布。
 *
 * 数据来源：get_state（contextUsage + systemPrompt/dumpTools 估算分类）与
 * 会话 jsonl 账本（本会话累计用量与模型分布，见 props.modelUsage）。
 * 分类占比以「已用 token」为分母。
 *
 * MCP 工具/技能**占用多少**留在分类明细里（token 口径）；**挂了哪些服务器、
 * 加载了几个工具、有没有握手失败**属于清单维度，已挪到状态条上的能力面板
 * （CapabilityPanel）—— 那不是「窗口花了多少」能回答的问题。
 *
 * token 四分类网格与「按模型分布」都抽成了共享组件（UsageBreakdownGrid /
 * ModelBreakdownList），项目会话统计弹窗用的是同一对 —— 两处只有聚合范围不同。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyToggle, MyTooltip } from '@/components/MyUI'
import { formatTokenCount } from '@/utils/format'
import ModelBreakdownList from './ModelBreakdownList.vue'
import UsageBreakdownGrid from './UsageBreakdownGrid.vue'
import UsageSummaryRows from './UsageSummaryRows.vue'
import type { ModelBreakdownEntry } from './stats-breakdown'
import { cacheHitRateOf, type UsageSummary } from './stats-summary'
import type { SessionModelUsage } from '@/api/omp/commands'
import type { BiliSessionStatus } from '@/api/omp/types'
import type { AgentStatus, ContextBreakdown } from '@/services/omp/transcript'

const props = withDefaults(defineProps<{
  status: AgentStatus
  /**
   * 该会话启动时用的人格名（空 = 未使用人格）。
   * 用于「长会话人格稀释」提示：上下文越长，人格在系统提示词里的实际影响力
   * 越弱（消息历史变厚、压缩后更稀疏），到阈值时提醒一次。
   */
  persona?: string
  /** 远端会话的上下文只读；压缩、交接与人格操作由服务器管理 */
  readOnly?: boolean
  /** 当前引擎是否支持 clear_context（omp 19.4.1+） */
  clearContextSupported?: boolean
  avgSpeed?: number
  nowSpeed?: number
  /**
   * 会话 jsonl 账本（本会话累计用量的唯一真值，压缩不会缩水）。
   * 「按模型分布」与「汇总指标」都以它为准，而不是引擎的 get_session_stats。
   */
  sessionUsage?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    reasoning: number
    totalTokens: number
    /** assistant 回合数 */
    turns: number
    /** 各轮「回答完成 − 提问」之和（ms） */
    durationMs: number
    byModel: SessionModelUsage[]
  } | null
  /** billion-context 压缩账本：仅插件启用且本会话实际加载时由父组件传入，空则不渲染该小节 */
  biliStatus?: BiliSessionStatus | null
}>(), { clearContextSupported: true, biliStatus: null })
const emit = defineEmits<{
  'run-slash': [command: string]
  /** 引擎自动压缩开关翻转：RPC 由持有 session 的父组件下发 */
  'toggle-engine-compaction': [enabled: boolean]
  /** 清空上下文但保留当前会话；父组件负责确认与 RPC */
  'clear-context': []
}>()

const { t } = useLocale()

/** MyToggle 的 v-model 载荷是 ToggleValue（boolean | string | number），
 *  这里只当布尔用：非 true 一律按关闭处理，避免把 'false' 这类字符串当开启。 */
function toggleEngineCompaction(value: boolean | string | number): void {
  emit('toggle-engine-compaction', value === true)
}

/** 上下文窗口：直接用 omp 上报的真实值 */
const windowTokens = computed(() => (props.status.contextWindow > 0 ? props.status.contextWindow : 0))

interface CategorySpec {
  key: keyof ContextBreakdown
  label: string
  color: string
}

/** 已用 token：优先 omp 上报值，缺失时退回分类合计 */
const usedTokens = computed(() => {
  if (props.status.contextTokens > 0) return props.status.contextTokens
  const breakdown = props.status.contextBreakdown
  return (
    breakdown.messages +
    breakdown.systemTools +
    breakdown.mcpTools +
    breakdown.skills +
    breakdown.systemPrompt +
    breakdown.other
  )
})

const rows = computed(() => {
  const breakdown = props.status.contextBreakdown
  const specs: CategorySpec[] = [
    { key: 'messages', label: t('omp.contextMessages'), color: 'var(--accent)' },
    { key: 'systemTools', label: t('omp.contextSystemTools'), color: 'var(--warning)' },
    { key: 'mcpTools', label: t('omp.contextMcpTools'), color: 'var(--info)' },
    { key: 'skills', label: t('omp.contextSkills'), color: 'var(--success)' },
    { key: 'systemPrompt', label: t('omp.contextSystemPrompt'), color: 'var(--ctx-prompt)' },
    { key: 'other', label: t('omp.contextOther'), color: 'var(--text-tertiary)' },
  ]
  const used = usedTokens.value
  const contextWindow = windowTokens.value
  return specs.map((spec) => {
    const tokens = breakdown[spec.key]
    return {
      ...spec,
      tokens,
      /** 占已用 token 的比例（与截图口径一致，六项合计 100%） */
      sharePercent: used > 0 ? (tokens / used) * 100 : 0,
      /** 占上下文窗口的比例（分段条宽度） */
      windowPercent: contextWindow > 0 ? Math.min(100, (tokens / contextWindow) * 100) : 0,
    }
  })
})

const capacityPercent = computed(() => {
  if (windowTokens.value <= 0) return 0
  // 优先沿用 omp 上报口径，缺失时按已用/窗口自算
  if (props.status.contextPercent > 0) return Math.min(100, props.status.contextPercent)
  return Math.min(100, (usedTokens.value / windowTokens.value) * 100)
})

const capacityText = computed(() =>
  windowTokens.value > 0 ? `${formatTokenCount(usedTokens.value)}/${formatTokenCount(windowTokens.value)}` : '—',
)

const capacityPercentText = computed(() => (windowTokens.value > 0 ? `${capacityPercent.value.toFixed(1)}%` : '—'))

/**
 * 人格稀释阈值：上下文占用到这个比例以上，人格在系统提示词里的实际影响力
 * 已明显变弱（消息历史更厚，且多数长会话在此之前已被压缩过一两轮）。
 *
 * 取 60% 而不是更高：压缩本身会把消息变稀疏，人格指令的权重随之下降，
 * 等到 80% 再提醒往往已经压过好几轮了。做成常量而非设置项——
 * 多一个可调参数就多一处要维护的状态，而这个值只需要在实测后调整一次。
 */
const PERSONA_DILUTION_PERCENT = 60

/** 该提示只对「有人格的会话」出现，且占用过阈值才显示 */
const showPersonaDilution = computed(() => !!props.persona && capacityPercent.value >= PERSONA_DILUTION_PERCENT)

/**
 * 本会话累计用量：账本优先，缺失时退回引擎上报值。
 *
 * 引擎的 get_session_stats 只累加它**当前**的消息数组，压缩会把压缩点之前的消息移出
 * 数组，累计值凭空缩水；账本扫的是 jsonl，是唯一完整且与压缩无关的口径。
 */
const ledgerTokens = computed(() => {
  const usage = props.sessionUsage
  if (!usage || usage.totalTokens <= 0) return null
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    reasoning: usage.reasoning,
    total: usage.totalTokens,
  }
})

/**
 * 汇总指标：与项目会话统计弹窗同口径（stats-summary 唯一定义）。
 *
 * 本会话的「场次」恒为 1、「费用」恒缺（jsonl 账本不记成本，成本只有项目级聚合
 * 才从 get_usage_stats 拿得到）。这两格显示 '—' 而不是伪造数字 ——
 * 两处指标集合一致，但每格有没有数由各自数据源决定。
 */
const summary = computed<UsageSummary>(() => {
  const usage = props.sessionUsage
  const tokens = ledgerTokens.value
  return {
    total: tokens?.total ?? 0,
    // 账本在时按本地口径算；否则退回引擎上报的命中率（两者同式）
    cacheHitRate: tokens
      ? cacheHitRateOf(tokens)
      : props.status.sessionStatsReady
        ? props.status.cacheHitRate
        : null,
    // 回合数只有账本有（assistant 回合）；引擎上报里没有这一项
    turns: usage?.turns ?? 0,
    sessions: usage ? 1 : 0,
    cost: null,
    durationMs: usage?.durationMs ?? 0,
  }
})

/** 会话级模型分布：账本 snake_case → 展示件的 camelCase */
const sessionModels = computed<ModelBreakdownEntry[]>(() =>
  (props.sessionUsage?.byModel ?? []).map((entry) => ({
    model: entry.model,
    input: entry.input,
    output: entry.output,
    cacheRead: entry.cache_read,
    cacheWrite: entry.cache_write,
    reasoning: entry.reasoning,
    total: entry.total_tokens,
  })),
)

/** 速度行文案：均/现两段与顶栏同一组词条，任一为 0 就省掉那一段 */
const speedText = computed(() => {
  const parts: string[] = []
  if ((props.avgSpeed ?? 0) > 0) parts.push(t('omp.tokensPerSecondAvgShort', { n: props.avgSpeed }))
  if ((props.nowSpeed ?? 0) > 0) parts.push(t('omp.tokensPerSecondNowShort', { n: props.nowSpeed }))
  return parts.join(' ｜ ')
})

/* ---------- 分类明细的汇总值 ---------- */

/** 分类明细的空态：未拿到 systemPrompt/dumpTools 时六项均为 0 */
const hasBreakdown = computed(() => usedTokens.value > 0)

/* ---------- billion-context 压缩账本读数 ---------- */

const biliNetSavedText = computed(() => {
  const netSaved = props.biliStatus?.netSaved
  return typeof netSaved === 'number' ? formatTokenCount(netSaved) : '—'
})

const biliShareText = computed(() => {
  const bili = props.biliStatus
  if (!bili || bili.contextLimit <= 0) return '—'
  return `${((bili.contextTokens / bili.contextLimit) * 100).toFixed(1)}%`
})
</script>

<template>
  <div class="context-panel">
    <div class="panel-row panel-header">
      <span class="panel-title">{{ t('omp.contextCapacity') }}</span>
      <span class="panel-value">
        {{ capacityText }}
        <span class="panel-percent">({{ capacityPercentText }})</span>
      </span>
    </div>

    <div class="capacity-bar">
      <span
        v-for="row in rows"
        :key="row.key"
        class="capacity-segment"
        :style="{ width: `${row.windowPercent}%`, background: row.color }"
      />
    </div>

    <p v-if="!hasBreakdown" class="panel-hint">{{ t('omp.contextUnavailable') }}</p>

    <ul v-else class="category-list">
      <li v-for="row in rows" :key="row.key" class="category-item">
        <span class="category-dot" :style="{ background: row.color }" />
        <span class="category-label">{{ row.label }}</span>
        <span class="category-tokens">{{ formatTokenCount(row.tokens) }}</span>
        <span class="category-percent">{{ row.sharePercent.toFixed(1) }}%</span>
      </li>
    </ul>

    <p v-if="hasBreakdown" class="panel-hint">{{ t('omp.contextEstimateHint') }}</p>

    <div class="panel-divider" />

    <!-- 速度行留在汇总区之前：它回答「这轮在发生什么」，与下面的累计用量是两回事 -->
    <div v-if="speedText" class="panel-row">
      <span class="panel-label">{{ t('omp.speedLabel') }}</span>
      <span class="panel-value">{{ speedText }}</span>
    </div>

    <!-- 汇总指标 + 四分类 + 按模型分布：三者都与项目会话统计弹窗共用同一套组件，
         指标口径来自 stats-summary，两处展示完全一致 -->
    <UsageSummaryRows
      :summary="summary"
      :title="t('omp.statsTotalLabel')"
      :scope="t('omp.statsSessionScope')"
    />

    <div v-if="ledgerTokens" class="panel-divider" />
    <UsageBreakdownGrid v-if="ledgerTokens" :tokens="ledgerTokens" />

    <div v-if="ledgerTokens" class="panel-divider" />
    <ModelBreakdownList
      v-if="ledgerTokens"
      :entries="sessionModels"
      :scope="t('omp.statsSessionScope')"
    />

    <!-- 工具调用：与上面的「标签 / 数值」行同一排版（原先独占一个三列网格，
         只有一格内容时右侧两格空着，看着像漏了数据） -->
    <div v-if="status.sessionStatsReady" class="panel-row">
      <span class="panel-label">{{ t('omp.sessionToolCalls') }}</span>
      <span class="panel-value">{{ status.sessionToolCalls }}</span>
    </div>

    <!-- billion-context 压缩账本：插件全局启用且本会话实际加载时才由父组件传入快照 -->
    <template v-if="props.biliStatus">
      <div class="panel-divider" />
      <div class="panel-row compression-head">
        <span class="panel-title">{{ t('omp.contextCompressionTitle') }}</span>
        <MyButton size="small" variant="secondary" outline @click="emit('run-slash', '/acp')">
          {{ t('omp.contextCompressionDetail') }}
        </MyButton>
      </div>
      <div class="panel-row">
        <span class="panel-label">{{ t('omp.contextCompressionBlocks') }}</span>
        <span class="panel-value">{{ t('omp.contextCompressionBlocksValue', { n: props.biliStatus.blocks }) }}</span>
      </div>
      <div class="panel-row">
        <span class="panel-label">{{ t('omp.contextCompressionNetSaved') }}</span>
        <span class="panel-value">{{ biliNetSavedText }}</span>
      </div>
      <div class="panel-row">
        <span class="panel-label">{{ t('omp.contextCompressionShare') }}</span>
        <span class="panel-value">{{ biliShareText }}</span>
      </div>
    </template>

    <!-- 上下文治理快捷操作：仅本机会话可写，远端以服务器配置为准 -->
    <template v-if="!props.readOnly">
    <div class="panel-divider" />

    <!-- 引擎自身的自动压缩（omp compaction.enabled 的会话内覆盖）：
         与桌面端「空闲时自动压缩」是两条独立的路径——那个由 GUI 在空闲时主动
         下发 compact，这个由引擎在触顶时自己压。关掉只影响本会话。 -->
    <div class="panel-row">
      <MyTooltip :content="t('omp.engineCompactHint')" placement="top">
        <span class="panel-label">{{ t('omp.engineCompactToggle') }}</span>
      </MyTooltip>
      <MyToggle
        :model-value="status.autoCompactionEnabled"
        size="small"
        :aria-label="t('omp.engineCompactToggle')"
        @update:model-value="toggleEngineCompaction"
      />
    </div>

    <!-- 人格稀释提醒：只对有人格的会话出现。人格在系统提示词里每轮都带着走，
         但消息历史越厚、压缩次数越多，模型对它的遵循度越弱——到阈值时提醒一次，
         给一条「用交接摘要开新会话」的出路（那会让新会话以满权重重新带上人格）。 -->
    <div v-if="showPersonaDilution" class="panel-notice">
      <span class="panel-notice-text">{{ t('omp.personaDilutionHint', { name: persona, percent: PERSONA_DILUTION_PERCENT }) }}</span>
      <MyButton size="small" variant="secondary" outline @click="emit('run-slash', '/handoff')">
        {{ t('omp.actionHandoff') }}
      </MyButton>
    </div>

    <div class="panel-actions">
      <MyTooltip v-if="props.clearContextSupported" :content="t('omp.actionClearContextTip')" placement="top">
        <MyButton size="small" variant="secondary" outline @click="emit('clear-context')">
          {{ t('omp.actionClearContext') }}
        </MyButton>
      </MyTooltip>
      <MyTooltip :content="t('omp.actionCompactTip')" placement="top">
        <MyButton size="small" variant="secondary" outline @click="emit('run-slash', '/compact')">
          {{ t('omp.actionCompact') }}
        </MyButton>
      </MyTooltip>
      <MyTooltip :content="t('omp.actionHandoffTip')" placement="top">
        <MyButton size="small" variant="secondary" outline @click="emit('run-slash', '/handoff')">
          {{ t('omp.actionHandoff') }}
        </MyButton>
      </MyTooltip>
    </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
.context-panel {
  --ctx-prompt: oklch(0.7 0.15 300);

  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-width: 296px;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.panel-row {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.panel-header {
  justify-content: space-between;
}

.compression-head {
  align-items: center;
}

.panel-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.panel-label {
  flex: 1;
  color: var(--text-tertiary);
}

.panel-value {
  font-family: $font-mono;
  color: var(--text-primary);
}

.panel-value-strong {
  font-weight: 600;
}

.panel-percent {
  color: var(--text-tertiary);
}

.capacity-bar {
  display: flex;
  height: 8px;
  border-radius: $radius-sm;
  overflow: hidden;
  background: var(--bg-elevated);
}

.capacity-segment {
  height: 100%;
  transition: width 0.2s ease;
}

.category-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin: 0;
  padding: 0;
  list-style: none;
}

.category-item {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.category-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.category-label {
  flex: 1;
  color: var(--text-secondary);
}

.category-tokens {
  font-family: $font-mono;
  color: var(--text-disabled);
}

.category-percent {
  min-width: 44px;
  text-align: right;
  font-family: $font-mono;
  color: var(--text-primary);
}

.panel-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-disabled);
}

.panel-divider {
  height: 1px;
  background: var(--border-subtle);
}

/* 人格稀释提醒：一条带出路的提示，不是错误。用强调色描边而非警告色——
   这是「该考虑续接了」的温和提醒，警告色会让它看起来像出了故障 */
.panel-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--accent);
  border-radius: $radius-sm;
  background: var(--accent-subtle);
}

.panel-notice-text {
  flex: 1;
  min-width: 0;
  line-height: 1.5;
  color: var(--text-primary);
}

.panel-actions {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;

  :deep(.el-button) {
    flex: 1;
  }
}
</style>
