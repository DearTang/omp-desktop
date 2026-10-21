<script setup lang="ts">
/**
 * 「关于」对话框：版本信息 + 更新检查 + 更新历史。
 *
 * 由侧栏底部版本号点击打开。更新历史（CHANGELOG.md 约 30KB）在首次打开时
 * 动态 import(?raw) 懒加载，不进入口 chunk；应用更新检查比对 **发布平台的
 * release tag**（Gitee 公开仓库，见 services/omp/app-update）——桌面版不能用
 * 同源 version.json 清单（那是自己这份构建的产物，永远相等）；omp CLI 复用 useOmpHealth。
 *
 * 版本行与更新按钮来自 `AboutUpdateSection`（与设置页「关于」同一实现，避免两套）。
 */
import { ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog } from '@/components/MyUI'
import { openExternalUrl } from '@/api/omp/commands'
import { APP_REPO_URL } from '@/config/appLinks'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { useAppUpdateStore } from '@/stores/modules/app-update'
import { parseChangelog, type ChangelogEntry } from '@/utils/changelog'
import AboutUpdateSection from './AboutUpdateSection.vue'

defineOptions({ name: 'AboutDialog' })

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>()

const { t } = useLocale()
const health = useOmpHealth()
const update = useAppUpdateStore()

/**
 * 「检查更新」按钮挪进底部操作栏：更新区块传 hide-check 自隐其按钮，
 * 这里经 expose 复用同一套检查逻辑（不另起状态机），loading 直接读两个单例 store。
 */
const updateSection = ref<InstanceType<typeof AboutUpdateSection> | null>(null)

/**
 * 打开发布页（系统浏览器）：应用内更新链路异常（下载失败、安装器损坏等）时，
 * 用户仍可到 Gitee Release 手动下载安装包，不被卡死在「检查不到 / 装不上」。
 */
async function openReleases(): Promise<void> {
  try {
    await openExternalUrl(`${APP_REPO_URL}/releases`)
  } catch {
    // 打开失败无兜底可做（浏览器都不通），静默即可
  }
}

/* ---------- 更新历史：首次打开时懒加载 CHANGELOG.md ---------- */

const history = ref<ChangelogEntry[]>([])
const historyLoading = ref(false)
const historyError = ref('')

async function loadHistory(): Promise<void> {
  historyLoading.value = true
  historyError.value = ''
  try {
    const raw = (await import('../../../../CHANGELOG.md?raw')).default
    history.value = parseChangelog(raw)
  } catch {
    historyError.value = t('omp.aboutChangelogEmpty')
  } finally {
    historyLoading.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    if (!history.value.length && !historyLoading.value) void loadHistory()
    // 打开即检查一次，**不看有没有 release**：启动时那次静默检查的结果是小时级
    // 前的旧数据，期间发布的版本不会自动反映到界面上（曾经用 `if (!update.release)`
    // 兜底，结果就是「打开关于永远显示启动那一刻的结论，必须再手点一次检查更新」
    // 才看得到新版本）。store 内已按在飞请求合并，不会因为开对话框多发一次。
    void update.check(false)
    void health.check(false)
  },
  { immediate: true },
)

function close(): void {
  emit('update:modelValue', false)
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.aboutTitle')"
    size="md"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <AboutUpdateSection ref="updateSection" hide-check />

    <section class="about-history">
      <h4 class="history-title">{{ t('omp.aboutUpdateHistory') }}</h4>
      <p v-if="historyLoading" class="history-empty" v-loading="true" />
      <p v-else-if="historyError" class="history-empty">{{ historyError }}</p>
      <p v-else-if="!history.length" class="history-empty">{{ t('omp.aboutChangelogEmpty') }}</p>

      <div v-else class="history-list">
        <article v-for="entry in history" :key="entry.version" class="history-entry">
          <header class="entry-head">
            <span class="entry-version mono">v{{ entry.version }}</span>
            <span class="entry-date">{{ entry.date }}</span>
          </header>
          <div v-for="section in entry.sections" :key="section.title" class="entry-section">
            <span class="section-title">{{ section.title }}</span>
            <ul class="section-items">
              <li v-for="(item, index) in section.items" :key="index">{{ item }}</li>
            </ul>
          </div>
        </article>
      </div>
    </section>

    <template #footer>
      <MyButton
        variant="secondary"
        outline
        size="small"
        :loading="update.checking || health.checking.value"
        @click="updateSection?.checkAll()"
      >
        {{ t('omp.checkUpdate') }}
      </MyButton>
      <MyButton variant="secondary" size="small" @click="openReleases">
        {{ t('omp.aboutOpenReleases') }}
      </MyButton>
      <MyButton variant="secondary" size="small" @click="close">
        {{ t('omp.aboutClose') }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.about-history {
  border-top: 1px solid var(--border-subtle);
  padding-top: $space-3;
}

.history-title {
  margin: 0 0 $space-2;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.history-empty {
  margin: $space-2 0;
  min-height: 24px;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.history-list {
  max-height: 320px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: $space-3;
  padding-right: $space-1;
}

.history-entry {
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  padding: $space-2 $space-3;
  background: var(--bg-surface);
}

.entry-head {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  margin-bottom: $space-1;
}

.entry-version {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--accent);
}

.entry-date {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.entry-section {
  margin-top: $space-1;
}

.section-title {
  display: block;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-secondary);
}

.section-items {
  margin: $space-1 0 0;
  padding-left: $space-4;
  display: flex;
  flex-direction: column;
  gap: 2px;

  li {
    font-size: $fs-xs;
    line-height: 1.5;
    color: var(--text-secondary);
    overflow-wrap: anywhere;
  }
}

.mono {
  font-family: $font-mono;
}
</style>
