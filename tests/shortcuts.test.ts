import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  SHORTCUT_DEFS,
  bindingFromEvent,
  bindingSignature,
  effectiveBinding,
  findBindingConflict,
  formatBinding,
  isBindingCustom,
  isEditableTarget,
  isMacPlatform,
  isTerminalTarget,
  isValidBinding,
  matchBinding,
  parseBinding,
  type ShortcutBindings,
} from '@/config/shortcuts'
import {
  installShortcuts,
  registerShortcutHandler,
  uninstallShortcuts,
} from '@/composables/useShortcuts'
import zh from '@/languages/modules/zh'
import en from '@/languages/modules/en'

/**
 * 快捷键注册表：解析 / 匹配 / 录制 / 冲突四类纯函数 + 分发接线 + 落点契约。
 *
 * 守护的重点是「改键不能把快捷键改坏」：
 *  - Ctrl 与 ⌘ 归一到同一个 mod，同一份绑定跨平台可用；
 *  - `+` 与 `=` 视为同一个键（美式键盘上 + 是 Shift+=），否则改键后匹配不上；
 *  - 主修饰键互斥相等，避免 mac 上 Ctrl+⌘+K 同时命中两条；
 *  - 应用级快捷键必须带 Ctrl/⌘，否则打字场景必然误触；
 *  - 焦点在终端时 Ctrl+- 必须被我们吃掉（capture 阶段 preventDefault），
 *    否则 xterm 会把它当控制字符投递给 PTY。
 */

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

/** 造一个按键事件（happy-dom 下 dispatch 到具体元素可带上 target） */
function keyEvent(init: KeyboardEventInit, target?: HTMLElement): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  ;(target ?? window).dispatchEvent(event)
  return event
}

describe('按键序列解析', () => {
  it('接受合法序列', () => {
    expect(parseBinding('mod+k')).toEqual({ mod: 'mod', alt: false, shift: false, key: 'k' })
    expect(parseBinding('mod+-')).toEqual({ mod: 'mod', alt: false, shift: false, key: '-' })
    expect(parseBinding('mod+0')).toEqual({ mod: 'mod', alt: false, shift: false, key: '0' })
    expect(parseBinding('ctrl+alt+shift+p')).toEqual({ mod: 'ctrl', alt: true, shift: true, key: 'p' })
  })

  it('+ 键在绑定串里一律写成 =（+ 同时是分隔符，写 + 无法解析）', () => {
    expect(parseBinding('mod+=')?.key).toBe('=')
    expect(parseBinding('mod++')).toBeNull()
    // 事件侧一律归一：数字键盘 + 与美式键盘的 Shift+= 录成不同串，但各自按得响
    expect(bindingFromEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: '+' })).toBe('mod+=')
    expect(bindingFromEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, key: '+' })).toBe('mod+shift+=')
  })

  it('拒绝没有主修饰键的序列（否则打字必然误触）', () => {
    expect(parseBinding('k')).toBeNull()
    expect(parseBinding('alt+k')).toBeNull()
    expect(parseBinding('shift+k')).toBeNull()
    expect(isValidBinding('k')).toBe(false)
  })

  it('拒绝键位本身是修饰键、或主修饰键重复', () => {
    expect(parseBinding('mod+ctrl')).toBeNull()
    expect(parseBinding('mod+ctrl+k')).toBeNull()
    expect(parseBinding('ctrl+meta+k')).toBeNull()
    expect(parseBinding('mod+')).toBeNull()
    expect(parseBinding('')).toBeNull()
  })
})

describe('事件匹配', () => {
  const isMac = false

  it('Windows 上 mod 解析成 Ctrl，macOS 上解析成 ⌘', () => {
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'k' }, 'mod+k', false)).toBe(true)
    expect(matchBinding({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, key: 'k' }, 'mod+k', false)).toBe(false)
    expect(matchBinding({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, key: 'k' }, 'mod+k', true)).toBe(true)
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'k' }, 'mod+k', true)).toBe(false)
  })

  it('主修饰键互斥：按着 ⌘ 不算命中 Ctrl 绑定', () => {
    expect(matchBinding({ ctrlKey: true, metaKey: true, altKey: false, shiftKey: false, key: 'k' }, 'mod+k', false)).toBe(false)
    expect(matchBinding({ ctrlKey: true, metaKey: true, altKey: false, shiftKey: false, key: 'k' }, 'ctrl+k', false)).toBe(false)
  })

  it('修饰键多按或少按都不命中', () => {
    const base = { ctrlKey: true, metaKey: false, key: 'k' }
    expect(matchBinding({ ...base, altKey: true, shiftKey: false }, 'mod+k', isMac)).toBe(false)
    expect(matchBinding({ ...base, altKey: false, shiftKey: true }, 'mod+k', isMac)).toBe(false)
    expect(matchBinding({ ...base, altKey: true, shiftKey: true }, 'mod+alt+shift+k', isMac)).toBe(true)
  })

  it('Ctrl+= 与 Ctrl+Shift+=（key 是 +）命中同一条放大绑定', () => {
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: '=' }, 'mod+=', isMac)).toBe(true)
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, key: '+' }, 'mod+=', isMac)).toBe(true)
    // 反向仍严格：显式录了 shift 的绑定，不带 shift 按不响
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: '=' }, 'mod+shift+=', isMac)).toBe(false)
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, key: '+' }, 'mod+shift+=', isMac)).toBe(true)
  })

  it('输入法组字期间不抢键', () => {
    expect(matchBinding({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'k', isComposing: true }, 'mod+k', isMac)).toBe(false)
  })
})

describe('录制与展示', () => {
  it('Ctrl 与 ⌘ 都录成 mod（跨平台可移植）', () => {
    expect(bindingFromEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'k' })).toBe('mod+k')
    expect(bindingFromEvent({ ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, key: 'k' })).toBe('mod+k')
  })

  it('拒绝不可录制的按键', () => {
    expect(bindingFromEvent({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: 'k' })).toBeNull()
    expect(bindingFromEvent({ ctrlKey: true, metaKey: true, altKey: false, shiftKey: false, key: 'k' })).toBeNull()
    expect(bindingFromEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'Control' })).toBeNull()
    expect(bindingFromEvent({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: 'Shift' })).toBeNull()
  })

  it('显式 ctrl/meta 与 mod 视为同一序列（冲突比较用）', () => {
    expect(bindingSignature('ctrl+k')).toBe('mod+k')
    expect(bindingSignature('meta+k')).toBe('mod+k')
    expect(bindingSignature('mod+alt+shift+k')).toBe('mod+alt+shift+k')
  })

  it('展示文本按平台渲染', () => {
    expect(formatBinding('mod+=', false)).toBe('Ctrl + +')
    expect(formatBinding('mod+-', true)).toBe('⌘ + -')
    expect(formatBinding('mod+alt+shift+p', false)).toBe('Ctrl + Alt + Shift + P')
  })
})

describe('生效绑定与冲突', () => {
  const bindings: ShortcutBindings = { fontIncrease: 'mod+shift+=' }

  it('缺省用默认键，改过用自定义键', () => {
    const def = SHORTCUT_DEFS.find((item) => item.id === 'fontDecrease')!
    expect(effectiveBinding(def, bindings)).toBe('mod+-')
    expect(isBindingCustom(def, bindings)).toBe(false)
    const changed = SHORTCUT_DEFS.find((item) => item.id === 'fontIncrease')!
    expect(effectiveBinding(changed, bindings)).toBe('mod+shift+=')
    expect(isBindingCustom(changed, bindings)).toBe(true)
  })

  it('非法自定义值回落默认键（持久化数据可能被手改）', () => {
    const def = SHORTCUT_DEFS.find((item) => item.id === 'fontIncrease')!
    expect(effectiveBinding(def, { fontIncrease: 'shift+=' })).toBe('mod+=')
    expect(isBindingCustom(def, { fontIncrease: 'shift+=' })).toBe(false)
  })

  it('撞默认键能查出占用者，排除自身后不误报', () => {
    expect(findBindingConflict('mod+k', bindings, 'fontIncrease')).toBe('search')
    expect(findBindingConflict('mod+k', bindings, 'search')).toBeNull()
  })

  it('撞已改过的键同样能查出占用者', () => {
    expect(findBindingConflict('mod+shift+=', bindings, 'search')).toBe('fontIncrease')
  })

  it('ctrl 与 meta 写法不造成假无冲突', () => {
    expect(findBindingConflict('ctrl+k', {}, 'fontIncrease')).toBe('search')
  })

  it('默认键之间两两不冲突（否则装出来就互相踩）', () => {
    for (const def of SHORTCUT_DEFS) {
      expect(findBindingConflict(def.defaultBinding, {}, def.id)).toBeNull()
    }
  })
})

describe('焦点判定', () => {
  it('输入框与富文本算可编辑，终端容器单独判', () => {
    const input = document.createElement('input')
    const area = document.createElement('textarea')
    const rich = document.createElement('div')
    rich.contentEditable = 'true'
    const plain = document.createElement('div')
    expect(isEditableTarget(input)).toBe(true)
    expect(isEditableTarget(area)).toBe(true)
    expect(isEditableTarget(rich)).toBe(true)
    expect(isEditableTarget(plain)).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
  })

  it('只有真终端容器算终端焦点（设置页的预览终端不算）', () => {
    const terminal = document.createElement('div')
    terminal.className = 'terminal-view'
    const textarea = document.createElement('textarea')
    terminal.appendChild(textarea)
    document.body.appendChild(terminal)
    // xterm 的隐藏 textarea 在容器内：靠 closest 认，而不是认标签
    expect(isTerminalTarget(textarea)).toBe(true)

    const preview = document.createElement('div')
    preview.className = 'terminal-preview-surface'
    document.body.appendChild(preview)
    expect(isTerminalTarget(preview)).toBe(false)
    expect(isTerminalTarget(document.createElement('textarea'))).toBe(false)
  })
})

describe('分发接线', () => {
  beforeEach(() => {
    uninstallShortcuts()
    installShortcuts({})
  })

  it('命中即派发并阻止默认行为', () => {
    const seen: string[] = []
    const off = registerShortcutHandler('fontIncrease', () => seen.push('inc'))
    const event = keyEvent({ key: '=', ctrlKey: true })
    expect(seen).toEqual(['inc'])
    expect(event.defaultPrevented).toBe(true)
    off()
  })

  it('没有注册执行体时不拦键（不吞掉别的监听器）', () => {
    const event = keyEvent({ key: 'n', ctrlKey: true })
    expect(event.defaultPrevented).toBe(false)
  })

  it('输入框焦点下：视口类快捷键生效，其余不抢打字', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    const seen: string[] = []
    const offSearch = registerShortcutHandler('search', () => seen.push('search'))
    const offNew = registerShortcutHandler('newSession', () => seen.push('new'))

    keyEvent({ key: 'k', ctrlKey: true }, input)
    keyEvent({ key: 'n', ctrlKey: true }, input)
    expect(seen).toEqual(['search'])
    offSearch()
    offNew()
  })

  it('自定义绑定覆盖默认键', () => {
    uninstallShortcuts()
    installShortcuts({ search: 'mod+shift+p' })
    const seen: string[] = []
    const off = registerShortcutHandler('search', () => seen.push('search'))
    keyEvent({ key: 'k', ctrlKey: true })
    expect(seen).toEqual([])
    keyEvent({ key: 'p', ctrlKey: true, shiftKey: true })
    expect(seen).toEqual(['search'])
    off()
  })

  it('终端焦点下 Ctrl+- 也走分发（由 capture 阶段吃掉，不投递给 PTY）', () => {
    const terminal = document.createElement('div')
    terminal.className = 'terminal-view'
    const textarea = document.createElement('textarea')
    terminal.appendChild(textarea)
    document.body.appendChild(terminal)
    const seen: string[] = []
    const off = registerShortcutHandler('fontDecrease', () => seen.push('dec'))
    const event = keyEvent({ key: '-', ctrlKey: true }, textarea)
    expect(seen).toEqual(['dec'])
    expect(event.defaultPrevented).toBe(true)
    off()
  })
})

describe('落点契约', () => {
  it('自定义绑定进了 global store 且持久化（漏 pick = 重启丢设置）', () => {
    const store = read('src/stores/modules/global.ts')
    expect(store).toContain('shortcutBindings: {} as GlobalState[\'shortcutBindings\']')
    const pick = store.slice(store.indexOf('PERSISTED_GLOBAL_KEYS'), store.indexOf('] as const'))
    expect(pick).toContain("'shortcutBindings'")
    expect(read('src/stores/interface/index.ts')).toContain('shortcutBindings')
  })

  it('App.vue 安装监听器并注册字号三件套，执行体抽在 useFontSizeShortcuts', () => {
    const app = read('src/App.vue')
    expect(app).toContain('installShortcuts(')
    expect(app).toContain("registerShortcutHandler('fontIncrease'")
    expect(app).toContain("registerShortcutHandler('fontDecrease'")
    expect(app).toContain("registerShortcutHandler('fontReset'")
    expect(app).toContain('useFontSizeShortcuts')
    // 辅助窗口（悬浮球/桌宠）不装全局快捷键
    expect(app).toContain('if (!auxWindow)')

    const impl = read('src/composables/useFontSizeShortcuts.ts')
    expect(impl).toContain('isTerminalTarget(target)')
    // 两套边界各自复用既有口径，不能在执行体里另写一套
    expect(impl).toContain('clampTerminalFontSize(')
    expect(impl).toContain('pxToFontScale(')
    expect(impl).toContain("t('omp.fontSizeMainChanged'")
    expect(impl).toContain("t('omp.fontSizeTerminalChanged'")
  })

  it('壳层不再自带 Ctrl+K / Ctrl+N 监听器，改走注册表', () => {
    const shell = read('src/layouts/index.vue')
    expect(shell).not.toContain('isPlainShortcut')
    expect(shell).toContain("registerShortcutHandler('search'")
    expect(shell).toContain("registerShortcutHandler('newSession'")
  })

  it('注册表在 capture 阶段监听（要抢在 xterm 之前吃掉 Ctrl+-）', () => {
    const composable = read('src/composables/useShortcuts.ts')
    expect(composable).toContain("window.addEventListener('keydown', onKeydown, true)")
    // 录制期间注册表整体静默，否则录制的组合键会先把动作触发一遍
    expect(composable).toContain('if (capturing) return')
    expect(composable).toContain('syncShortcutBindings')
  })

  it('设置页新增快捷键分区，面板含录制入口与恢复默认', () => {
    const page = read('src/views/settings/index.vue')
    expect(page).toContain("'shortcuts'")
    expect(page).toContain('<ShortcutsPanel />')
    const panel = read('src/views/settings/components/ShortcutsPanel.vue')
    expect(panel).toContain('startRecording')
    expect(panel).toContain('resetAllBindings')
    expect(panel).toContain('useShortcutSettings')
    // 样式块用了 $space-* / $radius-* / $fs-* SCSS 变量，漏了 lang="scss" 时
    // 这些声明会被当纯 CSS 静默丢掉（键位格变成无内边距无边框的裸文本）
    expect(panel).toContain('lang="scss"')
  })

  it('终端字号区间由快捷键与滑杆共用同一份常量', () => {
    const panel = read('src/views/settings/components/TerminalPanel.vue')
    expect(panel).toContain('TERMINAL_FONT_SIZE_MIN')
    expect(panel).toContain('TERMINAL_FONT_SIZE_MAX')
    expect(panel).not.toContain(':max="20"')
    const shared = read('src/composables/useTerminalAppearance.ts')
    expect(shared).toContain('export const TERMINAL_FONT_SIZE_MIN = 10')
    expect(shared).toContain('export const TERMINAL_FONT_SIZE_MAX = 20')
  })

  it('中英文词条齐备', () => {
    for (const key of [
      'settingsShortcuts',
      'shortcutsPanelHint',
      'shortcutOpenPalette',
      'shortcutNewSession',
      'shortcutFontIncrease',
      'shortcutFontDecrease',
      'shortcutFontReset',
      'shortcutEdit',
      'shortcutReset',
      'shortcutResetAll',
      'shortcutRecording',
      'shortcutConflict',
      'shortcutInvalid',
      'shortcutUpdated',
      'shortcutResetAllDone',
      'fontSizeMainChanged',
      'fontSizeTerminalChanged',
      'uiFontSizeHotkeyHint',
    ]) {
      const pack = key.startsWith('uiFontSize') ? { zh: (zh as any).settings, en: (en as any).settings } : { zh: (zh as any).omp, en: (en as any).omp }
      expect(pack.zh[key], `zh.${key}`).toBeTruthy()
      expect(pack.en[key], `en.${key}`).toBeTruthy()
    }
  })

  it('设置页分区图标都在 myui 注册表里（未注册的名字静默渲染成问号兜底）', async () => {
    const { resolveIcon } = await import('myui')
    const page = read('src/views/settings/index.vue')
    const icons = [...page.matchAll(/icon: '([A-Za-z]+)'/g)].map((match) => match[1])
    expect(icons.length).toBeGreaterThanOrEqual(19)
    for (const name of icons) {
      expect(resolveIcon(name), `分区图标 ${name} 未注册`).toBeTruthy()
    }
  })

  it('平台判定不抛错（无 navigator 的环境回落非 mac）', () => {
    expect(typeof isMacPlatform()).toBe('boolean')
  })
})

describe('输入法组字期守卫', () => {
  /**
   * 2026-11-18 收敛到 myui isImeKeyEvent 时补的回归。
   *
   * 此前 matchBinding / bindingFromEvent / onKeydown 三处只查 isComposing，
   * 漏 keyCode 229 兜底：部分输入法与旧版 Safari 在组字开始派发的 keydown
   * 上 isComposing 尚未置 true，按下的 Ctrl+K / 方向键会被当成快捷键执行。
   * 两个信号互补，都要认。
   */
  it('isComposing 与 keyCode 229 任一成立即不匹配、不录制', () => {
    const base = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }
    expect(matchBinding({ ...base, key: 'k', isComposing: true }, 'mod+k', false)).toBe(false)
    expect(matchBinding({ ...base, key: 'k', keyCode: 229 }, 'mod+k', false)).toBe(false)
    expect(bindingFromEvent({ ...base, key: 'k', isComposing: true })).toBeNull()
    expect(bindingFromEvent({ ...base, key: 'k', keyCode: 229 })).toBeNull()
  })

  it('合成事件对象（只有 isComposing、无 keyCode）仍被放过', () => {
    const base = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }
    expect(matchBinding({ ...base, key: 'k', isComposing: false }, 'mod+k', false)).toBe(true)
    expect(bindingFromEvent({ ...base, key: 'k', isComposing: false })).toBe('mod+k')
  })

  it('组字期派发的 Ctrl+K 不会触发已注册的处理器', () => {
    let hits = 0
    const off = registerShortcutHandler('search', () => { hits += 1 })
    installShortcuts()
    // keyCode 229 + isComposing 未置：真实输入法在部分环境下就是这个形态
    keyEvent({ key: 'k', ctrlKey: true, keyCode: 229 })
    keyEvent({ key: 'k', ctrlKey: true, isComposing: true })
    expect(hits).toBe(0)
    // 对照组：同样按键不带组字信号，必须触发
    keyEvent({ key: 'k', ctrlKey: true })
    expect(hits).toBe(1)
    off()
    uninstallShortcuts()
  })
})
