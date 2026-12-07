/** 可变行高列表的纯索引与视口计算。DOM 测量由 TranscriptPane 负责。 */
export interface VisibleRange {
  start: number
  end: number
  /** 不含 overscan 的实际可见区间，用于滚动锚点 */
  visibleStart: number
  visibleEnd: number
}

export interface RowOffset {
  /** 每一行之前的累计高度，长度 = count + 1 */
  offsets: Float64Array
  total: number
}

const DEFAULT_ROW_HEIGHT = 96

export function buildRowOffsets(heights: readonly number[], fallback = DEFAULT_ROW_HEIGHT): RowOffset {
  const offsets = new Float64Array(heights.length + 1)
  for (let index = 0; index < heights.length; index += 1) {
    const height = Number.isFinite(heights[index]) && heights[index]! > 0 ? heights[index]! : fallback
    offsets[index + 1] = offsets[index]! + height
  }
  return { offsets, total: offsets[heights.length] ?? 0 }
}

/** 二分定位 scrollTop 所在行；恰好落在行边界时归到下一行。 */
export function rowAtOffset(offsets: Float64Array, scrollTop: number): number {
  const last = offsets.length - 2
  if (last < 0) return 0
  let low = 0
  let high = last
  const target = Math.max(0, scrollTop)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (offsets[middle]! <= target) low = middle
    else high = middle - 1
  }
  return low
}

export function computeVisibleRange(
  offsets: Float64Array,
  scrollTop: number,
  viewportHeight: number,
  overscanPx = 480,
): VisibleRange {
  const count = Math.max(0, offsets.length - 1)
  if (count === 0) return { start: 0, end: 0, visibleStart: 0, visibleEnd: 0 }
  const top = Math.max(0, scrollTop)
  const bottom = top + Math.max(1, viewportHeight)
  const visibleStart = Math.min(count - 1, rowAtOffset(offsets, top))
  const visibleEnd = Math.min(count - 1, rowAtOffset(offsets, Math.max(top, bottom - 1)))
  const start = Math.max(0, rowAtOffset(offsets, top - overscanPx))
  const end = Math.min(count, rowAtOffset(offsets, bottom + overscanPx) + 1)
  return { start, end, visibleStart, visibleEnd }
}

/** 只重建受影响行之后的前缀高度；单行测高只更新受影响的后缀。 */
export function updateRowHeight(
  offsets: Float64Array,
  index: number,
  height: number,
  fallback = DEFAULT_ROW_HEIGHT,
): boolean {
  if (index < 0 || index >= offsets.length - 1) return false
  const next = Number.isFinite(height) && height > 0 ? height : fallback
  const previous = offsets[index + 1]! - offsets[index]!
  if (Math.abs(previous - next) < 0.5) return false
  const delta = next - previous
  for (let cursor = index + 1; cursor < offsets.length; cursor += 1) offsets[cursor]! += delta
  return true
}
