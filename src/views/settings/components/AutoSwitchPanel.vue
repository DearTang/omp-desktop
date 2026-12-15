<script setup lang="ts">
/**
 * 自动切换规则管理（参考 zcode-assistant 自动切换思路，适配 omp）：
 * - 规则列表：启用开关 / 执行 / 编辑 / 删除；
 * - 规则编辑：触发方式（配额耗尽 / 定时 / 应用启动）、源模型（任意或指定）、目标模型、
 *   是否同步设为默认模型；
 * - 执行记录：最近 50 条切换日志（时间 / 触发方式 / 规则 / 切换明细），收在弹窗里。
 * 引擎在 src/services/omp/auto-switch.ts：额度轮询与系统行监听即时触发，会话级 setModel 即时生效；
 * 规则行的「执行」按钮走 runRuleNow，跳过触发条件跑一次真链路，用来验证规则配置。
 */
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyEmpty, MyIcon, confirmDialog, toast } from '@/components/MyUI'
import { listOmpModels } from '@/api/omp/commands'
import type { OmpCatalogModel } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { filterDisabledSelectors, isChatModelApi } from '@/config/ompProviders'
import { useOmpAutoswitchStore, type AutoSwitchRule, type AutoSwitchRuleKind, type AutoSwitchTrigger } from '@/stores/modules/omp-autoswitch'
import { runRuleNow } from '@/services/omp/auto-switch'
import { formatDateTime } from '@/utils/format'
import { selectorDisplayName } from '@/utils/provider-name'

defineOptions({ name: 'AutoSwitchPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()
const store = useOmpAutoswitchStore()

const catalog = ref<OmpCatalogModel[]>([])
const editing = ref<AutoSwitchRule | null>(null)
const logsOpen = ref(false)
/** 正在手动执行的规则 id（按钮 loading，防连点重复切换） */
const runningId = ref('')

/** 触发方式 → 文案键：日志里的 `manual` 与规则种类的三种自动触发共用这张表 */
const KIND_LABEL_KEYS: Record<AutoSwitchTrigger, string> = {
  quotaDrain: 'omp.autoSwitchKindDrain',
  schedule: 'omp.autoSwitchKindSchedule',
  appStart: 'omp.autoSwitchKindAppstart',
  manual: 'omp.autoSwitchKindManual',
}

const kindLabel = (kind: AutoSwitchTrigger) => t(KIND_LABEL_KEYS[kind])

const kindOptions = computed<Array<{ label: string; value: AutoSwitchRuleKind }>>(() => [
  { label: t('omp.autoSwitchKindDrain'), value: 'quotaDrain' },
  { label: t('omp.autoSwitchKindSchedule'), value: 'schedule' },
  { label: t('omp.autoSwitchKindAppstart'), value: 'appStart' },
])

const weekdayLabels = computed(() => [
  { value: 1, label: t('omp.autoSwitchDay1') },
  { value: 2, label: t('omp.autoSwitchDay2') },
  { value: 3, label: t('omp.autoSwitchDay3') },
  { value: 4, label: t('omp.autoSwitchDay4') },
  { value: 5, label: t('omp.autoSwitchDay5') },
  { value: 6, label: t('omp.autoSwitchDay6') },
  { value: 7, label: t('omp.autoSwitchDay7') },
])

/**
 * 模型选择器选项：自定义供应商 + omp 目录（provider/id 选择器，与默认模型口径一致）。
 * 被禁用的供应商剔除（模型管理里的启用开关）：禁用后不再出现在候选里，
 * 但已保存的规则照常按原值执行，不动用户既有配置。
 *
 * 标签用供应商**展示名**（models.yml 的 alias 优先）——与模型选择器一致，
 * 同一家在别处叫什么这里就叫什么；`value` 仍是真实选择器，不动配置值。
 */
const modelOptions = computed(() => {
  const aliases = settings.providerAliasMap
  const options: Array<{ value: string; label: string }> = []
  for (const provider of settings.providers) {
    for (const model of provider.models) {
      // 自动切换是把会话切到另一个对话模型：生图 / 语音模型切过去必然失败
      if (!isChatModelApi(model.api)) continue
      const value = `${provider.id}/${model.id}`
      options.push({ value, label: `${selectorDisplayName(value, aliases)}${model.name ? ` · ${model.name}` : ''}` })
    }
  }
  for (const model of catalog.value) {
    // 目录快照带全部类型，只留对话模型
    if (model.kind && model.kind !== 'chat') continue
    options.push({
      value: model.selector,
      label: `${selectorDisplayName(model.selector, aliases)}${model.name && model.name !== model.id ? ` · ${model.name}` : ''}`,
    })
  }
  const seen = new Set<string>()
  const unique = options.filter((option) => (seen.has(option.value) ? false : (seen.add(option.value), true)))
  const allowed = new Set(filterDisabledSelectors(unique.map((option) => option.value), settings.disabledProviders))
  return unique.filter((option) => allowed.has(option.value))
})

/** 规则摘要里的选择器 → 展示文本（供应商段用展示名） */
function selectorText(selector: string): string {
  return selector ? selectorDisplayName(selector, settings.providerAliasMap) : t('omp.autoSwitchFromAny')
}

function describeRule(rule: AutoSwitchRule): string {
  const target = rule.toSelector ? selectorText(rule.toSelector) : '—'
  const from = rule.fromSelector ? selectorText(rule.fromSelector) : t('omp.autoSwitchFromAny')
  if (rule.kind === 'schedule') {
    const days = rule.weekdays.map((day) => t(`omp.autoSwitchDay${day}`)).join('/')
    return `${from} → ${target} · ${days} ${rule.time}`
  }
  return `${from} → ${target}`
}

function blankRule(): AutoSwitchRule {
  return {
    id: `as-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: '',
    kind: 'quotaDrain',
    enabled: true,
    time: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    fromSelector: '',
    toSelector: modelOptions.value[0]?.value ?? '',
    switchPrimary: true,
  }
}

function startCreate() {
  editing.value = blankRule()
}

function edit(rule: AutoSwitchRule) {
  editing.value = JSON.parse(JSON.stringify(rule))
}

function cancelEdit() {
  editing.value = null
}

function saveRule() {
  const rule = editing.value
  if (!rule) return
  if (!rule.name.trim()) {
    toast(t('omp.autoSwitchNameRequired'), { type: 'warning' })
    return
  }
  if (!rule.toSelector) {
    toast(t('omp.autoSwitchToRequired'), { type: 'warning' })
    return
  }
  // schedule 规则的边界：星期清空 / 时间清空都会让规则静默永不触发，保存前拦截
  if (rule.kind === 'schedule') {
    if (!rule.weekdays.length) {
      toast(t('omp.autoSwitchWeekdaysRequired'), { type: 'warning' })
      return
    }
    if (!/^\d{1,2}:\d{2}$/.test(rule.time)) {
      toast(t('omp.autoSwitchTimeRequired'), { type: 'warning' })
      return
    }
  }
  store.upsertRule({ ...rule, name: rule.name.trim() })
  editing.value = null
  toast(t('omp.autoSwitchSaved'), { type: 'success' })
}

async function removeRule(rule: AutoSwitchRule) {
  const confirmed = await confirmDialog({
    title: t('omp.autoSwitchDelete'),
    message: t('omp.autoSwitchDeleteConfirm', { name: rule.name }),
    type: 'warning',
  })
  if (!confirmed) return
  store.removeRule(rule.id)
}

/**
 * 手动执行一条规则：跳过触发条件，立即对所有可用会话跑一次匹配 + 切换。
 *
 * 结果用 toast 说清「切换了几个」，而不是笼统的「已执行」——用户点这个按钮就是为了
 * 确认规则到底生不生效，0 个会话时更需要知道是「没有会话匹配源模型」还是
 * 「它们本来就在目标模型上」。明细另外落进执行记录（引擎侧 forceLog）。
 */
async function runNow(rule: AutoSwitchRule) {
  if (runningId.value) return
  if (!rule.toSelector) {
    toast(t('omp.autoSwitchToRequired'), { type: 'warning' })
    return
  }
  runningId.value = rule.id
  try {
    const result = await runRuleNow(rule)
    // 未运行的会话登记为「待切换」而非即时生效，两类分开说，避免用户以为没生效
    if (result.skipped === 'provider-disabled') {
      toast(t('omp.autoSwitchRanProviderDisabled'), { type: 'warning' })
    } else if (result.switched > 0 && result.pending > 0) {
      toast(t('omp.autoSwitchRanSwitchedAndPending', { n: result.switched, m: result.pending }), { type: 'success' })
    } else if (result.switched > 0) {
      toast(t('omp.autoSwitchRanSwitched', { n: result.switched }), { type: 'success' })
    } else if (result.pending > 0) {
      toast(t('omp.autoSwitchRanPending', { n: result.pending }), { type: 'success' })
    } else if (result.matched > 0) {
      // 匹配上了却一个没切：它们已经是目标模型
      toast(t('omp.autoSwitchRanAlready'), { type: 'info' })
    } else if (result.candidates === 0) {
      toast(t('omp.autoSwitchRanNoSessions'), { type: 'warning' })
    } else {
      toast(t('omp.autoSwitchRanNoMatch'), { type: 'warning' })
    }
  } catch (error) {
    toast(t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  } finally {
    runningId.value = ''
  }
}

async function loadCatalog() {
  try {
    catalog.value = await listOmpModels(settings.activeWorkspace || undefined)
  } catch {
    // 浏览器预览 / omp 不可用时目录为空，仍可用自定义供应商的模型
  }
}

onMounted(loadCatalog)
</script>

<template>
  <div class="autoswitch-panel">
    <div class="panel-toolbar">
      <div class="toolbar-meta">
        <span class="toolbar-title">{{ t('omp.settingsAutoSwitch') }}</span>
        <span class="toolbar-hint">{{ t('omp.autoSwitchHint') }}</span>
      </div>
      <MyButton variant="secondary" size="small" @click="logsOpen = true">
        <template #prefix><MyIcon name="Clock" /></template>
        {{ t('omp.autoSwitchLogs') }}
      </MyButton>
      <MyButton variant="primary" size="small" @click="startCreate">
        <template #prefix><MyIcon name="Plus" /></template>
        {{ t('omp.autoSwitchAdd') }}
      </MyButton>
    </div>

    <!-- 规则列表 -->
    <div v-if="store.rules.length" class="rule-list">
      <div v-for="rule in store.rules" :key="rule.id" class="rule-row">
        <div class="rule-head">
          <span class="rule-name">{{ rule.name }}</span>
          <el-tag size="small" effect="plain" type="info">{{ kindLabel(rule.kind) }}</el-tag>
          <el-switch
            :model-value="rule.enabled"
            size="small"
            class="rule-switch"
            @change="(value: string | number | boolean) => store.setRuleEnabled(rule.id, Boolean(value))"
          />
        </div>
        <span class="rule-desc" :title="describeRule(rule)">{{ describeRule(rule) }}</span>
        <!-- 行内操作统一走 ghost 系（三者都无边框），执行用 ghost-primary 保住主操作辨识度 -->
        <div class="rule-actions">
          <MyButton
            variant="ghost-primary"
            size="small"
            :loading="runningId === rule.id"
            :disabled="!!runningId && runningId !== rule.id"
            :title="t('omp.autoSwitchRunHint')"
            @click="runNow(rule)"
          >
            <template #prefix><MyIcon name="VideoPlay" /></template>
            {{ t('omp.autoSwitchRun') }}
          </MyButton>
          <MyButton variant="ghost" size="small" @click="edit(rule)">{{ t('omp.autoSwitchEdit') }}</MyButton>
          <MyButton variant="ghost-danger" size="small" @click="removeRule(rule)">{{ t('omp.remove') }}</MyButton>
        </div>
      </div>
    </div>
    <MyEmpty v-else :description="t('omp.autoSwitchNoRules')" :image-size="48" />

    <!-- 规则编辑器 -->
    <div v-if="editing" class="rule-editor">
      <div class="editor-grid">
        <label class="field">
          <span class="field-label">{{ t('omp.autoSwitchRuleName') }}</span>
          <el-input v-model="editing.name" size="small" :placeholder="t('omp.autoSwitchRuleNamePlaceholder')" />
        </label>
        <label class="field">
          <span class="field-label">{{ t('omp.autoSwitchKind') }}</span>
          <el-select v-model="editing.kind" size="small">
            <el-option v-for="option in kindOptions" :key="option.value" :label="option.label" :value="option.value" />
          </el-select>
        </label>
      </div>

      <template v-if="editing.kind === 'schedule'">
        <div class="editor-grid">
          <label class="field">
            <span class="field-label">{{ t('omp.autoSwitchTime') }}</span>
            <el-time-picker v-model="editing.time" size="small" format="HH:mm" value-format="HH:mm" :placeholder="'HH:mm'" />
          </label>
          <div class="field">
            <span class="field-label">{{ t('omp.autoSwitchWeekdays') }}</span>
            <el-checkbox-group v-model="editing.weekdays" size="small" class="weekday-group">
              <el-checkbox v-for="day in weekdayLabels" :key="day.value" :value="day.value" :label="day.label" />
            </el-checkbox-group>
          </div>
        </div>
      </template>

      <div class="editor-grid">
        <label class="field">
          <span class="field-label">{{ t('omp.autoSwitchFrom') }}</span>
          <el-select v-model="editing.fromSelector" size="small" clearable :placeholder="t('omp.autoSwitchFromAny')">
            <el-option v-for="option in modelOptions" :key="option.value" :label="option.label" :value="option.value" />
          </el-select>
        </label>
        <label class="field">
          <span class="field-label">{{ t('omp.autoSwitchTo') }}</span>
          <el-select v-model="editing.toSelector" size="small" filterable>
            <el-option v-for="option in modelOptions" :key="option.value" :label="option.label" :value="option.value" />
          </el-select>
        </label>
      </div>

      <label class="field-inline">
        <el-checkbox v-model="editing.switchPrimary" size="small">{{ t('omp.autoSwitchPrimary') }}</el-checkbox>
      </label>

      <div class="editor-actions">
        <MyButton variant="primary" size="small" @click="saveRule">{{ t('common.save') }}</MyButton>
        <MyButton variant="secondary" size="small" @click="cancelEdit">{{ t('common.cancel') }}</MyButton>
      </div>
    </div>

    <!-- 执行记录：收进弹窗（原来平铺在面板底部，占位且与规则列表抢注意力） -->
    <MyDialog
      v-model="logsOpen"
      :title="t('omp.autoSwitchLogs')"
      size="lg"
      body-scroll
      dismissable
      :footer-align="'end'"
    >
      <div class="log-dialog">
        <template v-if="store.logs.length">
          <div class="log-list">
            <div v-for="(log, index) in store.logs" :key="`${log.at}-${index}`" class="log-row">
              <span class="log-time">{{ formatDateTime(log.at) }}</span>
              <el-tag size="small" effect="plain" :type="log.trigger === 'manual' ? 'warning' : 'info'">
                {{ kindLabel(log.trigger) }}
              </el-tag>
              <span class="log-text" :title="`${log.rule}：${log.from} → ${log.to}`">
                {{ log.rule }}：{{ selectorText(log.from) }} → {{ selectorText(log.to) }}
              </span>
              <span class="log-sessions" :class="{ 'log-sessions-none': log.sessions === 0 }">
                {{ t('omp.autoSwitchSessions', { n: log.sessions }) }}
              </span>
            </div>
          </div>
        </template>
        <MyEmpty v-else :description="t('omp.autoSwitchNoLogs')" :image-size="48" />
      </div>

      <template #footer>
        <MyButton v-if="store.logs.length" variant="ghost-danger" @click="store.clearLogs()">
          {{ t('omp.autoSwitchClearLogs') }}
        </MyButton>
        <MyButton variant="secondary" @click="logsOpen = false">{{ t('common.close') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.autoswitch-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.panel-toolbar {
  display: flex;
  align-items: center;
  gap: $space-3;
}

.toolbar-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.toolbar-title {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.toolbar-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.rule-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: $space-2;
  align-items: stretch;
}

.rule-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-width: 0;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.rule-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.rule-switch {
  margin-left: auto;
  flex-shrink: 0;
}

.rule-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-1;
  margin-top: auto;
}

.rule-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rule-desc {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rule-editor {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  padding: $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.editor-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: $space-2 $space-3;
}

.field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.field-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.field-inline {
  display: inline-flex;
}

.weekday-group {
  display: flex;
  flex-wrap: wrap;
  gap: 0 $space-2;

  :deep(.el-checkbox) {
    margin-right: 0;
  }
}

.editor-actions {
  display: flex;
  gap: $space-2;
}

.log-dialog {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.log-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  overflow: hidden;
}

.log-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-3;

  & + .log-row {
    border-top: 1px solid var(--border-subtle);
  }
}

.log-time {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

.log-text {
  flex: 1;
  min-width: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.log-sessions {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* 「0 个会话」是手动执行最该被看见的结果（规则没匹配上），不给它隐身 */
.log-sessions-none {
  color: var(--warning);
}
</style>
