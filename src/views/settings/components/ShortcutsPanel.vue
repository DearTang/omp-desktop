<script setup lang="ts">
/**
 * 设置 → 快捷键：应用级快捷键的查看与改键。
 *
 * 列表与匹配规则来自 `@/config/shortcuts`，接线与录制在 `@/composables/useShortcuts`。
 * 改键写 global store 的 shortcutBindings（pinia persist 自动落盘），即时生效——
 * 不需要「保存」按钮，也没有全局保存语义。
 */
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyTooltip, toast } from '@/components/MyUI'
import { useShortcutSettings } from '@/composables/useShortcuts'

defineOptions({ name: 'ShortcutsPanel' })

const { t } = useLocale()
const { rows, startRecording, resetBinding, resetAllBindings } = useShortcutSettings()

function resetAll(): void {
  resetAllBindings()
  toast(t('omp.shortcutResetAllDone'), { type: 'success' })
}
</script>

<template>
  <section class="settings-block">
    <h3 class="block-title">{{ t('omp.settingsShortcuts') }}</h3>
    <p class="block-hint">{{ t('omp.shortcutsPanelHint') }}</p>

    <div v-for="row in rows" :key="row.id" class="field-row shortcut-row">
      <!-- 说明走悬停：逐行铺开说明文字会把面板撑成一篇文章，而标签本身已经自明 -->
      <MyTooltip :content="t(row.descKey)" placement="top">
        <span class="field-label shortcut-label">{{ t(row.labelKey) }}</span>
      </MyTooltip>
      <div class="field-control shortcut-control">
        <span class="shortcut-binding" :class="{ 'is-recording': row.recording }">
          {{ row.recording ? t('omp.shortcutRecording') : row.bindingText }}
        </span>
        <MyButton variant="ghost" size="small" @click="startRecording(row.id)">
          {{ t('omp.shortcutEdit') }}
        </MyButton>
        <MyButton v-if="row.isCustom" variant="ghost" size="small" @click="resetBinding(row.id)">
          {{ t('omp.shortcutReset') }}
        </MyButton>
      </div>
    </div>

    <button type="button" class="block-link" @click="resetAll">
      {{ t('omp.shortcutResetAll') }}
    </button>
  </section>
</template>

<style scoped lang="scss">
/* 录制中把键位格点亮起来：用户需要一眼看到「现在按什么就是什么」 */
.shortcut-binding {
  min-width: 120px;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-family: $font-mono;
  font-size: $fs-sm;
  color: var(--text-primary);
  text-align: center;
}

.shortcut-binding.is-recording {
  border-color: var(--accent);
  color: var(--accent);
}

.shortcut-label {
  cursor: help;
}
</style>
