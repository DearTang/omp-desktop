/**
 * 新会话首条消息前的项目初始化闸门：
 * 项目级 AGENTS.md 不存在 → 弹居中确认框；确认后先发 /init、用户问题随 follow_up 排队；
 * 取消 / 已初始化 / 首条是斜杠命令时不插入 /init。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchHome from '@/views/workbench/index.vue'
import { disposeAllSessions } from '@/services/omp/session-registry'
import { OmpSession } from '@/services/omp/rpc-client'

const mocks = vi.hoisted(() => ({
  confirmDialog: vi.fn<(options: unknown) => Promise<boolean>>(),
  confirmDialogAction: vi.fn<(options: unknown) => Promise<'confirm' | 'cancel' | 'close'>>(),
  listContextFiles: vi.fn<(cwd?: string) => Promise<unknown>>(),
}))

// confirmDialog 是 MyUI 的 re-export 绑定，spyOn 拿不到可替换的槽位，必须整模块 mock
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    confirmDialog: mocks.confirmDialog,
    confirmDialogAction: mocks.confirmDialogAction,
  }
})

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, listContextFiles: mocks.listContextFiles }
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

setupMyUII18n(i18n)

const emptyView = { render: () => null }

async function mountWorkbench() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/workbench' },
      { path: '/workbench', name: 'WorkbenchHome', component: WorkbenchHome },
      { path: '/settings', name: 'Settings', component: emptyView },
      { path: '/terminal', name: 'Terminal', component: emptyView },
    ],
  })
  await router.push('/workbench')
  await router.isReady()
  const pinia = createPinia()
  const wrapper = mount(WorkbenchHome, {
    global: { plugins: [router, i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
  await flushPromises()
  return { wrapper, router }
}

/** 生效的项目级 AGENTS.md 条目（exists 即闸门判据） */
function agentsFile(exists: boolean): unknown {
  return [
    {
      kind: 'agents',
      scope: 'project',
      exists,
      readable: true,
      path: 'F:\\projInit\\AGENTS.md',
      revision: '',
      content: '',
    },
  ]
}

const promptSpies: Array<{ mockRestore: () => void }> = []

/** 拦截真实 RPC 下发，只记录工作台会话的 prompt 文本（顺序即断言对象）。
 *  自动命名走临时 `name-` 会话，同样经过原型方法——那几条不参与断言，转回真实实现，
 *  否则命名流程收不到回应会一直空转到超时。 */
function recordPrompts(): string[] {
  const prompts: string[] = []
  const original = OmpSession.prototype.prompt
  const spy = vi.spyOn(OmpSession.prototype, 'prompt')
  spy.mockImplementation(async function (this: OmpSession, message: string, behavior, images) {
    if (this.tabId.startsWith('name-')) return original.call(this, message, behavior, images)
    prompts.push(message)
  })
  promptSpies.push(spy)
  return prompts
}

async function sendWelcome(text: string, options: { clearStorage?: boolean } = {}) {
  if (options.clearStorage !== false) localStorage.clear()
  const { wrapper, router } = await mountWorkbench()
  await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projInit', t: '1' } })
  await flushPromises()
  await wrapper.find('.welcome-input textarea').setValue(text)
  await wrapper.find('.welcome-send-btn').trigger('click')
  await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
  await flushPromises()
  return wrapper
}

afterEach(() => {
  disposeAllSessions()
  for (const spy of promptSpies.splice(0)) spy.mockRestore()
  mocks.confirmDialog.mockReset()
  mocks.confirmDialogAction.mockReset()
  mocks.listContextFiles.mockReset()
})

enableAutoUnmount(afterEach)

describe('新会话首条消息前的项目初始化', () => {
  it('未初始化且用户确认：先 /init，用户问题紧随其后', async () => {
    mocks.listContextFiles.mockResolvedValue(agentsFile(false))
    mocks.confirmDialogAction.mockResolvedValue('confirm')
    const prompts = recordPrompts()

    const wrapper = await sendWelcome('帮我看看这个项目')

    expect(mocks.listContextFiles, '应按最终工作区判定').toHaveBeenCalledWith('F:\\projInit')
    expect(mocks.confirmDialogAction).toHaveBeenCalledTimes(1)
    expect(prompts[0]).toBe('/init')
    expect(prompts[1]).toContain('帮我看看这个项目')
    expect(prompts).toHaveLength(2)
    wrapper.unmount()
  })

  it('未初始化但用户取消：只发用户问题，此后该项目不再提示', async () => {
    mocks.listContextFiles.mockResolvedValue(agentsFile(false))
    mocks.confirmDialogAction.mockResolvedValue('cancel')
    const prompts = recordPrompts()

    const wrapper = await sendWelcome('先不初始化')

    expect(mocks.confirmDialogAction).toHaveBeenCalledTimes(1)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('先不初始化')
    wrapper.unmount()

    // 同项目再次新建任务发送：不再弹窗，也不再查文件
    const second = await sendWelcome('第二条', { clearStorage: false })
    expect(mocks.confirmDialogAction, '取消过就不该再问').toHaveBeenCalledTimes(1)
    expect(mocks.listContextFiles, '记忆命中后不必再查文件').toHaveBeenCalledTimes(1)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('第二条')
    second.unmount()
  })

  it('Esc / 点遮罩关闭只是临时关掉：下次仍提示', async () => {
    mocks.listContextFiles.mockResolvedValue(agentsFile(false))
    mocks.confirmDialogAction.mockResolvedValue('close')
    const prompts = recordPrompts()

    const wrapper = await sendWelcome('临时关掉')
    expect(prompts).toHaveLength(1)
    wrapper.unmount()

    const second = await sendWelcome('再试一次', { clearStorage: false })
    expect(mocks.confirmDialogAction, '关闭不等于不再询问').toHaveBeenCalledTimes(2)
    expect(prompts).toHaveLength(2)
    second.unmount()
  })

  it('已初始化：不弹窗、不插 /init', async () => {
    mocks.listContextFiles.mockResolvedValue(agentsFile(true))
    const prompts = recordPrompts()

    const wrapper = await sendWelcome('已有 AGENTS.md')

    expect(mocks.confirmDialogAction).not.toHaveBeenCalled()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('已有 AGENTS.md')
    wrapper.unmount()
  })

  it('首条是斜杠命令：不判定、不弹窗', async () => {
    const prompts = recordPrompts()

    const wrapper = await sendWelcome('/help')

    expect(mocks.listContextFiles).not.toHaveBeenCalled()
    expect(mocks.confirmDialogAction).not.toHaveBeenCalled()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('/help')
    wrapper.unmount()
  })
})
