<script setup lang="ts">
/**
 * 市场源管理对话框：列出全部已配置市场（名称/类型/URI/目录清单路径/更新时间），
 * 支持单源刷新、删除（确认）、GUI 层禁用（列表隐藏、不参与更新检查；omp 侧源保留）。
 * 数据与命令都由父面板提供，本组件只做展示与动作转发。
 */
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog } from '@/components/MyUI'
import type { PluginMarketplaceSource } from '@/api/omp/types'

defineOptions({ name: 'MarketplaceSourcesDialog' })

defineProps<{
  modelValue: boolean
  sources: PluginMarketplaceSource[]
  /** GUI 层禁用的市场名 */
  disabledNames: string[]
  busy: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  refreshAll: []
  refresh: [name: string]
  remove: [name: string]
  'toggle-disable': [name: string, disabled: boolean]
}>()

const { t } = useLocale()

function copyText(text: string): void {
  void navigator.clipboard.writeText(text).catch(() => undefined)
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.pluginMarketManageTitle')"
    width="680px"
    appendToBody
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="ms-head">
      <MyButton size="small" :disabled="busy" @click="emit('refreshAll')">
        {{ t('omp.pluginMarketRefreshAll') }}
      </MyButton>
      <span class="ms-hint">{{ t('omp.pluginMarketManageHint') }}</span>
    </div>
    <div class="ms-list">
      <div v-for="source in sources" :key="source.name" class="ms-row" :class="{ disabled: disabledNames.includes(source.name) }">
        <div class="ms-main">
          <div class="ms-title">
            <span class="ms-name">{{ source.name }}</span>
            <span class="ms-type">{{ source.sourceType }}</span>
            <span v-if="disabledNames.includes(source.name)" class="ms-off">{{ t('omp.pluginMarketDisabled') }}</span>
          </div>
          <p
            class="ms-uri mono"
            :title="source.sourceUri"
            role="button"
            tabindex="0"
            @click="copyText(source.sourceUri)"
            @keydown.enter="copyText(source.sourceUri)"
            @keydown.space.prevent="copyText(source.sourceUri)"
          >
            {{ source.sourceUri }}
          </p>
          <p
            class="ms-path mono"
            :title="source.catalogPath"
            role="button"
            tabindex="0"
            @click="copyText(source.catalogPath)"
            @keydown.enter="copyText(source.catalogPath)"
            @keydown.space.prevent="copyText(source.catalogPath)"
          >
            {{ source.catalogPath || t('omp.pluginMarketPathMissing') }}
          </p>
          <p class="ms-time">{{ t('omp.pluginMarketUpdatedAt', { time: source.updatedAt || '—' }) }}</p>
        </div>
        <div class="ms-actions">
          <MyButton size="small" variant="secondary" :disabled="busy" @click="emit('refresh', source.name)">
            {{ t('omp.pluginMarketRefreshOne') }}
          </MyButton>
          <MyButton
            size="small"
            variant="secondary"
            :disabled="busy"
            @click="emit('toggle-disable', source.name, !disabledNames.includes(source.name))"
          >
            {{ disabledNames.includes(source.name) ? t('omp.pluginMarketEnable') : t('omp.pluginMarketDisable') }}
          </MyButton>
          <MyButton size="small" variant="ghost-danger" :disabled="busy" @click="emit('remove', source.name)">
            {{ t('common.delete') }}
          </MyButton>
        </div>
      </div>
      <p v-if="sources.length === 0" class="ms-empty">{{ t('omp.pluginMarketManageEmpty') }}</p>
    </div>
    <template #footer>
      <MyButton @click="emit('update:modelValue', false)">{{ t('common.close') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.ms-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;
}

.ms-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.ms-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  max-height: 52vh;
  overflow-y: auto;
}

.ms-row {
  display: flex;
  align-items: flex-start;
  gap: $space-3;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &.disabled {
    opacity: 0.6;
  }
}

.ms-main {
  flex: 1;
  min-width: 0;
}

.ms-title {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.ms-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.ms-type {
  padding: 0 $space-1;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  font-size: 11px;
  color: var(--text-tertiary);
}

.ms-off {
  font-size: 11px;
  color: var(--warning, #e6a23c);
}

.ms-uri,
.ms-path {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: copy;
}

/* 点击复制：role=button 需要可见焦点环（WCAG 2.4.7） */
.ms-uri:focus-visible,
.ms-path:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: $radius-sm;
}

.ms-path {
  color: var(--text-tertiary);
}

.ms-time {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.ms-actions {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  flex-shrink: 0;
}

.ms-empty {
  margin: 0;
  padding: $space-6 0;
  text-align: center;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
