<script setup lang="ts">
/**
 * omp CLI 安装 / 修复的左下角常驻状态卡。
 *
 * 为什么单独一张卡：安装引导是对话框，用户一点其他位置它就消失（MyDialog
 * dismissable），而后台安装要跑约 1 分钟——界面没了就完全不知道进度。
 * 这张卡在安装开始后接管状态展示（对话框同步收起），失败带重试入口，成功常驻
 * 到用户点「稍后再说」（不自动收起：已开的会话仍跑旧 omp 进程，卡片要把这个
 * 状态和重启按钮留在用户眼前）。
 *
 * 数据全部来自 useOmpHealth 单例，不自己跑安装（与会话失败兜底、启动检测
 * 弹出的引导框共用同一份状态，不会各跑一次）。
 */
import { computed } from 'vue'
import { MyButton } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { appRestart } from '@/api/omp/commands'

defineOptions({ name: 'OmpInstallNotice' })

const { t } = useLocale()
const health = useOmpHealth()

/**
 * 成功 / 失败都不自动收起（2026-10-29 用户要求）：
 * - 失败需要用户决策（重试），一闪而过就找不到入口；
 * - 成功也不代表「现在就能用」——已打开的会话仍跑在旧 omp 进程上，必须重启
 *   应用才全部恢复，卡片要留着把这个状态和「立即重启」按钮保持在用户眼前。
 * 收起只发生在用户明确点「稍后再说」之后。
 *
 * 可见性判据用 installSucceeded（一次性标志）而不是 installed：启动健康检测就会
 * 把 installed 置 true，已装用户每次开应用都会看到这张「刚装好」的卡。
 */
const showResult = computed(() => health.installError.value !== '' || health.installSucceeded.value)

async function restartNow(): Promise<void> {
  try {
    await appRestart()
  } catch {
    // 重启失败（极少见）：卡片原样留着，用户还能再点，不吞状态
  }
}

function later(): void {
  health.dismissInstallNotice()
}

function retry(): void {
  // 重新打开引导对话框（模式由 health 状态决定：missing → install，broken → repair）
  health.openGuide()
}
</script>

<template>
  <aside v-if="health.installing.value || showResult" class="oin">
    <!-- 进行中：常驻到结束，不给关闭按钮（关掉就又不知道进度了） -->
    <template v-if="health.installing.value">
      <span class="oin-spinner" aria-hidden="true" />
      <p class="oin-text">
        {{ t('omp.installNoticeRunning') }}
      </p>
      <p class="oin-hint">{{ t('omp.installNoticeKeepOpen') }}</p>
    </template>
    <!-- 失败：原因 + 重试入口 -->
    <template v-else-if="health.installError.value">
      <p class="oin-text oin-error">
        {{ t('omp.installNoticeFailed', { error: health.installError.value }) }}
      </p>
      <MyButton size="small" variant="secondary" @click="retry">
        {{ t('omp.installNoticeRetry') }}
      </MyButton>
    </template>
    <!-- 成功：常驻 + 明确动作。不自动收起——已开的会话仍跑在旧 omp 进程上，
         重启应用才全部恢复，卡片要把这个状态和重启按钮留在用户眼前 -->
    <template v-else>
      <p class="oin-text oin-ok">
        {{ t('omp.installNoticeSuccess', { version: health.current.value || '' }) }}
      </p>
      <p class="oin-hint">{{ t('omp.installNoticeNeedRestart') }}</p>
      <div class="oin-actions">
        <MyButton size="small" variant="primary" @click="restartNow">
          {{ t('omp.installNoticeRestart') }}
        </MyButton>
        <MyButton size="small" variant="secondary" @click="later">
          {{ t('omp.installNoticeLater') }}
        </MyButton>
      </div>
    </template>
  </aside>
</template>

<style scoped lang="scss">
.oin {
  position: fixed;
  left: $space-4;
  bottom: $space-4;
  z-index: 2000;
  /* 安装引导不能被一个对话弹窗卡住：reka 弹窗锁 body 的 pointer-events，
     这一层在 #app 内会继承 none，这里恢复。 */
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  max-width: 360px;
  padding: $space-3;
  border-radius: $radius-md;
  background: var(--bg-elevated);
  box-shadow: 0 8px 24px rgb(0 0 0 / 18%);
}

.oin-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid var(--accent);
  border-top-color: transparent;
  border-radius: 50%;
  animation: oin-spin 0.8s linear infinite;
}

@keyframes oin-spin {
  to {
    transform: rotate(360deg);
  }
}

.oin-text {
  margin: 0;
  font-size: $fs-md;
  line-height: 1.5;
  color: var(--text-primary);
}

.oin-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.oin-error {
  color: var(--danger);
}

.oin-ok {
  color: var(--accent);
}

.oin-actions {
  display: flex;
  gap: $space-2;
}
</style>
