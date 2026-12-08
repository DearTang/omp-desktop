<script setup lang="ts">
/**
 * 市场来源设置：来源启停 + SkillHub API 密钥。
 *
 * 密钥只写不读（Rust 侧 DPAPI 加密落盘），这里拿到的只有「是否已配置」与掩码。
 * 停用一个来源只影响搜索与来源切换，不影响已安装内容。
 */
import { ref, watch } from 'vue'
import { MyButton, MyCheckbox, MyDialog, MyInput, toast } from '@/components/MyUI'
import { getMarketSources, setMarketSources } from '@/api/omp/commands'
import type { MarketSources } from '@/api/omp/types'
import { useLocale } from '@/composables/useLocale'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  changed: []
}>()

const { t } = useLocale()

/** 三个来源 id 与 Rust 侧 sources 常量一致；modelscope 同时供技能与 MCP 使用 */
const SOURCES = [
  { id: 'modelscope', label: 'omp.marketSourceModelscope' },
  { id: 'skillhub', label: 'omp.marketSourceSkillhub' },
  { id: 'official', label: 'omp.marketSourceOfficial' },
] as const

const visible = ref(props.modelValue)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const sources = ref<MarketSources>({ disabled: [], skillhubKeySet: false, skillhubKeyMasked: '' })
const disabled = ref<string[]>([])
const keyInput = ref('')
const clearKey = ref(false)

watch(
  () => props.modelValue,
  (value) => {
    visible.value = value
    if (value) void load()
  },
)
watch(visible, (value) => emit('update:modelValue', value))

async function load() {
  loading.value = true
  error.value = ''
  keyInput.value = ''
  clearKey.value = false
  try {
    sources.value = await getMarketSources()
    disabled.value = [...sources.value.disabled]
  } catch (err) {
    error.value = err instanceof Error ? err.message : t('omp.capLoadFailed')
  } finally {
    loading.value = false
  }
}

function toggle(id: string, enabled: boolean) {
  disabled.value = enabled
    ? disabled.value.filter((item) => item !== id)
    : disabled.value.includes(id)
      ? disabled.value
      : [...disabled.value, id]
}

function enabledOf(id: string): boolean {
  return !disabled.value.includes(id)
}

async function save() {
  if (disabled.value.length >= SOURCES.length) {
    toast(t('omp.marketNoActiveSources'), { type: 'error' })
    return
  }
  saving.value = true
  try {
    // 留空 = 不改；显式清除才传空串
    const key = clearKey.value ? '' : keyInput.value.trim() || undefined
    sources.value = await setMarketSources(disabled.value, key)
    keyInput.value = ''
    clearKey.value = false
    toast(t('omp.marketSourcesSaved'), { type: 'success' })
    emit('changed')
  } catch (err) {
    toast(err instanceof Error ? err.message : t('omp.marketSourcesSaveFailed'), { type: 'error' })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <MyDialog v-model="visible" :title="t('omp.marketSourcesTitle')" width="520px" appendToBody dismissable>
    <div v-loading="loading" class="market-sources">
      <p class="market-sources-hint">{{ t('omp.marketSourcesHint') }}</p>
      <p v-if="error" class="market-sources-error">{{ error }}</p>

      <div v-for="item in SOURCES" :key="item.id" class="market-sources-row">
        <MyCheckbox
          :model-value="enabledOf(item.id)"
          @update:model-value="(value) => toggle(item.id, value === true)"
        >
          {{ t(item.label) }}
        </MyCheckbox>
        <MyTag v-if="!enabledOf(item.id)" size="small" type="info">{{ t('omp.marketDisabledBadge') }}</MyTag>
      </div>

      <div class="market-sources-key">
        <label class="market-sources-label" for="market-skillhub-key">{{ t('omp.marketSkillhubKey') }}</label>
        <MyInput
          id="market-skillhub-key"
          v-model="keyInput"
          size="small"
          type="password"
          :placeholder="sources.skillhubKeySet ? t('omp.marketSkillhubKeyPlaceholder') : ''"
          :disabled="clearKey"
          autocomplete="off"
        />
        <p class="market-sources-hint">{{ t('omp.marketSkillhubKeyHint') }}</p>
        <div v-if="sources.skillhubKeySet" class="market-sources-key-actions">
          <MyTag size="small" type="success">{{ t('omp.marketSkillhubKeySet', { masked: sources.skillhubKeyMasked }) }}</MyTag>
          <MyButton variant="secondary" size="small" @click="clearKey = !clearKey">
            {{ t('omp.marketSkillhubKeyClear') }}
          </MyButton>
        </div>
        <p v-if="clearKey" class="market-sources-hint">{{ t('omp.marketSkillhubKeyClearHint') }}</p>
      </div>
    </div>
    <template #footer>
      <MyButton @click="visible = false">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :loading="saving" :disabled="loading" @click="save">{{ t('common.save') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.market-sources {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.market-sources-hint {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-xs;
  line-height: 1.5;
}

.market-sources-error {
  margin: 0;
  color: var(--danger);
  font-size: $fs-sm;
}

.market-sources-row {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.market-sources-key {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding-top: $space-3;
  border-top: 1px solid var(--border-subtle);
}

.market-sources-label {
  font-size: $fs-sm;
  color: var(--text-primary);
}

.market-sources-key-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}
</style>
