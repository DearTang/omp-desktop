/**
 * 字号快捷键的执行体：按焦点分流到主界面字号或终端字号，并给出 toast 反馈。
 *
 * 从 App.vue 抽出来是为了能单独挂载测试——App.vue 根上挂着 Tauri 桥、异步壳层与
 * 窗口判定，直接挂载成本极高，而「按一下到底改的是哪边、提示报的是哪个值」恰恰是
 * 最需要被测的分支。
 *
 * 两边的 clamp 各自复用既有口径（界面 12-18px 见 appearance.ts、终端 10-20px 见
 * useTerminalAppearance），不在这里另写一套边界。终端那条走 store 的
 * terminalFontSize，watchTerminalAppearance 会把变化实时应用到已开的 xterm 实例。
 */
import { useLocale } from '@/composables/useLocale'
import { toast } from '@/components/MyUI'
import { useGlobalStore } from '@/stores/modules/global'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { isTerminalTarget } from '@/config/shortcuts'
import { FONT_SIZE_DEFAULT_PX, FONT_SIZE_STEP_PX, fontScaleToPx, pxToFontScale } from '@/utils/appearance'
import { TERMINAL_FONT_SIZE_DEFAULT, clampTerminalFontSize } from '@/composables/useTerminalAppearance'

/**
 * 提示时长：字号是唯一「按一下看不出按没按对」的视口操作（连按到上限时界面不再
 * 变化，没有提示就不知道该不该继续按），所以每按一次都报当前值。时长压到 1.2s 并开
 * grouping——否则按住 Ctrl 连按会堆成一排，且顶到边界反复按同一值时能合并成一条。
 */
const HINT_DURATION_MS = 1200

export function useFontSizeShortcuts() {
  const { t } = useLocale()
  const globalStore = useGlobalStore()
  const ompSettings = useOmpSettingsStore()

  /** 步进：焦点在真终端里调终端字号，其余位置调界面文字 */
  function step(delta: number, target: EventTarget | null): void {
    if (isTerminalTarget(target)) {
      ompSettings.terminalFontSize = clampTerminalFontSize(ompSettings.terminalFontSize + delta)
      toast(t('omp.fontSizeTerminalChanged', { px: ompSettings.terminalFontSize }), {
        type: 'info',
        duration: HINT_DURATION_MS,
        grouping: true,
      })
      return
    }
    globalStore.uiFontScale = pxToFontScale(fontScaleToPx(globalStore.uiFontScale) + delta * FONT_SIZE_STEP_PX)
    toast(t('omp.fontSizeMainChanged', { px: fontScaleToPx(globalStore.uiFontScale) }), {
      type: 'info',
      duration: HINT_DURATION_MS,
      grouping: true,
    })
  }

  /** 复位：界面回 14px、终端回 13px，同样按焦点分流 */
  function reset(target: EventTarget | null): void {
    if (isTerminalTarget(target)) {
      ompSettings.terminalFontSize = TERMINAL_FONT_SIZE_DEFAULT
      toast(t('omp.fontSizeTerminalChanged', { px: ompSettings.terminalFontSize }), {
        type: 'success',
        duration: HINT_DURATION_MS,
        grouping: true,
      })
      return
    }
    globalStore.uiFontScale = pxToFontScale(FONT_SIZE_DEFAULT_PX)
    toast(t('omp.fontSizeMainChanged', { px: fontScaleToPx(globalStore.uiFontScale) }), {
      type: 'success',
      duration: HINT_DURATION_MS,
      grouping: true,
    })
  }

  return { step, reset }
}
