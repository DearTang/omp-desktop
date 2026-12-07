import { describe, expect, it } from 'vitest'
import { buildRowOffsets, computeVisibleRange, rowAtOffset, updateRowHeight } from '@/services/omp/transcript-viewport'

describe('可变行高视口索引', () => {
  it('空列表与单行列表不会越界', () => {
    expect(computeVisibleRange(buildRowOffsets([]).offsets, 0, 600)).toEqual({ start: 0, end: 0, visibleStart: 0, visibleEnd: 0 })
    const one = buildRowOffsets([120])
    expect(computeVisibleRange(one.offsets, 0, 600)).toEqual({ start: 0, end: 1, visibleStart: 0, visibleEnd: 0 })
  })

  it('混合行高按真实位置定位，边界归下一行', () => {
    const { offsets, total } = buildRowOffsets([100, 300, 50, 200])
    expect(total).toBe(650)
    expect(rowAtOffset(offsets, 0)).toBe(0)
    expect(rowAtOffset(offsets, 99)).toBe(0)
    expect(rowAtOffset(offsets, 100)).toBe(1)
    expect(rowAtOffset(offsets, 400)).toBe(2)
    expect(rowAtOffset(offsets, 9999)).toBe(3)
  })

  it('渲染区间包含上下 overscan，实际可见区间不包含', () => {
    const { offsets } = buildRowOffsets([100, 100, 100, 100, 100, 100])
    const range = computeVisibleRange(offsets, 200, 100, 150)
    expect(range).toEqual({ start: 0, end: 5, visibleStart: 2, visibleEnd: 2 })
    expect(computeVisibleRange(offsets, 0, 200, 0)).toEqual({ start: 0, end: 3, visibleStart: 0, visibleEnd: 1 })
  })

  it('测高只改变目标行之后的前缀，并忽略无效高度', () => {
    const { offsets } = buildRowOffsets([100, 100, 100])
    expect(updateRowHeight(offsets, 1, 180)).toBe(true)
    expect(Array.from(offsets)).toEqual([0, 100, 280, 380])
    expect(updateRowHeight(offsets, 1, 180)).toBe(false)
    expect(updateRowHeight(offsets, 1, Number.NaN)).toBe(true)
    expect(Array.from(offsets)).toEqual([0, 100, 196, 296])
    expect(updateRowHeight(offsets, 9, 20)).toBe(false)
  })
})
