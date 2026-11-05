<script setup lang="ts">
/**
 * 自定义正文字体风格管理：新增 / 编辑 / 删除用户自己写的 CSS 主题。
 *
 * 与内置 31 套（config/proseThemes.ts 的 PROSE_THEMES）合并展示在下拉里；
 * 这里的表单只操作用户那部分。删除正在使用中的主题时先把选择退回
 * 「跟随界面」——否则下拉框会指向一个不存在的 id，界面停留在这套样式上
 * 却没有任何东西能改它。
 *
 * 编辑器用 MyTextArea 而不是代码编辑器：CSS 只有几十行，等宽 + 行内模板
 * 足够；引一个代码编辑器组件（含语法高亮）为这点需求不划算。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import { useGlobalStore } from '@/stores/modules/global'
import {
  CUSTOM_PROSE_THEMES_MAX,
  CUSTOM_PROSE_THEME_CSS_MAX,
  CUSTOM_PROSE_THEME_NAME_MAX,
  CUSTOM_PROSE_THEME_TEMPLATE,
  PROSE_THEME_SYSTEM,
  newCustomProseThemeId,
  type CustomProseTheme,
  type ProseThemeMode,
} from '@/config/proseThemes'

defineOptions({ name: 'ProseThemePanel' })

const { t } = useLocale()
const globalStore = useGlobalStore()

/** 正在编辑的条目；null = 列表态 */
const editing = ref<CustomProseTheme | null>(null)
const saving = ref(false)

const themes = computed(() => globalStore.customProseThemes)

/** 当前明暗下选中的风格 id（明暗各记一份，取对应的那个） */
const currentSelectedId = computed(() =>
  globalStore.isDark ? globalStore.proseThemeDark : globalStore.proseThemeLight,
)

const atLimit = computed(() => themes.value.length >= CUSTOM_PROSE_THEMES_MAX)

function startCreate(): void {
  if (atLimit.value) {
    toast(t('omp.proseThemeCustomLimit', { n: CUSTOM_PROSE_THEMES_MAX }), { type: 'warning' })
    return
  }
  editing.value = {
    id: newCustomProseThemeId(),
    label: '',
    // 默认跟随当前界面明暗：用户在深色壳里新建，多半是要一套深色样式
    mode: globalStore.isDark ? 'dark' : 'light',
    css: CUSTOM_PROSE_THEME_TEMPLATE,
  }
}

function startEdit(theme: CustomProseTheme): void {
  editing.value = { ...theme }
}

function cancelEdit(): void {
  editing.value = null
}

function save(): void {
  const draft = editing.value
  if (!draft) return
  const label = draft.label.trim()
  const css = draft.css.trim()
  if (!label) {
    toast(t('omp.proseThemeCustomNameRequired'), { type: 'warning' })
    return
  }
  if (!css) {
    toast(t('omp.proseThemeCustomCssRequired'), { type: 'warning' })
    return
  }
  if (label.length > CUSTOM_PROSE_THEME_NAME_MAX || css.length > CUSTOM_PROSE_THEME_CSS_MAX) {
    toast(t('omp.proseThemeCustomTooLong'), { type: 'warning' })
    return
  }
  saving.value = true
  const exists = themes.value.some((theme) => theme.id === draft.id)
  const next = exists
    ? themes.value.map((theme) => (theme.id === draft.id ? { ...draft, label, css } : theme))
    : [...themes.value, { ...draft, label, css }]
  globalStore.customProseThemes = next
  saving.value = false
  editing.value = null
  toast(exists ? t('omp.proseThemeCustomSaved') : t('omp.proseThemeCustomCreated'), { type: 'success' })
}

async function remove(theme: CustomProseTheme): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.proseThemeCustomDelete'),
    message: t('omp.proseThemeCustomDeleteConfirm', { name: theme.label }),
    type: 'warning',
  })
  if (!confirmed) return
  globalStore.customProseThemes = themes.value.filter((item) => item.id !== theme.id)
  // 删的正是当前选中项：退回不着色，否则界面留着一套已不存在的样式。
  // 明暗各记一份，两侧都要查（自定义主题可能只在另一侧被选中）
  if (globalStore.proseThemeDark === theme.id) globalStore.proseThemeDark = PROSE_THEME_SYSTEM
  if (globalStore.proseThemeLight === theme.id) globalStore.proseThemeLight = PROSE_THEME_SYSTEM
  toast(t('omp.proseThemeCustomDeleted'), { type: 'success' })
}

function modeLabel(mode: ProseThemeMode): string {
  return mode === 'dark' ? t('omp.proseThemeModeDark') : t('omp.proseThemeModeLight')
}
</script>

<template>
  <div class="prose-theme-panel">
    <!-- 列表态 -->
    <template v-if="!editing">
      <div class="pt-head">
        <span class="pt-count">{{ t('omp.proseThemeCustomCount', { n: themes.length, max: CUSTOM_PROSE_THEMES_MAX }) }}</span>
        <MyButton size="small" variant="primary" :disabled="atLimit" @click="startCreate">
          <MyIcon name="Plus" />
          {{ t('omp.proseThemeCustomCreate') }}
        </MyButton>
      </div>
      <p v-if="themes.length === 0" class="pt-empty">{{ t('omp.proseThemeCustomEmpty') }}</p>
      <ul v-else class="pt-list">
        <li v-for="theme in themes" :key="theme.id" class="pt-row">
          <span class="pt-name" :title="theme.label">{{ theme.label }}</span>
          <span class="pt-mode">{{ modeLabel(theme.mode) }}</span>
          <span v-if="currentSelectedId === theme.id" class="pt-active">{{ t('omp.proseThemeCustomInUse') }}</span>
          <span class="pt-flex" />
          <MyButton size="small" variant="ghost" @click="startEdit(theme)">
            {{ t('common.edit') }}
          </MyButton>
          <MyButton size="small" variant="ghost" @click="remove(theme)">
            {{ t('common.delete') }}
          </MyButton>
        </li>
      </ul>
    </template>

    <!-- 编辑态 -->
    <div v-else class="pt-form">
      <div class="pt-field">
        <span class="pt-label">{{ t('omp.proseThemeCustomName') }}</span>
        <input v-model="editing.label" class="pt-input" :maxlength="CUSTOM_PROSE_THEME_NAME_MAX" :placeholder="t('omp.proseThemeCustomNamePlaceholder')" />
      </div>
      <div class="pt-field">
        <span class="pt-label">{{ t('omp.proseThemeCustomMode') }}</span>
        <div class="pt-modes">
          <button
            v-for="mode in (['light', 'dark'] as const)"
            :key="mode"
            type="button"
            class="pt-mode-btn"
            :class="{ active: editing.mode === mode }"
            @click="editing.mode = mode"
          >
            {{ modeLabel(mode) }}
          </button>
        </div>
      </div>
      <div class="pt-field">
        <span class="pt-label">{{ t('omp.proseThemeCustomCss') }}</span>
        <MyTextArea v-model="editing.css" class="pt-css" :autosize="{ minRows: 8, maxRows: 20 }" />
        <p class="pt-hint">{{ t('omp.proseThemeCustomCssHint') }}</p>
      </div>
      <div class="pt-actions">
        <MyButton size="small" variant="primary" :disabled="saving" @click="save">
          {{ t('common.save') }}
        </MyButton>
        <MyButton size="small" variant="secondary" outline @click="cancelEdit">
          {{ t('common.cancel') }}
        </MyButton>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.prose-theme-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.pt-head {
  display: flex;
  align-items: center;
  gap: $space-3;
}

.pt-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.pt-empty {
  margin: 0;
  padding: $space-4;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-md;
  font-size: $fs-sm;
  color: var(--text-tertiary);
  text-align: center;
}

.pt-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.pt-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  font-size: $fs-sm;
}

.pt-name {
  min-width: 0;
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--text-primary);
}

.pt-mode,
.pt-active {
  flex-shrink: 0;
  padding: 0 $space-2;
  border-radius: $radius-full;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.pt-active {
  color: var(--accent);
  background: var(--accent-subtle);
}

.pt-flex {
  flex: 1;
}

.pt-form {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  padding: $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.pt-field {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.pt-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.pt-input {
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-base);
  font-size: $fs-sm;
  color: var(--text-primary);

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
}

.pt-modes {
  display: flex;
  gap: $space-2;
}

.pt-mode-btn {
  padding: $space-1 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  cursor: pointer;

  &.active {
    border-color: var(--accent);
    background: var(--accent-subtle);
    color: var(--accent);
  }
}

.pt-css {
  font-family: $font-mono;
  font-size: $fs-xs;
}

.pt-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.pt-actions {
  display: flex;
  gap: $space-2;
}
</style>
