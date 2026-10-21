/**
 * 登录临时承载会话（login-carrier）守卫逻辑：
 * - 无承载时起临时 omp 会话并设为 uiCarrierSession（复用不重复起进程）；
 * - 已有存活承载直接复用，不起临时进程；
 * - release 只在临时会话「让位」后回收（仍是当前承载时 no-op）；
 * - teardown 是面板离开的整体回收，busy（登录进行中）时两种回收都被拦住；
 * - start 失败抛错并回收进程，不留残骸（下次 ensure 重新起）。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import {
  ensureLoginCarrier,
  releaseLoginCarrier,
  setLoginCarrierBusy,
  teardownLoginCarrier,
} from '@/services/omp/login-carrier'
import { OmpSession } from '@/services/omp/rpc-client'
import * as registry from '@/services/omp/session-registry'

const setCarrierSession = (value: unknown) =>
  (registry as unknown as { __setCarrierSession: (v: unknown) => void }).__setCarrierSession(value)

vi.mock('@/services/omp/rpc-client', () => {
  // 方法挂 prototype：测试里 spyOn 原型即可拦截新实例的 start/dispose
  class FakeOmpSession {
    tabId: string
    disposed = false
    state = { status: { exitCode: null as number | null } }
    constructor(tabId: string) {
      this.tabId = tabId
    }
    async start(_options: Record<string, unknown>): Promise<void> {
      /* resolve */
    }
    dispose(): void {
      this.disposed = true
    }
    get isDisposed(): boolean {
      return this.disposed
    }
  }
  return { OmpSession: FakeOmpSession }
})

vi.mock('@/services/omp/session-registry', async () => {
  // shallowRef：ref 会把 OmpSession 实例深代理成 reactive proxy，
  // 身份比较（toBe / ===）会失真——真实注册表也是 shallowRef + computed
  const { shallowRef } = await import('vue')
  const session = shallowRef(null)
  return {
    uiCarrierSession: session,
    setUiCarrierPreferred: (value: unknown) => {
      session.value = value as never
    },
    __setCarrierSession: (value: unknown) => {
      session.value = value as never
    },
  }
})

// 承载会话不再读 settings 里的代理（代理解析已收口到 Rust 的 proxy 模块），
// 但登录面板仍会碰 store 的其他字段，桩保持最小可用
vi.mock('@/stores/modules/omp-settings', () => ({
  useOmpSettingsStore: () => ({}),
}))

/** 模拟一个存活的「真实任务会话」 */
function fakeRealSession() {
  return { state: { status: { exitCode: null } }, isDisposed: false }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.restoreAllMocks()
  setLoginCarrierBusy(false)
  teardownLoginCarrier()
  setCarrierSession(null)
})

describe('登录临时承载会话', () => {
  it('无承载：起临时会话并设为承载；重复取复用同一实例', async () => {
    const startSpy = vi.spyOn(OmpSession.prototype, 'start')
    const carrier = await ensureLoginCarrier()
    expect(startSpy).toHaveBeenCalledTimes(1)
    expect(startSpy).toHaveBeenCalledWith(expect.objectContaining({ cwd: '.', thinking: 'minimal' }))
    expect(registry.uiCarrierSession.value).toBe(carrier)

    const again = await ensureLoginCarrier()
    expect(again).toBe(carrier)
    expect(startSpy).toHaveBeenCalledTimes(1)
  })

  it('并发 ensure 共享同一次启动 Promise，不会重复拉起 omp', async () => {
    const starting = deferred<void>()
    const startSpy = vi.spyOn(OmpSession.prototype, 'start').mockReturnValueOnce(starting.promise)

    const first = ensureLoginCarrier()
    const second = ensureLoginCarrier()
    expect(startSpy).toHaveBeenCalledTimes(1)

    starting.resolve()
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(registry.uiCarrierSession.value).toBe(a)
  })

  it('teardown 使在途启动失效；迟到的旧进程只回收自己，不覆盖新承载', async () => {
    const firstStart = deferred<void>()
    const secondStart = deferred<void>()
    const startSpy = vi
      .spyOn(OmpSession.prototype, 'start')
      .mockReturnValueOnce(firstStart.promise)
      .mockReturnValueOnce(secondStart.promise)
    const disposeSpy = vi.spyOn(OmpSession.prototype, 'dispose')

    const first = ensureLoginCarrier()
    teardownLoginCarrier()
    const second = ensureLoginCarrier()
    expect(startSpy).toHaveBeenCalledTimes(2)

    secondStart.resolve()
    const carrier = await second
    const firstRejected = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    firstStart.resolve()
    await firstRejected

    expect(registry.uiCarrierSession.value).toBe(carrier)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  it('已有存活承载：直接复用，不起临时进程', async () => {
    const startSpy = vi.spyOn(OmpSession.prototype, 'start')
    const real = fakeRealSession()
    setCarrierSession(real)
    const got = await ensureLoginCarrier()
    expect(got).toBe(real as never)
    expect(startSpy).not.toHaveBeenCalled()
    expect(registry.uiCarrierSession.value).toBe(real as never)
  })

  it('release：仍是当前承载时 no-op，让位后才回收', async () => {
    const disposeSpy = vi.spyOn(OmpSession.prototype, 'dispose')
    const carrier = await ensureLoginCarrier()

    // 用户还停在登录面板：不能把脚下的会话抽走
    releaseLoginCarrier()
    expect(disposeSpy).not.toHaveBeenCalled()

    // 真实会话接管承载（工作台打开任务改写了 preferred）
    setCarrierSession(fakeRealSession())
    releaseLoginCarrier()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  it('teardown：面板离开整体回收并撤承载；busy 期间拦截', async () => {
    const disposeSpy = vi.spyOn(OmpSession.prototype, 'dispose')
    const carrier = await ensureLoginCarrier()

    // 登录进行中：面板失活也不回收
    setLoginCarrierBusy(true)
    teardownLoginCarrier()
    expect(disposeSpy).not.toHaveBeenCalled()

    setLoginCarrierBusy(false)
    teardownLoginCarrier()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(registry.uiCarrierSession.value).toBeNull()
  })

  it('强制 teardown：登录中关闭弹窗也会立即中止并撤承载', async () => {
    const disposeSpy = vi.spyOn(OmpSession.prototype, 'dispose')
    const carrier = await ensureLoginCarrier()

    setLoginCarrierBusy(true)
    teardownLoginCarrier(true)

    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(registry.uiCarrierSession.value).toBeNull()
    const next = await ensureLoginCarrier()
    expect(next).not.toBe(carrier)
  })

  it('start 失败：抛错并回收进程，不留残骸（下次 ensure 重新起）', async () => {
    const startSpy = vi.spyOn(OmpSession.prototype, 'start')
    const disposeSpy = vi.spyOn(OmpSession.prototype, 'dispose')
    startSpy.mockRejectedValueOnce(new Error('spawn fail'))

    await expect(ensureLoginCarrier()).rejects.toThrow('spawn fail')
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(registry.uiCarrierSession.value).toBeNull()

    // 无残留：下一次 ensure 正常起新会话
    const carrier = await ensureLoginCarrier()
    expect(startSpy).toHaveBeenCalledTimes(2)
    expect(registry.uiCarrierSession.value).toBe(carrier)
  })
})
