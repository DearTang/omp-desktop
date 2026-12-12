<script setup lang="ts">
/**
 * 终端美化实时预览：无 PTY 的迷你 xterm，写入一段 ANSI 样例，
 * 外观设置（主题/字体/光标/透明度）变化即时重涂，与真实终端共用同一套映射。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useGlobalStore } from '@/stores/modules/global'
import { terminalAppearanceOptions, watchTerminalAppearance } from '@/composables/useTerminalAppearance'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'

const settings = useOmpSettingsStore()
const globalStore = useGlobalStore()

const containerRef = ref<HTMLElement>()

let terminal: Terminal | null = null
let fitAddon: FitAddon | null = null
let resizeObserver: ResizeObserver | null = null
let appearanceWatcher: ReturnType<typeof watchTerminalAppearance> | null = null
let disposed = false

onMounted(async () => {
  if (!containerRef.value) return
  const [{ Terminal: XTermConstructor }, { FitAddon: FitAddonConstructor }] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
  ])
  await import('@xterm/xterm/css/xterm.css')
  if (disposed) return

  terminal = new XTermConstructor({ ...terminalAppearanceOptions(settings, globalStore.isDark), disableStdin: true })
  fitAddon = new FitAddonConstructor()
  terminal.loadAddon(fitAddon)
  terminal.open(containerRef.value)
  fitAddon.fit()

  appearanceWatcher = watchTerminalAppearance(
    settings,
    () => globalStore.isDark,
    (instance) => {
      Object.assign(instance.options, terminalAppearanceOptions(settings, globalStore.isDark))
      try {
        fitAddon?.fit()
      } catch {
        /* 容器尺寸为 0 时忽略 */
      }
    },
    () => terminal,
  )

  writeSample()
  resizeObserver = new ResizeObserver(() => {
    try {
      fitAddon?.fit()
    } catch {
      /* 忽略零尺寸 */
    }
  })
  resizeObserver.observe(containerRef.value)
})

/** ANSI 样例：标题/命令/16 色/字形/光标停在提示符后 */
function writeSample() {
  if (!terminal) return
  terminal.writeln('\x1b[1;36m  OMP Desktop · 终端美化预览\x1b[0m')
  terminal.writeln('')
  terminal.writeln('\x1b[2m$ \x1b[0m\x1b[32momp --version\x1b[0m')
  terminal.writeln('omp v18.1.20 · engine ok')
  terminal.writeln('')
  terminal.writeln(
    '\x1b[31m■ \x1b[32m■ \x1b[33m■ \x1b[34m■ \x1b[35m■ \x1b[36m■ \x1b[37m■ \x1b[90m■ \x1b[91m■ \x1b[92m■ \x1b[93m■ \x1b[94m■ \x1b[95m■ \x1b[96m■ \x1b[97m■\x1b[0m',
  )
  terminal.writeln('')
  terminal.writeln('\x1b[1m粗体\x1b[0m · \x1b[2m暗淡\x1b[0m · \x1b[3m斜体\x1b[0m · \x1b[4m下划线\x1b[0m · \x1b[7m反色\x1b[0m')
  terminal.write('\x1b[2m$\x1b[0m ')
}

onBeforeUnmount(() => {
  disposed = true
  appearanceWatcher?.()
  appearanceWatcher = null
  resizeObserver?.disconnect()
  resizeObserver = null
  terminal?.dispose()
  terminal = null
})
</script>

<template>
  <div class="terminal-preview">
    <div ref="containerRef" class="terminal-preview-surface" />
  </div>
</template>

<style scoped lang="scss">
.terminal-preview {
  border: 1px solid var(--glass-border);
  border-radius: $radius-md;
  background: var(--glass-bg-float);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  overflow: hidden;
}

.terminal-preview-surface {
  height: 168px;
  padding: $space-2;
}
</style>
