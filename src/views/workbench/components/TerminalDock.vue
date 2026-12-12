<script setup lang="ts">
/**
 * 工作台底部终端面板：多终端 tab + 内嵌真 PTY 终端（TerminalView）。
 *
 * - 面板**常挂**（外层 v-show 开关）：关面板只收起，非活动 tab 的 TerminalView 不卸载，
 *   PTY 与 xterm 滚动缓冲全部保留，重开面板原样看到还在跑的多终端；
 * - 每个 tab 一个独立 TerminalView，按 active 切换（v-show 显隐，fit 由 active watch 触发）；
 * - cwd 在打开 tab 时定格，不随后续切项目变化；「+」用当前项目路径新建；
 * - 归属 ownerKey：会话态 = taskId，欢迎态 = `welcome:${cwd}`。面板只显示当前归属的 tab，
 *   其他会话的 tab 保持挂载隐藏（输出不丢）；
 * - 设置页「在终端执行」引导经 omp-terminal store 传入待执行命令，打开即自动运行；
 * - 顶部上沿可拖拽调整高度（持久化在 omp-settings.terminalDockHeight）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyTooltip } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import TerminalView from './TerminalView.vue'

const props = defineProps<{ cwd: string; ownerKey: string }>()

const { t } = useLocale()
const settings = useOmpSettingsStore()
const terminalStore = useOmpTerminalStore()

const DOCK_MIN_HEIGHT = 160
const DOCK_MAX_HEIGHT = 640

/** 当前归属名下的 tab（面板只显示这些；别处的 tab 挂载隐藏着保输出） */
const visibleTabs = computed(() => terminalStore.tabsOfOwner(props.ownerKey))
const activeTabId = computed(() => terminalStore.activeTabOfOwner(props.ownerKey))
/** 当前归属名下运行中的 PTY 数量：不与别处隐藏会话的运行态串账 */
const ownerRunningCount = computed(() => terminalStore.runningCountOfOwner(props.ownerKey))

/**
 * 引导命令与它的目标 tab。保持到下一次取命令或切归属才清：新挂载的
 * TerminalView 要等 PTY 起来后才读 props.autoRun，提前清掉命令就送不到。
 */
const autoRun = ref('')
/**
 * 每次取到命令递增。
 *
 * 只靠 autoRun 的字符串变化投递是不够的：连续两次 openWith 同一串命令
 * （比如重复点「更新 omp」）时赋值相同 → ref 不变 → TerminalView 的 watch 不跑
 * → 第二次命令被静默吞掉，用户看到「点了没反应」。序号保证每次取到都会投递。
 */
const autoRunToken = ref(0)
/** 引导命令要投递给哪个 tab（取到命令时定格为当时的活动 tab） */
const autoRunTabId = ref('')

/** 取一次待执行命令（打开面板时、或面板已开着时设置页又写入时） */
function takeCommand(): void {
  const command = terminalStore.consumeCommand()
  if (!command) return
  // 定格目标 tab：投递时它可能已不是活动 tab（用户连点了两次），
  // 投给「当时活动的那个」才不会插进一个用户看不见的 tab。
  autoRunTabId.value = activeTabId.value ?? visibleTabs.value[0]?.id ?? ''
  if (!autoRunTabId.value) return
  autoRun.value = command
  autoRunToken.value += 1
}

onMounted(takeCommand)

// 面板已开着时 openWith 不新建会话（那会丢滚动历史），
// 命令改为经 prop 变化投递给已有的 TerminalView —— 少了这个 watch 命令会被静默丢弃
watch(
  () => terminalStore.pendingCommand,
  (command) => {
    if (command) takeCommand()
  },
)

/** 单 tab 的运行态（顶栏绿点的 tab 级呈现） */
function isTabRunning(tabId: string): boolean {
  return Boolean(terminalStore.runningTabs[tabId])
}

/** 目录名（tab 标题与头部提示共用）：取路径最后一段 */
function dirName(path: string): string {
  const normalized = (path || '').replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.split('/').filter(Boolean).pop() || t('omp.noWorkspace')
}

/** tab 标题：目录名；同归属下有同名 tab 时按同名内的次序补序号区分 */
function tabLabel(tabId: string): string {
  const tab = terminalStore.tabs.find((item) => item.id === tabId)
  const name = dirName(tab?.cwd ?? '')
  const twins = visibleTabs.value.filter((item) => dirName(item.cwd) === name)
  return twins.length > 1 ? `${name} ${twins.findIndex((item) => item.id === tabId) + 1}` : name
}

/** 切换活动 tab（点击与键盘回车 / 空格共用） */
function activateTab(tabId: string): void {
  terminalStore.activeByOwner = { ...terminalStore.activeByOwner, [props.ownerKey]: tabId }
}

/** 头部路径提示：当前项目目录名（与 tab 同名但不带序号） */
const cwdLabel = computed(() => dirName(props.cwd))

/** tab 的可访问名与悬停提示 */
function tabTitle(tabId: string): string {
  const tab = terminalStore.tabs.find((item) => item.id === tabId)
  return tab?.cwd || props.cwd || ''
}

/** 切归属（切会话 / 回欢迎态）：旧命令不再投递，活动 tab 由 store 记住 */
watch(
  () => props.ownerKey,
  () => {
    autoRun.value = ''
    autoRunTabId.value = ''
  },
)

/* ---------- 拖拽上沿调整高度 ---------- */

const resizing = ref(false)
/** 拖拽中的解绑函数：重入前先解掉上一次，避免两套监听同时改高度 */
let stopResize: (() => void) | null = null

function startResize(event: MouseEvent) {
  stopResize?.()
  const startY = event.clientY
  const startHeight = settings.terminalDockHeight
  resizing.value = true

  const onMove = (moveEvent: MouseEvent) => {
    const next = startHeight + (startY - moveEvent.clientY)
    settings.terminalDockHeight = Math.min(DOCK_MAX_HEIGHT, Math.max(DOCK_MIN_HEIGHT, next))
  }
  const onUp = () => {
    resizing.value = false
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    stopResize = null
  }

  stopResize = onUp
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  // 指针在窗口外松开时 mouseup 会丢，blur 兜底解绑
  window.addEventListener('blur', onUp, { once: true })
}

onBeforeUnmount(() => {
  stopResize?.()
  stopResize = null
})
</script>

<template>
  <section class="terminal-dock" :class="{ resizing }" :style="{ height: `${settings.terminalDockHeight}px` }">
    <div
      class="dock-resizer"
      role="separator"
      aria-orientation="horizontal"
      :aria-label="t('omp.terminalDockResize')"
      @mousedown.prevent="startResize"
    />
    <header class="dock-header">
      <MyIcon name="Terminal" class="dock-icon" />
      <span class="dock-title">{{ t('omp.terminal') }}</span>
      <span class="dock-path" :title="cwd">{{ cwdLabel }}</span>
      <span v-if="ownerRunningCount > 0" class="dock-running">
        <span class="dock-running-dot" aria-hidden="true" />
        {{ t('omp.terminalRunningBadge') }}
      </span>
      <span class="dock-flex" />
      <MyTooltip :content="t('omp.terminalNewTab')" placement="top">
        <button type="button" class="dock-btn" :aria-label="t('omp.terminalNewTab')" @click="terminalStore.addTab(ownerKey, cwd)">
          <MyIcon name="Plus" />
        </button>
      </MyTooltip>
      <MyTooltip :content="t('omp.closeTerminal')" placement="top">
        <button type="button" class="dock-btn" :aria-label="t('omp.closeTerminal')" @click="terminalStore.close()">
          <MyIcon name="ArrowDown" />
        </button>
      </MyTooltip>
    </header>
    <!-- tab 栏：当前归属名下的终端。点 × 只关这一个 tab（PTY 随之回收），
         别处的 tab 不显示但保持挂载隐藏，输出不丢 -->
    <div v-if="visibleTabs.length" class="dock-tabs" role="tablist" :aria-label="t('omp.terminal')">
      <div
        v-for="tab in visibleTabs"
        :key="tab.id"
        class="dock-tab"
        :class="{ 'is-active': tab.id === activeTabId, 'is-running': isTabRunning(tab.id) }"
        role="tab"
        tabindex="0"
        :aria-selected="tab.id === activeTabId"
        :title="tabTitle(tab.id)"
        @click="activateTab(tab.id)"
        @keydown.enter.prevent="activateTab(tab.id)"
        @keydown.space.prevent="activateTab(tab.id)"
      >
        <span v-if="isTabRunning(tab.id)" class="dock-tab-dot" aria-hidden="true" />
        <span class="dock-tab-label">{{ tabLabel(tab.id) }}</span>
        <button
          type="button"
          class="dock-tab-close"
          :aria-label="t('omp.terminalCloseTab')"
          @click.stop="terminalStore.closeTab(tab.id)"
        >
          <MyIcon name="Close" />
        </button>
      </div>
    </div>
    <div class="dock-body">
      <!-- 全部 tab 常挂：非活动的 v-show 隐藏（PTY 与 xterm 缓冲保留）。
           引导命令只绑给定格的目标 tab，其余实例不收到。 -->
      <TerminalView
        v-for="tab in terminalStore.tabs"
        v-show="tab.ownerKey === ownerKey && tab.id === activeTabId"
        :key="tab.id"
        :tab-id="tab.id"
        :cwd="tab.cwd"
        :owner-key="tab.ownerKey"
        :active="terminalStore.open && tab.ownerKey === ownerKey && tab.id === activeTabId"
        :auto-run="tab.id === autoRunTabId ? autoRun : ''"
        :auto-run-token="tab.id === autoRunTabId ? autoRunToken : 0"
      />
    </div>
  </section>
</template>

<style scoped lang="scss">
.terminal-dock {
  box-sizing: border-box;
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  /* 外框保持与主/副窗口同族的半透明透出底（不加 backdrop-filter），
     宽度与外边距由宿主（workbench/index.vue）按主/副窗口状态统一对齐；
     毛玻璃只落到下方 .dock-body 终端展示窗口本身，与主窗口内嵌输入卡同构。 */
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
  box-shadow: var(--glass-highlight), var(--shadow-sm);
  overflow: hidden;

  /* 拖拽时禁止面板内选中/输入干扰 */
  &.resizing {
    user-select: none;
  }
}

.dock-resizer {
  position: absolute;
  /* 贴着卡片上沿内侧：卡片有 overflow:hidden（圆角裁切 xterm），
     放到边界外会被裁掉，只剩几像素热区 */
  top: 0;
  left: 0;
  right: 0;
  height: 5px;
  cursor: row-resize;
  background: transparent;
  z-index: 2;

  &:hover {
    background: var(--accent-subtle);
  }
}

.dock-header {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  height: 30px;
  padding: 0 $space-3;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.dock-icon {
  display: inline-flex;
  color: var(--text-disabled);
}

.dock-title {
  font-weight: 600;
  color: var(--text-secondary);
}

.dock-path {
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  color: var(--text-disabled);
}

.dock-flex {
  flex: 1;
}

/* 终端运行态：PTY 活着时头部挂一枚绿点胶囊。点开面板后这是「还在跑」的唯一确认，
   否则用户看到的面板和已退出的面板长得一模一样（退出只在终端滚屏里留了一行字）。 */
.dock-running {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: $radius-full;
  background: var(--surface-translucent-hover);
  color: var(--success);
  font-size: 10px;
  line-height: 1.4;
  user-select: none;
}

.dock-running-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 0 5px currentColor;
}

/* tab 栏：胶囊 chip 与会话区快捷 chip 同族，去掉分隔线让玻璃卡整体连成一片 */
.dock-tabs {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 $space-3 $space-1;
  overflow-x: auto;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.dock-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  max-width: 180px;
  height: 22px;
  padding: 0 $space-2;
  border: none;
  border-radius: $radius-full;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;
  user-select: none;
  transition: background-color 0.15s ease, color 0.15s ease;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-secondary);
  }

  &.is-active {
    background: var(--accent-subtle);
    color: var(--text-primary);
    box-shadow: inset 0 0 0 1px var(--glass-border-strong);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.dock-tab-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--success);
  box-shadow: 0 0 5px var(--success);
}

.dock-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  font-size: $fs-xs;
}

.dock-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-disabled);
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }
}

.dock-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 终端展示窗口：与主窗口内的输入卡（ComposerBar）同款毛玻璃内卡，
   留出左右下外边距与外层透明壳区分层级。 */
.dock-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  margin: 0 $space-2 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--glass-bg-float);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-sm);
}
</style>
