/**
 * 终端字体探测：等宽字体（Cascadia/Consolas 等）普遍缺中文字形，xterm 直接用会
 * 出现豆腐块。这里在启动时（异步）探测本机可用的等宽字体与 CJK 字体，
 * 拼出「等宽首选 + CJK 回退」的字体栈 —— xterm 的 fontFamily 支持字体栈，
 * 浏览器按字形逐级回退，中英文都能正常显示。
 *
 * 探测流程（readShellFontStack）：
 * 1. Tauri 侧读 Windows Terminal PowerShell profile 的 font.face（用户最常用的源头）；
 * 2. canvas 测宽验证该字体在本机 webview 里真实可用；
 * 3. 不可用则从候选列表里挑一个本机装了的等宽；
 * 4. 拼成「首选等宽 + 候选等宽（去重截前 3）+ CJK 回退 + monospace 兜底」栈。
 *
 * 探测原理（canvas 测宽）：用 `"字体", monospace` 与裸 `monospace` 渲染同一串
 * 「中文 + 等宽拉丁」探针文本，宽度有差异说明该字体真实存在且参与渲染。
 */
import { readWindowsTerminalFont } from '@/api/omp/commands'

/** 等宽字体候选（按优先级：CJK 等宽字体先于通用等宽，确保中文宽度对齐） */
const MONO_CANDIDATES = [
  'Sarasa Mono SC',
  'Maple Mono NF CN',
  'CaskaydiaCove Nerd Font',
  'CaskaydiaCove Nerd Font Propo',
  'Cascadia Code',
  'Cascadia Mono',
  'JetBrains Mono',
  'Source Code Pro',
  'Fira Code',
  'Consolas',
  'Menlo',
  'DejaVu Sans Mono',
]

/** CJK 回退候选（覆盖 Windows / macOS / Linux 常见系统字体） */
const CJK_FALLBACKS = [
  'Microsoft YaHei',
  'Microsoft YaHei UI',
  'Noto Sans SC',
  'PingFang SC',
  'SimHei',
  'WenQuanYi Micro Hei',
]

const PROBE_TEXT = '中OMPa1'

function measure(ctx: CanvasRenderingContext2D, font: string): number {
  ctx.font = `48px ${font}`
  return ctx.measureText(PROBE_TEXT).width
}

/** 该字体是否真实安装（渲染宽度与裸 monospace 基线不同即命中） */
function isFontAvailable(ctx: CanvasRenderingContext2D, family: string): boolean {
  const baseline = measure(ctx, 'monospace')
  return Math.abs(measure(ctx, `"${family}", monospace`) - baseline) > 0.5
}

/**
 * 拼装终端字体栈。返回字符串 = CSS font-family 表达式，可直接喂给 xterm options.fontFamily；
 * 完全探测不到时返回 null（保持现有设置不变）。
 *
 * 结果形如：`"CaskaydiaCove Nerd Font", "Cascadia Code", "Microsoft YaHei", monospace`
 */
export async function readShellFontStack(): Promise<string | null> {
  try {
    // 等字体列表就绪再量，避免首帧测量不准
    await document.fonts.ready
  } catch {
    return null
  }
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const baseMono = MONO_CANDIDATES.filter((family) => isFontAvailable(ctx, family))
  if (baseMono.length === 0) return null

  // 1) 尝试从 Windows Terminal 拿首选字体
  let preferred: string | null = null
  try {
    const wt = await readWindowsTerminalFont()
    if (wt && isFontAvailable(ctx, wt.face)) {
      preferred = wt.face
    }
  } catch {
    /* WT 读不到就走通用探测 */
  }

  // 2) 拼栈：preferred 放最前（若可用），再补 baseMono 去重，CJK 回退，monospace 兜底
  const monoStack: string[] = []
  if (preferred) monoStack.push(preferred)
  for (const family of baseMono) {
    if (monoStack.includes(family)) continue
    monoStack.push(family)
    if (monoStack.length >= 3) break
  }
  const cjk = CJK_FALLBACKS.filter((family) => isFontAvailable(ctx, family))

  return [...monoStack, ...cjk, 'monospace'].join(', ')
}

/**
 * @deprecated 保留为向后兼容的纯 canvas 探测路径，新代码请用 readShellFontStack。
 * 新函数在原基础上增加 Windows Terminal 字体同步。
 */
export async function detectTerminalFontStack(): Promise<string | null> {
  return readShellFontStack()
}
