import { describe, expect, it, vi } from 'vitest'
import { useAsyncState } from '@/composables/useAsyncState'

describe('useAsyncState', () => {
  it('新执行会取消旧请求且只保留最新结果', async () => {
    const signals: AbortSignal[] = []
    let resolveFirst!: (value: number) => void
    const fetcher = vi.fn((signal: AbortSignal) => {
      signals.push(signal)
      if (signals.length === 1) return new Promise<number>((resolve) => { resolveFirst = resolve })
      return Promise.resolve(2)
    })
    const state = useAsyncState(fetcher, 0)

    const first = state.execute()
    await state.execute()
    expect(signals[0].aborted).toBe(true)
    expect(state.data.value).toBe(2)
    resolveFirst(1)
    await first
    expect(state.data.value).toBe(2)
  })

  it('cancel 会停止 loading', async () => {
    const state = useAsyncState(() => new Promise<number>(() => undefined), 0)
    void state.execute()
    expect(state.loading.value).toBe(true)
    state.cancel()
    expect(state.loading.value).toBe(false)
  })
})
