<script setup lang="ts">
/**
 * 压缩阈值管理对话框（设置 → 模型管理 → 「压缩阈值」入口）。
 *
 * 单一真源 = omp 引擎的 `compaction.modelThresholds`，桌面端不另存一份。
 * 本对话框只做三件事：把分档规则算成显式记录、把当前生效值可视化、把改动写回引擎。
 *
 * 弹窗同时是**对账器**：模型集合有四条独立变更入口（保存供应商 / 预设导入 /
 * 拉取导入 / 工具导入），另有 omp 升级带入新模型这种不经过任何桌面端动作的情况，
 * 所以「有没有阈值」不能只靠写入时兜底——打开时全量比对一次，缺的摆出来让用户一键补。
 *
 * 生效时机：omp 启动时读配置、无热加载，保存后**新会话**才生效，UI 必须写明。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, confirmDialog, toast } from '@/components/MyUI'
import {
  DEFAULT_COMPACT_TIERS,
  engineDefaultPercent,
  formatThresholdPercent,
  formatThresholdTokens,
  parseThresholdPercent,
  pickTierPercent,
  resolveModelThreshold,
  sortTiersDesc,
  syncThresholdsWithTiers,
  thresholdKey,
  validateTiers,
  wildcardKeyFor,
  type CompactTier,
} from '@/config/compactTiers'
import {
  readCompactIdleState,
  readCompactThresholds,
  saveCompactIdleState,
  saveCompactThresholds,
  type CompactIdleState,
} from '@/composables/useCompactThresholds'
import { isTauriRuntime , canInvokeCommands } from '@/api/omp/bridge'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { providerDisplayName } from '@/utils/provider-name'

defineOptions({ name: 'CompactThresholdDialog' })

const props = defineProps<{
  modelValue: boolean
  /** 待管理模型：models.yml 供应商模型 + omp 目录模型合并去重后的结果 */
  targets: Array<{ provider: string; modelId: string; contextWindow?: number }>
  /** 供应商展示名（provider id → 别名） */
  providerLabels?: Record<string, string>
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
}>()

const { t } = useLocale()
const settings = useOmpSettingsStore()

/* ---------- 分档规则 ---------- */

/**
 * 规则来源：用户改过就用 store 里的那份，否则用内置默认。
 *
 * 必须持久化——这是「新增模型补哪个档位」的唯一依据，每次打开弹窗都回默认值的话，
 * 用户调过一次分档，下次新增模型又按旧档位补，等于白调。
 */
function initialTiers(): CompactTier[] {
  const stored = settings.compactTiers
  if (Array.isArray(stored) && stored.length > 0 && validateTiers(stored) === '') {
    return sortTiersDesc(stored.map((tier) => ({ ...tier })))
  }
  return sortTiersDesc(DEFAULT_COMPACT_TIERS.map((tier) => ({ ...tier })))
}

const tiers = ref<CompactTier[]>(initialTiers())
/** 上次落库的分档：用来判断「有未保存改动」 */
const savedTiers = ref<CompactTier[]>(initialTiers())
/**
 * 「当前这批阈值是按哪套分档算出来的」——同步的对比基线。
 *
 * 不能复用 savedTiers：先 60→55 同步、再 55→50 时，若仍以落库的 60 作旧值，
 * 记录里已经是 55 就匹配不上，第二次同步静默失效。同步成功后基线推进到当前分档。
 */
const tierBaseline = ref<CompactTier[]>(initialTiers())
const tierError = computed(() => validateTiers(tiers.value))

function resetTiers(): void {
  tiers.value = sortTiersDesc(DEFAULT_COMPACT_TIERS.map((tier) => ({ ...tier })))
}

/** 把当前分档写进 store（保存时调用；失败不改本地编辑） */
function persistTiers(): void {
  const snapshot = sortTiersDesc(tiers.value).map((tier) => ({ ...tier }))
  settings.compactTiers = snapshot
  savedTiers.value = snapshot.map((tier) => ({ ...tier }))
  tierBaseline.value = snapshot.map((tier) => ({ ...tier }))
}

/** 分档规则相对上次同步/落库是否改过：同步按钮只在改过之后可用 */
const tiersSyncable = computed(
  () => JSON.stringify(sortTiersDesc(tiers.value)) !== JSON.stringify(sortTiersDesc(tierBaseline.value)),
)

/** 分档规则相对上次落库是否改过（关闭确认与保存判据） */
const tiersDirty = computed(
  () => JSON.stringify(sortTiersDesc(tiers.value)) !== JSON.stringify(sortTiersDesc(savedTiers.value)),
)

/**
 * 同步：把「当初按旧分档写进去的阈值」按新分档重算。
 *
 * 用户改的是规则（比如 60% → 55%），期望的是沿用这条规则的那批模型跟着走；
 * 手调过具体数值的模型不该被规则冲掉——判定交给 syncThresholdsWithTiers。
 */
function syncTiers(): void {
  const result = syncThresholdsWithTiers(props.targets, records.value, tierBaseline.value, tiers.value)
  records.value = result.records
  tierBaseline.value = sortTiersDesc(tiers.value).map((tier) => ({ ...tier }))
  recomputeRows()
  toast(
    result.changed > 0 ? t('omp.compactTiersSyncDone', { n: result.changed }) : t('omp.compactTiersSyncNone'),
    { type: result.changed > 0 ? 'success' : 'info' },
  )
}

/* ---------- 引擎阈值表 ---------- */

const records = ref<Record<string, string>>({})
/** 上次成功读入/写入的快照：保存失败时回滚到它，避免「以为存进去了」的假象 */
const savedRecords = ref<Record<string, string>>({})
const loading = ref(false)
const saving = ref(false)

/** 行视图：一个模型 + 它的当前生效阈值 */
interface Row {
  key: string
  provider: string
  modelId: string
  contextWindow?: number
  /** 当前生效值原文（null = 无阈值，走引擎默认） */
  raw: string | null
  source: 'exact' | 'wildcard' | 'default'
  /** 生效百分比（token 原文且无窗口时为 0，此时禁滑块） */
  percent: number
}

const rows = ref<Row[]>([])

/** 按供应商分组（保持 targets 的传入顺序，不重排——用户在模型管理页看到的顺序） */
const groups = computed(() => {
  const map = new Map<string, Row[]>()
  for (const row of rows.value) {
    const bucket = map.get(row.provider)
    if (bucket) bucket.push(row)
    else map.set(row.provider, [row])
  }
  return [...map.entries()].map(([provider, items]) => ({
    provider,
    label: providerDisplayName(provider, props.providerLabels),
    items,
  }))
})

/** 无阈值模型：打开时对账的核心产出 */
const uncovered = computed(() => rows.value.filter((row) => row.source === 'default'))

function providerName(provider: string): string {
  return providerDisplayName(provider, props.providerLabels)
}

/** 重新计算全部行的生效值（改规则 / 改记录后都要刷） */
function recomputeRows(): void {
  rows.value = props.targets.map((target) => {
    const resolved = resolveModelThreshold(target, records.value)
    return {
      key: thresholdKey(target),
      provider: target.provider,
      modelId: target.modelId,
      contextWindow: target.contextWindow,
      raw: resolved.raw,
      source: resolved.source,
      percent: resolved.percent,
    }
  })
}

async function load(): Promise<void> {
  if (!canInvokeCommands()) {
    recomputeRows()
    return
  }
  loading.value = true
  try {
    const [loaded, idle] = await Promise.all([readCompactThresholds(), readCompactIdleState()])
    records.value = loaded
    savedRecords.value = { ...loaded }
    idleState.value = idle
    savedIdle.value = { ...idle }
    recomputeRows()
  } catch (error) {
    toast(t('omp.compactLoadFailed', { reason: error instanceof Error ? error.message : String(error) }), {
      type: 'error',
    })
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    // 分档也回读 store：上次关窗口时若选择放弃修改，重开必须回到落库那份
    const fresh = initialTiers()
    tiers.value = fresh
    savedTiers.value = fresh.map((tier) => ({ ...tier }))
    tierBaseline.value = fresh.map((tier) => ({ ...tier }))
    void load()
  },
  { immediate: true },
)

/* ---------- 引擎空闲压缩 ---------- */

const idleState = ref<CompactIdleState>({
  enabled: false,
  thresholdTokens: 200_000,
  timeoutSeconds: 300,
})
/** 空闲压缩上次读入的快照（保存失败回滚用） */
const savedIdle = ref<CompactIdleState>({
  enabled: false,
  thresholdTokens: 200_000,
  timeoutSeconds: 300,
})

/**
 * 有没有未保存编辑（含分档规则与空闲压缩）。
 *
 * 从快照推导而不是在每个编辑函数里置位——编辑入口有五个（单行 / 清空 / 批量 /
 * 通配 / 补齐），漏一处就会出现「改了但取消不提示」，丢了用户刚调完的一整组。
 */
const dirty = computed(() => {
  if (JSON.stringify(sortRecords(records.value)) !== JSON.stringify(sortRecords(savedRecords.value))) return true
  if (tiersDirty.value) return true
  return Object.keys(idleDiff.value).length > 0
})

/** 按键排序后序列化：比较的是内容，不是用户插入键的顺序 */
function sortRecords(source: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(source).sort(([a], [b]) => a.localeCompare(b)))
}

/**
 * 空闲压缩相对上次读入的差异（只含真正改过的字段）。
 *
 * 空对象 = 一个键都不用写。整份提交会把没动过的键也写成默认值，
 * 反而盖掉 omp 那边将来更新的内置默认。
 */
const idleDiff = computed<Partial<CompactIdleState>>(() => {
  const diff: Partial<CompactIdleState> = {}
  const now = idleState.value
  const saved = savedIdle.value
  if (now.enabled !== saved.enabled) diff.enabled = now.enabled
  if (now.thresholdTokens !== saved.thresholdTokens) diff.thresholdTokens = now.thresholdTokens
  if (now.timeoutSeconds !== saved.timeoutSeconds) diff.timeoutSeconds = now.timeoutSeconds
  return diff
})

/* ---------- 单行调整 ---------- */

/**
 * 拖动滑块改某个模型的阈值。
 *
 * 百分比是唯一可直接映射到滑块的形态；token 原文（`170k`）换算不出稳定位置
 * （换模型窗口就变），这类行禁用滑块，只能删掉重设。
 */
function setRowPercent(row: Row, percent: number): void {
  const next = { ...records.value }
  next[row.key] = formatThresholdPercent(percent)
  records.value = next
  recomputeRows()
}

/** 删掉某模型的显式阈值：回到引擎默认（或通配键） */
function clearRow(row: Row): void {
  if (!Object.hasOwn(records.value, row.key)) return
  const next = { ...records.value }
  delete next[row.key]
  records.value = next
  recomputeRows()
}

/** 某个模型能否拖动（token 原文 + 已知窗口时可以，纯未知窗口不行） */
function rowSliderDisabled(row: Row): boolean {
  if (row.raw === null) return false
  if (row.raw.trim().endsWith('%')) return false
  return !row.contextWindow || row.contextWindow <= 0
}

/* ---------- 批量调整 ---------- */

/** 展开中的供应商（手风琴：一次只看一家的模型） */
const expanded = ref<string>('')

const batchPercent = ref(85)
/** 批量面板挂在哪个供应商下（空 = 收起）。手风琴只展开一家，这个也跟着收 */
const batchOpen = ref('')

function toggleGroup(provider: string): void {
  // 换组时收起上一家的批量面板，否则展开另一组会看到残留的批量条
  if (expanded.value !== provider) batchOpen.value = ''
  expanded.value = expanded.value === provider ? '' : provider
}

/** 整组批量调整：把该供应商下所有模型一次性设为同一百分比 */
function applyBatch(): void {
  const provider = expanded.value
  if (!provider) return
  const next = { ...records.value }
  // 该组已被通配键覆盖时不再逐个写模型键：写了就把「一条规则管整组」拆回 N 条，
  // 用户之后改通配值会发现模型行毫无变化。
  const wildcard = wildcardKeyFor(provider)
  if (Object.hasOwn(next, wildcard)) {
    next[wildcard] = formatThresholdPercent(batchPercent.value)
  } else {
    for (const row of rows.value) {
      if (row.provider !== provider) continue
      next[row.key] = formatThresholdPercent(batchPercent.value)
    }
  }
  records.value = next
  recomputeRows()
  batchOpen.value = ''
  toast(t('omp.compactBatchDone', { name: providerName(provider), percent: batchPercent.value }), {
    type: 'success',
  })
}

/**
 * 整组改用通配键：一条 `provider/*` 覆盖全部，比逐个写键更简洁。
 *
 * 删除旧键必须精确到 `${provider}/` 这一段：只用 `provider` 做前缀会把
 * `provider-plus/xxx` 这种同名开头的供应商一起扫掉——两家 id 只差一个后缀时，
 * 用户看到的怪现象是「另一家的阈值莫名没了」。
 */
function applyWildcard(): void {
  const provider = expanded.value
  if (!provider) return
  const next = { ...records.value }
  const wildcard = wildcardKeyFor(provider)
  const prefix = `${provider}/`
  for (const key of Object.keys(next)) {
    if (key.startsWith(prefix)) delete next[key]
  }
  next[wildcard] = formatThresholdPercent(batchPercent.value)
  records.value = next
  recomputeRows()
  batchOpen.value = ''
  toast(t('omp.compactWildcardDone', { name: providerName(provider), percent: batchPercent.value }), {
    type: 'success',
  })
}

/** 一键补齐：给所有无阈值模型按当前分档规则补上 */
function fillUncovered(): void {
  const next = { ...records.value }
  let added = 0
  for (const row of uncovered.value) {
    next[row.key] = formatThresholdPercent(pickTierPercent(row.contextWindow, tiers.value))
    added += 1
  }
  records.value = next
  recomputeRows()
  batchOpen.value = ''
  toast(t('omp.compactFillDone', { n: added }), { type: 'success' })
}

/* ---------- 保存 ---------- */

async function save(): Promise<void> {
  if (tierError.value) {
    toast(t('omp.compactTierInvalid'), { type: 'warning' })
    return
  }
  saving.value = true
  try {
    await saveCompactThresholds(records.value)
    // 空闲压缩只写改过的键：整份提交会把「未设置」的键也写成默认值落盘，
    // 之后 omp 升级改了内置默认值，用户这边反而被旧默认钉住。
    await saveCompactIdleState(idleDiff.value)
    // 分档规则是桌面端偏好（引擎没有对应键），随阈值一并落 store
    persistTiers()
    // 快照推进到刚写入的状态：此后取消不再提示，下次保存失败也回滚到这里
    savedRecords.value = { ...records.value }
    savedIdle.value = { ...idleState.value }
    toast(t('omp.compactSaved'), { type: 'success' })
    emit('update:modelValue', false)
  } catch (error) {
    // 写盘失败必须让界面回到「已保存」状态：留着未写入的编辑会让用户以为生效了，
    // 而 omp 实际读到的还是旧配置——这类假象比丢编辑更难发现。
    records.value = { ...savedRecords.value }
    idleState.value = { ...savedIdle.value }
    recomputeRows()
    toast(t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }), {
      type: 'error',
    })
  } finally {
    saving.value = false
  }
}

/** 行内展示的当前值：无阈值时显示引擎默认百分比 */
function rowValueText(row: Row): string {
  if (row.raw !== null) return row.raw
  if (row.percent > 0) return t('omp.compactEngineDefault', { percent: row.percent.toFixed(0) })
  return t('omp.compactUnknownWindow')
}

/**
 * 关闭请求：有未保存编辑时先确认。
 *
 * 阈值改动影响所有会话的压缩时机，误触关闭丢掉的可能是刚调完的一整组供应商。
 */
async function requestClose(): Promise<void> {
  if (dirty.value) {
    const ok = await confirmDialog({
      title: t('omp.compactDiscardTitle'),
      message: t('omp.compactDiscardMessage'),
      type: 'warning',
    })
    if (!ok) return
  }
  emit('update:modelValue', false)
}

onMounted(() => {
  // 默认展开第一家：一打开就看到内容，不用先点一下
  if (groups.value.length > 0) expanded.value = groups.value[0].provider
})
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.compactDialogTitle')"
    size="lg"
    body-scroll
    dismissable
    @update:model-value="requestClose"
  >
    <div class="ct-form">
      <!-- 未覆盖告警：打开时对账的核心产出，缺阈值的模型会走引擎默认（≈85%） -->
      <div v-if="uncovered.length > 0" class="ct-alert">
        <div class="ct-alert-text">
          <span class="ct-alert-title">{{ t('omp.compactUncovered', { n: uncovered.length }) }}</span>
          <span class="ct-alert-detail">{{ t('omp.compactUncoveredHint') }}</span>
        </div>
        <MyButton size="small" :disabled="loading" @click="fillUncovered">
          {{ t('omp.compactFillUncovered') }}
        </MyButton>
      </div>

      <!-- 分档规则：新增模型时的兜底档位来源 -->
      <section class="ct-card">
        <header class="ct-card-head">
          <span class="ct-card-title">{{ t('omp.compactTiers') }}</span>
          <span class="ct-hint">{{ t('omp.compactTiersHint') }}</span>
        </header>
        <div class="ct-tiers">
          <div v-for="(tier, index) in tiers" :key="index" class="ct-tier">
            <el-input-number
              v-model="tier.percent"
              :min="1"
              :max="100"
              :step="5"
              size="small"
              :aria-label="t('omp.compactTierPercent')"
            />
            <!-- 窗口下界也要可改：只给百分比的话，「≥512k」这条边界用户动不了，
                 而 hint 承诺的正是按窗口分档。兜底档没有下界，只显示标签。 -->
            <el-input-number
              v-if="tier.minWindow > 0"
              v-model="tier.minWindow"
              :min="1000"
              :max="4000000"
              :step="1000"
              size="small"
              :aria-label="t('omp.compactTierWindow')"
            />
            <span v-if="tier.minWindow > 0" class="ct-tier-text">
              {{ t('omp.compactTierAtLeast') }} {{ formatThresholdTokens(tier.minWindow) }}
            </span>
            <span v-else class="ct-tier-text">{{ t('omp.compactTierFallback') }}</span>
          </div>
        </div>
        <div class="ct-tier-actions">
          <MyButton variant="secondary" size="small" @click="resetTiers">
            {{ t('omp.compactTiersReset') }}
          </MyButton>
          <!-- 只有改过规则才可用：没改过时同步必然 0 命中，摆成可点是误导 -->
          <MyButton
            variant="secondary"
            size="small"
            :disabled="!tiersSyncable || !!tierError || loading || saving"
            :title="t('omp.compactTiersSyncHint')"
            @click="syncTiers"
          >
            {{ t('omp.compactTiersSync') }}
          </MyButton>
          <span v-if="tierError" class="ct-error">{{ t('omp.compactTierInvalid') }}</span>
        </div>
      </section>

      <!-- 引擎空闲压缩：引擎原生能力，此前桌面端一直没暴露 -->
      <section class="ct-card">
        <header class="ct-card-head">
          <span class="ct-card-title">{{ t('omp.compactIdle') }}</span>
          <span class="ct-hint">{{ t('omp.compactIdleHint') }}</span>
        </header>
        <div class="ct-idle">
          <label class="ct-idle-toggle">
            <el-switch v-model="idleState.enabled" size="small" :aria-label="t('omp.compactIdle')" />
            <span>{{ t('omp.compactIdleEnable') }}</span>
          </label>
          <template v-if="idleState.enabled">
            <label class="ct-field">
              <span class="ct-label">{{ t('omp.compactIdleThreshold') }}</span>
              <el-input-number
                v-model="idleState.thresholdTokens"
                :min="10000"
                :max="2000000"
                :step="10000"
                size="small"
              />
            </label>
            <label class="ct-field">
              <span class="ct-label">{{ t('omp.compactIdleTimeout') }}</span>
              <el-input-number
                v-model="idleState.timeoutSeconds"
                :min="60"
                :max="3600"
                :step="30"
                size="small"
              />
            </label>
          </template>
        </div>
      </section>

      <!-- 模型列表：按供应商分组，手风琴一次看一家 -->
      <section class="ct-card">
        <header class="ct-card-head">
          <span class="ct-card-title">{{ t('omp.compactModels') }}</span>
          <span class="ct-hint">{{ t('omp.compactModelsHint') }}</span>
        </header>
        <div v-if="loading" class="ct-loading">{{ t('common.loading') }}</div>
        <div v-else-if="groups.length === 0" class="ct-empty">{{ t('omp.compactNoModels') }}</div>
        <div v-for="group in groups" :key="group.provider" class="ct-group">
          <button type="button" class="ct-group-head" :aria-expanded="expanded === group.provider" @click="toggleGroup(group.provider)">
            <!-- 折叠箭头用折角族 Chevron*：v1.48.3 起进白名单，首帧即字形。
                 此前它不在 myui 图标表里，会回退成默认图标（实测渲染出圆弧而非箭头），
                 当时被迫退回带杆的 ArrowRight / ArrowDown。 -->
            <MyIcon :name="expanded === group.provider ? 'ChevronDown' : 'ChevronRight'" />
            <span class="ct-group-name">{{ group.label }}</span>
            <span class="ct-group-count">{{ group.items.length }}</span>
            <span class="ct-group-actions" @click.stop>
              <MyButton
                variant="ghost"
                size="small"
                :title="t('omp.compactBatch')"
                @click="batchOpen = batchOpen === group.provider ? '' : group.provider; expanded = group.provider"
              >
                <MyIcon name="Sliders" />
              </MyButton>
            </span>
          </button>
          <div v-if="expanded === group.provider" class="ct-group-body">
            <!-- 整组批量调整 -->
            <div v-if="batchOpen === group.provider" class="ct-batch">
              <el-slider v-model="batchPercent" :min="10" :max="100" :step="5" class="ct-batch-slider" />
              <span class="ct-batch-value">{{ batchPercent }}%</span>
              <MyButton size="small" @click="applyBatch">{{ t('omp.compactBatchApply') }}</MyButton>
              <MyButton variant="secondary" size="small" @click="applyWildcard">
                {{ t('omp.compactWildcardApply') }}
              </MyButton>
            </div>
            <div v-for="row in group.items" :key="row.key" class="ct-row">
              <div class="ct-row-info">
                <span class="ct-row-name">{{ row.modelId }}</span>
                <span class="ct-row-window">
                  {{ row.contextWindow ? formatThresholdTokens(row.contextWindow) : t('omp.compactUnknownWindow') }}
                </span>
                <span v-if="row.source === 'wildcard'" class="ct-row-tag">{{ t('omp.compactSourceWildcard') }}</span>
              </div>
              <div class="ct-row-control">
                <span class="ct-row-value" :class="row.source === 'default' ? 'ct-row-value-default' : ''">
                  {{ rowValueText(row) }}
                </span>
                <el-slider
                  :model-value="row.percent"
                  :min="10"
                  :max="100"
                  :step="5"
                  :disabled="rowSliderDisabled(row)"
                  class="ct-row-slider"
                  :aria-label="row.modelId"
                  @update:model-value="(value: unknown) => setRowPercent(row, Number(value))"
                />
                <MyButton
                  v-if="row.raw !== null"
                  variant="ghost-danger"
                  size="small"
                  :title="t('omp.compactClearRow')"
                  @click="clearRow(row)"
                >
                  <MyIcon name="Trash" />
                </MyButton>
              </div>
            </div>
          </div>
        </div>
      </section>

      <p class="ct-note">{{ t('omp.compactRestartNote') }}</p>
    </div>

    <template #footer>
      <MyButton variant="secondary" @click="requestClose">{{ t('common.cancel') }}</MyButton>
      <MyButton :loading="saving" variant="primary" :disabled="!!tierError" @click="save">{{ t('common.save') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.ct-form {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.ct-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  padding: $space-3;
  border: 1px solid var(--warning, #d97706);
  border-radius: $radius-md;
  background: var(--surface-translucent, var(--bg-surface));
}

.ct-alert-text {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.ct-alert-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.ct-alert-detail {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.ct-card {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
}

.ct-card-head {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.ct-card-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.ct-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.ct-tiers {
  display: flex;
  flex-wrap: wrap;
  gap: $space-3;
}

.ct-tier {
  display: flex;
  align-items: center;
  gap: $space-1;
}

.ct-tier-text {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.ct-tier-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ct-error {
  font-size: $fs-xs;
  color: var(--danger);
}

.ct-idle {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.ct-idle-toggle {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.ct-field {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ct-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
  min-width: 88px;
}

.ct-loading,
.ct-empty {
  padding: $space-3;
  font-size: $fs-sm;
  color: var(--text-tertiary);
  text-align: center;
}

.ct-group {
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  overflow: hidden;
}

.ct-group-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-2 $space-3;
  border: none;
  background: var(--bg-surface);
  cursor: pointer;
  text-align: left;
}

.ct-group-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.ct-group-count {
  padding: 0 6px;
  border-radius: 999px;
  font-size: $fs-xs;
  color: var(--text-secondary);
  background: var(--surface-translucent, var(--bg-surface));
}

.ct-group-actions {
  margin-left: auto;
}

.ct-group-body {
  display: flex;
  flex-direction: column;
}

.ct-batch {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--surface-translucent, var(--bg-surface));
}

.ct-batch-slider {
  flex: 1;
}

.ct-batch-value {
  min-width: 44px;
  font-size: $fs-sm;
  color: var(--text-primary);
  text-align: right;
}

.ct-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);

  &:last-child {
    border-bottom: none;
  }
}

.ct-row-info {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.ct-row-name {
  font-size: $fs-sm;
  color: var(--text-primary);
  white-space: nowrap;
}

.ct-row-window {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.ct-row-tag {
  padding: 0 6px;
  border-radius: 999px;
  font-size: $fs-xs;
  color: var(--text-secondary);
  background: var(--surface-translucent, var(--bg-surface));
  white-space: nowrap;
}

.ct-row-control {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ct-row-value {
  min-width: 72px;
  font-size: $fs-sm;
  color: var(--text-primary);
  text-align: right;
}

.ct-row-value-default {
  color: var(--text-tertiary);
}

.ct-row-slider {
  width: 160px;
}

.ct-note {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}
</style>
