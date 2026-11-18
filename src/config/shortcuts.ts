/**
 * 应用级快捷键：定义、按键序列解析与匹配、改键与冲突判定。
 *
 * 为什么收成一处：Ctrl+K / Ctrl+N 原先各自散在壳层里硬编码监听器，既看不到全貌
 * （用户不知道有哪些快捷键），也没法改键。这里把「定义 + 默认键 + 匹配规则」做成
 * 纯函数层，`useShortcuts` 只负责接线（一个 window 监听器派发 + 设置页改键录制）。
 *
 * 三条约定：
 * 1. 按键序列统一写成 `mod+alt+shift+key`，`mod` 是平台主修饰键（Windows/Linux
 *    的 Ctrl、macOS 的 ⌘）。默认绑定只写 `mod`，录制时也归一到 `mod`，所以同一份
 *    绑定在两端都能用，不需要按平台存两份。
 * 2. `+` 与 `=` 视为同一个键（美式键盘上 `+` 是 Shift+=）：录制归一到 `=`，
 *    匹配时也归一，避免「改了键却匹配不上」。
 * 3. 应用级快捷键必须带 Ctrl/⌘：不带修饰键的序列会让所有打字场景误触，
 *    `parseBinding` 直接拒绝这种绑定。
 */

import { isImeKeyEvent } from '@/components/MyUI'

export const SHORTCUT_IDS = ['search', 'newSession', 'fontIncrease', 'fontDecrease', 'fontReset'] as const
export type ShortcutId = (typeof SHORTCUT_IDS)[number]

export interface ShortcutDef {
  id: ShortcutId
  /** 默认按键序列（mod = Windows/Linux 的 Ctrl、macOS 的 ⌘） */
  defaultBinding: string
  /** 名称 / 说明的 i18n 键 */
  labelKey: string
  descKey: string
  /**
   * 焦点在输入框（含终端的 xterm 隐藏 textarea）里是否仍然生效。
   * true = 视口类操作，打字时也该响应（命令面板、字号缩放）；
   * false = 可能抢走打字或抢走终端控制字符（新建会话的 Ctrl+N）。
   */
  allowInEditable?: boolean
}

export const SHORTCUT_DEFS: readonly ShortcutDef[] = [
  {
    id: 'search',
    defaultBinding: 'mod+k',
    labelKey: 'omp.shortcutOpenPalette',
    descKey: 'omp.shortcutOpenPaletteDesc',
    allowInEditable: true,
  },
  {
    id: 'newSession',
    defaultBinding: 'mod+n',
    labelKey: 'omp.shortcutNewSession',
    descKey: 'omp.shortcutNewSessionDesc',
  },
  {
    id: 'fontIncrease',
    defaultBinding: 'mod+=',
    labelKey: 'omp.shortcutFontIncrease',
    descKey: 'omp.shortcutFontIncreaseDesc',
    allowInEditable: true,
  },
  {
    id: 'fontDecrease',
    defaultBinding: 'mod+-',
    labelKey: 'omp.shortcutFontDecrease',
    descKey: 'omp.shortcutFontDecreaseDesc',
    allowInEditable: true,
  },
  {
    id: 'fontReset',
    defaultBinding: 'mod+0',
    labelKey: 'omp.shortcutFontReset',
    descKey: 'omp.shortcutFontResetDesc',
    allowInEditable: true,
  },
]

/** 匹配与录制都只需要这几个字段；KeyboardEvent 结构上满足 */
export interface KeyEventLike {
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  key: string
  isComposing?: boolean
  /** IME 组字哨兵（部分环境 isComposing 尚未置 true 时它已是 229）；可选以兼容合成事件 */
  keyCode?: number
}

/** 自定义绑定表：id → 按键序列。缺省的 id 用 SHORTCUT_DEFS 的默认值 */
export type ShortcutBindings = Partial<Record<ShortcutId, string>>

interface ParsedBinding {
  /** 'mod' = 平台主修饰键（匹配时按平台解析）；其余为显式键 */
  mod: 'mod' | 'ctrl' | 'meta'
  alt: boolean
  shift: boolean
  key: string
}

const PRIMARY_MODS = new Set(['ctrl', 'meta', 'mod'])
const ALL_MODS = new Set(['ctrl', 'meta', 'mod', 'alt', 'shift'])
/** 只按修饰键时 event.key 是这些名字，不是可绑定键 */
const MODIFIER_KEY_NAMES = new Set([
  'Control', 'Meta', 'Alt', 'Shift', 'AltGraph', 'CapsLock', 'Fn', 'FnLock',
  'OS', 'ContextMenu', 'Dead', 'Unidentified',
])

/** 当前平台是否 macOS：决定 `mod` 解析成 meta 还是 ctrl */
export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC')
}

/** `+` 归一到 `=`（同一物理键），单字符统一小写 */
function normalizeKey(key: string): string {
  if (key === '+') return '='
  return key.length === 1 ? key.toLowerCase() : key
}

/** 展示用键名：`=` 显示成 `+`，单字符大写，其余原样（Escape / F5） */
function displayKey(key: string): string {
  if (key === '=') return '+'
  return key.length === 1 ? key.toUpperCase() : key
}

/**
 * 解析按键序列；非法返回 null。
 *
 * 非法的判定：空串、未知修饰键、键位本身是修饰键名、缺主修饰键（Ctrl/⌘）。
 *
 * `+` 键必须写成 `=`：`+` 同时是分隔符，写 `mod++` 会切成 ['mod','',''] 而无法
 * 解析（录制侧已保证不会产出这种串；手改 localStorage 写错了只会回落默认键）。
 */
export function parseBinding(binding: string): ParsedBinding | null {
  const tokens = binding
    .toLowerCase()
    .split('+')
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
  if (tokens.length < 2) return null
  const key = tokens[tokens.length - 1]
  const mods = tokens.slice(0, -1)
  if (MODIFIER_KEY_NAMES.has(key) || ALL_MODS.has(key)) return null
  let mod: ParsedBinding['mod'] | null = null
  let alt = false
  let shift = false
  for (const token of mods) {
    if (!ALL_MODS.has(token)) return null
    if (PRIMARY_MODS.has(token)) {
      if (mod) return null // 主修饰键只能有一个
      mod = token as ParsedBinding['mod']
    } else if (token === 'alt') alt = true
    else shift = true
  }
  // 应用级快捷键必须带 Ctrl/⌘：否则打字场景必然误触
  if (!mod) return null
  return { mod, alt, shift, key: normalizeKey(key) }
}

/** 绑定是否合法（可直接给设置页与录制结果复用同一判据） */
export function isValidBinding(binding: string): boolean {
  return parseBinding(binding) !== null
}

/**
 * 规范签名：显式 ctrl/meta 与 mod 视为同一序列，用于冲突比较。
 * 这样 Windows 上录的 Ctrl+K 与 macOS 上录的 ⌘K 不会判成两个不同绑定。
 */
export function bindingSignature(binding: string): string | null {
  const parsed = parseBinding(binding)
  if (!parsed) return null
  return [parsed.mod === 'ctrl' || parsed.mod === 'meta' ? 'mod' : parsed.mod, parsed.alt ? 'alt' : '', parsed.shift ? 'shift' : '', parsed.key]
    .filter(Boolean)
    .join('+')
}

/**
 * 事件是否命中绑定。
 *
 * 主修饰键是「互斥相等」而不是「至少按下」：绑定要 Ctrl 时按着 ⌘ 不算命中，
 * 否则 mac 上 Ctrl+⌘+K 会同时命中 Ctrl+K 与 ⌘+K 两条。`mod` 按平台解析。
 *
 * Shift 对 `=` 键（物理上的 + 键）网开一面：美式键盘按 + 必然带 Shift，
 * 若严格比对 shift，默认的放大绑定在那些键盘上永远按不响。反向仍然严格——
 * 用户显式录了 `mod+shift+=` 时，不带 Shift 的 = 按不响它。
 */
export function matchBinding(event: KeyEventLike, binding: string, isMac: boolean): boolean {
  if (isImeKeyEvent(event)) return false // 中文输入法组字期间不抢键
  const parsed = parseBinding(binding)
  if (!parsed) return false
  const wantMeta = parsed.mod === 'mod' ? isMac : parsed.mod === 'meta'
  const wantCtrl = parsed.mod === 'mod' ? !isMac : parsed.mod === 'ctrl'
  if (wantMeta && (!event.metaKey || event.ctrlKey)) return false
  if (wantCtrl && (!event.ctrlKey || event.metaKey)) return false
  if (parsed.alt !== event.altKey) return false
  const shiftImplied = parsed.key === '=' && !parsed.shift
  if (!shiftImplied && parsed.shift !== event.shiftKey) return false
  return normalizeKey(event.key) === parsed.key
}

/**
 * 从事件录制出绑定序列；不可录制返回 null。
 *
 * Ctrl 与 ⌘ 都归一到 `mod`（跨平台可移植）；两个同时按视为歧义，拒绝。
 * 只按修饰键、或没按主修饰键，都返回 null。
 */
export function bindingFromEvent(event: KeyEventLike): string | null {
  if (isImeKeyEvent(event)) return null
  if (MODIFIER_KEY_NAMES.has(event.key)) return null
  const key = normalizeKey(event.key)
  if (!key) return null
  if (event.ctrlKey && event.metaKey) return null
  const hasPrimary = event.ctrlKey || event.metaKey
  if (!hasPrimary) return null
  const tokens = ['mod']
  if (event.altKey) tokens.push('alt')
  if (event.shiftKey) tokens.push('shift')
  tokens.push(key)
  return tokens.join('+')
}

/** 展示用文本：`mod+k` → Windows `Ctrl + K` / macOS `⌘ + K` */
export function formatBinding(binding: string, isMac: boolean): string {
  const parsed = parseBinding(binding)
  if (!parsed) return binding
  const parts = [isMac ? '⌘' : 'Ctrl']
  if (parsed.alt) parts.push(isMac ? '⌥' : 'Alt')
  if (parsed.shift) parts.push(isMac ? '⇧' : 'Shift')
  parts.push(displayKey(parsed.key))
  return parts.join(' + ')
}

/** 生效绑定：自定义优先，缺省回默认 */
export function effectiveBinding(def: ShortcutDef, bindings: ShortcutBindings): string {
  const custom = bindings[def.id]
  return custom && isValidBinding(custom) ? custom : def.defaultBinding
}

/** 生效绑定是否被用户改过 */
export function isBindingCustom(def: ShortcutDef, bindings: ShortcutBindings): boolean {
  const custom = bindings[def.id]
  return Boolean(custom && isValidBinding(custom) && custom !== def.defaultBinding)
}

/**
 * 冲突检测：同一规范签名是否已被别的快捷键占用。
 * 返回占用的那个 id；无冲突返回 null。excludeId 用于「改自己的键」时排除自身。
 */
export function findBindingConflict(
  binding: string,
  bindings: ShortcutBindings,
  excludeId: ShortcutId,
): ShortcutId | null {
  const target = bindingSignature(binding)
  if (!target) return null
  for (const def of SHORTCUT_DEFS) {
    if (def.id === excludeId) continue
    if (bindingSignature(effectiveBinding(def, bindings)) === target) return def.id
  }
  return null
}

/** 焦点是否在可输入元素里（输入框 / 富文本 / 终端的 xterm 隐藏 textarea） */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null
  if (!el) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
}

/** 焦点是否落在真终端里（TerminalView 的容器；设置页的预览终端不算） */
export function isTerminalTarget(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null
  if (!el) return false
  return Boolean(el.closest('.terminal-view'))
}
