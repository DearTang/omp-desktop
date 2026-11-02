/**
 * 应用更新状态机：每会话只自动查一次、失败静默、按版本号记录拒绝（换版本必弹）、
 * 下载/安装必须由用户点击触发。
 *
 * 说明：`checkOnce()` 里的「每会话一次」是模块级变量，所以那条用例放在最前面，
 * 其它用例统一走 `check()`（不受该变量影响）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const holders = vi.hoisted(() => ({
  download: { resolve: null as null | ((path: string) => void), reject: null as null | ((error: Error) => void) },
  progressHandler: null as null | ((payload: Record<string, unknown>) => void),
  installAppUpdate: vi.fn(async () => undefined),
  /** 手动放行「第一次 fetchLatestRelease」，用来造出检查在飞的时间窗 */
  latest: { resolve: null as null | ((value: AppRelease | PromiseLike<AppRelease | null> | null) => void) },
}))

vi.mock('@/api/omp/commands', () => ({
  downloadAppUpdate: vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        holders.download.resolve = resolve
        holders.download.reject = reject
      }),
  ),
  installAppUpdate: holders.installAppUpdate,
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  listenChannel: vi.fn(async (_channel: string, handler: (payload: Record<string, unknown>) => void) => {
    holders.progressHandler = handler
    return () => {
      holders.progressHandler = null
    }
  }),
}))

// 只替换网络调用，semver 比较等纯函数保持真实实现
vi.mock('@/services/omp/app-update', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/app-update')>()
  return { ...actual, fetchLatestRelease: vi.fn() }
})

import { downloadAppUpdate, installAppUpdate } from '@/api/omp/commands'
import { fetchLatestRelease, type AppRelease } from '@/services/omp/app-update'
import { useAppUpdateStore } from '@/stores/modules/app-update'

function release(version: string, assetUrl = 'https://gitee.com/argustang/omp-desktop/setup.exe'): AppRelease {
  return {
    version,
    tag: `v${version}`,
    url: `https://gitee.com/argustang/omp-desktop/releases/tag/v${version}`,
    publishedAt: '',
    assetUrl,
    assetName: 'OMP Desktop_x64-setup.exe',
    assetSize: 1000,
  }
}

/** 当前应用版本之上（一定算「有新版本」）与之下（一定算已最新）的版本号 */
const NEWER = '99.0.0'
const OLDER = '0.0.1'

/**
 * 点「更新」并等到底层下载调用真的发出。
 * accept() 里先 await 进度订阅再发起下载，测试必须等到那一刻才能拿到 resolve/reject。
 * 用对象包一层返回：直接把 promise 当返回值会被调用方的 await 链住（永远等不到 resolve）。
 */
async function startAccept(store: ReturnType<typeof useAppUpdateStore>): Promise<{ done: Promise<void> }> {
  const done = store.accept()
  await vi.waitFor(() => {
    if (!holders.download.resolve) throw new Error('下载尚未开始')
  })
  return { done }
}

describe('应用更新状态机', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    holders.progressHandler = null
    holders.download.resolve = null
    holders.download.reject = null
    holders.latest.resolve = null
  })

  it('每会话只自动检查一次；失败静默（不弹卡片、不写错误）', async () => {
    vi.mocked(fetchLatestRelease).mockResolvedValue(null)
    const store = useAppUpdateStore()

    await store.checkOnce()
    await store.checkOnce()

    expect(fetchLatestRelease).toHaveBeenCalledTimes(1)
    expect(store.release).toBeNull()
    expect(store.errorText).toBe('')
    expect(store.noticeVisible).toBe(false)
  })

  it('命中新版本：hasUpdate 与卡片可见都为真；已是最新则都不亮', async () => {
    const store = useAppUpdateStore()

    vi.mocked(fetchLatestRelease).mockResolvedValue(release(OLDER))
    await store.check()
    expect(store.release?.version).toBe(OLDER)
    expect(store.hasUpdate).toBe(false)
    expect(store.noticeVisible).toBe(false)

    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER))
    await store.check()
    expect(store.hasUpdate).toBe(true)
    expect(store.noticeVisible).toBe(true)
  })

  it('拒绝更新：绑定「版本号 + 拒绝」关系，同版本不再弹，换版本必弹', async () => {
    const store = useAppUpdateStore()
    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER))
    await store.check()

    store.ignore()
    expect(store.ignoredVersion).toBe(NEWER)
    expect(store.noticeVisible).toBe(false)

    // 再次检查到同一版本：仍然不弹（这就是「避免重复打扰」）
    await store.check()
    expect(store.noticeVisible).toBe(false)

    // 检测到不一致的新版本：重新弹
    vi.mocked(fetchLatestRelease).mockResolvedValue(release('99.1.0'))
    await store.check()
    expect(store.noticeVisible).toBe(true)
  })

  it('手动关闭卡片不等于拒绝：下次检查仍会提示', async () => {
    const store = useAppUpdateStore()
    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER))
    await store.check()

    store.closeNotice()
    expect(store.ignoredVersion).toBe('')
    expect(store.noticeVisible).toBe(false)

    await store.check()
    expect(store.noticeVisible).toBe(true)
  })

  it('点「更新」才下载：进度事件驱动百分比，完成后进入 ready', async () => {
    const store = useAppUpdateStore()
    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER))
    await store.check()

    // 检查完成不会自行开始下载
    expect(downloadAppUpdate).not.toHaveBeenCalled()

    const accepting = store.accept()
    expect(store.phase).toBe('downloading')
    await vi.waitFor(() => {
      if (!holders.download.resolve) throw new Error('下载尚未开始')
    })
    holders.progressHandler?.({ downloaded: 250, total: 1000 })
    expect(store.downloadPercent).toBe(25)

    holders.download.resolve?.('C:/tmp/omp-update-setup.exe')
    await accepting
    expect(store.phase).toBe('ready')
    expect(store.installerPath).toBe('C:/tmp/omp-update-setup.exe')
    expect(store.progress).toEqual({ downloaded: 250, total: 1000 })
  })

  it('下载失败进入 failed 并带上原因，重试回到 prompt', async () => {
    const store = useAppUpdateStore()
    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER))
    await store.check()

    const { done } = await startAccept(store)
    holders.download.reject?.(new Error('HTTP 500'))
    await done

    expect(store.phase).toBe('failed')
    expect(store.errorText).toContain('HTTP 500')

    store.retry()
    expect(store.phase).toBe('prompt')
    expect(store.errorText).toBe('')
  })

  it('release 没挂安装器附件时不下发下载，直接提示', async () => {
    const store = useAppUpdateStore()
    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER, ''))
    await store.check()

    await store.accept()
    expect(downloadAppUpdate).not.toHaveBeenCalled()
    expect(store.phase).toBe('failed')
    expect(store.errorText).not.toBe('')
  })

  it('点「立即安装并重启」才调用安装；安装失败可重试（重试直接回到 ready）', async () => {
    const store = useAppUpdateStore()
    vi.mocked(fetchLatestRelease).mockResolvedValue(release(NEWER))
    await store.check()

    const { done } = await startAccept(store)
    holders.download.resolve?.('C:/tmp/omp-update-setup.exe')
    await done

    vi.mocked(installAppUpdate).mockRejectedValueOnce(new Error('安装包不存在'))
    await store.install()
    expect(store.phase).toBe('failed')
    expect(store.errorText).toContain('安装包不存在')

    store.retry()
    expect(store.phase).toBe('ready')

    await store.install()
    expect(installAppUpdate).toHaveBeenCalledWith('C:/tmp/omp-update-setup.exe')
  })
})

/**
 * 「打开关于即检查」与启动时的静默检查撞车的那段时间窗。
 *
 * 旧实现的防重入是直接 return：点开对话框触发的检查被静默丢弃，界面停在
 * 「检查中」，等启动那次自己结束；它失败又不写 errorText，于是转圈停掉后
 * 一个结果都没有，必须再手点一次「检查更新」。
 */
describe('应用更新检查的在飞合并', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    holders.latest.resolve = null
  })

  it('静默检查在飞时手动检查只发一次请求，并复用它的结果', async () => {
    vi.mocked(fetchLatestRelease)
      .mockImplementationOnce(
        () =>
          new Promise<AppRelease | null>((resolve) => {
            holders.latest.resolve = resolve
          }),
      )
      .mockResolvedValue(release(NEWER))
    const store = useAppUpdateStore()

    const silent = store.check(true)
    const manual = store.check(false)
    expect(store.checking).toBe(true)

    holders.latest.resolve?.(release(NEWER))
    await Promise.all([silent, manual])

    // 合并成一次请求；静默那次拿到了结果，手动那次直接复用，不补跑
    expect(fetchLatestRelease).toHaveBeenCalledTimes(1)
    expect(store.hasUpdate).toBe(true)
    expect(store.checking).toBe(false)
  })

  it('静默检查空手而归时补跑一次带错误提示的检查（不再停在无结果的转圈上）', async () => {
    vi.mocked(fetchLatestRelease)
      .mockImplementationOnce(
        () =>
          new Promise<AppRelease | null>((resolve) => {
            holders.latest.resolve = resolve
          }),
      )
      .mockResolvedValue(null)
    const store = useAppUpdateStore()

    const silent = store.check(true)
    const manual = store.check(false)

    holders.latest.resolve?.(null)
    await Promise.all([silent, manual])

    // 静默那次失败按约定不写错误；手动那次不能空手，补跑一次拿到可见结论
    expect(fetchLatestRelease).toHaveBeenCalledTimes(2)
    expect(store.release).toBeNull()
    expect(store.errorText).not.toBe('')
    expect(store.checking).toBe(false)
  })
})
