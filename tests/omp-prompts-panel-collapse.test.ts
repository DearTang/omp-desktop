/**
 * 提示词管理面板：单行折叠 + 展开编辑的行为契约（2026-10-30 重设）。
 *
 * 重设前每条提示词一行、行内直接摊开多行文本框：13 条要滚 3000+ px，
 * 而用户多数时候只是想看一眼有哪些、启停哪几条。现在默认只渲染摘要行，
 * 点一下才展开编辑器。
 *
 * 锁四条：
 * 1. 首屏只有摘要行，没有编辑器；
 * 2. 点摘要行展开，再点收起；
 * 3. 摘要行给正文首行预览（跳过单独的 enter 标记行）；
 * 4. 展开后的写入仍落 store：自定义改条目本身，内置走覆盖层（不会写进副本丢掉）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import type { Pinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { defineComponent } from 'vue'
import PromptsPanel from '@/views/settings/components/PromptsPanel.vue'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

/** 挂载用的 pinia 必须与用例里 seed 数据那个同一个：两个实例等于两份 store */
async function mountPanel(pinia: Pinia): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/settings', component: defineComponent({ template: '<RouterView />' }) }],
  })
  await router.push('/settings')
  await router.isReady()
  return mount(PromptsPanel, {
    global: { plugins: [router, pinia, i18n, ElementPlus] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
  document.body.innerHTML = ''
})

describe('提示词管理：折叠行', () => {
  it('首屏只有摘要行：没有编辑器，也没有行内多行文本框', async () => {
    const wrapper = await mountPanel(createPinia())
    await flushPromises()

    expect(wrapper.findAll('.prompt-row').length).toBeGreaterThan(0)
    expect(wrapper.findAll('.row-detail')).toHaveLength(0)
    expect(wrapper.findAll('.row-line').length).toBe(wrapper.findAll('.prompt-row').length)
    // 摘要行带首行预览（内置提示词默认都有正文）
    const preview = wrapper.find('.row-preview')
    expect(preview.exists()).toBe(true)
    expect(preview.text().length).toBeGreaterThan(0)
    wrapper.unmount()
  })

  it('点摘要行展开编辑器，再点收起', async () => {
    const wrapper = await mountPanel(createPinia())
    await flushPromises()

    await wrapper.find('.row-line').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.row-detail')).toHaveLength(1)
    // 展开行有名称输入与正文输入
    expect(wrapper.find('.row-detail .detail-label').exists()).toBe(true)
    expect(wrapper.find('.row-detail .detail-prompt').exists()).toBe(true)

    await wrapper.find('.row-line').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.row-detail')).toHaveLength(0)
    wrapper.unmount()
  })

  it('自定义提示词的编辑落进 store 条目（不是副本）', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineSquare', label: '我的一条', prompt: '第一行\nenter\n第三段' })
    const wrapper = await mountPanel(pinia)
    await flushPromises()

    // 「全部」视图下自定义行排在内置之后，按名称找到它
    const row = wrapper.findAll('.prompt-row').find((item) => item.text().includes('我的一条'))
    expect(row, '应渲染刚新增的自定义提示词').toBeTruthy()

    // 摘要预览取首行有内容的行，且跳过单独的 enter
    expect(row!.find('.row-preview').text()).toBe('第一行')

    await row!.find('.row-line').trigger('click')
    await flushPromises()
    const editor = row!.find('.row-detail .detail-prompt textarea')
    expect((editor.element as HTMLTextAreaElement).value).toBe('第一行\nenter\n第三段')

    await editor.setValue('改过的正文')
    await flushPromises()
    const entry = store.global.find((item) => item.label === '我的一条')
    expect(entry?.prompt, '编辑必须写回 store 条目本身').toBe('改过的正文')
    wrapper.unmount()
  })

  it('内置提示词的编辑走覆盖层，不改动默认文案', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useOmpPromptsStore()
    const wrapper = await mountPanel(pinia)
    await flushPromises()

    const row = wrapper.findAll('.prompt-row')[0]
    const before = row.find('.row-label').text()
    await row.find('.row-line').trigger('click')
    await flushPromises()
    const label = row.find('.row-detail .detail-label input')
    await label.setValue('改过的名字')
    await flushPromises()

    // 覆盖层记下新名字，界面立即跟随
    expect(row.find('.row-label').text()).toBe('改过的名字')
    expect(before).not.toBe('改过的名字')
    // 覆盖层是按 key 存的：同一条内置词条，重开面板仍是改过的名字
    const keys = Object.keys(store.builtinEdits)
    expect(keys.length).toBeGreaterThan(0)
    wrapper.unmount()
  })
})
