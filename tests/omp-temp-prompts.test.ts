/**
 * 临时提示词：会话内一次性快捷指令。
 *
 * 锁三条行为契约（都会直接暴露给用户）：
 * 1. **按 tabId 隔离**：两个会话键下的条目互不可见（串台会让 A 会话的词在 B 里被点出去）；
 * 2. **落 sessionStorage、不落 localStorage**：刷新页面不丢，但绝不写入长期资产存储
 *    （写进 localStorage 就等于「永久提示词」，与产品语义相反）；
 * 3. **行首顺序与撤销**：新增的排在项目提示词之前；删除后可原样恢复（同 id）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import QuickPromptBar from '@/views/workbench/components/QuickPromptBar.vue'
import {
  addTempPrompt,
  discardTempPrompts,
  removeTempPrompt,
  restoreTempPrompt,
  useTempPrompts,
} from '@/views/workbench/components/temp-prompts'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

function mountBar(props: Record<string, unknown> = {}): VueWrapper {
  return mount(QuickPromptBar, {
    props: { cwd: '/tmp/demo-project', mode: 'session', ...props },
    attachTo: document.body,
    global: { plugins: [createPinia(), i18n, ElementPlus] },
  })
}

/** 取某个会话键下的条目（同一 store 实例，键不同即不同会话） */
function listOf(tabId: string): ReturnType<typeof useTempPrompts> {
  return useTempPrompts(() => tabId)
}

describe('临时提示词', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 模块级 Map 不清的话，上一个用例的 tab-a 条目会漏进下一个用例
    //（storage 清了、内存没清）——这正是「只清 storage 不清内存」要防的。
    discardTempPrompts('tab-a')
    discardTempPrompts('tab-b')
    sessionStorage.clear()
    localStorage.clear()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    discardTempPrompts('tab-a')
    discardTempPrompts('tab-b')
    sessionStorage.clear()
    localStorage.clear()
    document.body.innerHTML = ''
  })

  it('按会话键隔离：A 会话的条目不出现在 B 会话里', () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })

    expect(listOf('tab-a').value.map((item) => item.label)).toEqual(['跑测试'])
    expect(listOf('tab-b').value).toEqual([])
  })

  it('落 sessionStorage 而非 localStorage，刷新后按原键恢复', () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })

    const raw = sessionStorage.getItem('omp-temp-prompts:tab-a')
    expect(raw).toBeTruthy()
    expect(JSON.parse(raw ?? '[]')).toEqual([{ id: expect.any(String), label: '跑测试', prompt: 'pnpm test' }])
    // 长期资产存储里不能有它：那会让「本次有效」变成永久提示词
    expect(localStorage.getItem('omp-temp-prompts:tab-a')).toBeNull()
    expect(Object.keys(localStorage).some((key) => key.startsWith('omp-temp-prompts:'))).toBe(false)

    // 换一个 store 实例（模拟刷新后重新求值）：条目仍在
    expect(useTempPrompts(() => 'tab-a').value.map((item) => item.label)).toEqual(['跑测试'])
  })

  it('删除后可按原条目撤销恢复（id 不变）', () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })
    const target = listOf('tab-a').value[0]

    const removed = removeTempPrompt('tab-a', target.id)
    expect(removed?.label).toBe('跑测试')
    expect(listOf('tab-a').value).toEqual([])

    restoreTempPrompt('tab-a', removed!)
    expect(listOf('tab-a').value).toHaveLength(1)
    expect(listOf('tab-a').value[0].id).toBe(target.id)
  })

  it('撤销幂等：同一条目不会因重复恢复而被复制', () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })
    const entry = listOf('tab-a').value[0]
    removeTempPrompt('tab-a', entry.id)

    restoreTempPrompt('tab-a', entry)
    restoreTempPrompt('tab-a', entry)
    expect(listOf('tab-a').value).toHaveLength(1)
  })

  it('废弃会话键：条目从内存与 sessionStorage 一并清除', () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })
    expect(sessionStorage.getItem('omp-temp-prompts:tab-a')).toBeTruthy()

    discardTempPrompts('tab-a')

    expect(sessionStorage.getItem('omp-temp-prompts:tab-a')).toBeNull()
    // 重新求值不会从存储里复活
    expect(useTempPrompts(() => 'tab-a').value).toEqual([])
  })

  it('存储内容被写坏时不影响渲染（整排不崩）', () => {
    sessionStorage.setItem('omp-temp-prompts:tab-a', '{not-json')
    expect(useTempPrompts(() => 'tab-a').value).toEqual([])
  })

  it('行首顺序：临时 chip 排在项目提示词之前，且带删除 x', async () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })
    const wrapper = mountBar({ sessionKey: () => 'tab-a' })
    await wrapper.vm.$nextTick()

    const bar = wrapper.find('.quick-prompt-bar')
    // 行首固定组整体排在项目 chip 之前（组内：临时 chip → 新增 → 管理）
    const order = Array.from(bar.element.children).map((child) => child.className)
    const prefixIndex = order.findIndex((name) => name.includes('qp-prefix'))
    const projectIndex = order.findIndex((name) => name === 'qp-chip')
    expect(prefixIndex).toBeGreaterThanOrEqual(0)
    expect(projectIndex).toBeGreaterThan(prefixIndex)

    const prefixChildren = Array.from(wrapper.find('.qp-prefix').element.children).map((child) => child.className)
    expect(prefixChildren[0]).toContain('qp-chip--temp')
    // 临时 chip 之后是新增按钮与管理入口（顺序即「先内容、后动作」）
    expect(prefixChildren.filter((name) => name === 'qp-action')).toHaveLength(2)

    // 临时 chip 的名称区与删除 x 拆成两个按钮（嵌套 button 不合法）
    expect(wrapper.find('.qp-chip--temp').findAll('button')).toHaveLength(2)
  })

  it('欢迎态不渲染临时提示词（没有会话可归属）', async () => {
    addTempPrompt('tab-a', { label: '跑测试', prompt: 'pnpm test' })
    const wrapper = mountBar({ mode: 'welcome', sessionKey: () => 'tab-a' })
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.qp-chip--temp').exists()).toBe(false)
    // 设置按钮两种态都在（跳提示词管理与会话无关）
    expect(wrapper.findAll('.qp-action').length).toBeGreaterThan(0)
  })
})
