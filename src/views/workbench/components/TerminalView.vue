<script lang="ts">
// 实例序号放模块作用域：<script setup> 顶层每个实例都会重新执行，序号恒为 1，
// 旧实例卸载后看门狗补发的 pty-exit 就会打到重挂载后的新实例上
let ptySeq = 0
</script>

<script setup lang="ts">
/**
 * 单个本地终端面板：xterm.js 渲染 + Rust 侧 portable-pty 的真 PTY。
 * 输入/输出/尺寸变更均按 tabId 路由；组件卸载时关闭 PTY。
 * 由工作台底部 TerminalDock 挂载（独立终端页已移除）。
 *
 * 多终端（v1.xx 起）：Dock 常挂 + v-show 切换，非活动 tab 的 TerminalView 不卸载
 * （PTY 与 xterm 缓冲全保留），因此 props.tabId 在组件生命周期内稳定，
 * 可以作为 store 账本的键；PTY id 另加实例序号（见 ptyId）保证唯一。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { listenChannel } from '@/api/omp/bridge'
import { resizePty, sendPtyInput, startPty, stopPty } from '@/api/omp/commands'
import { logError, logInfo } from '@/services/logger'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { useGlobalStore } from '@/stores/modules/global'
import { terminalAppearanceOptions, watchTerminalAppearance } from '@/composables/useTerminalAppearance'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'

const props = defineProps<{
  tabId: string
  cwd: string
  /** 归属键（taskId / welcome:cwd）：PTY 账本按它归组，重挂载时找回自己的位置 */
  ownerKey: string
  active: boolean
  autoRun?: string
  autoRunToken?: number
}>()

const settings = useOmpSettingsStore()
const terminalStore = useOmpTerminalStore()
const globalStore = useGlobalStore()

const containerRef = ref<HTMLElement>()
const exitNote = ref('')

/**
 * 真正发给后端的 PTY id。
 *
 * 不能直接用 ptyId：它是 `${ownerKey}#${seq}`，而「刷新页面」不递增
 * seq —— 重挂载后的新实例会拿到与旧实例一模一样的 tabId。旧实例卸载时
 * 发的 stopPty 是异步的，后端看门狗稍后才补一条 pty-exit，这条事件会打到新实例
 * 上，把它的运行态清掉（顶栏绿点熄灭，终端也不再接收输入）。加实例序号后，
 * 旧实例的退出事件永远匹配不上新实例。
 *
 * store 账本的键是 props.tabId（稳定），不是这里的 ptyId。
 */
const ptyId: string = `${props.tabId}#${(ptySeq += 1)}`

let terminal: Terminal | null = null
let fitAddon: FitAddon | null = null
let resizeObserver: ResizeObserver | null = null
let appearanceWatcher: ReturnType<typeof watchTerminalAppearance> | null = null
let unlisteners: Array<() => void> = []
let autoRunTimer: ReturnType<typeof setTimeout> | null = null
let running = false
/**
 * 本实例是否已经收到过 pty-exit。
 * 退出监听先于 startPty 注册，而后端看门狗线程在 spawn 后立刻 try_wait、
 * 首轮不 sleep：shell 秒退（配置错、wrapper 脚本直接返回）时，退出事件完全可能
 * 排在 startPty 的响应之前送达。那一刻 markExited 是空操作（还没登记），
 * 紧接着的 markRunning 就会把一个已经死掉的 PTY 登记成「运行中」，
 * 顶栏的绿点此后再也灭不掉。没有这道闩锁，唯一解法是关掉面板重开。
 */
let exitSeen = false

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function logPtyError(action: string, error: unknown): void {
  logError('terminal', 'PTY 操作失败', { tabId: props.tabId, ptyId, action, message: error instanceof Error ? error.message : String(error) })
}

/**
 * 一次 ResizeObserver 可能连发多次（拖拽调高时每帧都在变），xterm 的 fit 是
 * 重布局：合并到下一帧只跑一次，拖拽才不会发飘。
 */
let fitFrame: number | null = null

function scheduleFit(): void {
  if (fitFrame !== null) return
  fitFrame = requestAnimationFrame(() => {
    fitFrame = null
    fitTerminal()
  })
}

/** 上次同步给后端的行列：拖拽高度时列数常常不变，不必每次都发 resize IPC */
let syncedCols = 0
let syncedRows = 0

function fitTerminal() {
  // 隐藏 tab 的容器尺寸为 0：fit 必抛错（还会刷错误日志），也不该占后端 IPC
  if (!terminal || !fitAddon || !containerRef.value || !props.active) return
  try {
    fitAddon.fit()
  } catch (error) {
    // 容器尺寸为 0 时 fit 会抛错，忽略等下次
    logPtyError('fit', error)
    return
  }
  if (running && (terminal.cols !== syncedCols || terminal.rows !== syncedRows)) {
    syncedCols = terminal.cols
    syncedRows = terminal.rows
    void resizePty(ptyId, terminal.cols, terminal.rows).catch((error) => logPtyError('resize', error))
  }
}

/**
 * PTY 输出合并队列：Rust 每读 8KB 就发一帧，构建 / 安装类密集输出时每秒几十上百帧。
 * 每帧一次 terminal.write 会重复触发解析与重排；按 16ms 合并成一次写入，
 * 单次积压超过 256KB 立即冲刷，避免后台窗口（rAF/定时器被节流）内存堆积。
 */
const OUTPUT_FLUSH_MS = 16
const OUTPUT_FLUSH_BYTES = 256 * 1024
let outputQueue: Uint8Array[] = []
let outputBytes = 0
let outputTimer: ReturnType<typeof setTimeout> | null = null

function flushOutput(): void {
  if (outputTimer !== null) {
    clearTimeout(outputTimer)
    outputTimer = null
  }
  if (!terminal || outputQueue.length === 0) return
  const chunks = outputQueue
  outputQueue = []
  outputBytes = 0
  if (chunks.length === 1) {
    terminal.write(chunks[0])
    return
  }
  const merged = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  terminal.write(merged)
}

function enqueueOutput(chunk: Uint8Array): void {
  outputQueue.push(chunk)
  outputBytes += chunk.length
  if (outputBytes >= OUTPUT_FLUSH_BYTES) {
    flushOutput()
    return
  }
  outputTimer ??= setTimeout(flushOutput, OUTPUT_FLUSH_MS)
}

/** 卸载标志：onMounted 里有多个 await（动态 import 秒级冷加载），期间被卸载时
 * onBeforeUnmount 先跑（此刻资源都还没建、全部空跳），初始化恢复后必须检查它，
 * 否则 xterm/监听/PTY 进程会在无人管理下全部泄漏（孤儿终端进程） */
let disposed = false

/** 回收已创建的资源（卸载与初始化竞态两条路径共用） */
function teardown(): void {
  if (autoRunTimer) {
    clearTimeout(autoRunTimer)
    autoRunTimer = null
  }
  if (fitFrame !== null) {
    cancelAnimationFrame(fitFrame)
    fitFrame = null
  }
  outputQueue = []
  outputBytes = 0
  if (outputTimer !== null) {
    clearTimeout(outputTimer)
    outputTimer = null
  }
  appearanceWatcher?.()
  appearanceWatcher = null
  for (const off of unlisteners) off()
  unlisteners = []
  resizeObserver?.disconnect()
  resizeObserver = null
  if (running) void stopPty(ptyId).catch((error) => logPtyError('stop', error))
  running = false
  // 组件内的 running 只是给 resizePty/stopPty 兜底的局部量，外部看不见；
  // 顶栏终端按钮的运行态走 store，这里同步销账，否则卸载后按钮会一直亮着「运行中」
  terminalStore.markExited(props.tabId)
  terminal?.dispose()
  terminal = null
}

onMounted(async () => {
  if (!containerRef.value) return
  const [{ Terminal: XTermConstructor }, { FitAddon: FitAddonConstructor }, { WebLinksAddon }] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-web-links'),
  ])
  if (disposed) return
  await import('@xterm/xterm/css/xterm.css')
  if (disposed) return

  terminal = new XTermConstructor(terminalAppearanceOptions(settings, globalStore.isDark))
  fitAddon = new FitAddonConstructor()
  terminal.loadAddon(fitAddon)
  terminal.loadAddon(new WebLinksAddon())
  terminal.open(containerRef.value)
  fitTerminal()

  // 美化设置（主题/字体/光标/透明度等）变更实时重涂，无需新开终端
  appearanceWatcher = watchTerminalAppearance(
    settings,
    () => globalStore.isDark,
    (instance) => {
      Object.assign(instance.options, terminalAppearanceOptions(settings, globalStore.isDark))
      fitTerminal()
    },
    () => terminal,
  )

  terminal.onData((data) => {
    if (running) void sendPtyInput(ptyId, data).catch((error) => logPtyError('input', error))
  })

  resizeObserver = new ResizeObserver(() => scheduleFit())
  resizeObserver.observe(containerRef.value)

  const offOutput = await listenChannel('pty-output', (payload) => {
    if (payload.tabId !== ptyId || !terminal) return
    enqueueOutput(decodeBase64(String(payload.data ?? '')))
  })
  if (disposed) {
    offOutput()
    teardown()
    return
  }
  const offExit = await listenChannel('pty-exit', (payload) => {
    if (payload.tabId !== ptyId) return
    exitSeen = true
    running = false
    terminalStore.markExited(props.tabId)
    // 先把排队中的输出写进终端，退出提示才不会插在它们前面
    flushOutput()
    exitNote.value = '\r\n\x1b[2m[进程已退出]\x1b[0m\r\n'
    terminal?.write(exitNote.value)
  })
  if (disposed) {
    offOutput()
    offExit()
    teardown()
    return
  }
  unlisteners = [offOutput, offExit]

  const startedAt = performance.now()
  // 先定格启动尺寸：await 期间 fit 可能已改过 cols/rows，后端拿到的却是这里发出去的值
  const startCols = terminal.cols
  const startRows = terminal.rows
  try {
    await startPty({
      tabId: ptyId,
      cwd: props.cwd || undefined,
      shellPath: settings.terminalShell || undefined,
      cols: startCols,
      rows: startRows,
    })
    if (disposed) {
      void stopPty(ptyId).catch((error) => logPtyError('stop', error))
      return
    }
    // 进程可能已经退出了（见 exitSeen）：再登记就是一颗永远灭不掉的假绿点
    if (exitSeen) return
    running = true
    terminalStore.markRunning(props.tabId, props.cwd, props.ownerKey)
    // 记下 startPty 用的行列：随后的 fit 若没改变行列就不必再发 resize
    syncedCols = startCols
    syncedRows = startRows
    // 只有当前活动 tab 才抢焦点：后台 tab 的 shell 起来时不该把键盘焦点从用户手里夺走
    if (props.active) terminal.focus()
    scheduleAutoRun()
    logInfo('terminal', 'PTY 启动成功', { tabId: props.tabId, ptyId, durationMs: Math.round(performance.now() - startedAt) })
  } catch (error) {
    logPtyError('start', error)
    terminal.write(`\r\n\x1b[31m${error instanceof Error ? error.message : 'PTY 启动失败'}\x1b[0m\r\n`)
  }
})

/** 引导命令（如 omp 安装/更新）：等 shell 出现提示符后写入并回车，由 PTY 回显。
 *  两条布防路径（watch immediate 与 onMounted 起完 PTY）都会调到这里，不清旧
 *  定时器的话热缓存下两条都到期，安装/更新类引导命令会跑两遍。 */
function scheduleAutoRun() {
  const command = props.autoRun?.trim()
  if (!command) return
  if (autoRunTimer !== null) clearTimeout(autoRunTimer)
  autoRunTimer = setTimeout(() => {
    autoRunTimer = null
    if (running) void sendPtyInput(ptyId, `${command}\r`).catch((error) => logPtyError('input', error))
  }, 800)
}

// 激活时重新 fit（v-show 切换后容器尺寸变化）；先把隐藏期间积压的输出落地
watch(
  () => props.active,
  (active) => {
    if (!active) return
    flushOutput()
    fitTerminal()
  },
)

// auto-run 可能在 PTY 起来之后才送达（面板已开着时设置页写入引导命令，
// 投递条件：token 变（父级每次取到命令都自增，所以重复的同一串命令也能再次投递）
// 或 autoRun 从空变成有值。Dock 常挂后 TerminalView 不再因切 tab 重挂，
// 这条 watch 主要兜「面板开着时命令后到」一种情形）。
watch(
  [() => props.autoRunToken, () => props.autoRun],
  ([token, command], [prevToken]) => {
    if (!command) return
    if (token === prevToken) return
    if (autoRunTimer !== null) clearTimeout(autoRunTimer)
    scheduleAutoRun()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  disposed = true
  teardown()
})
</script>

<template>
  <div ref="containerRef" class="terminal-view" />
</template>

<style scoped lang="scss">
.terminal-view {
  height: 100%;
  width: 100%;
  min-height: 0;
  /* 内边距对齐消息区（$space-4 的正文档降一档，终端是密集小字不需要那么宽） */
  padding: $space-2 $space-3;
  /* 容器与 xterm 视口默认透明，让外层 TerminalDock 的毛玻璃背景直接透出 */
  background: transparent;

  :deep(.xterm) {
    background: transparent;
  }

  /* 滚动条与会话区同族细槽：默认样式在玻璃底上是一条亮灰实条 */
  :deep(.xterm .xterm-viewport) {
    background-color: transparent;
    scrollbar-width: thin;
    scrollbar-color: var(--border-strong) transparent;
  }

  :deep(.xterm .xterm-viewport::-webkit-scrollbar) {
    width: 6px;
  }

  :deep(.xterm .xterm-viewport::-webkit-scrollbar-thumb) {
    border-radius: $radius-full;
    background: var(--border-strong);
  }

  :deep(.xterm .xterm-viewport::-webkit-scrollbar-track) {
    background: transparent;
  }
}
</style>
