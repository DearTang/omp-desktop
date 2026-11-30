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
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchHome from '@/views/workbench/index.vue'
import {
  createPersona,
  draftPersona,
  resetPersonasForTest,
  selectDraftPersona,
  selectPersona,
  setSessionPersona,
} from '@/stores/modules/omp-personas'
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
async function openSession(router: Router, taskId: string, expectStarts = startCalls.length + 1) {
  await router.push({ path: '/workbench', query: { task: taskId, cwd: 'F:\\demo' } })
  await vi.waitFor(() => {
    expect(startCalls.length).toBeGreaterThanOrEqual(expectStarts)
  })
  await flushPromises()
}

/** 从新建任务页发一条消息：真实链路（chip 预选 → createSession → agent_start） */
async function sendWelcome(
  wrapper: VueWrapper,
  router: Router,
  text: string,
  expectStarts = startCalls.length + 1,
) {
  await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\demo', t: String(Date.now()) } })
  await flushPromises()
  await wrapper.find('.welcome-input textarea').setValue(text)
  await wrapper.find('.welcome-send-btn').trigger('click')
  await vi.waitFor(
    () => {
      expect(startCalls.length).toBeGreaterThanOrEqual(expectStarts)
    },
    { timeout: 8000 },
  )
  await flushPromises()
}

beforeEach(() => {
  resetPersonasForTest()
  startCalls.length = 0
  localStorage.clear()
})

afterEach(() => {
  disposeAllSessions()
})

describe('人格注入到 spawn 参数', () => {
  it('新建任务页选的人格正文进到 agent_start 的 appendSystemPrompt', async () => {
    selectDraftPersona('p-does-not-exist') // 不存在的 id → 取消选中，不留悬空
    const persona = createPersona('数据工程师', '你是资深数据工程师，先看表结构再写 SQL。')!
    selectDraftPersona(persona.id)

    const { wrapper, router } = await mountWorkbench()
    await sendWelcome(wrapper, router, '看看这个项目')

    const prompt = String(startCalls.at(-1)?.appendSystemPrompt ?? '')
    expect(prompt).toContain('角色定义')
    expect(prompt).toContain('你是资深数据工程师')
    wrapper.unmount()
  })

  it('预选只消费一次：下一次新建会话不注入（每次都要重新选）', async () => {
    const persona = createPersona('数据工程师', '你是资深数据工程师。')!
    selectDraftPersona(persona.id)

    const { wrapper, router } = await mountWorkbench()
    await sendWelcome(wrapper, router, '第一个任务')
    expect(String(startCalls.at(-1)?.appendSystemPrompt ?? '')).toContain('你是资深数据工程师')

    // 回到新建任务页再发一单：人格不再沿用上一次
    const next = startCalls.length + 1
    await sendWelcome(wrapper, router, '第二个任务', next)
    expect(String(startCalls.at(-1)?.appendSystemPrompt ?? '')).not.toContain('角色定义')
    wrapper.unmount()
  })

  it('新建任务页的 chip 在会话启动后回到「无人格」（不沿用上一次）', async () => {
    const persona = createPersona('数据工程师', '你是资深数据工程师。')!
    const { wrapper, router } = await mountWorkbench()
    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\demo', t: '1' } })
    await flushPromises()

    const chipLabel = () => wrapper.find('.persona-chip-label').text()
    expect(chipLabel()).toBe('无人格')

    // 走真实交互：点 chip → 在弹出列表里选人格
    await wrapper.find('.persona-chip').trigger('click')
    await flushPromises()
    const item = Array.from(document.querySelectorAll<HTMLButtonElement>('.persona-item')).find((el) =>
      el.textContent?.includes(persona.name),
    )
    expect(item, '人格列表里应有刚创建的人格').toBeTruthy()
    item!.click()
    await flushPromises()
    expect(chipLabel()).toBe('数据工程师')

    // 发一单 → 会话启动 → 回新建任务页：chip 不再带上一单的选择
    await wrapper.find('.welcome-input textarea').setValue('第一个任务')
    await wrapper.find('.welcome-send-btn').trigger('click')
    await vi.waitFor(() => expect(startCalls.length).toBeGreaterThan(0), { timeout: 8000 })
    await flushPromises()
    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\demo', t: '2' } })
    await flushPromises()
    expect(chipLabel()).toBe('无人格')
    wrapper.unmount()
  })

  it('恢复历史会话沿用会话记录的人格', async () => {
    const pickedPersona = createPersona('预选人格', '预选人格正文。')!
    const recorded = createPersona('会话人格', '会话人格正文。')!
    selectDraftPersona(pickedPersona.id)
    setSessionPersona('mock-task-1', recorded.id)

    const { wrapper, router } = await mountWorkbench()
    await openSession(router, 'mock-task-1')

    const prompt = String(startCalls.at(-1)?.appendSystemPrompt ?? '')
    expect(prompt).toContain('会话人格正文')
    expect(prompt).not.toContain('预选人格正文')
    wrapper.unmount()
  })

  it('打开历史会话不注入全局默认，也不顺走新建任务页的预选', async () => {
    const fallbackPersona = createPersona('全局人格', '全局人格正文。')!
    const pickedPersona = createPersona('预选人格', '预选人格正文。')!
    selectPersona(fallbackPersona.id)
    selectDraftPersona(pickedPersona.id)

    const { wrapper, router } = await mountWorkbench()
    await openSession(router, 'mock-task-2')

    expect(String(startCalls.at(-1)?.appendSystemPrompt ?? '')).not.toContain('角色定义')
    expect(draftPersona()?.id).toBe(pickedPersona.id)
    wrapper.unmount()
  })
})
