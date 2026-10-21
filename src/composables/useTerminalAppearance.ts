/**
 * 终端外观共享逻辑：把「美化设置 → xterm 运行期选项」的映射收敛到一处，
 * 真实终端（TerminalView）与设置页预览共用，保证所见即所得。
 */
import { watch, type WatchHandle } from 'vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { resolveTerminalTheme, type TerminalCursorStyle } from '@/config/terminalThemes'
import type { Terminal } from '@xterm/xterm'

/** xterm 构造参数（美化相关子集）：allowTransparency 常开以支持运行期背景透明 */
export function terminalAppearanceOptions(settings: ReturnType<typeof useOmpSettingsStore>, isDark: boolean) {
  const styles = getComputedStyle(document.documentElement)
  return {
    fontFamily: settings.terminalFontFamily || undefined,
    fontSize: settings.terminalFontSize,
    lineHeight: settings.terminalLineHeight,
    letterSpacing: settings.terminalLetterSpacing,
    scrollback: settings.terminalScrollback,
    cursorBlink: settings.terminalCursorBlink,
    cursorStyle: settings.terminalCursorStyle as TerminalCursorStyle,
    allowTransparency: true,
    theme: resolveTerminalTheme(settings.terminalTheme, isDark, styles, settings.terminalBgOpacity),
  }
}

/**
 * 订阅美化设置变化并实时应用到已创建的 xterm 实例。
 * 返回取消函数；浅比较 watcher 源，任一字段变化即整体重涂。
 */
export function watchTerminalAppearance(settings: ReturnType<typeof useOmpSettingsStore>, isDarkSource: () => boolean, apply: (terminal: Terminal) => void, terminal: () => Terminal | null): WatchHandle {
  return watch(
    () => [
      settings.terminalTheme,
      settings.terminalFontFamily,
      settings.terminalFontSize,
      settings.terminalLineHeight,
      settings.terminalLetterSpacing,
      settings.terminalBgOpacity,
      settings.terminalCursorStyle,
      settings.terminalCursorBlink,
      settings.terminalScrollback,
      isDarkSource(),
    ],
    () => {
      const instance = terminal()
      if (instance) apply(instance)
    },
  )
}
