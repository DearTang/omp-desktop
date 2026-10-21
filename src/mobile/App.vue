<script setup lang="ts">
/**
 * 手机端 / 网页端外壳。
 *
 * 两种形态共用一套组件：
 * - 窄屏（手机）：单栏，来回切换列表与会话
 * - 宽屏（桌面浏览器）：左列表 + 右会话的两栏，不必来回跳
 *
 * 之所以按宽度而不是按 User-Agent 分叉，是因为同一份产物可能同时被这两端打开，
 * 而断点切换对用户是无感的——把窗口拉宽就自动变成两栏。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { remote } from './store'
import HomeView from './views/HomeView.vue'
import ChatView from './views/ChatView.vue'
import CodeView from './views/CodeView.vue'

const currentTab = ref('')

/**
 * 会话键迁移时跟随：历史会话被桌面端恢复后，它在新 index 里的 id 变成
 * 渲染层 tabId，store 会把 activeTab 迁过去。App 持有的是自己这份 ref，
 * 不同步的话会话页会停在一条永远不再更新的历史条目上。
 */
watch(
  () => remote.activeTab.value,
  (value) => {
    if (value !== currentTab.value) currentTab.value = value
  },
)

/**
 * 模板里只能用解包后的顶层 ref。
 * `remote` 是普通类实例（不是 reactive），`remote.fatal` 在模板中拿到的是
 * shallowRef **对象**本身——永远为真，于是「无法连接」遮罩会一直盖在页面上，
 * 而底下其实已经连上了。这类 ref 解包问题不会报任何错。
 * `remote.link` 是 reactive 对象，模板里可以直接用。
 */
const { fatal, auth } = remote

/** 宽屏断点：与 CSS 里的 900px 保持一致 */
const WIDE_QUERY = '(min-width: 900px)'
const wide = ref(false)
let media: MediaQueryList | null = null
const onMediaChange = (event: MediaQueryListEvent) => {
  wide.value = event.matches
}

onMounted(() => {
  media = window.matchMedia(WIDE_QUERY)
  wide.value = media.matches
  media.addEventListener('change', onMediaChange)
})
onUnmounted(() => media?.removeEventListener('change', onMediaChange))

/** 顶部状态条只在异常态出现。正常时让内容占满屏幕，手机上寸土寸金。 */
const banner = computed(() => {
  const { state, detail } = remote.link
  if (state === 'reconnecting') return detail || '连接中断，正在重连…'
  if (state === 'error') return detail || '连接失败'
  if (state === 'connecting') return '正在连接桌面端…'
  return ''
})

const bannerKind = computed(() => (remote.link.state === 'error' ? 'error' : 'info'))

const ready = computed(() => remote.link.state === 'ready')
watch(ready, (value) => {
  if (value) return
  // 断了就退回列表：会话页留着会让人对着冻结的界面反复点
  currentTab.value = ''
})
</script>

<template>
  <div class="mobile-shell">
    <div v-if="banner" class="banner" :class="bannerKind">
      <span>{{ banner }}</span>
      <button
        v-if="remote.link.state === 'reconnecting'"
        type="button"
        class="banner-action"
        @click="remote.retryNow()"
      >
        立即重连
      </button>
    </div>

    <div v-if="fatal" class="fatal">
      <p class="fatal-title">无法连接</p>
      <p class="fatal-detail">{{ fatal }}</p>
    </div>

    <div v-else-if="auth.state === 'need' || auth.state === 'failed' || auth.state === 'locked'" class="body">
      <!-- 二次确认独占整屏：没过验证的人不该看到任何会话内容 -->
      <CodeView />
    </div>

    <div v-else class="body" :class="{ wide }">
      <!-- 宽屏：左栏常驻会话列表，切换会话不必回首页 -->
      <aside v-if="wide" class="pane pane-list">
        <HomeView compact @open="(id: string) => (currentTab = id)" />
      </aside>

      <main class="pane pane-main">
        <ChatView
          v-if="currentTab"
          :tab="currentTab"
          :show-back="!wide"
          @back="currentTab = ''"
        />
        <div v-else-if="wide" class="placeholder">
          <p class="placeholder-title">远程控制</p>
          <p class="placeholder-hint">从左侧选择一个会话查看与操作</p>
        </div>
        <HomeView v-else @open="(id: string) => (currentTab = id)" />
      </main>
    </div>
  </div>
</template>

<style scoped lang="scss">
.mobile-shell {
  display: flex;
  flex-direction: column;
  /* 100dvh 而不是 100vh：iOS Safari 地址栏收起时 100vh 会比可视区高，
     输入框被顶到屏幕外且没法滚回来 */
  height: 100dvh;
  background: var(--bg-base);
  color: var(--text-primary);
  font-family: $font-sans;
  font-size: $fs-md;
  -webkit-font-smoothing: antialiased;
}

.banner {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  font-size: $fs-sm;
  text-align: center;
  background: var(--bg-overlay);
  color: var(--text-secondary);

  &.error {
    background: color-mix(in oklab, var(--danger) 22%, var(--bg-surface));
    color: var(--text-primary);
  }
}

/* 重连倒计时期间给一个跳过退避的入口：刚把网络接回来的人不该干等 30 秒 */
.banner-action {
  flex: none;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: $fs-xs;
  cursor: pointer;
}

.body {
  display: flex;
  flex: 1;
  min-height: 0;
}

.pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}

.pane-main {
  flex: 1;
}

.pane-list {
  flex: none;
  width: 320px;
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.placeholder {
  margin: auto;
  padding: $space-6;
  text-align: center;
}

.placeholder-title {
  margin: 0 0 $space-2;
  font-size: $fs-xl;
  font-weight: 600;
}

.placeholder-hint {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-sm;
}

.fatal {
  margin: auto;
  padding: $space-6;
  text-align: center;
}

.fatal-title {
  margin: 0 0 $space-2;
  font-size: $fs-lg;
}

.fatal-detail {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-sm;
}
</style>
