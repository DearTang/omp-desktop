<script setup lang="ts">
/**
 * 系统设置抽屉：主题 / 布局开关 / 涨跌色偏好 / 最大化 / 恢复默认。
 * 含触发按钮（顶栏齿轮），偏好项读写 global store；最大化仅保留在当前会话。
 */
import { ref, shallowRef } from 'vue'
import { storeToRefs } from 'pinia'
import { useGlobalStore } from '@/stores/modules/global'
import { useLocale } from '@/composables/useLocale'
import type { LocaleCode } from '@/languages'
import { MyIconButton, toast } from '@/components/MyUI'

defineOptions({ name: 'SettingsDrawer' })

const globalStore = useGlobalStore()
const { t, locale, localeLabels, supportedLocales, changeLocale } = useLocale()
const {
  isDark, isCollapse, accordion, breadcrumb, tabs, footer, maximize, cnMarketColor,
  backgroundMode, backgroundImage, backgroundOpacity,
} = storeToRefs(globalStore)

const visible = shallowRef(false)
const backgroundUrlDraft = ref(backgroundImage.value)

function set(key: 'isCollapse' | 'accordion' | 'breadcrumb' | 'tabs' | 'footer' | 'maximize' | 'cnMarketColor', v: boolean) {
  globalStore.setGlobalState(key, v)
}

function setBackgroundMode(value: 'glow' | 'grid' | 'image' | 'none') {
  globalStore.setGlobalState('backgroundMode', value)
}

/** 抽屉只有两态开关：拨动即退出跟随系统，显式落到亮 / 暗 */
function setDark(value: string | number | boolean) {
  globalStore.setThemeMode(value ? 'dark' : 'light')
}

function applyBackgroundUrl() {
  const value = backgroundUrlDraft.value.trim()
  if (value && !/^https?:\/\//i.test(value) && !/^data:image\//i.test(value)) {
    toast(t('settings.invalidBackgroundUrl'), { type: 'error' })
    return
  }
  globalStore.setGlobalState('backgroundImage', value)
  if (value) globalStore.setGlobalState('backgroundMode', 'image')
}

/** 恢复默认设置 */
function resetAll() {
  globalStore.$patch({
    isDark: true,
    followSystemTheme: false,
    isCollapse: false,
    accordion: true,
    breadcrumb: true,
    tabs: true,
    footer: true,
    maximize: false,
    cnMarketColor: true,
    backgroundMode: 'glow',
    backgroundImage: '',
    backgroundOpacity: 0.22,
  })
  backgroundUrlDraft.value = ''
}
</script>

<template>
  <!-- 打开抽屉的普通动作按钮（非 toggle），不传 active 即不带 aria-pressed -->
  <MyIconButton
    :label="t('nav.settings')"
    name="Setting"
    @click="visible = true"
  />

  <el-drawer v-model="visible" :title="t('settings.title')" size="min(320px, 100vw)" append-to-body>
    <div class="settings-group">
      <h4 class="settings-title">{{ t('nav.language') }}</h4>
      <el-select
        :model-value="locale"
        :aria-label="t('nav.language')"
        style="width: 100%"
        @change="(value: LocaleCode) => changeLocale(value)"
      >
        <el-option
          v-for="code in supportedLocales"
          :key="code"
          :label="localeLabels[code].native"
          :value="code"
        />
      </el-select>
    </div>

    <div class="settings-group">
      <h4 class="settings-title">{{ t('settings.groupTheme') }}</h4>
      <div class="settings-item">
        <span>{{ t('settings.labelDark') }}</span>
        <el-switch :model-value="isDark" :aria-label="t('settings.labelDark')" @change="setDark" />
      </div>
      <div class="settings-item">
        <span>{{ t('settings.labelMarketColor') }}</span>
        <el-switch :model-value="cnMarketColor" :aria-label="t('settings.labelMarketColor')" @change="(v: string | number | boolean) => set('cnMarketColor', Boolean(v))" />
      </div>
    </div>

    <div class="settings-group">
      <h4 class="settings-title">{{ t('settings.groupBackground') }}</h4>
      <el-select
        :model-value="backgroundMode"
        :aria-label="t('settings.labelBackgroundMode')"
        style="width: 100%"
        @change="setBackgroundMode"
      >
        <el-option :label="t('settings.backgroundGlow')" value="glow" />
        <el-option :label="t('settings.backgroundGrid')" value="grid" />
        <el-option :label="t('settings.backgroundImage')" value="image" />
        <el-option :label="t('settings.backgroundNone')" value="none" />
      </el-select>
      <div v-if="backgroundMode === 'image'" class="background-url-row">
        <el-input
          v-model="backgroundUrlDraft"
          clearable
          :placeholder="t('settings.labelBackgroundUrl')"
          :aria-label="t('settings.labelBackgroundUrl')"
          @keyup.enter="applyBackgroundUrl"
        />
        <el-button @click="applyBackgroundUrl">{{ t('common.confirm') }}</el-button>
      </div>
      <div class="settings-slider">
        <span>{{ t('settings.labelBackgroundOpacity') }}</span>
        <input
          class="settings-range"
          type="range"
          min="0.05"
          max="0.8"
          step="0.05"
          :value="backgroundOpacity"
          :aria-label="t('settings.labelBackgroundOpacity')"
          @input="(event) => globalStore.setGlobalState('backgroundOpacity', Number((event.target as HTMLInputElement).value))"
        />
      </div>
    </div>

    <div class="settings-group">
      <h4 class="settings-title">{{ t('settings.groupLayout') }}</h4>
      <div class="settings-item">
        <span>{{ t('settings.labelSidebarCollapse') }}</span>
        <el-switch :model-value="isCollapse" :aria-label="t('settings.labelSidebarCollapse')" @change="(v: string | number | boolean) => set('isCollapse', Boolean(v))" />
      </div>
      <div class="settings-item">
        <span>{{ t('settings.labelAccordion') }}</span>
        <el-switch :model-value="accordion" :aria-label="t('settings.labelAccordion')" @change="(v: string | number | boolean) => set('accordion', Boolean(v))" />
      </div>
      <div class="settings-item">
        <span>{{ t('settings.labelBreadcrumb') }}</span>
        <el-switch :model-value="breadcrumb" :aria-label="t('settings.labelBreadcrumb')" @change="(v: string | number | boolean) => set('breadcrumb', Boolean(v))" />
      </div>
      <div class="settings-item">
        <span>{{ t('settings.labelTabs') }}</span>
        <el-switch :model-value="tabs" :aria-label="t('settings.labelTabs')" @change="(v: string | number | boolean) => set('tabs', Boolean(v))" />
      </div>
      <div class="settings-item">
        <span>{{ t('settings.labelFooter') }}</span>
        <el-switch :model-value="footer" :aria-label="t('settings.labelFooter')" @change="(v: string | number | boolean) => set('footer', Boolean(v))" />
      </div>
      <div class="settings-item">
        <span>{{ t('settings.labelMaximize') }}</span>
        <el-switch :model-value="maximize" :aria-label="t('settings.labelMaximize')" @change="(v: string | number | boolean) => set('maximize', Boolean(v))" />
      </div>
    </div>

    <div class="settings-group">
      <el-button style="width: 100%" @click="resetAll">{{ t('settings.resetAll') }}</el-button>
    </div>
  </el-drawer>
</template>

<style scoped lang="scss">
.settings-group {
  margin-bottom: $space-6;
}
.settings-title {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  font-weight: 600;
  margin: 0 0 $space-2;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.background-url-row {
  display: flex;
  gap: $space-2;
  margin-top: $space-3;
}

.settings-slider {
  display: grid;
  gap: $space-2;
  margin-top: $space-3;
  color: var(--text-secondary);
  font-size: $fs-sm;
}

.settings-range {
  width: 100%;
  height: 20px;
  accent-color: var(--accent);
  cursor: pointer;
}

.settings-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $space-2 0;
  color: var(--text-secondary);
  font-size: $fs-sm;
}
</style>
