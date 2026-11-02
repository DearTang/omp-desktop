/**
 * 人格注入的端到端回归：人格正文必须真的进到 spawn 参数里。
 *
 * 锁的是「选了人格却没生效」这条链路的最后一段：
 *   store（会话归属） → workbench createSession → appendSystemPrompt → agent_start
 * 之前这条链路上有四种静默失效（悬空 id、空串被 filter 掉、?.trim() || undefined、
 * Rust 侧空值不 push flag），任何一处断了界面上都毫无异常。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { Router } from 'vue-router'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchHome from '@/views/workbench/index.vue'
import { createPersona, resetPersonasForTest, selectPersona, setSessionPersona } from '@/stores/modules/omp-personas'
import { disposeAllSessions } from '@/services/omp/session-registry'

/** 抓 agent_start 的实参：注入文本就在 appendSystemPrompt 里 */
const startCalls: Array<Record<string, unknown>> = []

// 动态 import 只为拿到 mock 实现：vi.mock 的工厂会被提升，静态 import 会先于 mock 生效
vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'agent_start') startCalls.push(args ?? {})
      return mock.invokeMock<T>(cmd, args)
    },
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) => mock.subscribeMock(channel, handler),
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

/** 打开一个会话并等到 spawn 真的发生（等信号，不靠定时等待） */
async function openSession(router: Router, taskId: string) {
  await router.push({ path: '/workbench', query: { task: taskId, cwd: 'F:\\demo' } })
  await vi.waitFor(() => {
    expect(startCalls.length).toBeGreaterThan(0)
  })
  await flushPromises()
}

beforeEach(() => {
  resetPersonasForTest()
  startCalls.length = 0
})

afterEach(() => {
  disposeAllSessions()
})

describe('人格注入到 spawn 参数', () => {
  it('选中的人格正文进到 agent_start 的 appendSystemPrompt', async () => {
    selectPersona('p-does-not-exist') // 不存在的 id → 取消选中，不留悬空
    const persona = createPersona('数据工程师', '你是资深数据工程师，先看表结构再写 SQL。')!
    selectPersona(persona.id)

    const { wrapper, router } = await mountWorkbench()
    await openSession(router, 'mock-task-1')

    const prompt = String(startCalls.at(-1)?.appendSystemPrompt ?? '')
    expect(prompt).toContain('角色定义')
    expect(prompt).toContain('你是资深数据工程师')
    wrapper.unmount()
  })

  it('会话记录里的人格优先于全局默认（各会话各记各的）', async () => {
    const globalPersona = createPersona('全局人格', '全局人格正文。')!
    const sessionPersona = createPersona('会话人格', '会话人格正文。')!
    selectPersona(globalPersona.id)
    setSessionPersona('mock-task-1', sessionPersona.id)

    const { wrapper, router } = await mountWorkbench()
    await openSession(router, 'mock-task-1')

    const prompt = String(startCalls.at(-1)?.appendSystemPrompt ?? '')
    expect(prompt).toContain('会话人格正文')
    expect(prompt).not.toContain('全局人格正文')
    wrapper.unmount()
  })

  it('没有选中人格时不注入角色定义（不留空段）', async () => {
    const { wrapper, router } = await mountWorkbench()
    await openSession(router, 'mock-task-2')

    const prompt = String(startCalls.at(-1)?.appendSystemPrompt ?? '')
    expect(prompt).not.toContain('角色定义')
    wrapper.unmount()
  })
})
