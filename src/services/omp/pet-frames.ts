/**
 * 桌宠精灵图帧质检：petdex 素材来自社区（多为 AI 生成），部分表存在"坏帧"——
 * 角色被画出自己的 96×104 画格，循环播到该帧时桌宠整只消失约一两百毫秒，
 * 表现为周期性闪烁、动画"跳帧重启"。
 *
 * 加载后按行统计每帧的不透明像素覆盖率，丢弃覆盖率远低于同行中位数的帧，
 * 再为每个状态生成"只含保留帧"的 keyframes（成对停靠点 + 等占比分段，仍是
 * 单条 transform 动画，保持纯合成器驱动、不引发透明窗重绘）。
 */

/** petdex 精灵图固定规格：8 列，每帧 192×208 */
export const SHEET_COLS = 8
export const FRAME_W = 192
export const FRAME_H = 208

/** 单行 8 帧覆盖率（0~1）→ 保留的帧序号（0 起） */
export function pickGoodFrames(coverage: number[]): number[] {
  const all = coverage.map((_, i) => i)
  const sorted = [...coverage].sort((a, b) => a - b)
  const median = (sorted[3] + sorted[4]) / 2
  // 整行几乎全空（比如该状态行没画）：按原样播，不做臆测
  if (median < 0.02) return all
  const good = coverage
    .map((cov, i) => [cov, i] as const)
    .filter(([cov]) => cov >= median * 0.35)
    .map(([, i]) => i)
  // 只剩一两帧说明整行都异常：同样回退原样播
  return good.length >= 2 ? good : all
}

/**
 * 加载精灵图并统计指定行每帧的覆盖率。行号 → 该行保留帧列表；任何失败返回 null
 * （调用方回退到全 8 帧播放，行为同旧版）。blob URL 同源可读；CDN 直引时带
 * crossOrigin（petdex 资产域返回 ACAO:*）。
 */
export async function analyzeSheetRows(
  sheet: string,
  rows: number[],
): Promise<Record<number, number[]> | null> {
  try {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('精灵图解码失败'))
      img.src = sheet
    })
    // 缩到 1/4 统计（每格 48×52）：覆盖率比例不变，读取量大降
    const scale = 0.25
    const cellW = Math.round(FRAME_W * scale)
    const cellH = Math.round(FRAME_H * scale)
    const canvas = document.createElement('canvas')
    canvas.width = cellW * SHEET_COLS
    canvas.height = Math.round(img.naturalHeight * scale)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx || canvas.height < cellH * Math.max(...rows) + cellH) return null
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    const plan: Record<number, number[]> = {}
    for (const row of rows) {
      const coverage: number[] = []
      for (let i = 0; i < SHEET_COLS; i++) {
        const { data } = ctx.getImageData(i * cellW, row * cellH, cellW, cellH)
        let opaque = 0
        for (let p = 3; p < data.length; p += 4) {
          if (data[p] > 16) opaque++
        }
        coverage.push(opaque / (cellW * cellH))
      }
      plan[row] = pickGoodFrames(coverage)
    }
    return plan
  } catch {
    return null
  }
}

/**
 * 生成各状态的跳帧 keyframes：保留帧等占比分段，每段用成对停靠点（值相同）
 * 保证段间瞬跳、段内不动；末段终点 100% 与下轮 0% 的衔接即帧尾→帧首的循环跳变。
 * states: 状态名 → 所在行；plan: 行号 → 保留帧；frameW: 显示帧宽（px）。
 */
export function buildKeyframesCSS(
  states: Record<string, { row: number }>,
  plan: Record<number, number[]>,
  frameW: number,
): string {
  return Object.entries(states)
    .map(([state, { row }]) => {
      const frames = plan[row] ?? [...Array(SHEET_COLS).keys()]
      const n = frames.length
      const stops = frames
        .map((frame, i) => {
          const from = ((i / n) * 100).toFixed(3)
          const to = i === n - 1 ? '100' : (((i + 1) / n) * 100 - 0.001).toFixed(3)
          return `  ${from}%, ${to}% { transform: translateX(${-frame * frameW}px); }`
        })
        .join('\n')
      return `@keyframes pet-kf-${state} {\n${stops}\n}`
    })
    .join('\n')
}
