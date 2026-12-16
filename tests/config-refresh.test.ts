import { describe, expect, it } from 'vitest'
import { onConfigRefreshRequested, requestConfigRefresh } from '@/services/omp/config-refresh'

describe('config-refresh：设置保存 → 工作台应用挂起变更', () => {
  it('保存后派发请求，订阅方收到；退订后不再收到', () => {
    let calls = 0
    const off = onConfigRefreshRequested(() => {
      calls += 1
    })
    requestConfigRefresh()
    expect(calls).toBe(1)
    off()
    requestConfigRefresh()
    expect(calls).toBe(1)
  })
})
