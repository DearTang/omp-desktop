/**
 * omp 后台自更新（`update.auto`）的启动判定。
 *
 * 桌面端会话全部走 `--mode rpc-ui`，而 omp 的自更新只挂在交互式启动链路上，
 * 开关开了也没有进程执行它。判定函数就是补这条断链的唯一逻辑，边界情况
 * （未装 / 已最新 / 正在更新）必须逐个钉住，否则启动时会白跑一次安装链。
 */
import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { shouldAutoInstallOmp, useOmpAutoUpdate } from '@/composables/useOmpAutoUpdate'

/**
 * 读盘替身：挂起直到测试放行，复现「关于」页与启动链同时 load 的在飞窗口。
 * 旧版 load 用 `if (loading) return` 去重：并发的第二个调用立刻 resolve，
 * 读到的是加载前的默认 enabled=false。
 */
const mocks = vi.hoisted(() => ({
  read: null as PromiseWithResolvers<{ updateAuto?: boolean }> | null,
}))
vi.mock('@/api/omp/commands', () => ({
  readOmpConfig: () => {
    mocks.read = Promise.withResolvers<{ updateAuto?: boolean }>()
    return mocks.read.promise
  },
  saveOmpConfig: vi.fn(),
}))

describe('shouldAutoInstallOmp 启动判定', () => {
  it('开关已开、已装、且确认有新版本时才触发', () => {
    expect(
      shouldAutoInstallOmp({ enabled: true, installed: true, status: 'outdated', busy: false }),
    ).toBe(true)
  })

  it('开关未开（未设置与显式 false 都不算开）不触发', () => {
    expect(
      shouldAutoInstallOmp({ enabled: false, installed: true, status: 'outdated', busy: false }),
    ).toBe(false)
  })

  it('已是最新或版本还没查出来不触发', () => {
    for (const status of ['latest', 'unknown', 'checking', 'error'] as const) {
      expect(shouldAutoInstallOmp({ enabled: true, installed: true, status, busy: false })).toBe(false)
    }
  })

  it('未安装 / 装损坏时交给安装引导，不触发更新', () => {
    for (const status of ['missing', 'broken'] as const) {
      expect(shouldAutoInstallOmp({ enabled: true, installed: false, status, busy: false })).toBe(false)
    }
  })

  it('更新或安装已在进行中不重复触发', () => {
    expect(
      shouldAutoInstallOmp({ enabled: true, installed: true, status: 'outdated', busy: true }),
    ).toBe(false)
  })
})

describe('useOmpAutoUpdate 并发 load', () => {
  it('load 在飞时并发调用共享同一次读盘，后来者等到的是真实值', async () => {
    setActivePinia(createPinia())
    const autoUpdate = useOmpAutoUpdate()

    const first = autoUpdate.load()
    const second = autoUpdate.load()
    // 后来者 resolve 时开关必须已读到真实值：旧版 `if (loading) return`
    // 让 second 立刻 resolve、观察到加载前的默认 false
    const observed: boolean[] = []
    void second.then(() => observed.push(autoUpdate.enabled.value))

    mocks.read!.resolve({ updateAuto: true })
    await Promise.all([first, second])

    expect(observed).toEqual([true])
    expect(autoUpdate.enabled.value).toBe(true)
    expect(autoUpdate.ready.value).toBe(true)
  })
})
