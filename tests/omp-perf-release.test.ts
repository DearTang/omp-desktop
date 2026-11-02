/**
 * 页脚「一键释放内存」的组件级行为（WorkbenchSidebar）。
 *
 * 单元层（tests/omp-app-perf-footer.test.ts）已钉住「哪些会话算空闲」的口径；
 * 这里钉住**动作链**：读候选 → 二次确认 → 只结束仍空闲的那些 → 结果提示。
 *
 * 为什么要组件级：释放是破坏性操作，判错一次就腰斩用户正在跑的回合。
 * 这里模拟「确认框打开期间会话起跑」这一竞态——它真实发生过（确认框是异步的，
 * 用户能在框里点开别处让会话跑起来），且错了就是数据损失。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { reactive } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import { disposeAllSessions, registerSession } from '@/services/omp/session-registry'

enableAutoUnmount(afterEach)
afterEach(() => {
  disposeAllSessions()
  vi.restoreAllMocks()
})

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => mock.invokeMock<T>(cmd, args),
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) =>
      mock.subscribeMock(channel, handler),
    parseFrame: (line: string) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return null
      }
    },
  }
})

const { confirmDialogMock, toastMock } = vi.hoisted(() => ({
  confirmDialogMock: vi.fn<(options: unknown) => Promise<boolean>>(),
  toastMock: vi.fn<(message: string, options?: unknown) => unknown>(),
}))
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    confirmDialog: (options: unknown) => confirmDialogMock(options),
    toast: (message: string, options?: unknown) => toastMock(message, options),
  }
})

setupMyUII18n(i18n)

const emptyView = { render: () => null }

let pinia: ReturnType<typeof createPinia>

/** 造一个「活着」的会话替身（exitCode=null 表示进程还在） */
function fakeSession(tabId: string, busy = false): OmpSession {
  const state = reactive(createTranscriptState())
  if (busy) state.status.streaming = true
  let disposed = false
  const session = {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    onRuntimeRelease: undefined as ((reason: string) => void) | undefined,
    dispose: vi.fn(() => {
      disposed = true
      session.onRuntimeRelease?.('disposed')
    }),
  } as unknown as OmpSession
  return session
}

async function mountSidebar(): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/workbench' },
      { path: '/workbench', name: 'WorkbenchHome', component: emptyView },
      { path: '/settings', name: 'Settings', component: emptyView },
    ],
  })
  await router.push('/workbench')
  await router.isReady()
  const wrapper = mount(WorkbenchSidebar, {
    global: { plugins: [router, i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

/** 页脚里的释放按钮（aria-label 是它的可访问名） */
function releaseButton(wrapper: VueWrapper) {
  const button = wrapper
    .findAll('.wb-footer button')
    .find((node) => node.attributes('aria-label') === '释放内存')
  if (!button) throw new Error('找不到释放内存按钮')
  return button
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  confirmDialogMock.mockReset()
  confirmDialogMock.mockResolvedValue(true)
})

describe('页脚一键释放内存', () => {
  it('没有空闲会话时不弹确认框，并如实说明是「正在跑的会话」占着内存', async () => {
    // 只有忙碌会话：整条会话不能结束（会腰斩回合），所以不弹确认框。
    // 但也不能只说「没有可释放的」——用户点它就是因为内存高，
    // 必须指认是那条正在跑的会话占着。
    const busy = fakeSession('tab-busy', true)
    registerSession(busy)
    const wrapper = await mountSidebar()

    await releaseButton(wrapper).trigger('click')
    await flushPromises()

    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(busy.dispose).not.toHaveBeenCalled()
    expect(toastMock).toHaveBeenCalledWith(
      expect.stringContaining('正在跑的会话'),
      { type: 'info' },
    )
    wrapper.unmount()
  })

  it('有空闲会话时先弹确认框，确认后才结束进程', async () => {
    const session = fakeSession('tab-idle')
    registerSession(session)
    const wrapper = await mountSidebar()

    // 确认框是异步的：用延迟 promise 把它停在「开着」的状态，
    // 才能断言「框开着时进程一个都没被结束」。
    let settle: (value: boolean) => void = () => undefined
    confirmDialogMock.mockImplementation(
      () => new Promise<boolean>((resolve) => { settle = resolve }),
    )

    await releaseButton(wrapper).trigger('click')
    await flushPromises()

    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    const options = confirmDialogMock.mock.calls[0][0] as { message: string; type?: string }
    expect(options.type).toBe('warning')
    expect(options.message).toContain('1')
    // 确认框还开着：进程一个都不能被结束
    expect(session.dispose).not.toHaveBeenCalled()

    settle(true)
    await flushPromises()

    expect(session.dispose).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('用户取消确认框时不结束任何进程', async () => {
    confirmDialogMock.mockResolvedValue(false)
    const session = fakeSession('tab-idle')
    registerSession(session)
    const wrapper = await mountSidebar()

    await releaseButton(wrapper).trigger('click')
    await flushPromises()

    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(session.dispose).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('确认框期间起跑的会话被放过（只结束仍空闲的）', async () => {
    const idle = fakeSession('tab-idle')
    registerSession(idle)
    const wrapper = await mountSidebar()

    // 确认框是异步的：这期间用户让会话跑起来了
    confirmDialogMock.mockImplementation(async () => {
      idle.state.status.streaming = true
      return true
    })

    await releaseButton(wrapper).trigger('click')
    await flushPromises()

    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(idle.dispose).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('正在跑的会话从一开始就不进候选', async () => {
    const busy = fakeSession('tab-busy', true)
    registerSession(busy)
    const wrapper = await mountSidebar()

    await releaseButton(wrapper).trigger('click')
    await flushPromises()

    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(busy.dispose).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('确认框期间候选全部起跑时不报「已结束 0 个」', async () => {
    const idle = fakeSession('tab-idle')
    registerSession(idle)
    const wrapper = await mountSidebar()

    // 确认框是异步的：这期间唯一那个候选起跑了
    confirmDialogMock.mockImplementation(async () => {
      idle.state.status.streaming = true
      return true
    })

    await releaseButton(wrapper).trigger('click')
    await flushPromises()

    expect(idle.dispose).not.toHaveBeenCalled()
    // 文案必须说「没有可释放的」，不能报成功说「已结束 0 个」——
    // 确认框里承诺了「将结束 1 个」，结果 0 个还报成功是自相矛盾。
    expect(toastMock).toHaveBeenCalledWith(
      expect.stringContaining('没有空闲的后台会话可释放'),
      { type: 'info' },
    )
    expect(toastMock).not.toHaveBeenCalledWith(
      expect.stringContaining('已结束'),
      expect.anything(),
    )
    wrapper.unmount()
  })
})
