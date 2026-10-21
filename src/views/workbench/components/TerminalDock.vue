<script setup lang="ts">
/**
 * 工作台底部终端面板：内嵌真 PTY 终端（TerminalView），不再跳独立终端页。
 *
 * - cwd 默认当前项目路径，切换项目时自动重建会话（key 变化 → 重新挂载 PTY）；
 * - 顶部上沿可拖拽调整高度（持久化在 omp-settings.terminalDockHeight）；
 * - 设置页「在终端执行」引导经 omp-terminal store 传入待执行命令，打开即自动运行。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyTooltip } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import TerminalView from './TerminalView.vue'

const props = defineProps<{ cwd: string }>()

const { t } = useLocale()
const settings = useOmpSettingsStore()
const terminalStore = useOmpTerminalStore()

const DOCK_MIN_HEIGHT = 160
const DOCK_MAX_HEIGHT = 640

/** 引导命令消费一次即清空，避免项目切换重建终端时重复执行 */
const autoRun = ref('')
/**
 * 每次取到命令递增。
 *
 * 只靠 autoRun 的字符串变化投递是不够的：连续两次 openWith 同一串命令
 * （比如重复点「更新 omp」）时赋值相同 → ref 不变 → TerminalView 的 watch 不跑
 * → 第二次命令被静默吞掉，用户看到「点了没反应」。序号保证每次取到都会投递。
 */
const autoRunToken = ref(0)

/** cwd / 会话序号变化都换 key：切项目即换终端会话 */
const terminalKey = computed(() => `${terminalStore.sessionKey}:${props.cwd || 'default'}`)

const cwdLabel = computed(() => {
  const normalized = (props.cwd || '').replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.split('/').filter(Boolean).pop() || t('omp.noWorkspace')
})

/** 取一次待执行命令（打开面板时、或面板已开着时设置页又写入时） */
function takeCommand(): void {
  const command = terminalStore.consumeCommand()
  if (command) {
    autoRun.value = command
    autoRunToken.value += 1
  }
}

onMounted(takeCommand)

// 面板已开着时 openWith 不再重建会话（那会丢滚动历史），
// 命令改为经 prop 变化投递给已有的 TerminalView —— 少了这个 watch 命令会被静默丢弃
watch(
  () => terminalStore.pendingCommand,
  (command) => {
    if (command) takeCommand()
  },
)

/**
 * 引导命令只该在拿到它的那次会话里跑一次。
 * `terminalKey` 变化（切项目 / sessionKey 自增）会让 TerminalView 重新挂载，
 * 带着仍然非空的 auto-run 再执行一遍 omp 安装/更新命令 —— 与本文件第 25 行的约定矛盾。
 * 但 store 里还挂着未取走的命令时不能清：那份是刚到达的，清掉就永远送不出去了。
 */
watch(terminalKey, () => {
  if (!terminalStore.pendingCommand) autoRun.value = ''
})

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
      <span v-if="terminalStore.runningCount > 0" class="dock-running">
        <span class="dock-running-dot" aria-hidden="true" />
        {{ t('omp.terminalRunningBadge') }}
      </span>
      <span class="dock-flex" />
      <MyTooltip :content="t('omp.closeTerminal')" placement="top">
        <button type="button" class="dock-btn" @click="terminalStore.close()">
          <MyIcon name="Close" />
        </button>
      </MyTooltip>
    </header>
    <div class="dock-body">
      <TerminalView
      :key="terminalKey"
      :tab-id="terminalKey"
      :cwd="cwd"
      :active="true"
      :auto-run="autoRun"
      :auto-run-token="autoRunToken"
    />
    </div>
  </section>
</template>

<style scoped lang="scss">
.terminal-dock {
  position: relative;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);

  /* 拖拽时禁止面板内选中/输入干扰 */
  &.resizing {
    user-select: none;
  }
}

.dock-resizer {
  position: absolute;
  top: -2px;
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
  border-bottom: 1px solid var(--border-subtle);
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
  background: var(--bg-elevated);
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
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.dock-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
</style>
