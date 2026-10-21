import { describe, expect, it, vi } from 'vitest'
import { remountCurrentPage } from '@/layouts/components/AppMain/page-refresh'

describe('remountCurrentPage', () => {
  it('缓存页面先移出 include，再隐藏重挂并恢复缓存', async () => {
    const events: string[] = []
    await remountCurrentPage({
      routeName: 'Orders',
      cachedNames: ['Orders'],
      removeCache: (name) => events.push(`remove:${name}`),
      restoreCache: (name) => events.push(`restore:${name}`),
      setVisible: (visible) => events.push(`visible:${visible}`),
      tick: vi.fn(async () => { events.push('tick') }),
    })

    expect(events).toEqual([
      'remove:Orders',
      'visible:false',
      'tick',
      'tick',
      'visible:true',
      'tick',
      'restore:Orders',
    ])
  })

  it('非缓存页面不会误加入 keep-alive', async () => {
    const restore = vi.fn()
    await remountCurrentPage({
      routeName: 'Login',
      cachedNames: [],
      removeCache: vi.fn(),
      restoreCache: restore,
      setVisible: vi.fn(),
      tick: async () => undefined,
    })
    expect(restore).not.toHaveBeenCalled()
  })
})
