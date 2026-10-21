import { describe, it, expect, vi } from 'vitest'
import { useTableQuery } from '@/composables/useTableQuery'
import type { PagedResponse } from '@/types/http'

function makeFetcher() {
  const calls: Record<string, unknown>[] = []
  const fetcher = vi.fn(async (q: Record<string, unknown>, _signal: AbortSignal): Promise<PagedResponse<{ id: number }>> => {
    calls.push(q)
    return { items: [{ id: Number(q.page) }], total: 100 }
  })
  return { fetcher, calls }
}

describe('useTableQuery', () => {
  it('fetchData 透传 page/page_size 与非空筛选', async () => {
    const { fetcher, calls } = makeFetcher()
    const q = useTableQuery(fetcher, { filter: { kw: '', status: 'active' } })
    await q.fetchData()
    expect(fetcher).toHaveBeenCalled()
    expect(calls[0]).toMatchObject({ page: 1, page_size: 20, status: 'active' })
    expect(calls[0]).not.toHaveProperty('kw')
    expect(q.total.value).toBe(100)
    expect(q.list.value).toEqual([{ id: 1 }])
  })

  it('search 回到第 1 页', async () => {
    const { fetcher, calls } = makeFetcher()
    const q = useTableQuery(fetcher)
    q.page.value = 5
    await q.search()
    expect(calls.at(-1)).toMatchObject({ page: 1 })
  })

  it('resetFields 恢复初始筛选并清空后加字段', async () => {
    const { fetcher } = makeFetcher()
    const q = useTableQuery(fetcher, { filter: { kw: 'a' } })
    ;(q.filter as Record<string, unknown>).kw = ''
    ;(q.filter as Record<string, unknown>).extra = 'x'
    await q.resetFields()
    expect(q.filter).toEqual({ kw: 'a' })
    expect(q.page.value).toBe(1)
  })

  it('竞态保护：慢的先发请求不覆盖后发结果', async () => {
    let resolveFirst!: (v: PagedResponse<{ id: number }>) => void
    let seq = 0
    const fetcher = vi.fn(() => {
      seq++
      const n = seq
      if (n === 1) {
        return new Promise<PagedResponse<{ id: number }>>((r) => (resolveFirst = r))
      }
      return Promise.resolve<PagedResponse<{ id: number }>>({ items: [{ id: 2 }], total: 2 })
    })

    const q = useTableQuery(fetcher)
    const p1 = q.fetchData() // 慢
    const p2 = q.fetchData() // 快
    await p2
    expect(q.list.value).toEqual([{ id: 2 }])
    resolveFirst({ items: [{ id: 1 }], total: 1 })
    await p1
    // 第一次（过期）结果不得覆盖
    expect(q.list.value).toEqual([{ id: 2 }])
    expect(q.total.value).toBe(2)
  })

  it('新查询会取消仍在执行的旧请求', async () => {
    const signals: AbortSignal[] = []
    let resolveFirst!: (v: PagedResponse<{ id: number }>) => void
    const fetcher = vi.fn((_query: Record<string, unknown>, signal: AbortSignal) => {
      signals.push(signal)
      if (signals.length === 1) {
        return new Promise<PagedResponse<{ id: number }>>((resolve) => { resolveFirst = resolve })
      }
      return Promise.resolve<PagedResponse<{ id: number }>>({ items: [{ id: 2 }], total: 1 })
    })

    const query = useTableQuery(fetcher)
    const first = query.fetchData()
    await query.fetchData()
    expect(signals[0].aborted).toBe(true)
    resolveFirst({ items: [{ id: 1 }], total: 1 })
    await first
    expect(query.list.value).toEqual([{ id: 2 }])
  })
})
