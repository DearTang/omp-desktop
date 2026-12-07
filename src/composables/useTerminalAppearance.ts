/**
 * 终端外观共享逻辑：把「美化设置 → xterm 运行期选项」的映射收敛到一处，
 * 真实终端（TerminalView）与设置页预览共用，保证所见即所得。
 */
import { watch, type WatchHandle } from 'vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { resolveTerminalTheme, type TerminalCursorStyle } from '@/config/terminalThemes'
import type { Terminal } from '@xterm/xterm'

/**
 * 终端字号区间与默认值。
 *
 * 抽成常量是因为有两处消费：设置页滑杆与 Ctrl +/- 快捷键。两边各写一份字面量，
 * 改了一处另一处就会静默漂移（快捷键能把字号推到滑杆上限之外）。
 */
export const TERMINAL_FONT_SIZE_MIN = 10
export const TERMINAL_FONT_SIZE_MAX = 20
export const TERMINAL_FONT_SIZE_DEFAULT = 13

/** 夹取到合法区间（持久化数据可能被外部改写） */
export function clampTerminalFontSize(value: number): number {
  if (!Number.isFinite(value)) return TERMINAL_FONT_SIZE_DEFAULT
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(value)))
}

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
    // post：主题明暗是通过 <html> 的 class 落地的，pre 阶段读到的仍是上一套 CSS 变量
    // （切到暗色却取到浅色表面色，终端背景反着变）。等 DOM 更新后再重涂。
    { flush: 'post' },
  )
}
