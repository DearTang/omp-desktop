<script setup lang="ts">
/**
 * 外观主题面板：把当前所有外观调整固化成一套命名主题，点击一键整套切换。
 *
 * 与 ProseThemePanel 的分工：那套只管正文 CSS 资产，这套管整个外观分区的快照。
 * 交互形态照它抄（列表 + 动作按钮 + confirmDialog 删除），用户在两处得到一致的手感。
 *
 * 「当前外观是否贴着某套主题」由 appearanceValuesEqual 现算，不额外存一个
 * activeThemeId：用户 apply 后再拖一下滑杆，activeThemeId 会留着说谎，而现算
 * 永远与真实外观一致。代价只是每次渲染多比一遍 12 个字段，可忽略。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, confirmDialog, promptDialog, toast } from '@/components/MyUI'
import { useGlobalStore } from '@/stores/modules/global'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import {
  APPEARANCE_THEMES_MAX,
  APPEARANCE_THEME_NAME_MAX,
  appearanceThemeNameTaken,
  appearanceThemesWithinBudget,
  applyAppearanceValues,
  appearanceValuesEqual,
  newAppearanceThemeId,
  readAppearanceValues,
  validAppearanceThemeName,
  type AppearanceTheme,
  type AppearanceValues,
} from '@/config/appearanceThemes'

defineOptions({ name: 'AppearanceThemePanel' })

const { t } = useLocale()
const globalStore = useGlobalStore()
const settings = useOmpSettingsStore()

const themes = computed(() => globalStore.appearanceThemes)
const current = computed<AppearanceValues>(() => readAppearanceValues({ global: globalStore, settings }))
/** 当前外观与哪套主题完全一致；不一致为 null（调乱后无高亮） */
const activeThemeId = computed(() => themes.value.find((theme) => appearanceValuesEqual(theme.values, current.value))?.id ?? null)
const atLimit = computed(() => themes.value.length >= APPEARANCE_THEMES_MAX)

function apply(theme: AppearanceTheme): void {
  applyAppearanceValues({ global: globalStore, settings }, theme.values)
  toast(t('settings.themeApplied', { name: theme.label }), { type: 'success' })
}

async function save(): Promise<void> {
  if (atLimit.value) {
    toast(t('settings.themeLimit', { n: APPEARANCE_THEMES_MAX }), { type: 'warning' })
    return
  }
  const name = await promptDialog({
    title: t('settings.themeSavePrompt'),
    message: t('settings.themeSave'),
    inputPlaceholder: t('settings.themeSavePlaceholder'),
    inputValidator: (value: string) => {
      if (!validAppearanceThemeName(value)) return t('settings.themeNameRequired')
      if (appearanceThemeNameTaken(value, themes.value)) return t('settings.themeNameDuplicate')
      return true
    },
  })
  if (name === null) return
  const label = name.trim()
  if (!validAppearanceThemeName(label)) {
    toast(t('settings.themeNameRequired'), { type: 'warning' })
    return
  }
  const theme: AppearanceTheme = { id: newAppearanceThemeId(), label, values: current.value }
  // 壁纸是 data:image 时单条就能上百 KB，落库前先挡一道，别等 localStorage 写入失败
  if (!appearanceThemesWithinBudget(themes.value, theme)) {
    toast(t('settings.themeTooLarge'), { type: 'warning' })
    return
  }
  globalStore.appearanceThemes = [...themes.value, theme]
  toast(t('settings.themeCreated'), { type: 'success' })
}

/** 把当前外观写回某套主题（调乱之后的「保存修改」） */
function update(theme: AppearanceTheme): void {
  const next = themes.value.map((item) => (item.id === theme.id ? { ...item, values: current.value } : item))
  if (!appearanceThemesWithinBudget(themes.value.filter((item) => item.id !== theme.id), { ...theme, values: current.value })) {
    toast(t('settings.themeTooLarge'), { type: 'warning' })
    return
  }
  globalStore.appearanceThemes = next
  toast(t('settings.themeUpdated', { name: theme.label }), { type: 'success' })
}

async function rename(theme: AppearanceTheme): Promise<void> {
  const name = await promptDialog({
    title: t('settings.themeRename'),
    message: theme.label,
    inputValue: theme.label,
    inputValidator: (value: string) => {
      if (!validAppearanceThemeName(value)) return t('settings.themeNameRequired')
      if (appearanceThemeNameTaken(value, themes.value, theme.id)) return t('settings.themeNameDuplicate')
      return true
    },
  })
  if (name === null) return
  const label = name.trim()
  if (!validAppearanceThemeName(label)) {
    toast(t('settings.themeNameRequired'), { type: 'warning' })
    return
  }
  globalStore.appearanceThemes = themes.value.map((item) => (item.id === theme.id ? { ...item, label } : item))
  toast(t('settings.themeRenamed'), { type: 'success' })
}

async function remove(theme: AppearanceTheme): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('settings.themeDelete'),
    message: t('settings.themeDeleteConfirm', { name: theme.label }),
    type: 'warning',
  })
  if (!confirmed) return
  globalStore.appearanceThemes = themes.value.filter((item) => item.id !== theme.id)
  // 删的就是当前贴着的那套：界面值不动（快照删了不代表界面要回默认），
  // 只是从此没有高亮，直到用户再存一套或调到与某套一致。
  toast(t('settings.themeDeleted'), { type: 'success' })
}
</script>

<template>
  <div class="theme-panel">
    <p class="theme-hint">{{ t('settings.themeHint') }}</p>
    <p v-if="themes.length === 0" class="theme-empty">{{ t('settings.themeEmpty') }}</p>
    <ul v-else class="theme-list">
      <li v-for="theme in themes" :key="theme.id" class="theme-row">
        <span class="theme-name" :title="theme.label">{{ theme.label }}</span>
        <span v-if="activeThemeId === theme.id" class="theme-active">{{ t('settings.themeCurrent') }}</span>
        <span class="theme-flex" />
        <MyButton size="small" variant="primary" @click="apply(theme)">{{ t('common.confirm') }}</MyButton>
        <MyButton size="small" variant="ghost" @click="update(theme)">{{ t('settings.themeUpdate') }}</MyButton>
        <MyButton size="small" variant="ghost" @click="rename(theme)">{{ t('settings.themeRename') }}</MyButton>
        <MyButton size="small" variant="ghost" @click="remove(theme)">
          <MyIcon name="Delete" />
        </MyButton>
      </li>
    </ul>
    <div class="theme-actions">
      <span class="theme-count">{{ themes.length }} / {{ APPEARANCE_THEMES_MAX }}</span>
      <MyButton size="small" variant="primary" :disabled="atLimit" @click="save">
        <MyIcon name="Plus" />
        {{ t('settings.themeSave') }}
      </MyButton>
    </div>
  </div>
</template>

<style scoped lang="scss">
.theme-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.theme-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.theme-empty {
  margin: 0;
  padding: $space-4;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-md;
  font-size: $fs-sm;
  color: var(--text-tertiary);
  text-align: center;
}

.theme-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.theme-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  font-size: $fs-sm;
}

.theme-name {
  min-width: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--text-primary);
}

.theme-active {
  flex-shrink: 0;
  padding: 0 $space-2;
  border-radius: $radius-full;
  font-size: $fs-xs;
  color: var(--accent);
  background: var(--accent-subtle);
}

.theme-flex {
  flex: 1;
}

.theme-actions {
  display: flex;
  align-items: center;
  gap: $space-3;
}

.theme-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>
