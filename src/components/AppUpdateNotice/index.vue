<script setup lang="ts">
/**
 * 左下角更新卡片堆（通知位置全局规则：**更新类一律走左下角卡片**，不出右上角通知）。
 *
 * - 应用自更新卡片（对齐 myshell 的 UpdateNotification）：只在「确实有更新 &&
 *   该版本没被忽略」时出现（判定在 app-update store 里）。四态：prompt（忽略 / 更新）
 *   → downloading（进度条）→ ready（立即安装并重启）→ installing / failed（重试）。
 * - omp CLI 更新卡片：health 检测到 outdated 且未被忽略时出现，提供「立即更新」
 *   （按自动识别的渠道静默执行）与「忽略」（仅本次会话）。
 * - 插件更新卡片：有插件落后时出现，点「更新」直接发起升级（不再跳设置页）。
 *
 * 组件本身不发起任何网络请求：应用更新只在用户点「更新」后由 store 触发。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, toast } from '@/components/MyUI'
import { useAppUpdateStore } from '@/stores/modules/app-update'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { usePluginUpdates } from '@/composables/usePluginUpdates'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

defineOptions({ name: 'AppUpdateNotice' })

const { t } = useLocale()
const update = useAppUpdateStore()
const health = useOmpHealth()
const pluginUpdates = usePluginUpdates()
const settings = useOmpSettingsStore()

const releaseTag = computed(() => update.release?.tag ?? '')
/** 进度条宽度（百分比数字与条同源，免得两处口径不一致） */
const progressStyle = computed(() => ({ width: `${update.downloadPercent}%` }))

/** omp CLI 更新卡片可见性：检测到落后且未被忽略（检测由 App 挂载时的健康检查触发） */
const ompVisible = computed(
  () => health.status.value === 'outdated' && !health.noticeDismissed.value && Boolean(health.latest.value),
)
const appVisible = computed(() => update.noticeVisible)

/** 点「更新」直接升级全部待更新插件；升级完重新检查，卡片自行收敛 */
async function upgradePluginsNow(): Promise<void> {
  const { failed, reason } = await pluginUpdates.upgradeAll(settings.resolvedModel)
  if (failed.length > 0) {
    // 权限不足等真实原因必须带出来，否则远程只读房间点了只看到一串插件名
    toast(t('omp.pluginUpgradeFailedSome', { names: failed.join('、'), reason: reason ? `（原因：${reason}）` : '' }), { type: 'error' })
  } else {
    toast(t('omp.pluginUpgradeDone'), { type: 'success' })
  }
}
</script>

<template>
  <div class="update-stack" role="status" aria-live="polite">

    <!-- 插件更新卡片：有插件落后时出现，点「更新」直接发起升级 -->
    <aside v-if="pluginUpdates.visible.value" class="update-card">
      <header class="un-head">
        <MyIcon name="Download" class="un-icon" />
        <span class="un-title">{{ t('omp.pluginUpdateCardTitle') }}</span>
        <span class="un-flex" />
        <button type="button" class="un-close" :title="t('omp.appUpdateLater')" :disabled="pluginUpdates.upgrading.value" @click="pluginUpdates.dismissed.value = true">
          <MyIcon name="Close" />
        </button>
      </header>
      <p class="un-text">
        {{ t('omp.pluginUpdateCardBody') }}
        <template v-for="line in pluginUpdates.summaryLines.value" :key="line">
          <br />{{ line }}
        </template>
      </p>
      <footer class="un-actions">
        <MyButton variant="secondary" size="small" :disabled="pluginUpdates.upgrading.value" @click="pluginUpdates.ignoreCurrentVersions()">
          {{ t('omp.pluginUpdateIgnoreVersion') }}
        </MyButton>
        <MyButton variant="ghost" size="small" :disabled="pluginUpdates.upgrading.value" @click="pluginUpdates.dismissed.value = true">
          {{ t('omp.appUpdateLater') }}
        </MyButton>
        <MyButton variant="primary" size="small" :disabled="pluginUpdates.upgrading.value" :loading="pluginUpdates.upgrading.value" @click="upgradePluginsNow()">
          {{ pluginUpdates.upgrading.value ? t('omp.pluginUpgrading') : t('omp.updateNow') }}
        </MyButton>
      </footer>
    </aside>
    <!-- omp CLI 更新卡片 -->
    <aside v-if="ompVisible" class="update-card">
      <header class="un-head">
        <MyIcon name="Download" class="un-icon" />
        <span class="un-title">{{ t('omp.ompCliUpdateTitle', { version: health.latest.value }) }}</span>
        <span class="un-flex" />
        <button type="button" class="un-close" :title="t('omp.appUpdateLater')" @click="health.dismissNotice()">
          <MyIcon name="Close" />
        </button>
      </header>
      <p class="un-text">{{ t('omp.updateCardPrompt', { current: health.current.value }) }}</p>
      <footer class="un-actions">
        <MyButton variant="secondary" size="small" @click="health.dismissNotice()">
          {{ t('omp.appUpdateIgnore') }}
        </MyButton>
        <MyButton variant="primary" size="small" :loading="health.updating.value" @click="health.update()">
          {{ health.updating.value ? t('omp.updating') : t('omp.updateNow') }}
        </MyButton>
      </footer>
    </aside>

    <!-- 应用自更新卡片 -->
    <aside v-if="appVisible" class="update-card">
      <header class="un-head">
        <MyIcon name="Download" class="un-icon" />
        <span class="un-title">{{ t('omp.appUpdateTitle', { version: releaseTag }) }}</span>
        <span class="un-flex" />
        <button
          v-if="update.phase === 'prompt' || update.phase === 'failed'"
          type="button"
          class="un-close"
          :title="t('omp.appUpdateLater')"
          @click="update.closeNotice()"
        >
          <MyIcon name="Close" />
        </button>
      </header>

      <p v-if="update.phase === 'prompt'" class="un-text">
        {{ t('omp.appUpdatePrompt', { current: `v${update.currentVersion}` }) }}
      </p>
      <template v-else-if="update.phase === 'downloading'">
        <p class="un-text">{{ t('omp.appUpdateDownloading', { percent: update.downloadPercent }) }}</p>
        <div class="un-progress"><span class="un-progress-bar" :style="progressStyle" /></div>
      </template>
      <p v-else-if="update.phase === 'ready'" class="un-text">{{ t('omp.appUpdateReady') }}</p>
      <p v-else-if="update.phase === 'installing'" class="un-text">{{ t('omp.appUpdateInstalling') }}</p>
      <p v-else class="un-text un-error">
        {{
          update.errorText
            ? t('omp.appUpdateFailed', { detail: update.errorText })
            : t('omp.appUpdateFailedNoDetail')
        }}
      </p>

      <footer class="un-actions">
        <template v-if="update.phase === 'prompt'">
          <MyButton variant="secondary" size="small" @click="update.ignore()">
            {{ t('omp.appUpdateIgnore') }}
          </MyButton>
          <MyButton variant="primary" size="small" @click="update.accept()">
            {{ t('omp.updateNow') }}
          </MyButton>
        </template>
        <template v-else-if="update.phase === 'ready'">
          <MyButton variant="secondary" size="small" @click="update.closeNotice()">
            {{ t('omp.appUpdateLater') }}
          </MyButton>
          <MyButton variant="primary" size="small" @click="update.install()">
            {{ t('omp.appUpdateInstall') }}
          </MyButton>
        </template>
        <template v-else-if="update.phase === 'failed'">
          <MyButton variant="secondary" size="small" @click="update.closeNotice()">
            {{ t('omp.appUpdateLater') }}
          </MyButton>
          <MyButton variant="primary" size="small" @click="update.retry()">
            {{ t('omp.appUpdateRetry') }}
          </MyButton>
        </template>
        <span v-else-if="update.phase === 'downloading'" class="un-hint">
          {{ t('omp.appUpdateDownloadingHint') }}
        </span>
      </footer>
    </aside>
  </div>
</template>

<style scoped lang="scss">
/* 钉在窗口左下角（不依赖侧栏：设置页整屏模式下也要能看到）；多张更新卡片纵向堆叠 */
.update-stack {
  position: fixed;
  left: $space-4;
  bottom: $space-4;
  z-index: 2100;
  /* 高于弹窗遮罩（2000）所以弹窗打开时卡片可见；reka 的 body pointer-events
     锁会让它继承 none——看得见点不到，这里恢复。 */
  pointer-events: auto;
  width: 320px;
  max-width: calc(100vw - #{$space-4} * 2);
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.update-card {
  padding: $space-3;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-lg;
  background: var(--bg-elevated);
  box-shadow: 0 12px 32px rgb(0 0 0 / 32%);
}

.un-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.un-icon {
  color: var(--accent);
}

.un-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.un-flex {
  flex: 1;
}

.un-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    background: var(--bg-surface);
    color: var(--text-primary);
  }
}

.un-text {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.un-error {
  color: var(--danger);
}

/* 下载进度条：细条 + 百分比数字在正文里（对齐 myshell，不做速度/剩余时间） */
.un-progress {
  height: 3px;
  border-radius: $radius-full;
  background: var(--bg-surface);
  overflow: hidden;
}

.un-progress-bar {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}

.un-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: $space-2;
  min-height: 24px;
}

.un-hint {
  font-size: 10px;
  color: var(--text-disabled);
}
</style>
