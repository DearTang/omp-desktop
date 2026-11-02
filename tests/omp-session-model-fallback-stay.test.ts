/**
 * 「会话记录的模型已失效」回退后必须停在原会话页。
 *
 * 回归 2026-10-30：会话记录的供应商/模型被删或改名时，omp 以
 * `Could not restore model <selector>` 启动即退，回退逻辑换模型重开一次
 * （toast「已改用 X 重新打开」）。但 onExit **先**把路由改成 `?task=new`，
 * 而重开用的是同一个 taskId —— 重建后 activeTask 按新路由谁都匹配不上，
 * 用户被弹回新建任务页，与 toast 的承诺相反，只能自己再点一次那个会话。
 *
 * 这里用真实挂载 + mock RPC 复现整条链路：路由 query 驱动 createSession →
 * omp-exit（非 0 + stderr 报 restore 失败）→ 回退重开 → 断言界面仍在会话态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchHome from '@/views/workbench/index.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { disposeAllSessions, getTaskSession } from '@/services/omp/session-registry'

/** 按频道收拢监听器：测试自己往 omp-log / omp-exit 里灌事件 */
const channelHandlers = new Map<string, Array<(payload: Record<string, unknown>) => void>>()
/** 每次 spawn 的实参（tabId / resume / model 都在里面） */
const startCalls: Array<Record<string, unknown>> = []

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'agent_start') startCalls.push(args ?? {})
      return mock.invokeMock<T>(cmd, args)
    },
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) => {
      const list = channelHandlers.get(channel) ?? []
      list.push(handler)
      channelHandlers.set(channel, list)
      // 同时注册进 mock：ready / 会话信息等帧照旧送达会话
      return mock.subscribeMock(channel, handler)
    },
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

const TASK_ID = 'sess-model-fallback'
/** 重试要换用的模型：设置里的默认模型（用户机器上就是它） */
const RETRY_MODEL = 'stepFun/step-5-preview'

function emit(channel: string, payload: Record<string, unknown>): void {
  for (const handler of channelHandlers.get(channel) ?? []) handler(payload)
}

/** omp 启动即退：stderr 报「Could not restore model <会话记录的模型>」 */
function failStart(tabId: string): void {
  emit('omp-log', { tabId, line: `error: Could not restore model ${RETRY_MODEL}` })
  emit('omp-exit', { tabId, code: 1 })
}

async function mountWorkbench() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/workbench' },
      { path: '/workbench', name: 'WorkbenchHome', component: WorkbenchHome },
      { path: '/settings', name: 'Settings', component: { render: () => null } },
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
  return { wrapper, router, pinia }
}

/** 点侧栏某一行的等价物：路由带上 task/cwd，等第一次 spawn 真的发生 */
async function openSession(router: Awaited<ReturnType<typeof mountWorkbench>>['router']) {
  await router.push({ path: '/workbench', query: { task: TASK_ID, cwd: 'F:\\demo' } })
  await vi.waitFor(() => expect(startCalls.length).toBeGreaterThan(0), { timeout: 5000 })
  const spawn = startCalls[startCalls.length - 1]
  // 恢复会话不传 --model：由 omp 按会话文件自己还原
  expect(spawn.resume).toBe(TASK_ID)
  expect(spawn.model).toBeFalsy()
  return String(spawn.tabId)
}

beforeEach(() => {
  channelHandlers.clear()
  startCalls.length = 0
})

afterEach(() => {
  disposeAllSessions()
})

describe('会话模型失效的回退重开', () => {
  it('回退重开后仍停在原会话页，不跳新建任务页', async () => {
    const { wrapper, router, pinia } = await mountWorkbench()
    // 有默认模型可换才谈得上「回退重开」（没有它时走的是另一条提示路径）
    useOmpSettingsStore(pinia).defaultModel = RETRY_MODEL
    const tabId = await openSession(router)

    failStart(tabId)

    // 回退：换用默认模型重开一次（历史对话不丢）
    await vi.waitFor(() => expect(startCalls.length).toBe(2), { timeout: 5000 })
    expect(startCalls[1].resume).toBe(TASK_ID)
    expect(startCalls[1].model).toBe(RETRY_MODEL)

    await flushPromises()
    // 关键断言：路由没被改成 task=new，条目按原 taskId 重建，界面仍是会话态
    expect(router.currentRoute.value.query.task).toBe(TASK_ID)
    expect(getTaskSession(TASK_ID)).toBeTruthy()
    expect(wrapper.find('.composer-bar').exists()).toBe(true)
    expect(wrapper.find('.welcome-input').exists()).toBe(false)
    wrapper.unmount()
  })

  it('回退后仍失败（换过模型还是起不来）才跳欢迎态并说清原因', async () => {
    const { wrapper, router, pinia } = await mountWorkbench()
    useOmpSettingsStore(pinia).defaultModel = RETRY_MODEL
    const firstTabId = await openSession(router)

    failStart(firstTabId)
    await vi.waitFor(() => expect(startCalls.length).toBe(2), { timeout: 5000 })
    // 重开那次也退：链内已用过 session-model 回退，不再重试
    const secondTabId = String(startCalls[1].tabId)
    expect(secondTabId).not.toBe(firstTabId)
    failStart(secondTabId)
    await flushPromises()

    // 没有更多重试（不会无限重启），用户被引导去设置里挑模型
    expect(startCalls.length).toBe(2)
    expect(router.currentRoute.value.query.task).toBe('new')
    expect(wrapper.find('.welcome-input').exists()).toBe(true)
    wrapper.unmount()
  })
})
