import { describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { renderMarkdown } from '@/services/omp/markdown'
import BtwPanel from '@/views/workbench/components/BtwPanel.vue'

setupMyUII18n(i18n)

/**
 * 侧问面板的两种宿主形态。
 *
 * 用户报的问题：侧问对话框里「一个框被另一个框包起来」。根因是面板沿用停靠形态的
 * 整套外壳（自己的标题行 + 关闭键 + 左边框），叠在 MyDialog 的标题与外框之上。
 * 这层守护钉住：嵌进对话框时面板不得再画自己的头部，外壳也不得留边框。
 *
 * 第二轮问题：侧问的问答渲染与主转录完全不同（加粗问题 + 小字号回答），
 * 「哪句是问、哪句是答」要重新认一遍。现在问答本体复用 MessageRow，
 * 这里钉住这条契约：每条侧问记录都必须展开成 user/assistant 消息对走 MessageRow，
 * 不得回退到自绘问答块。
 */
function mountPanel(embedded: boolean) {
  setActivePinia(createPinia())
  return mount(BtwPanel, {
    props: { session: null, modelValue: true, embedded },
    global: { plugins: [i18n, ElementPlus] },
  })
}

/** 造一个含首轮 + 一轮追问的侧问会话 */
function mountWithRecords() {
  setActivePinia(createPinia())
  return mount(BtwPanel, {
    props: {
      session: {
        state: {
          btw: [
            {
              id: 'r1',
              question: '首轮问题',
              answer: '首轮回答',
              status: 'complete' as const,
              createdAt: 1,
              updatedAt: 2,
              followUps: [{ question: '追问问题', answer: '追问回答', status: 'complete' as const }],
            },
          ],
        },
        btwHistory: async () => {},
      } as never,
      modelValue: true,
      embedded: true,
    },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('侧问面板外壳', () => {
  it('嵌进对话框时不再重画标题行（标题与关闭键由 MyDialog 提供）', () => {
    const wrapper = mountPanel(true)
    expect(wrapper.find('.btw-panel').classes()).toContain('is-dialog')
    expect(wrapper.find('.btw-head').exists()).toBe(false)
    wrapper.unmount()
  })

  it('停靠形态保留自己的标题行', () => {
    const wrapper = mountPanel(false)
    expect(wrapper.find('.btw-head').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('侧问问答渲染', () => {
  /**
   * 等 MessageMarkdown 的正文落地。
   *
   * 渲染器是懒加载的（markdown-it / dompurify / highlight.js 走动态 import），
   * 首次调用要等 chunk 解析完才 resolve。先手动调一次预热，组件里那份 promise
   * 随后同步 resolve，剩下的只差一次 $nextTick。
   */
  async function flushRender(wrapper: VueWrapper) {
    await renderMarkdown('warmup')
    for (let i = 0; i < 20; i += 1) {
      await wrapper.vm.$nextTick()
      if (wrapper.find('.message-prose').exists()) break
    }
    await wrapper.vm.$nextTick()
  }

  it('问答本体走 MessageRow：问题渲染成主转录同构的 user 块，回答渲染成 assistant 行', async () => {
    const wrapper = mountWithRecords()
    // 首轮 + 追问各一对：问用 .user-block（> 引导 + 左竖线），答用 .assistant-row（纯文本流）
    expect(wrapper.findAll('.user-block')).toHaveLength(2)
    expect(wrapper.findAll('.assistant-row')).toHaveLength(2)
    await flushRender(wrapper)
    expect(wrapper.text()).toContain('首轮问题')
    expect(wrapper.text()).toContain('首轮回答')
    expect(wrapper.text()).toContain('追问问题')
    expect(wrapper.text()).toContain('追问回答')
    wrapper.unmount()
  })

  it('不再渲染自绘问答块（加粗问题 / 小字号回答那套）', () => {
    const wrapper = mountWithRecords()
    expect(wrapper.find('.btw-question').exists()).toBe(false)
    expect(wrapper.find('.btw-answer').exists()).toBe(false)
    expect(wrapper.find('.btw-followup').exists()).toBe(false)
    wrapper.unmount()
  })

  it('侧问回答带「## 实施计划」也不出计划卡片（侧问没有待确认语义）', async () => {
    setActivePinia(createPinia())
    const wrapper = mount(BtwPanel, {
      props: {
        session: {
          state: {
            btw: [
              {
                id: 'r1',
                question: '出个方案',
                answer: '## 实施计划\n一、先改 A',
                status: 'complete' as const,
                createdAt: 1,
                updatedAt: 2,
                followUps: [],
              },
            ],
          },
          btwHistory: async () => {},
        } as never,
        modelValue: true,
        embedded: true,
      },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushRender(wrapper)
    // 注意：jsdom 下 DOMPurify 会剥掉 <h2>（渲染结果只剩文本），所以断言渲染出的
    // 标题文本而非标签；浏览器里标题正常渲染（见截图核对）
    expect(wrapper.text()).toContain('实施计划')
    expect(wrapper.find('.plan-card').exists()).toBe(false)
    wrapper.unmount()
  })
})
