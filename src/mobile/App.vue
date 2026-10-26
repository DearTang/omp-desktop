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
import { useLocale } from '@/composables/useLocale'
import { remote } from './store'
import HomeView from './views/HomeView.vue'
import ChatView from './views/ChatView.vue'
import CodeView from './views/CodeView.vue'

const { t, elementPlusLocale } = useLocale()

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
  if (state === 'reconnecting') return detail || t('mobile.app.reconnecting')
  if (state === 'error') return detail || t('mobile.app.error')
  if (state === 'connecting') return t('mobile.app.connecting')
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
  <!-- EP 自身文案（空态 / 分页等）的 locale 在根上注入：浮层虽 teleport 到 body，
       provide/inject 走组件实例树——与桌面 App.vue 同一做法 -->
  <el-config-provider :locale="elementPlusLocale">
  <div class="mobile-shell">
    <div v-if="banner" class="banner" :class="bannerKind">
      <span>{{ banner }}</span>
      <button
        v-if="remote.link.state === 'reconnecting'"
        type="button"
        class="banner-action"
        @click="remote.retryNow()"
      >
        {{ t('mobile.app.retryNow') }}
      </button>
    </div>

    <div v-if="fatal" class="fatal">
      <p class="fatal-title">{{ t('mobile.app.fatalTitle') }}</p>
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
          <p class="placeholder-title">{{ t('mobile.app.placeholderTitle') }}</p>
          <p class="placeholder-hint">{{ t('mobile.app.placeholderHint') }}</p>
        </div>
        <HomeView v-else @open="(id: string) => (currentTab = id)" />
      </main>
    </div>
  </div>
  </el-config-provider>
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
}

.banner {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-3;
  font-size: $fs-xs;
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-secondary);

  &.error {
    background: var(--danger-subtle);
    color: var(--danger);
  }
}

.banner-action {
  border: 0;
  background: none;
  color: var(--accent);
  font-size: $fs-xs;
  cursor: pointer;
  padding: 0 $space-1;
}

.fatal {
  padding: $space-6 $space-4;
  text-align: center;
}

.fatal-title {
  margin: 0 0 $space-2;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--danger);
}

.fatal-detail {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.body {
  flex: 1;
  min-height: 0;
  display: flex;
}

.pane {
  min-width: 0;
  min-height: 0;
}

.pane-list {
  flex: 0 0 300px;
  border-right: 1px solid var(--border-subtle);
  overflow-y: auto;
}

.pane-main {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.placeholder {
  margin: auto;
  max-width: 26em;
  padding: $space-6 $space-4;
  text-align: center;
  color: var(--text-tertiary);
}

.placeholder-title {
  margin: 0 0 $space-2;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-secondary);
}

.placeholder-hint {
  margin: 0;
  font-size: $fs-sm;
  line-height: 1.6;
}
</style>
