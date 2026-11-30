<script setup lang="ts">
/**
 * 错误码自动重试设置：
 * - 开关：模型报错（回合以 stopReason=error 收尾）时是否自动重试；
 * - 错误码列表：只有列出的码才重试（默认 429），支持自行增删；
 * - 拦截规则：报文命中即不重试（关键字或 /正则/），用于额度耗尽这类重试也没用的错误；
 * - 次数（1-5）与间隔（1-10 秒）。
 *
 * 引擎在 src/services/omp/auto-retry.ts：回合失败后按码判定 → 查拦截规则 → 等间隔 → 下发 /retry，
 * 会话里会留下系统行，用户打断或发新消息即停止。
 */
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MySlider, MyToggle, toast } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { listOmpConfigEntries } from '@/api/omp/commands'
import { logWarn } from '@/services/logger'
import type { OmpConfigEntry } from '@/api/omp/types'
import FallbackChainEditor from './FallbackChainEditor.vue'
import {
  clampAttempts,
  clampIntervalSeconds,
  normalizeBlockRules,
  normalizeErrorCodes,
  validateBlockRule,
} from '@/services/omp/auto-retry'

defineOptions({ name: 'AutoRetryPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

/** 新错误码输入草稿 */
const draft = ref('')

/** 新拦截规则输入草稿 */
const ruleDraft = ref('')

/** 已配置的错误码（统一口径：去重升序，持久化数据被手改也能自愈显示） */
const codes = computed(() => normalizeErrorCodes(settings.retryErrorCodes))

/** 已配置的拦截规则（去空白去重，持久化数据被手改也能自愈显示） */
const rules = computed(() => normalizeBlockRules(settings.retryBlockRules))

/** 常见错误码的快捷添加：省去手敲，也顺带把语义写清楚 */
const presets = computed(() => [
  { code: 429, hint: t('omp.autoRetryPreset429') },
  { code: 500, hint: t('omp.autoRetryPreset500') },
  { code: 502, hint: t('omp.autoRetryPreset502') },
  { code: 503, hint: t('omp.autoRetryPreset503') },
  { code: 504, hint: t('omp.autoRetryPreset504') },
  { code: 408, hint: t('omp.autoRetryPreset408') },
])

/** 常见拦截规则的快捷添加：这几类错误重试都不会成功，先给出现成文案 */
const rulePresets = computed(() => [
  { rule: '使用上限', hint: t('omp.autoRetryBlockPresetQuota') },
  { rule: '余额不足', hint: t('omp.autoRetryBlockPresetBalance') },
  { rule: '无权限', hint: t('omp.autoRetryBlockPresetOverload') },
])

function persist(next: number[]) {
  settings.retryErrorCodes = normalizeErrorCodes(next)
}

function addCode(raw: string | number): boolean {
  const value = Math.trunc(Number(String(raw).trim()))
  if (!Number.isFinite(value) || value < 100 || value > 599) {
    toast(t('omp.autoRetryCodesInvalid'), { type: 'warning' })
    return false
  }
  if (codes.value.includes(value)) {
    toast(t('omp.autoRetryCodesDuplicate'), { type: 'warning' })
    return false
  }
  persist([...codes.value, value])
  return true
}

function onAdd() {
  if (addCode(draft.value)) draft.value = ''
}

/** 快捷添加：已存在则视为取消（按钮在模板里也按状态置灰） */
function addPreset(code: number) {
  if (!addCode(code)) return
}

function removeCode(code: number) {
  persist(codes.value.filter((item) => item !== code))
}

/** 拦截规则入库：与错误码同套路，先校验（空/非法正则/重复）再落盘 */
function addRule(raw: string): boolean {
  const rule = raw.trim()
  const problem = validateBlockRule(rule, rules.value)
  if (problem === 'invalid') {
    toast(t('omp.autoRetryBlockInvalid'), { type: 'warning' })
    return false
  }
  if (problem === 'duplicate') {
    toast(t('omp.autoRetryBlockDuplicate'), { type: 'warning' })
    return false
  }
  settings.retryBlockRules = normalizeBlockRules([...rules.value, rule])
  return true
}

function onAddRule() {
  if (addRule(ruleDraft.value)) ruleDraft.value = ''
}

function removeRule(rule: string) {
  settings.retryBlockRules = rules.value.filter((item) => item !== rule)
}

/** 次数/间隔以滑杆呈现（取值边界同时由 clamp 兜底） */
const attempts = computed({
  get: () => settings.retryMaxAttempts,
  set: (value: number) => {
    settings.retryMaxAttempts = clampAttempts(value)
  },
})

const interval = computed({
  get: () => settings.retryIntervalSeconds,
  set: (value: number) => {
    settings.retryIntervalSeconds = clampIntervalSeconds(value)
  },
})

/* ---------- 引擎层重试（只读回显） ---------- */

/**
 * omp 引擎自己那层重试的生效值。
 *
 * 为什么只读：这是 `~/.omp/agent/config.yml` 的 `retry.*`，与上面这层「回合失败后
 * 下发 /retry」是两个独立机制。两层都会跑，总次数是相乘相叠加的——把引擎值藏起来，
 * 用户看到的次数与真实耗时对不上。修改入口在「OMP 配置」，这里只负责摆事实。
 */
interface EngineRetryRow {
  key: string
  label: string
  value: string
}

const engineEntries = ref<Record<string, OmpConfigEntry> | null>(null)

/** 毫秒 → 紧凑文案（秒级、分钟级；超小时用小时）。
 *
 * 这一区的目的是把引擎里的真实值摆到用户眼前，所以不能把 1500ms 四舍五入成
 * 「2 s」——用户想核对的就是这些数字。非整除时保留一位小数。
 */
function formatMs(raw: string): string {
  const ms = Number(raw)
  if (!Number.isFinite(ms) || ms < 0) return raw
  if (ms < 1000) return `${ms} ms`
  const trim = (value: number): string => (Number.isInteger(value) ? String(value) : value.toFixed(1))
  const seconds = ms / 1000
  if (seconds < 60) return `${trim(seconds)} s`
  const minutes = seconds / 60
  if (minutes < 60) return `${trim(minutes)} min`
  return `${trim(minutes / 60)} h`
}

/** omp 的 retry.* 配置 → 只读行（未设置时标注「引擎默认」） */
const engineRows = computed<EngineRetryRow[] | null>(() => {
  const entries = engineEntries.value
  if (!entries) return null
  const rows: EngineRetryRow[] = []
  const push = (
    key: string,
    label: string,
    format: (value: string, entry: OmpConfigEntry) => string,
  ): void => {
    const entry = entries[key]
    if (!entry) return
    const known = entry.set && entry.value !== ''
    rows.push({ key, label, value: known ? format(entry.value, entry) : t('omp.autoRetryEngineDefault') })
  }
  const enabledText = (value: string): string => (value === 'true' ? t('common.enabled') : t('common.disabled'))
  push('retry.enabled', t('omp.autoRetryEngineEnabled'), (value) => enabledText(value))
  push('retry.maxRetries', t('omp.autoRetryEngineMaxRetries'), (value) => value)
  push('retry.baseDelayMs', t('omp.autoRetryEngineBaseDelay'), formatMs)
  push('retry.maxDelayMs', t('omp.autoRetryEngineMaxDelay'), formatMs)
  push('retry.modelFallback', t('omp.autoRetryEngineModelFallback'), (value) => enabledText(value))
  push('retry.waitForUsageReset', t('omp.autoRetryEngineWaitUsageReset'), (value) => enabledText(value))

  return rows.length ? rows : null
})

onMounted(async () => {
  try {
    const list = await listOmpConfigEntries()
    const map: Record<string, OmpConfigEntry> = {}
    for (const entry of list) map[entry.key] = entry
    engineEntries.value = map
  } catch (error) {
    // 读不到就整块隐藏：空表会让用户以为引擎没配重试，比不显示更误导
    logWarn('settings', '读取引擎重试配置失败，隐藏只读区', { message: String(error) })
  }
})
</script>

<template>
  <div class="autoretry-panel">
    <section class="settings-block">
      <h3 class="block-title">{{ t('omp.autoRetryTitle') }}</h3>

      <div class="field-row">
        <span class="field-label">{{ t('omp.autoRetryToggle') }}</span>
        <div class="field-control">
          <MyToggle v-model="settings.autoRetryEnabled" />
        </div>
      </div>

      <template v-if="settings.autoRetryEnabled">
        <div class="field-row">
          <span class="field-label">{{ t('omp.autoRetryCodesLabel') }}</span>
          <div class="field-control code-control">
            <el-input
              v-model="draft"
              maxlength="3"
              :placeholder="t('omp.autoRetryCodesPlaceholder')"
              class="code-input"
              @keyup.enter="onAdd"
            />
            <MyButton variant="secondary" outline size="small" @click="onAdd">
              {{ t('omp.autoRetryCodesAdd') }}
            </MyButton>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label" />
          <div class="field-control">
            <div v-if="codes.length" class="code-list">
              <el-tag
                v-for="code in codes"
                :key="code"
                size="small"
                closable
                :type="code === 429 ? 'warning' : 'info'"
                effect="plain"
                @close="removeCode(code)"
              >
                {{ code }}
              </el-tag>
            </div>
            <p v-else class="code-empty">{{ t('omp.autoRetryCodesEmpty') }}</p>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label" />
          <div class="field-control">
            <div class="preset-list">
              <button
                v-for="preset in presets"
                :key="preset.code"
                type="button"
                class="preset-chip"
                :disabled="codes.includes(preset.code)"
                :title="preset.hint"
                @click="addPreset(preset.code)"
              >
                <MyIcon name="Plus" class="preset-icon" />
                <span>{{ preset.code }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label">{{ t('omp.autoRetryBlockLabel') }}</span>
          <div class="field-control rule-control">
            <el-input
              v-model="ruleDraft"
              :placeholder="t('omp.autoRetryBlockPlaceholder')"
              class="rule-input"
              @keyup.enter="onAddRule"
            />
            <MyButton variant="secondary" outline size="small" @click="onAddRule">
              {{ t('omp.autoRetryBlockAdd') }}
            </MyButton>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label" />
          <div class="field-control">
            <div v-if="rules.length" class="rule-list">
              <el-tag
                v-for="rule in rules"
                :key="rule"
                size="small"
                closable
                type="danger"
                effect="plain"
                class="rule-tag"
                @close="removeRule(rule)"
              >
                {{ rule }}
              </el-tag>
            </div>
            <p v-else class="code-empty">{{ t('omp.autoRetryBlockEmpty') }}</p>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label" />
          <div class="field-control">
            <div class="preset-list">
              <button
                v-for="preset in rulePresets"
                :key="preset.rule"
                type="button"
                class="preset-chip"
                :disabled="rules.includes(preset.rule)"
                :title="preset.hint"
                @click="addRule(preset.rule)"
              >
                <MyIcon name="Plus" class="preset-icon" />
                <span>{{ preset.rule }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="field-row">
          <span class="field-label">{{ t('omp.autoRetryAttemptsLabel') }}</span>
          <div class="field-control">
            <MySlider v-model="attempts" :min="1" :max="5" :step="1" :unit="t('omp.unitTimes')" class="slider-control" />
          </div>
        </div>

        <div class="field-row">
          <span class="field-label">{{ t('omp.autoRetryIntervalLabel') }}</span>
          <div class="field-control">
            <MySlider v-model="interval" :min="1" :max="10" :step="1" :unit="t('omp.unitSeconds')" class="slider-control" />
          </div>
        </div>

        <div class="field-row">
          <span class="field-label">{{ t('omp.autoRetryModelFallbackToggle') }}</span>
          <div class="field-control">
            <MyToggle v-model="settings.autoRetryModelFallback" />
          </div>
        </div>

        <template v-if="settings.autoRetryModelFallback">
          <div class="field-row">
            <span class="field-label">{{ t('omp.autoRetryFallbackModeLabel') }}</span>
            <div class="field-control">
              <el-radio-group v-model="settings.modelFallbackMode" size="small">
                <el-radio-button value="preference">{{ t('omp.autoRetryFallbackModePreference') }}</el-radio-button>
                <el-radio-button value="custom">{{ t('omp.autoRetryFallbackModeCustom') }}</el-radio-button>
              </el-radio-group>
            </div>
          </div>

          <FallbackChainEditor v-if="settings.modelFallbackMode === 'custom'" />

          <div class="field-row">
            <span class="field-label">{{ t('omp.autoRetryRecoverToggle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.autoRetryRecoverOriginal" />
            </div>
          </div>
          <p v-if="settings.autoRetryRecoverOriginal" class="block-hint">
            {{ t('omp.autoRetryRecoverHint') }}
          </p>

          <p class="block-hint">
            {{ t('omp.autoRetryModelFallbackHint') }}
          </p>
        </template>
      </template>

      <p class="block-hint">{{ t('omp.autoRetryCodesHint') }}</p>
      <p class="block-hint">{{ t('omp.autoRetryBlockHint') }}</p>
      <p class="block-hint">{{ t('omp.autoRetryHint') }}</p>
    </section>

    <!-- 引擎层重试的生效值：与上面这层是两回事，但会一起叠加，藏起来用户就
         算不清真实的重试次数与耗时。只读，修改入口在「OMP 配置」。 -->
    <section v-if="engineRows" class="settings-block">
      <h3 class="block-title">{{ t('omp.autoRetryEngineTitle') }}</h3>
      <dl class="engine-list">
        <template v-for="row in engineRows" :key="row.key">
          <dt>{{ row.label }}</dt>
          <dd>{{ row.value }}</dd>
        </template>
      </dl>
      <p class="block-hint">{{ t('omp.autoRetryEngineHint') }}</p>
    </section>
  </div>
</template>

<style scoped lang="scss">
.autoretry-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

/* 只读键值对：与 settings 其余处的一贯排版一致（标签左、值右） */
.engine-list {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: $space-1 $space-3;
  margin: 0 0 $space-2;

  dt {
    color: var(--text-secondary);
    font-size: $fs-sm;
  }

  dd {
    margin: 0;
    font-size: $fs-sm;
    font-variant-numeric: tabular-nums;
  }
}

.code-control {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.code-input {
  width: 120px;
}

.rule-control {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.rule-input {
  width: 320px;
}

.rule-list {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

/* 规则可能较长（正则尤其），限宽换行而不是把行撑破 */
.rule-tag {
  max-width: 100%;
  height: auto;
  white-space: normal;
  word-break: break-all;
}

.code-list {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.code-empty {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.preset-list {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.preset-chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px $space-2;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  font-family: inherit;
  cursor: pointer;

  &:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

.preset-icon {
  font-size: 10px;
}
</style>
