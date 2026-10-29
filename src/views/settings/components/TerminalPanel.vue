<script setup lang="ts">
/**
 * 设置 → 终端：美化（配色主题 / 字体 / 光标 / 排版透明度）+ 会话行为（回滚行数 / Shell）。
 * 所有改动实时应用到已打开终端与上方预览；Shell 路径对新开终端生效。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyInput, MyNumberField, MySegmented, MySelect, MySlider, MyToggle } from '@/components/MyUI'
import { TERMINAL_FONT_OPTIONS, TERMINAL_THEME_PRESETS } from '@/config/terminalThemes'
import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
} from '@/composables/useTerminalAppearance'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import TerminalThemePreview from './TerminalThemePreview.vue'

defineOptions({ name: 'TerminalPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

/** 预设主题 id → i18n 名称键（色卡下方中文名） */
const THEME_NAME_KEYS: Record<string, string> = {
  auto: 'omp.terminalThemeAuto',
  'one-dark': 'omp.terminalThemeOneDark',
  dracula: 'omp.terminalThemeDracula',
  nord: 'omp.terminalThemeNord',
  'gruvbox-dark': 'omp.terminalThemeGruvbox',
  'tokyo-night': 'omp.terminalThemeTokyoNight',
  'rose-pine': 'omp.terminalThemeRosePine',
  'solarized-dark': 'omp.terminalThemeSolarized',
  'github-dark': 'omp.terminalThemeGithub',
  light: 'omp.terminalThemeLight',
}

/** 色卡列表：跟随应用 + 预设 */
const themeCards = computed(() => [
  { id: 'auto', bg: 'transparent', accent: 'var(--accent)', dark: false },
  ...TERMINAL_THEME_PRESETS,
])

/** 等宽字体候选（含「跟随默认」） */
const fontOptions = computed(() =>
  TERMINAL_FONT_OPTIONS.map((item) => ({
    value: item.value,
    label: 'labelKey' in item && item.labelKey ? t(item.labelKey) : (item as { label: string }).label,
  })),
)

const cursorStyleOptions = computed(() => [
  { label: t('omp.terminalCursorBlock'), value: 'block' },
  { label: t('omp.terminalCursorBar'), value: 'bar' },
  { label: t('omp.terminalCursorUnderline'), value: 'underline' },
])

/** 回滚行数：数字输入可被清空（null）或输入非数字（NaN），兜底回默认值避免 xterm 收到 NaN */
const scrollbackModel = computed({
  get: () => settings.terminalScrollback,
  set: (value: number | null) => {
    // `value ?? 5000` 挡不住 NaN：Number.isFinite 才是这里真正需要的判定
    settings.terminalScrollback = Number.isFinite(value) ? Math.round(value as number) : 5000
  },
})

/** 背景不透明度：界面用百分比，存储 0.3–1 */
const bgOpacityPercent = computed({
  get: () => Math.round(settings.terminalBgOpacity * 100),
  set: (value: number) => {
    const pct = Number.isFinite(value) ? value : 100
    settings.terminalBgOpacity = Math.min(1, Math.max(0.3, pct / 100))
  },
})

const lineHeightPercent = computed({
  get: () => Math.round(settings.terminalLineHeight * 100),
  set: (value: number) => {
    const pct = Number.isFinite(value) ? value : 100
    settings.terminalLineHeight = Math.min(1.6, Math.max(1, pct / 100))
  },
})
</script>

<template>
  <div class="terminal-panel">
    <!-- 实时预览 -->
    <section class="panel-section">
      <h3 class="section-title">{{ t('omp.terminalPreview') }}</h3>
      <TerminalThemePreview />
      <p class="section-hint">{{ t('omp.terminalPreviewHint') }}</p>
    </section>

    <!-- 配色主题 -->
    <section class="panel-section">
      <h3 class="section-title">{{ t('omp.terminalSectionTheme') }}</h3>
      <div class="theme-grid">
        <button
          v-for="card in themeCards"
          :key="card.id"
          type="button"
          class="theme-card"
          :class="{ selected: settings.terminalTheme === card.id, 'is-light': !card.dark }"
          @click="settings.terminalTheme = card.id"
        >
          <span class="theme-swatch" :style="{ '--swatch-bg': card.bg, '--swatch-accent': card.accent }">
            <span class="theme-swatch-bar" />
          </span>
          <span class="theme-name">{{ t(THEME_NAME_KEYS[card.id] ?? card.id) }}</span>
        </button>
      </div>
    </section>

    <!-- 字体与字号 -->
    <section class="panel-section">
      <h3 class="section-title">{{ t('omp.terminalSectionFont') }}</h3>
      <div class="field-row">
        <span class="field-label">{{ t('omp.terminalFontAuto') }}</span>
        <div class="field-control">
          <MyToggle v-model="settings.terminalFontAuto" />
        </div>
      </div>
      <p class="section-hint">{{ t('omp.terminalFontAutoHint') }}</p>
      <p v-if="settings.terminalFontAuto && settings.terminalFontSource" class="font-source-tip">
        {{ t('omp.terminalFontDetectedFrom', { name: settings.terminalFontSource }) }}
      </p>
      <p v-else-if="settings.terminalFontAuto" class="font-source-tip">
        {{ t('omp.terminalFontNotDetected') }}
      </p>
      <div class="field-grid">
        <label class="field-item">
          <span class="field-label">{{ t('omp.terminalFontFamily') }}</span>
          <MySelect
            v-model="settings.terminalFontFamily"
            :options="fontOptions"
            class="field-control-wide"
            :disabled="settings.terminalFontAuto"
          />
        </label>
        <div class="field-item">
          <span class="field-label">{{ t('omp.terminalFontSize') }}</span>
          <MySlider
            v-model="settings.terminalFontSize"
            :min="TERMINAL_FONT_SIZE_MIN"
            :max="TERMINAL_FONT_SIZE_MAX"
            :step="1"
            unit="px"
          />
        </div>
      </div>
    </section>

    <!-- 光标 -->
    <section class="panel-section">
      <h3 class="section-title">{{ t('omp.terminalSectionCursor') }}</h3>
      <div class="field-grid">
        <label class="field-item">
          <span class="field-label">{{ t('omp.terminalCursorStyle') }}</span>
          <MySegmented
            v-model="settings.terminalCursorStyle"
            :options="cursorStyleOptions"
            size="small"
          />
        </label>
        <div class="field-item field-item-inline">
          <span class="field-label">{{ t('omp.terminalCursorBlink') }}</span>
          <MyToggle v-model="settings.terminalCursorBlink" />
        </div>
      </div>
    </section>

    <!-- 排版与透明度 -->
    <section class="panel-section">
      <h3 class="section-title">{{ t('omp.terminalSectionLayout') }}</h3>
      <div class="slider-item">
        <span class="field-label">{{ t('omp.terminalLineHeight') }}</span>
        <MySlider v-model="lineHeightPercent" :min="100" :max="160" :step="5" unit="%" />
      </div>
      <div class="slider-item">
        <span class="field-label">{{ t('omp.terminalLetterSpacing') }}</span>
        <MySlider v-model="settings.terminalLetterSpacing" :min="0" :max="4" :step="0.5" unit="px" />
      </div>
      <div class="slider-item">
        <span class="field-label">{{ t('omp.terminalBgOpacity') }}</span>
        <MySlider v-model="bgOpacityPercent" :min="30" :max="100" :step="5" unit="%" />
      </div>
    </section>

    <!-- 会话行为 -->
    <section class="panel-section">
      <h3 class="section-title">{{ t('omp.terminalSectionSession') }}</h3>
      <div class="field-grid">
        <div class="field-item">
          <span class="field-label">{{ t('omp.terminalScrollbackLabel') }}</span>
          <MyNumberField
            v-model="scrollbackModel"
            :min="500"
            :max="50000"
            :step="500"
            class="field-control-number"
          />
        </div>
        <label class="field-item">
          <span class="field-label">{{ t('omp.terminalShellLabel') }}</span>
          <MyInput
            v-model="settings.terminalShell"
            :placeholder="t('omp.terminalShellPlaceholder')"
            clearable
            class="field-control-wide"
          />
        </label>
      </div>
      <p class="section-hint">{{ t('omp.terminalHint') }}</p>
    </section>
  </div>
</template>

<style scoped lang="scss">
.terminal-panel {
  display: flex;
  flex-direction: column;
  gap: $space-5;
}

.panel-section {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.section-title {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.section-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.7;
  color: var(--text-tertiary);
}

.theme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  gap: $space-2;
}

.theme-card {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  cursor: pointer;
  text-align: left;

  &:hover {
    border-color: var(--border-base);
  }

  &.selected {
    border-color: var(--accent);
    background: var(--accent-subtle);

    .theme-name {
      font-weight: 600;
    }
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.theme-swatch {
  position: relative;
  display: block;
  height: 40px;
  border-radius: $radius-sm;
  border: 1px solid var(--border-subtle);
  background: var(--swatch-bg);
  overflow: hidden;
}

.theme-card.is-light .theme-swatch {
  box-shadow: inset 0 0 0 1px var(--border-subtle);
}

.theme-swatch-bar {
  position: absolute;
  left: $space-2;
  bottom: 6px;
  display: block;
  width: 26px;
  height: 5px;
  border-radius: 3px;
  background: var(--swatch-accent);
}

.theme-name {
  font-size: $fs-xs;
  color: var(--text-primary);
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: $space-3 $space-4;
}

.field-item {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.field-item-inline {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
}

.slider-item {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  max-width: 420px;
}

.field-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

/* class 挂在 MyUI 组件根上时拿不到本组件的 data-v（宽度类打不到），
   必须经由同模板内的祖先节点 :deep 穿透 */
.field-grid :deep(.field-control-wide) {
  max-width: 320px;
}

.field-grid :deep(.field-control-number) {
  width: 140px;
}

.font-source-tip {
  margin: $space-1 0 0;
  padding: $space-1 $space-2;
  border-left: 2px solid var(--accent);
  background: var(--bg-elevated);
  border-radius: $radius-sm;
  font-size: $fs-xs;
  line-height: 1.7;
  color: var(--text-secondary);
}
</style>
