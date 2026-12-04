<script setup lang="ts">
/**
 * 自进化链路（会话扫描 → 候选 → 蒸馏 → 人工确认 → 写上下文文件）。
 *
 * 数据来自 omp 会话文件（Rust 侧 `evolution.rs` 扫 ~/.omp/agent/sessions），
 * 本面板只做三件事：触发扫描、把候选交给一次性会话蒸馏成规则、展示待审阅项。
 *
 * 手动路径由用户确认后落盘；自动路径仅在版本过滤完整时写入（docs/agent-evolution.md）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyTag, MyTextArea, MyToggle, confirmDialog, notify, toast } from '@/components/MyUI'
import {
  evolutionApply,
  evolutionAutoApply,
  evolutionAutoScan,
  evolutionAutoState,
  evolutionBlock,
  evolutionBlocklist,
  evolutionDeleteSuggestion,
  evolutionDisable,
  evolutionEnable,
  evolutionListSuggestions,
  evolutionReject,
  evolutionSaveSuggestions,
  evolutionScan,
  evolutionSetAutoEnabled,
  evolutionSetEnabled,
  evolutionStatus,
  evolutionUnblock,
} from '@/api/omp/commands'
import { emitContextChanged, onContextChanged } from '@/services/omp/context-events'
import { distillCandidates } from '@/services/omp/evolution'
import { isTauriRuntime , canInvokeCommands } from '@/api/omp/bridge'
import { formatDateTime } from '@/utils/format'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type {
  EvolutionAutoState,
  EvolutionBlockEntry,
  EvolutionCandidate,
  EvolutionRuleImpact,
  EvolutionStatus,
  EvolutionSuggestion,
} from '@/api/omp/types'

defineOptions({ name: 'EvolutionPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

const status = ref<EvolutionStatus | null>(null)
/** 最近一次扫描得到的候选（蒸馏输入，同时在面板上作为证据展示） */
const candidates = ref<EvolutionCandidate[]>([])
const currentOmpVersion = ref('')
const versionFilterComplete = ref(false)
const hasScanned = ref(false)
const suggestions = ref<EvolutionSuggestion[]>([])
const busy = ref<'scan' | 'distill' | 'save' | 'auto' | ''>('')
const error = ref('')
/** 待确认的蒸馏输入：先展示再落盘，模型输出不可信 */
const pending = ref<EvolutionSuggestion[]>([])
/** 已被用户改写的规则文本（按建议 id 记账） */
const edited = ref<Record<string, string>>({})
/** 正在接受的那条建议 id（逐条按钮的 loading 不能与全局 busy 共用） */
const applyingId = ref('')

const enabled = computed({
  get: () => status.value?.enabled ?? false,
  set: (value: boolean) => void toggleEnabled(value),
})

const proposed = computed(() => suggestions.value.filter((item) => item.status === 'proposed'))
const applied = computed(() => suggestions.value.filter((item) => item.status === 'applied'))

async function toggleEnabled(value: boolean): Promise<void> {
  try {
    await evolutionSetEnabled(value)
    // 状态没加载成功时不能凭空拼一个只含 enabled 的对象：其余字段缺失，
    // 面板上的统计与目录会一直空着。重新拉一次，拿真实状态。
    if (status.value) status.value = { ...status.value, enabled: value }
    else await refresh()
    if (value) toast(t('omp.evolutionEnabled'), { type: 'success' })
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
    await refresh()
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function refresh(): Promise<void> {
  if (!canInvokeCommands()) return
  try {
    status.value = await evolutionStatus()
    const file = await evolutionListSuggestions()
    suggestions.value = file.items
    error.value = ''
  } catch (err) {
    // 建议库读不到/损坏时必须说出来：静默空表会让「已生效规则」整段消失，
    // 而规则其实还在 AGENTS.evolved.md 里对新会话生效（看着像没问题）
    suggestions.value = []
    error.value = messageOf(err)
  }
}

async function scan(): Promise<void> {
  busy.value = 'scan'
  error.value = ''
  try {
    const result = await evolutionScan()
    candidates.value = result.candidates
    currentOmpVersion.value = result.currentOmpVersion
    versionFilterComplete.value = result.versionFilterComplete
    hasScanned.value = true
    status.value = await evolutionStatus()
    const summary = t('omp.evolutionScanDone', {
      files: result.scannedFiles,
      records: result.totalRecords,
      candidates: result.candidates.length,
    })
    if (result.candidates.length > 0) {
      // 「后台跑完、用户可能不在看」的事件：走右上角通知，不打断当前操作
      notify({ title: t('omp.evolutionTitle'), message: summary, type: 'info' })
    } else {
      toast(summary, { type: 'info' })
    }
  } catch (err) {
    error.value = messageOf(err)
    toast(t('common.actionFailed', { reason: error.value }), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function distill(): Promise<void> {
  busy.value = 'distill'
  error.value = ''
  try {
    if (!candidates.value.length) {
      await scan()
      // scan() 的 finally 会把 busy 清空，这里必须重新置位，否则「生成建议」
      // 按钮在真正蒸馏期间不再转圈
      busy.value = 'distill'
    }
    if (!candidates.value.length) {
      toast(t('omp.evolutionNoCandidates'), { type: 'info' })
      return
    }
    const drafts = await distillCandidates(candidates.value, {
      cwd: settings.activeWorkspace || undefined,
    })
    if (!drafts.length) {
      toast(t('omp.evolutionDistillEmpty'), { type: 'info' })
      return
    }
    pending.value = drafts
    // 草案重新生成了：上一轮的改写记录按 id 记账，指纹相同会串到新草案上
    edited.value = {}
  } catch (err) {
    error.value = messageOf(err)
    toast(t('common.actionFailed', { reason: error.value }), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/** 确认蒸馏结果：Rust 侧逐条校验（长度/禁用词/指纹存在/去重），返回丢弃原因 */
async function savePending(): Promise<void> {
  // 用独立的 'save' 阶段：与「生成建议」共用一个值时，两个按钮会同时转圈
  busy.value = 'save'
  try {
    const items = pending.value.map((item) => ({
      ...item,
      text: edited.value[item.id] ?? item.text,
    }))
    const [saved, rejected] = await evolutionSaveSuggestions(
      items,
      settings.activeWorkspace || undefined,
    )
    pending.value = []
    edited.value = {}
    await refresh()
    if (saved > 0) {
      toast(t('omp.evolutionSaved', { n: saved }), { type: 'success' })
    } else {
      toast(t('omp.evolutionSavedNone'), { type: 'info' })
    }
    if (rejected.length) {
      notify({ title: t('omp.evolutionTitle'), message: rejected.join('\n'), type: 'warning' })
    }
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function apply(id: string): Promise<void> {
  const item = suggestions.value.find((entry) => entry.id === id)
  // 项目级落点在 <工作区>/.omp/，没有工作区时 Rust 侧会拒绝——
  // 先在这里说清原因，避免用户看到一句「需要工作区路径」
  if (item?.scope === 'project' && !settings.activeWorkspace) {
    toast(t('omp.contextNeedWorkspace'), { type: 'warning' })
    return
  }
  // 应用是逐条动作：用独立状态驱动单张卡片的按钮，别让「生成建议」跟着转圈
  applyingId.value = id
  try {
    const text = edited.value[id] ?? item?.text
    await evolutionApply(id, settings.activeWorkspace || undefined, text)
    await refresh()
    toast(t('omp.evolutionApplied'), { type: 'success' })
  } catch (err) {
    // Rust 侧对「已写入过」返回明确文案，别把它当成失败弹红
    const reason = messageOf(err)
    if (reason.includes('已写入')) {
      await refresh()
      toast(t('omp.evolutionAlreadyApplied'), { type: 'info' })
      return
    }
    toast(t('common.actionFailed', { reason }), { type: 'error' })
  } finally {
    applyingId.value = ''
  }
}

async function reject(id: string): Promise<void> {
  try {
    await evolutionReject(id)
    await refresh()
    toast(t('omp.evolutionRejected'), { type: 'info' })
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  }
}

/** 丢弃草案时连改写记录一起清：留着会让下一批同 id 草案直接显示旧改写 */
function discardDrafts(): void {
  pending.value = []
  edited.value = {}
}

function scopeLabel(item: EvolutionSuggestion): string {
  return item.scope === 'project' ? t('omp.contextScopeProject') : t('omp.contextScopeUser')
}

function fileLabel(item: EvolutionSuggestion): string {
  if (item.kind === 'evolved') return 'AGENTS.evolved.md'
  return item.kind === 'rules' ? 'RULES.md' : 'AGENTS.md'
}

function percent(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)
}

function impactSample(impact: EvolutionRuleImpact): string {
  return t('omp.evolutionImpactSample', {
    before: impact.beforeCount,
    after: impact.afterCount,
    beforePerDay: percent(impact.beforePerDay),
    afterPerDay: percent(impact.afterPerDay),
    beforeDays: impact.beforeDays,
    afterDays: impact.afterDays,
  })
}

function impactChange(impact: EvolutionRuleImpact): string {
  if (impact.changePercent === null) return t('omp.evolutionImpactInsufficient')
  return impact.changePercent >= 0
    ? t('omp.evolutionImpactChange', { percent: percent(impact.changePercent) })
    : t('omp.evolutionImpactIncrease', { percent: percent(Math.abs(impact.changePercent)) })
}

function lastScanLabel(): string {
  const value = status.value?.lastScanAt
  if (!value) return t('omp.evolutionNeverScanned')
  // 走 @/utils/format 的单一来源：裸 toLocaleString 不跟随应用语言，
  // 而且项目约定页面内不各自实现日期格式化
  return t('omp.evolutionLastScan', { time: formatDateTime(value) })
}

/** 自动写入的当日状态：开关、上次运行、今日是否还没跑 */
const autoState = ref<EvolutionAutoState | null>(null)
/** 永久黑名单：指纹 + 最近失败证据 */
const blocked = ref<EvolutionBlockEntry[]>([])
/** 展开证据的条目 id 集合（默认收起，避免面板被样本撑爆） */
const evidenceOpen = ref<Set<string>>(new Set())
/** 正在执行逐条动作的 id（停用/启用/删除/拉黑共用，防连点） */
const rowBusyId = ref('')

const autoEnabled = computed({
  get: () => autoState.value?.enabled ?? false,
  set: (value: boolean) => void toggleAuto(value),
})

async function refreshAuto(): Promise<void> {
  if (!canInvokeCommands()) return
  try {
    autoState.value = await evolutionAutoState()
    blocked.value = await evolutionBlocklist()
  } catch (err) {
    error.value = messageOf(err)
  }
}

/**
 * 自动写入是有副作用的开关：开启意味着新会话的常驻指令会被系统自己改动。
 * 首次开启前必须让用户明确知情（项目通知规范第 4 条：需要用户决策走居中对话框）。
 */
async function toggleAuto(value: boolean): Promise<void> {
  if (value) {
    const ok = await confirmDialog({
      title: t('omp.evolutionAutoEnableTitle'),
      message: t('omp.evolutionAutoEnableBody'),
      confirmButtonText: t('omp.evolutionAutoEnableConfirm'),
      cancelButtonText: t('common.cancel'),
    })
    if (!ok) return
  }
  try {
    await evolutionSetAutoEnabled(value)
    await refreshAuto()
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
    await refreshAuto()
  }
}

/** 手动触发一次自动链路（扫描近 7 天 → 蒸馏 → 校验写入），用于当场验证配置 */
async function runAutoNow(): Promise<void> {
  busy.value = 'auto'
  try {
    const scan = await evolutionAutoScan()
    candidates.value = scan.candidates
    currentOmpVersion.value = scan.currentOmpVersion
    versionFilterComplete.value = scan.versionFilterComplete
    hasScanned.value = true
    if (!scan.candidates.length) {
      toast(t('omp.evolutionNoCandidates'), { type: 'info' })
      return
    }
    if (!scan.versionFilterComplete) {
      toast(t('omp.evolutionVersionUnknown'), { type: 'warning' })
      return
    }
    const drafts = await distillCandidates(scan.candidates, {
      cwd: settings.activeWorkspace || undefined,
    })
    if (!drafts.length) {
      toast(t('omp.evolutionDistillEmpty'), { type: 'info' })
      return
    }
    const result = await evolutionAutoApply(drafts, settings.activeWorkspace || undefined)
    await refresh()
    await refreshAuto()
    if (result.applied > 0) {
      toast(t('omp.evolutionAutoApplied', { n: result.applied }), { type: 'success' })
    } else {
      toast(t('omp.evolutionSavedNone'), { type: 'info' })
    }
    if (result.rejected.length) {
      notify({ title: t('omp.evolutionTitle'), message: result.rejected.join('\n'), type: 'warning' })
    }
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/** 停用 / 启用 / 删除 / 拉黑：四个动作都要同步刷新内容面板 */
async function act(kind: 'disable' | 'enable' | 'delete' | 'block', item: EvolutionSuggestion): Promise<void> {
  rowBusyId.value = item.id
  const cwd = settings.activeWorkspace || undefined
  // 项目级落点在 <工作区>/.omp/，没有工作区时 Rust 侧会拒绝——
  // 先在这里说清原因，与 apply() 同口径
  if (item.scope === 'project' && !cwd) {
    rowBusyId.value = ''
    toast(t('omp.contextNeedWorkspace'), { type: 'warning' })
    return
  }
  try {
    if (kind === 'disable') await evolutionDisable(item.id, cwd)
    else if (kind === 'enable') await evolutionEnable(item.id, cwd)
    else if (kind === 'delete') await evolutionDeleteSuggestion(item.id, cwd)
    else await evolutionBlock(item.fp, cwd)
    emitContextChanged({ kind: 'evolved', scope: item.scope, path: item.targetPath })
    await refresh()
    await refreshAuto()
    toast(
      t(
        kind === 'disable'
          ? 'omp.evolutionDisabled'
          : kind === 'enable'
            ? 'omp.evolutionRuleEnabled'
            : kind === 'delete'
              ? 'omp.evolutionDeleted'
              : 'omp.evolutionBlocked',
      ),
      { type: 'success' },
    )
  } catch (err) {
    // Rust 侧以 `conflict:` 前缀标记乐观并发失败（设置页编辑器刚保存过同一文件）：
    // 走 i18n 文案而不是把 Rust 的中文原文塞进英文界面
    const reason = messageOf(err)
    if (reason.startsWith('conflict:')) {
      toast(t('omp.contextFileConflict'), { type: 'error' })
      await refresh()
      await refreshAuto()
      return
    }
    toast(t('common.actionFailed', { reason }), { type: 'error' })
    // 失败时回到服务端真值，避免界面停在一个没发生过的状态上
    await refresh()
    await refreshAuto()
  } finally {
    rowBusyId.value = ''
  }
}

async function unblock(fp: string): Promise<void> {
  try {
    await evolutionUnblock(fp)
    await refresh()
    await refreshAuto()
    toast(t('omp.evolutionUnblocked'), { type: 'success' })
  } catch (err) {
    toast(t('common.actionFailed', { reason: messageOf(err) }), { type: 'error' })
  }
}

function toggleEvidence(id: string): void {
  const next = new Set(evidenceOpen.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  evidenceOpen.value = next
}

function evidenceCount(item: EvolutionSuggestion): number {
  return item.evidence?.length ?? 0
}

const disabledRules = computed(() => suggestions.value.filter((item) => item.status === 'disabled'))

onMounted(() => {
  void refresh()
  void refreshAuto()
})
// 上下文面板保存手写文件后，演化链路的目标文件指纹变了：不刷新就会拿旧 revision 去写
const offContextChanged = onContextChanged(() => {
  void refresh()
  void refreshAuto()
})
onBeforeUnmount(offContextChanged)
</script>

<template>
  <section class="settings-block evolution-panel">
    <header class="evo-head">
      <!-- 标题由设置页页头给（独立分区），这里只放开关与状态，不再重复一遍标题 -->
      <div class="evo-title-row">
        <span class="evo-state">{{ lastScanLabel() }}</span>
        <MyToggle
          v-model="enabled"
          :active-text="t('omp.evolutionToggle')"
          size="small"
          :disabled="!canInvokeCommands()"
        />
      </div>
      <p class="block-hint">{{ t('omp.evolutionHint') }}</p>
      <p v-if="status?.sessionsDir" class="block-hint evo-path">{{ status.sessionsDir }}</p>
      <p v-if="currentOmpVersion" class="block-hint">
        {{ t('omp.evolutionCurrentVersion', { version: currentOmpVersion }) }}
      </p>
      <div class="evo-actions">
        <MyButton size="small" :loading="busy === 'scan'" :disabled="!enabled" @click="scan">
          {{ t('omp.evolutionScan') }}
        </MyButton>
        <MyButton
          size="small"
          variant="primary"
          :loading="busy === 'distill'"
          :disabled="!enabled"
          @click="distill"
        >
          {{ t('omp.evolutionDistill') }}
        </MyButton>
      </div>
      <p v-if="error" class="block-hint evo-error">{{ error }}</p>
      <p v-if="hasScanned && !versionFilterComplete" class="block-hint evo-error">
        {{ t('omp.evolutionVersionUnknown') }}
      </p>
    </header>

    <!-- 自动写入：每天开机后跑一次，人工只做巡检与清理 -->
    <section v-if="canInvokeCommands()" class="evo-auto">
      <div class="evo-title-row">
        <MyToggle
          v-model="autoEnabled"
          :active-text="t('omp.evolutionAutoToggle')"
          size="small"
        />
        <MyButton
          size="small"
          :loading="busy === 'auto'"
          :disabled="!autoEnabled"
          @click="runAutoNow"
        >
          {{ t('omp.evolutionAutoRunNow') }}
        </MyButton>
      </div>
      <p class="block-hint">{{ t('omp.evolutionAutoHint') }}</p>
      <p v-if="autoState?.lastSummary" class="block-hint">
        {{ t('omp.evolutionAutoLast', { date: autoState.lastRunDate, summary: autoState.lastSummary }) }}
      </p>
      <p v-else-if="autoState" class="block-hint">{{ t('omp.evolutionAutoNever') }}</p>
      <p v-if="autoState?.lastError" class="block-hint evo-error">{{ autoState.lastError }}</p>
      <p v-if="autoState?.lastRunDate && autoState.due" class="block-hint evo-path">
        {{ t('omp.evolutionAutoPending') }}
      </p>
    </section>

    <div v-if="!canInvokeCommands()" class="evo-state">{{ t('omp.previewBanner') }}</div>

    <template v-else>
      <!-- 候选证据：扫描结果的直接呈现，让「为什么提出这条规则」可见 -->
      <div v-if="candidates.length" class="evo-section">
        <h4 class="evo-section-title">
          {{ t('omp.evolutionCandidates', { n: candidates.length }) }}
        </h4>
        <article v-for="item in candidates" :key="item.fp" class="evo-item">
          <header class="evo-item-head">
            <code class="evo-fp">{{ item.fp }}</code>
            <MyTag size="small" type="primary">{{ t('omp.evolutionHit', { n: item.occurrences }) }}</MyTag>
            <MyTag size="small" type="info">
              {{ t('omp.evolutionSpread', { sessions: item.sessions, days: item.days }) }}
            </MyTag>
          </header>
          <p v-if="item.unknownVersionIncluded" class="block-hint evo-error">
            {{ t('omp.evolutionUnknownVersionSample') }}
          </p>
          <pre v-for="(sample, index) in item.samples" :key="index" class="evo-sample">{{
            sample.cmd
          }}
→ {{ sample.err }}</pre>
        </article>
      </div>

      <!-- 蒸馏产物：先在这里确认，再交给 Rust 校验落库 -->
      <div v-if="pending.length" class="evo-section">
        <h4 class="evo-section-title">{{ t('omp.evolutionDrafts', { n: pending.length }) }}</h4>
        <article v-for="item in pending" :key="item.id" class="evo-item">
          <header class="evo-item-head">
            <span class="evo-target">{{ scopeLabel(item) }} · {{ fileLabel(item) }}</span>
            <MyTag v-if="item.anchor" size="small">{{ item.anchor }}</MyTag>
          </header>
          <MyTextArea
            :model-value="edited[item.id] ?? item.text"
            :rows="2"
            class="evo-editor"
            @update:model-value="(value: string) => (edited[item.id] = value)"
          />
          <p class="evo-rationale">{{ item.rationale }}</p>
        </article>
        <div class="evo-actions">
          <MyButton size="small" variant="primary" :loading="busy === 'save'" @click="savePending">
            {{ t('omp.evolutionSaveDrafts') }}
          </MyButton>
          <MyButton size="small" @click="discardDrafts">{{ t('omp.evolutionDiscardDrafts') }}</MyButton>
        </div>
      </div>

      <!-- 待审阅 -->
      <div v-if="proposed.length" class="evo-section">
        <h4 class="evo-section-title">{{ t('omp.evolutionProposed', { n: proposed.length }) }}</h4>
        <article v-for="item in proposed" :key="item.id" class="evo-item">
          <header class="evo-item-head">
            <span class="evo-target">{{ scopeLabel(item) }} · {{ fileLabel(item) }}</span>
            <MyTag v-if="item.anchor" size="small">{{ item.anchor }}</MyTag>
          </header>
          <MyTextArea
            :model-value="edited[item.id] ?? item.text"
            :rows="2"
            class="evo-editor"
            @update:model-value="(value: string) => (edited[item.id] = value)"
          />
          <div class="evo-actions">
            <MyButton
              size="small"
              variant="primary"
              :loading="applyingId === item.id"
              @click="apply(item.id)"
            >
              {{ t('omp.evolutionAccept') }}
            </MyButton>
            <MyButton size="small" @click="reject(item.id)">{{ t('omp.evolutionReject') }}</MyButton>
          </div>
        </article>
      </div>

      <div v-if="!proposed.length && !pending.length && !candidates.length" class="evo-state">
        {{ t('omp.evolutionEmpty') }}
      </div>

      <!-- 已生效：每条都能追溯到来源证据，并可停用 / 删除 / 永久拉黑 -->
      <div v-if="applied.length" class="evo-section">
        <h4 class="evo-section-title">{{ t('omp.evolutionAppliedRules', { n: applied.length }) }}</h4>
        <article v-for="item in applied" :key="item.id" class="evo-item">
          <header class="evo-item-head">
            <code class="evo-fp">{{ item.fp }}</code>
            <span class="evo-target">{{ scopeLabel(item) }} · {{ fileLabel(item) }}</span>
            <MyTag v-if="item.lineNo" size="small" type="info">L{{ item.lineNo }}</MyTag>
            <MyTag v-if="evidenceCount(item)" size="small">
              {{ t('omp.evolutionEvidenceCount', { n: evidenceCount(item) }) }}
            </MyTag>
          </header>
          <p class="evo-applied-text">{{ item.text }}</p>
          <p v-if="item.targetPath" class="block-hint evo-path">
            {{ item.targetPath }}<template v-if="item.lineNo">:{{ item.lineNo }}</template>
          </p>
          <p class="block-hint">
            {{
              item.appliedOmpVersion
                ? t('omp.evolutionAppliedVersion', {
                    version: item.appliedOmpVersion,
                    build: item.appliedAppBuild || '—',
                  })
                : t('omp.evolutionAppliedVersionUnknown')
            }}
          </p>
          <div class="evo-impact">
            <h5 class="evo-section-title">{{ t('omp.evolutionImpactTitle') }}</h5>
            <template v-if="item.impact">
              <p class="evo-impact-line">{{ impactSample(item.impact) }}</p>
              <p class="evo-impact-line">{{ impactChange(item.impact) }}</p>
            </template>
            <p v-else class="evo-impact-line evo-error">{{ t('omp.evolutionImpactInsufficient') }}</p>
            <p class="block-hint">{{ t('omp.evolutionImpactNote') }}</p>
          </div>
          <div class="evo-actions">
            <MyButton size="small" variant="secondary" @click="toggleEvidence(item.id)">
              {{
                evidenceOpen.has(item.id)
                  ? t('omp.evolutionEvidenceHide')
                  : t('omp.evolutionEvidenceShow')
              }}
            </MyButton>
            <MyButton
              size="small"
              :loading="rowBusyId === item.id"
              @click="act('disable', item)"
            >
              {{ t('omp.evolutionDisable') }}
            </MyButton>
            <MyButton size="small" :loading="rowBusyId === item.id" @click="act('delete', item)">
              {{ t('omp.evolutionDelete') }}
            </MyButton>
            <MyButton size="small" :loading="rowBusyId === item.id" @click="act('block', item)">
              {{ t('omp.evolutionBlock') }}
            </MyButton>
          </div>
          <div v-if="evidenceOpen.has(item.id) && evidenceCount(item)" class="evo-evidence">
            <pre v-for="(sample, index) in item.evidence" :key="index" class="evo-sample">{{
              sample.cmd
            }}
→ {{ sample.err }}</pre>
          </div>
        </article>
      </div>

      <!-- 已停用：文件里已移除，记录留着等用户决定是否重新启用 -->
      <div v-if="disabledRules.length" class="evo-section">
        <h4 class="evo-section-title">{{ t('omp.evolutionDisabledRules', { n: disabledRules.length }) }}</h4>
        <article v-for="item in disabledRules" :key="item.id" class="evo-item">
          <header class="evo-item-head">
            <code class="evo-fp">{{ item.fp }}</code>
            <span class="evo-target">{{ scopeLabel(item) }} · {{ fileLabel(item) }}</span>
          </header>
          <p class="evo-applied-text">{{ item.text }}</p>
          <div class="evo-actions">
            <MyButton
              size="small"
              variant="primary"
              :loading="rowBusyId === item.id"
              @click="act('enable', item)"
            >
              {{ t('omp.evolutionReenable') }}
            </MyButton>
            <MyButton size="small" :loading="rowBusyId === item.id" @click="act('delete', item)">
              {{ t('omp.evolutionDelete') }}
            </MyButton>
          </div>
        </article>
      </div>

      <!-- 永久黑名单：拉黑过的指纹不会再被提议 -->
      <div v-if="blocked.length" class="evo-section">
        <h4 class="evo-section-title">{{ t('omp.evolutionBlocklist', { n: blocked.length }) }}</h4>
        <article v-for="entry in blocked" :key="entry.fp" class="evo-item">
          <header class="evo-item-head">
            <code class="evo-fp">{{ entry.fp }}</code>
            <MyButton size="small" @click="unblock(entry.fp)">
              {{ t('omp.evolutionUnblock') }}
            </MyButton>
          </header>
          <pre v-for="(sample, index) in entry.samples" :key="index" class="evo-sample">{{
            sample.cmd
          }}
→ {{ sample.err }}</pre>
        </article>
      </div>
    </template>
  </section>
</template>

<style scoped lang="scss">
.evolution-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.evo-head {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.evo-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
}

/* 状态行（上次扫描时间等）：替代原来的第二段说明，与开关同行 */
.evo-state {
  min-width: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.evo-actions {
  display: flex;
  gap: $space-2;
  flex-wrap: wrap;
  grid-column: 1 / -1;
}

.evo-section {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: $space-2;
  padding-top: $space-3;
  border-top: 1px solid var(--border-subtle);
  align-items: stretch;
}

.evo-section-title {
  grid-column: 1 / -1;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.evo-item {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-width: 0;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);
}

.evo-item-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.evo-fp {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

.evo-target {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.evo-sample {
  margin: 0;
  padding: $space-2;
  border-radius: $radius-sm;
  background: var(--bg-surface);
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.evo-editor {
  font-family: $font-mono;
}

.evo-rationale,
.evo-applied-text {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  line-height: 1.6;
}

.evo-impact {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding-top: $space-2;
  border-top: 1px dashed var(--border-subtle);
}

.evo-impact-line {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.evo-applied {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  flex-wrap: wrap;
  margin: 0;
}

.evo-state {
  padding: $space-4 0;
  text-align: center;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.evo-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}

.evo-path {
  font-family: $font-mono;
  font-size: $fs-xs;
  overflow-wrap: anywhere;
}
</style>
