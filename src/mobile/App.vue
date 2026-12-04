<script setup lang="ts">
/**
 * 手机端 / 网页端外壳（全功能形态）。
 *
 * 鉴权门 + 桌面同款应用：链接解析、验证码、连接横幅仍由本壳负责；通过后
 * 挂载桌面的 App.vue——同一份 router / layouts / workbench / 设置中心，
 * 命令与事件经 cmd-bridge 代理到桌面端执行。「电脑上看到什么，浏览器里
 * 就是什么」从会话页扩展到了整个应用。
 *
 * 门只开不关：断线重连时桌面组件树保持挂载（在途命令已被桥置为失败、
 * 横幅提示重连），整树重挂会造成状态闪烁与重复初始化，得不偿失。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import DesktopApp from '@/App.vue'
import CodeView from './views/CodeView.vue'
import VersionMismatchView from './views/VersionMismatchView.vue'
import { remote } from './store'

const { t, elementPlusLocale } = useLocale()

const { fatal, auth, link, incompatible, serverNotice } = remote

/** 顶部状态条只在异常态出现。正常时让内容占满屏幕，手机上寸土寸金。 */
const banner = computed(() => {
  const { state, detail } = link
  if (state === 'reconnecting') return detail || t('mobile.app.reconnecting')
  if (state === 'error') return detail || t('mobile.app.error')
  if (state === 'connecting') return t('mobile.app.connecting')
  return ''
})

const bannerKind = computed(() => (link.state === 'error' ? 'error' : 'info'))

/**
 * 开门条件：链接有效 + 二次确认通过 + 链路就绪 + **握手成功**。
 *
 * 握手是「桌面端支不支持命令代理」的判据（超时 = 太旧）。不把握手放进
 * 开门条件，界面就会先挂上桌面 App，再在 8 秒后被换成版本提示——用户
 * 会看到一闪而过的完整界面，然后一切卡死。
 */
const gateReady = computed(
  () =>
    !fatal.value &&
    link.state === 'ready' &&
    auth.state === 'none' &&
    !incompatible.value &&
    remote.desktop.value !== null,
)
const gateEverOpened = ref(false)
watch(
  gateReady,
  (value) => {
    if (value) gateEverOpened.value = true
  },
  { immediate: true },
)

/** 二次确认独占整屏：没过验证的人不该看到任何会话内容。 */
const authBlocking = computed(
  () => auth.state === 'need' || auth.state === 'failed' || auth.state === 'locked',
)

/**
 * 服务端公告横幅：relay 切换网页版本后出现，点「刷新」才重载。
 *
 * 放在 gateEverOpened 之后定义：它依赖这个 ref，而 script setup 里的
 * const 有 TDZ，写在前面会 ReferenceError。
 *
 * 为什么**不自动刷新**：用户可能正在跑一个几十分钟的 agent 回合，
 * 强制刷新会把它整轮打断。横幅只是告知，什么时候刷由用户决定。
 */
const showUpdateBanner = computed(() => Boolean(serverNotice.value) && gateEverOpened.value)

function reloadPage(): void {
  location.reload()
}

/** 忽略本次公告（页面已是最新、或用户不想现在刷）。 */
function dismissUpdate(): void {
  remote.serverNotice.value = ''
}
</script>

<template>
  <!-- EP 自身文案（空态 / 分页等）的 locale 在根上注入：鉴权门阶段（桌面 App
       尚未挂载）需要本层兜底；挂载后桌面 App 内还有一层，provide/inject 就近取 -->
  <el-config-provider :locale="elementPlusLocale">
    <div v-if="banner" class="banner" :class="bannerKind">
      <span>{{ banner }}</span>
      <button
        v-if="link.state === 'reconnecting'"
        type="button"
        class="banner-action"
        @click="remote.retryNow()"
      >
        {{ t('mobile.app.retryNow') }}
      </button>
    </div>

    <!-- 服务端公告：网页已更新，刷新后生效。不断连接、不自动刷——
         正在跑的 agent 回合不该被一次版本切换打断 -->
    <div v-if="showUpdateBanner" class="update-banner">
      <span class="update-text">
        {{ t('mobile.app.webUpdated', { version: serverNotice }) }}
      </span>
      <button type="button" class="update-action" @click="reloadPage">
        {{ t('mobile.app.webUpdatedReload') }}
      </button>
      <button
        type="button"
        class="update-dismiss"
        :aria-label="t('common.close')"
        @click="dismissUpdate"
      >
        ×
      </button>
    </div>

    <div v-if="fatal" class="fatal">
      <p class="fatal-title">{{ t('mobile.app.fatalTitle') }}</p>
      <p class="fatal-detail">{{ fatal }}</p>
    </div>

    <CodeView v-else-if="authBlocking" />

    <VersionMismatchView v-else-if="incompatible" />

    <DesktopApp v-else-if="gateEverOpened" />
  </el-config-provider>
</template>

<style scoped lang="scss">
/* reset 的 #app > * 会压住 relative/z-index；壳层横幅必须保持 fixed 浮层。 */
:global(#app > .banner) {
  position: fixed;
  z-index: 3000;
}

:global(#app > .update-banner) {
  position: fixed;
  z-index: 2999;
}

/* 横幅悬在整应用之上（桌面壳层没有为它留位），断线提示必须始终可见 */
.banner {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 3000;
  /* 断线重连 / 网页更新属于壳状态：MyUI 弹窗锁 body 的 pointer-events 时仍要能点 */
  pointer-events: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-3;
  padding: $space-2 $space-4;
  padding-top: max($space-2, env(safe-area-inset-top, 0px));
  font-size: $fs-sm;
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border-base);
}

.banner.error {
  background: color-mix(in srgb, var(--danger) 18%, var(--bg-elevated));
}

/* 更新公告：与连接横幅同层级，但在它下方——连接状态比「有新版」更紧急 */
.update-banner {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: 2999;
  pointer-events: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-3;
  padding: $space-2 $space-4;
  padding-top: max($space-2, env(safe-area-inset-top, 0px));
  font-size: $fs-sm;
  background: color-mix(in srgb, var(--accent) 16%, var(--bg-elevated));
  border-bottom: 1px solid var(--accent);
}

.update-text {
  min-width: 0;
}

.update-action {
  flex-shrink: 0;
  border: none;
  border-radius: $radius-sm;
  padding: $space-1 $space-3;
  font-size: $fs-xs;
  font-weight: 600;
  cursor: pointer;
  background: var(--accent);
  color: var(--accent-fg);
}

.update-dismiss {
  flex-shrink: 0;
  border: none;
  border-radius: $radius-sm;
  padding: 0 $space-2;
  font-size: $fs-md;
  line-height: 1;
  cursor: pointer;
  background: transparent;
  color: var(--text-secondary);
}

.banner-action {
  border: none;
  border-radius: $radius-sm;
  padding: $space-1 $space-3;
  font-size: $fs-xs;
  cursor: pointer;
  background: var(--accent);
  color: var(--accent-fg);
}

.fatal {
  position: fixed;
  inset: 0;
  z-index: 3001;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: $space-2;
  padding: $space-8;
  text-align: center;
  background: var(--bg-base);
}

.fatal-title {
  margin: 0;
  font-size: $fs-lg;
  font-weight: 600;
}

.fatal-detail {
  margin: 0;
  font-size: $fs-sm;
  opacity: 0.75;
  max-width: 420px;
}
</style>
