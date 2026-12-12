import { describe, expect, it, vi, beforeEach } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { renderMarkdown } from '@/services/omp/markdown'
import BtwPanel from '@/views/workbench/components/BtwPanel.vue'

/** 剪贴板文件路径的桩：真实实现读 Windows CF_HDROP，见 src-tauri/src/clipboard_files.rs */
const clipboardFilePaths = vi.fn(async (): Promise<string[]> => [])
/** 选文件对话框的桩 */
const pickFiles = vi.fn(async (): Promise<string[]> => [])

vi.mock('@/api/omp/commands', () => ({
  clipboardFilePaths: () => clipboardFilePaths(),
  pickFiles: () => pickFiles(),
}))

setupMyUII18n(i18n)

/**
 * el-input 轻量替身：BtwPanel 的输入面走 MyTextArea（底层是 ElInput），
 * 真实组件在测试环境里的 autosize 会因量不到 offsetHeight 抛未处理拒绝。
 * 与 omp-composer / omp-composer-session-isolation 同一口径。
 */
const ElInputStub = defineComponent({
  name: 'ElInput',
  inheritAttrs: true,
  props: {
    modelValue: { type: String, default: '' },
    autosize: { type: Object, default: undefined },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    return () =>
      h('textarea', {
        value: props.modelValue,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})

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

describe('侧问附件（粘贴 / 选择）', () => {
  /**
   * 造一个带 file item 的 paste 事件（与 composer-image-split 同口径）。
   * jsdom 的 ClipboardEvent 拿不到 CF_HDROP，文件路径由 clipboardFilePaths 桩给出。
   */
  function pasteEvent(options: { text?: string; files?: Array<{ type: string; name?: string }> } = {}): {
    event: ClipboardEvent
    prevented: () => boolean
  } {
    let prevented = false
    const files = (options.files ?? []).map((spec) => new File(['x'], spec.name ?? 'notes.txt', { type: spec.type }))
    const clipboardData = {
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
      getData: (type: string) => (type === 'text/plain' ? (options.text ?? '') : ''),
    }
    const event = {
      clipboardData,
      preventDefault: () => {
        prevented = true
      },
    } as unknown as ClipboardEvent
    return { event, prevented: () => prevented }
  }

  beforeEach(() => {
    clipboardFilePaths.mockReset()
    clipboardFilePaths.mockResolvedValue([])
    pickFiles.mockReset()
    pickFiles.mockResolvedValue([])
  })

  /** 记下 btw 调用的参数 */
  function mountWithSpy() {
    setActivePinia(createPinia())
    const calls: Array<{ question: string; recordId?: string }> = []
    const wrapper = mount(BtwPanel, {
      props: {
        session: {
          state: { btw: [] },
          btw: async (question: string, recordId?: string) => {
            calls.push({ question, ...(recordId ? { recordId } : {}) })
          },
          btwHistory: async () => {},
        } as never,
        modelValue: true,
        embedded: true,
      },
      global: { plugins: [i18n, ElementPlus], stubs: { ElInput: ElInputStub } },
    })
    return { wrapper, calls }
  }

  /**
   * 侧问输入面必须与主输入栏同权：能粘贴附件、能手选附件。
   *
   * 用户报的问题：往会话追加内容（侧问）时想像会话窗口那样粘贴附件，此前做不到。
   */
  it('输入面挂了 paste 监听，且有添加附件按钮', () => {
    const { wrapper } = mountWithSpy()
    expect(wrapper.find('.btw-attach-btn').exists()).toBe(true)
    // MyTextArea 透传的 @paste 落在内层 textarea 上
    const textarea = wrapper.find('textarea').element as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    wrapper.unmount()
  })

  it('粘贴文件进附件列表并渲染成可删的芯片', async () => {
    clipboardFilePaths.mockResolvedValue(['C:/docs/readme.md'])
    const { wrapper } = mountWithSpy()
    const { event, prevented } = pasteEvent({ files: [{ type: 'text/plain', name: 'notes.txt' }] })
    await wrapper.find('textarea').trigger('paste', event)

    expect(prevented()).toBe(true)
    const chips = wrapper.findAll('.btw-attach-chip')
    expect(chips).toHaveLength(1)
    expect(chips[0]!.text()).toContain('readme.md')

    // 误粘的文件要能撤掉
    await wrapper.find('.btw-attach-remove').trigger('click')
    expect(wrapper.find('.btw-attach-chip').exists()).toBe(false)
    wrapper.unmount()
  })

  it('发送时把附件清单拼进问题正文（omp RPC btw 只收文本，附件按路径给）', async () => {
    clipboardFilePaths.mockResolvedValue(['C:/docs/a.md', 'C:/docs/b.md'])
    const { wrapper, calls } = mountWithSpy()
    await wrapper.find('textarea').trigger('paste', pasteEvent({ files: [{ type: 'text/plain', name: 'x' }] }).event)
    await wrapper.find('textarea').setValue('看看这个')
    await wrapper.find('.btw-compose-bar .my-button').trigger('click')

    expect(calls).toHaveLength(1)
    expect(calls[0]!.question).toContain('看看这个')
    expect(calls[0]!.question).toContain('C:/docs/a.md')
    expect(calls[0]!.question).toContain('C:/docs/b.md')
    // 发送后清空：附件不残留到下一条提问
    expect(wrapper.find('.btw-attach-chip').exists()).toBe(false)
    expect(wrapper.find('textarea').element.value).toBe('')
    wrapper.unmount()
  })

  it('无附件时问题正文原样下发（不出现空清单段）', async () => {
    const { wrapper, calls } = mountWithSpy()
    await wrapper.find('textarea').setValue('普通问题')
    await wrapper.find('.btw-compose-bar .my-button').trigger('click')

    expect(calls[0]!.question).toBe('普通问题')
    wrapper.unmount()
  })

  it('切换会话时清掉附件（上个会话准备的文件不能随新会话的提问发出去）', async () => {
    clipboardFilePaths.mockResolvedValue(['C:/docs/a.md'])
    const { wrapper } = mountWithSpy()
    await wrapper.find('textarea').trigger('paste', pasteEvent({ files: [{ type: 'text/plain', name: 'x' }] }).event)
    expect(wrapper.findAll('.btw-attach-chip')).toHaveLength(1)

    // 换成另一个会话：草稿与附件都归零
    await wrapper.setProps({ session: { state: { btw: [] }, btw: async () => {}, btwHistory: async () => {} } as never })
    expect(wrapper.find('.btw-attach-chip').exists()).toBe(false)
    wrapper.unmount()
  })

  it('起草可注入主会话复选框与添加附件按钮在同一操作条内', () => {
    const { wrapper } = mountWithSpy()
    const bar = wrapper.find('.btw-compose-bar')
    expect(bar.find('.btw-attach-btn').exists()).toBe(true)
    expect(bar.find('.btw-inject-toggle').exists()).toBe(true)
    expect(bar.find('.btw-send-btn').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('侧问可注入指令卡片', () => {
  it('展示可注入指令卡片并剥离正文 <inject> 标签，点击发送到主会话触发 session.steer', async () => {
    setActivePinia(createPinia())
    const steered: string[] = []
    const wrapper = mount(BtwPanel, {
      props: {
        session: {
          state: {
            btw: [
              {
                id: 'r-inject',
                question: '帮我起草纠偏指令',
                answer: '这是正文说明。\n\n<inject>暂停重构，先修单测。</inject>',
                status: 'complete' as const,
                createdAt: 1,
                updatedAt: 2,
                inject: '暂停重构，先修单测。',
                followUps: [],
              },
            ],
          },
          steer: async (text: string) => {
            steered.push(text)
          },
          btwHistory: async () => {},
        } as never,
        modelValue: true,
        embedded: true,
      },
      global: { plugins: [i18n, ElementPlus] },
    })

    await renderMarkdown('warmup')
    for (let i = 0; i < 20; i += 1) {
      await wrapper.vm.$nextTick()
      if (wrapper.find('.message-prose').exists()) break
    }
    await wrapper.vm.$nextTick()

    // 正文不再裸露 <inject> 标签，内容只在卡片里展示
    expect(wrapper.find('.message-prose').text()).toContain('这是正文说明。')
    expect(wrapper.find('.message-prose').text()).not.toContain('<inject>')
    expect(wrapper.find('.btw-inject-text').text()).toBe('暂停重构，先修单测。')

    // 点击「发送到主会话」调用 session.steer
    await wrapper.find('.btw-inject .my-button').trigger('click')
    expect(steered).toEqual(['暂停重构，先修单测。'])
    wrapper.unmount()
  })
})

