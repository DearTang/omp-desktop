<script setup lang="ts">
/**
 * 版本不一致提示：桌面端太旧，不支持全功能远程控制。
 *
 * 为什么是「拒绝」而不是「降级」：全功能远程界面靠命令代理驱动桌面端的
 * 200+ 个命令。桌面端太旧时代理通道不存在——挂着界面只会让每个按钮都
 * 超时（60 秒无响应），用户看到的现象是「卡住了」而不是「版本不对」。
 * 明说「请升级桌面端」比让它慢慢超时好。
 *
 * 视觉沿用桌面端「关于」里的版本提示（MyAlert warning 底 + 说明文字），
 * 两处说同一种话。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyIcon } from '@/components/MyUI'
import { remote } from '../store'

const { t } = useLocale()

/** 桌面端版本（握手失败时拿不到 → 空串）。 */
const desktopVersion = computed(() => remote.desktop.value?.version ?? '')

/** 桌面端版本未知（老版本不回握手）时用不带版本号的文案。 */
const desc = computed(() =>
  desktopVersion.value
    ? t('mobile.app.versionMismatchDesc', { version: desktopVersion.value })
    : t('mobile.app.versionMismatchUnknown'),
)

/** 网页端自己的版本：构建期常量。 */
const clientVersion = __APP_VERSION__
</script>

<template>
  <div class="version-mismatch">
    <MyAlert tone="warning">
      <div class="vm-title">
        <MyIcon name="Warning" />
        <span>{{ t('mobile.app.versionMismatchTitle') }}</span>
      </div>
      <p class="vm-desc">{{ desc }}</p>
      <p class="vm-hint">
        {{ t('mobile.app.versionMismatchHint') }} ·
        {{ t('mobile.app.versionMismatchClient', { version: clientVersion }) }}
      </p>
    </MyAlert>
  </div>
</template>

<style scoped lang="scss">
.version-mismatch {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100dvh;
  padding: $space-6;
}

.vm-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-weight: 600;
}

.vm-desc {
  margin: $space-2 0 0;
}

.vm-hint {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  opacity: 0.75;
}
</style>
