/**
 * 内嵌终端（xterm.js）美化配置：配色预设 + 外观解析。
 *
 * - auto：跟随应用主题（从 CSS 变量取背景/前景，强调色派生光标与选区）；
 * - 预设：完整 16 色 ANSI 调色板（色值取自各主题官方规范）；
 * - 背景不透明度：xterm 需构造时开启 allowTransparency，运行期以 rgba 背景色实现。
 */
import type { ITheme } from '@xterm/xterm'

/** 终端光标样式（对齐 xterm CursorStyle） */
export type TerminalCursorStyle = 'block' | 'bar' | 'underline'

/** 预设的界面展示信息（色卡用，非文案；文案走 i18n） */
export interface TerminalThemePreset {
  id: string
  /** 色卡背景 */
  bg: string
  /** 色卡强调色（取主题 blue/magenta 等标志性色） */
  accent: string
  /** 是否深色底（浅色底色卡需要描边） */
  dark: boolean
}

/** 完整 xterm 主题模板（不含透明度，透明度在解析时叠加） */
type ThemePalette = Omit<ITheme, 'background'> & { background: string }

export const TERMINAL_THEME_PRESETS: TerminalThemePreset[] = [
  { id: 'one-dark', bg: '#282c34', accent: '#61afef', dark: true },
  { id: 'dracula', bg: '#282a36', accent: '#bd93f9', dark: true },
  { id: 'nord', bg: '#2e3440', accent: '#88c0d0', dark: true },
  { id: 'gruvbox-dark', bg: '#282828', accent: '#fabd2f', dark: true },
  { id: 'tokyo-night', bg: '#1a1b26', accent: '#7aa2f7', dark: true },
  { id: 'rose-pine', bg: '#191724', accent: '#c4a7e7', dark: true },
  { id: 'solarized-dark', bg: '#002b36', accent: '#268bd2', dark: true },
  { id: 'github-dark', bg: '#0d1117', accent: '#58a6ff', dark: true },
  { id: 'light', bg: '#ffffff', accent: '#0451a5', dark: false },
]

const PRESET_PALETTES: Record<string, ThemePalette> = {
  'one-dark': {
    background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', cursorAccent: '#282c34',
    selectionBackground: '#3e4451', selectionForeground: '#ffffff',
    black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef',
    magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf',
    brightBlack: '#5c6370', brightRed: '#ef7d80', brightGreen: '#a9d487', brightYellow: '#f0cd8d',
    brightBlue: '#7cbff4', brightMagenta: '#d48fe4', brightCyan: '#67c6d1', brightWhite: '#ffffff',
  },
  dracula: {
    background: '#282a36', foreground: '#f8f8f2', cursor: '#ff79c6', cursorAccent: '#282a36',
    selectionBackground: '#44475a', selectionForeground: '#f8f8f2',
    black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9',
    magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
    brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5',
    brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff',
  },
  nord: {
    background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440',
    selectionBackground: '#434c5e', selectionForeground: '#eceff4',
    black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1',
    magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
    brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b',
    brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4',
  },
  'gruvbox-dark': {
    background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828',
    selectionBackground: '#504945', selectionForeground: '#fbf1c7',
    black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588',
    magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
    brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f',
    brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2',
  },
  'tokyo-night': {
    background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26',
    selectionBackground: '#33467c', selectionForeground: '#c0caf5',
    black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7',
    magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
    brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
    brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5',
  },
  'rose-pine': {
    background: '#191724', foreground: '#e0def4', cursor: '#e0def4', cursorAccent: '#191724',
    selectionBackground: '#403d52', selectionForeground: '#e0def4',
    black: '#26233a', red: '#eb6f92', green: '#31748f', yellow: '#f6c177', blue: '#9ccfd8',
    magenta: '#c4a7e7', cyan: '#ebbcba', white: '#e0def4',
    brightBlack: '#6e6a86', brightRed: '#eb6f92', brightGreen: '#31748f', brightYellow: '#f6c177',
    brightBlue: '#9ccfd8', brightMagenta: '#c4a7e7', brightCyan: '#ebbcba', brightWhite: '#e0def4',
  },
  'solarized-dark': {
    background: '#002b36', foreground: '#839496', cursor: '#93a1a1', cursorAccent: '#002b36',
    selectionBackground: '#073642', selectionForeground: '#eee8d5',
    black: '#002b36', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2',
    magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
    brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
    brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3',
  },
  'github-dark': {
    background: '#0d1117', foreground: '#c9d1d9', cursor: '#c9d1d9', cursorAccent: '#0d1117',
    selectionBackground: '#30363d', selectionForeground: '#c9d1d9',
    black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922', blue: '#58a6ff',
    magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
    brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341',
    brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#f0f6fc',
  },
  light: {
    background: '#ffffff', foreground: '#242424', cursor: '#242424', cursorAccent: '#ffffff',
    selectionBackground: '#add6ff', selectionForeground: '#242424',
    black: '#3c3c3c', red: '#cd3131', green: '#00bc00', yellow: '#949800', blue: '#0451a5',
    magenta: '#bc05bc', cyan: '#0598bc', white: '#555555',
    brightBlack: '#666666', brightRed: '#cd3131', brightGreen: '#14ce14', brightYellow: '#b5ba00',
    brightBlue: '#0451a5', brightMagenta: '#bc05bc', brightCyan: '#0598bc', brightWhite: '#a5a5a5',
  },
}

/** 常用等宽字体候选（值为 CSS font-family 首项；空串 = 跟随默认） */
export const TERMINAL_FONT_OPTIONS = [
  { value: '', labelKey: 'omp.terminalFontFollow' },
  { value: "'Cascadia Mono', 'Consolas', monospace", label: 'Cascadia Mono' },
  { value: "'Cascadia Code', 'Consolas', monospace", label: 'Cascadia Code' },
  { value: "'CaskaydiaCove Nerd Font', 'Cascadia Code', 'Consolas', monospace", label: 'CaskaydiaCove Nerd Font' },
  { value: "'JetBrains Mono', 'Consolas', monospace", label: 'JetBrains Mono' },
  { value: "'Fira Code', 'Consolas', monospace", label: 'Fira Code' },
  { value: "'Source Code Pro', 'Consolas', monospace", label: 'Source Code Pro' },
  { value: "'Maple Mono NF CN', 'Cascadia Mono', 'Consolas', monospace", label: 'Maple Mono NF CN（中英等宽）' },
  { value: "'Maple Mono', 'Consolas', monospace", label: 'Maple Mono' },
  { value: "'Sarasa Mono SC', 'Cascadia Mono', 'Consolas', monospace", label: 'Sarasa Mono SC（中英等宽）' },
  { value: 'Consolas', label: 'Consolas' },
  { value: "'Courier New', monospace", label: 'Courier New' },
] as const

/**
 * 画布探针：把任意 CSS 颜色（oklch / var / calc 组合）读成 rgba 通道。
 *
 * xterm 内部按 css 文本解析主题色，遇到带 calc() 的现代颜色函数并不保证认。
 * auto 主题取的是设计 token（oklch + calc 的半透明表面），统一在这里归一成
 * rgba() 再交给它，避免背景色被静默丢弃、退回黑底。
 */
let colorCanvas: CanvasRenderingContext2D | null | undefined

function resolveRgba(color: string): [number, number, number, number] | null {
  if (typeof document === 'undefined') return null
  if (colorCanvas === undefined) {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    colorCanvas = canvas.getContext('2d', { willReadFrequently: true })
  }
  const ctx = colorCanvas
  if (!ctx) return null
  try {
    // 不能先铺不透明底再画：带 alpha 的颜色会和底混成不透明像素，透明度直接丢失。
    // 用 fillStyle 的规范化字符串判断「这个颜色认不认得」，再清空重画取原始通道。
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = '#010203'
    const sentinel = ctx.fillStyle
    ctx.fillStyle = color
    if (ctx.fillStyle === sentinel) return null
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    return [r, g, b, a / 255]
  } catch {
    return null
  }
}

/** 颜色 → rgba()；解析失败原样返回（单测无 DOM 时走这条路） */
function rgbaOf(color: string, alphaScale = 1): string {
  const rgba = resolveRgba(color)
  if (!rgba) return color
  const [r, g, b, a] = rgba
  return `rgba(${r}, ${g}, ${b}, ${Number((a * alphaScale).toFixed(3))})`
}

/** 归一化探针：挂在 body 上的隐藏空 span，浏览器会把任意颜色函数算成 rgb() */
let colorProbe: HTMLElement | null = null

/** 经浏览器归一化解析现代颜色函数（oklch/rgb/hsl 等）；无 DOM 环境（单测）返回 null */
function parseColorViaDom(color: string): [number, number, number] | null {
  if (typeof document === 'undefined') return null
  try {
    colorProbe ??= document.createElement('span')
    if (!colorProbe.isConnected) {
      colorProbe.style.display = 'none'
      document.body.appendChild(colorProbe)
    }
    colorProbe.style.color = ''
    colorProbe.style.color = color
    if (!colorProbe.style.color) return null
    const match = /^rgba?\(([^)]+)\)$/i.exec(getComputedStyle(colorProbe).color)
    if (!match) return null
    const parts = match[1].split(/[,/\s]+/).filter(Boolean)
    const nums = parts.slice(0, 3).map(Number)
    if (nums.length === 3 && nums.every((n) => Number.isFinite(n))) return [nums[0], nums[1], nums[2]]
    return null
  } catch {
    return null
  }
}

/** 任意 CSS 颜色 → rgba()（设计 token 是 oklch()，纯 hex 正则解析不到会让 alpha 静默丢失）；解析失败原样返回 */
export function withAlpha(color: string, alpha: number): string {
  const trimmed = color.trim()
  if (!trimmed || alpha >= 1) return trimmed
  let rgb = parseColorViaDom(trimmed)
  if (!rgb) {
    const match = /^#([0-9a-f]{6})$/i.exec(trimmed)
    if (!match) return trimmed
    const value = parseInt(match[1], 16)
    rgb = [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]
  }
  const [r, g, b] = rgb
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(2))})`
}

/**
 * 解析最终 xterm 主题：
 * auto → 从应用 CSS 变量取背景/前景（强调色派生光标与选区）；
 * 预设 → 完整调色板；两者都叠加背景不透明度。
 */
export function resolveTerminalTheme(
  themeId: string,
  isDark: boolean,
  styles: CSSStyleDeclaration,
  bgOpacity = 1,
): ITheme {
  if (themeId !== 'auto' && PRESET_PALETTES[themeId]) {
    const palette = PRESET_PALETTES[themeId]
    return { ...palette, background: withAlpha(palette.background, bgOpacity) }
  }
  const read = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback
  // 背景取会话卡片同款半透明表面（跟随界面实心度与壁纸透出），
  // 不再用更深的 --bg-base：终端外层已是玻璃卡，再垫一层实底就成了深色双底。
  const background = read('--surface-translucent', isDark ? 'oklch(0.19 0.014 250 / 0.55)' : 'oklch(0.985 0.012 180 / 0.55)')
  const foreground = read('--text-primary', isDark ? '#e0e0e0' : '#242424')
  const accent = read('--accent', isDark ? '#409eff' : '#3375b9')
  const rgba = resolveRgba(background)
  return {
    // 滑杆是「相对主题表面」的乘数：100% 时 auto 主题就是会话卡片那张半透明底。
    // 这里直接复用已解析的通道，不再走一次 canvas 解析。
    background: rgba
      ? `rgba(${rgba[0]}, ${rgba[1]}, ${rgba[2]}, ${Number((rgba[3] * bgOpacity).toFixed(3))})`
      : withAlpha(background, bgOpacity),
    foreground: rgbaOf(foreground),
    cursor: rgbaOf(accent),
    // 光标压在自身背景上，用不透明版避免块状光标里的字符看不清
    cursorAccent: rgba ? `rgba(${rgba[0]}, ${rgba[1]}, ${rgba[2]}, 1)` : background,
    selectionBackground: withAlpha(accent, 0.28),
    brightBlack: rgbaOf(read('--text-disabled', '#5c6370')),
  }
}
