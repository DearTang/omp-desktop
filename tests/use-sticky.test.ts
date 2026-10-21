/**
 * 回归：耗时计时器在轮内短暂无帧时停走、恢复时跳秒。
 *
 * 现场（会话 01a0de30）：耗时先变灰停住，几秒后又开始走，并一次性跳过停住的那几秒。
 * 成因是「进行中」被当成可靠的**否定**信号——一轮之内相邻工具调用之间、
 * 思考尚未落首个 token 时，streaming 与工具 running 会同时为假好几秒；
 * 定时器一停，useNow 恢复时重新对齐 Date.now()，停顿就被折进耗时里跳出来。
 *
 * 这里锁住粘性语义：变假后保持为真直到宽限耗尽，重新变真会取消待执行的关闭。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useSticky } from '@/composables/useSticky'

afterEach(() => {
  vi.useRealTimers()
})

function withSticky<T>(source: () => boolean, holdMs: number) {
  const scope = effectScope()
  const value = scope.run(() => useSticky(source, holdMs))!
  return { value, stop: () => scope.stop() }
}

describe('useSticky', () => {
  it('初始为真时立即为真', () => {
    vi.useFakeTimers()
    const src = ref(true)
    const { value, stop } = withSticky(() => src.value, 1000)
    expect(value.value).toBe(true)
    stop()
  })

  it('变假后仍保持为真，直到宽限耗尽', async () => {
    vi.useFakeTimers()
    const src = ref(true)
    const { value, stop } = withSticky(() => src.value, 1000)
    src.value = false
    await nextTick()
    expect(value.value).toBe(true)

    vi.advanceTimersByTime(999)
    expect(value.value).toBe(true)

    vi.advanceTimersByTime(2)
    expect(value.value).toBe(false)
    stop()
  })

  it('宽限期内重新变真会取消关闭，粘性保持', async () => {
    vi.useFakeTimers()
    const src = ref(true)
    const { value, stop } = withSticky(() => src.value, 1000)
    src.value = false
    await nextTick()
    vi.advanceTimersByTime(800)
    src.value = true
    await nextTick()

    // 原本会在 1000ms 触发的那次关闭必须被取消
    vi.advanceTimersByTime(5000)
    expect(value.value).toBe(true)
    stop()
  })

  it('反复闪烁（轮内多次无帧间隙）不会让标记掉下去', async () => {
    vi.useFakeTimers()
    const src = ref(true)
    const { value, stop } = withSticky(() => src.value, 1000)

    for (let i = 0; i < 5; i += 1) {
      src.value = false
      await nextTick()
      vi.advanceTimersByTime(600) // 间隙短于宽限
      src.value = true
      await nextTick()
      expect(value.value).toBe(true)
    }
    stop()
  })

  it('holdMs = 0 时退化为直通，不保留任何宽限', async () => {
    vi.useFakeTimers()
    const src = ref(true)
    const { value, stop } = withSticky(() => src.value, 0)
    src.value = false
    await nextTick()
    expect(value.value).toBe(false)
    stop()
  })

  it('初始为假时按宽限计时，而不是立即为真', () => {
    vi.useFakeTimers()
    const src = ref(false)
    const { value, stop } = withSticky(() => src.value, 1000)
    expect(value.value).toBe(false)
    vi.advanceTimersByTime(2000)
    expect(value.value).toBe(false)
    stop()
  })
})
