/**
 * 会话输入栏：斜杠命令补全交互（输入 / 打开、过滤、Tab/Enter 接受、Esc 关闭）。
 * 用轻量 textarea 替身承载 el-input，避开 Element Plus autosize 在 happy-dom 下的重构噪音。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { BUILTIN_SLASH_COMMANDS } from '@/config/ompCommands'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { discardComposerState } from '@/views/workbench/components/composer-extras'
import { discardPromptHistory, stepPromptHistory } from '@/views/workbench/components/prompt-history'
import { optimizePrompt } from '@/services/omp/prompt-optimizer'

// 优化走 LLM 服务：统一 mock 成同步回显，泄漏用例再逐用例改成受控 promise
vi.mock('@/services/omp/prompt-optimizer', () => ({
  optimizePrompt: vi.fn(async (text: string) => `优化:${text}`),
}))

// 技能命令兜底：ComposerBar 挂载时会异步拉一次技能清单，拉回来后 `/` 菜单会多出
// 技能条目（mock 桥接给的是 demo-skill）。拉回与否取决于调度时机，全量并行跑时
// 偶发多出一条，让「兜底清单应全部列出」这条断言时绿时红。
// 这里把技能清单钉成空：被测的是内置命令的补全交互，技能兜底另有归属。
vi.mock('@/services/omp/skill-commands', async () => {
  // vi.mock 的工厂会提升到 import 之前，这里只能动态取内置清单
  const { BUILTIN_SLASH_COMMANDS: builtin } = await import('@/config/ompCommands')
  return {
    fallbackSlashCommands: () => builtin,
    loadSkillCommands: vi.fn(async () => undefined),
  }
})

setupMyUII18n(i18n)

const ElInputStub = defineComponent({
  name: 'ElInput',
  inheritAttrs: true,
  props: {
    modelValue: { type: String, default: '' },
    type: { type: String, default: 'text' },
    placeholder: { type: String, default: '' },
    disabled: { type: Boolean, default: false },
    autosize: { type: Object, default: undefined },
  },
  emits: ['update:modelValue'],
  setup(props, { emit, expose }) {
    // fillDraft 等回填路径会调 inputRef.focus()：真实 ElInput expose 了 focus，桩要同步
    expose({ focus: () => undefined })
    return () =>
      h('textarea', {
        value: props.modelValue,
        placeholder: props.placeholder,
        disabled: props.disabled,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})

const COMMANDS = [
  { name: 'compact', aliases: [], description: 'Compact conversation context', hint: '[focus]', subcommands: [], source: 'builtin' },
  { name: 'model', aliases: ['models'], description: 'Show current model selection', hint: '', subcommands: [], source: 'builtin' },
  { name: 'session', aliases: [], description: 'Show session info', hint: '', subcommands: ['info'], source: 'builtin' },
]

function makeSession(commands = COMMANDS, model = '') {
  return {
    tabId: 'tab-1',
    state: {
      status: { streaming: false, exited: false, exitCode: null, model, thinkingLevel: '', fastMode: false },
      models: [],
      commands,
    },
    setModel: async () => undefined,
    setThinkingLevel: async () => undefined,
    setFastMode: async () => undefined,
    prompt: async () => {},
    abort: async () => undefined,
  }
}

function mountComposer(commands = COMMANDS, model = '', fastFeature = false) {
  const pinia = createPinia()
  setActivePinia(pinia)
  // 极速模式功能门默认关闭：这里显式打开，否则所有极速用例都量不到开关
  useOmpSettingsStore(pinia).fastModeFeatureEnabled = fastFeature
  return mount(ComposerBar, {
    props: { session: makeSession(commands, model) as never },
    global: {
      plugins: [i18n, ElementPlus, pinia],
      stubs: { ElInput: ElInputStub },
    },
    attachTo: document.body,
  })
}

/**
 * 极速开关的可见性。慢速开关默认不上报（slowModeSupported 未置 true），
 * 所以模型参数一栏里的 MyToggle 就是极速开关本身。
 */
function fastToggleCount(model: string, fastFeature = true): number {
  const wrapper = mountComposer(COMMANDS, model, fastFeature)
  const count = wrapper.findAllComponents({ name: 'MyToggle' }).length
  wrapper.unmount()
  return count
}

/** 当前输入框文本 */
function draftOf(wrapper: ReturnType<typeof mountComposer>): string {
  return (wrapper.find('textarea').element as HTMLTextAreaElement).value
}

describe('ComposerBar 模型偏好', () => {
  it('会话已上报的模型也计入偏好（不必先在选择器里点）', () => {
    const wrapper = mountComposer(COMMANDS, 'zhipu/glm-5.2')
    const stats = useOmpSettingsStore().modelChoiceStats
    expect(stats['zhipu/glm-5.2']?.count).toBe(1)
    wrapper.unmount()
  })
})

describe('ComposerBar 斜杠命令补全', () => {
  it('输入 / 打开补全菜单并列出全部命令（带描述与参数提示）', async () => {
    const wrapper = mountComposer()
    expect(wrapper.find('.slash-menu').exists()).toBe(false)

    await wrapper.find('textarea').setValue('/')
    expect(wrapper.findAll('.slash-item')).toHaveLength(3)
    expect(wrapper.text()).toContain('compact')
    expect(wrapper.text()).toContain('[focus]')
    expect(wrapper.text()).toContain('/models')
    wrapper.unmount()
  })

  it('输入法组合期间不改写顿号，组合结束后纠正为斜杠', async () => {
    const wrapper = mountComposer()
    const textarea = wrapper.find('textarea')

    // 组合中：输入法把 / 打成顿号，v-model 随之更新。此时改写会被 IME 提交覆盖，
    // 草稿里最终留下「/、」——所以组合期间必须原样保留。
    await textarea.trigger('compositionstart')
    await textarea.setValue('、')
    expect(draftOf(wrapper)).toBe('、')

    // 组合结束：浏览器提交组合文本之后才纠正
    await textarea.trigger('compositionend')
    await flushPromises()
    await nextTick()
    expect(draftOf(wrapper)).toBe('/')

    wrapper.unmount()
  })

  it('继续输入按命令名与别名过滤', async () => {
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('/mod')
    expect(wrapper.findAll('.slash-item')).toHaveLength(1)
    expect(wrapper.text()).toContain('/model')

    await wrapper.find('textarea').setValue('/models')
    expect(wrapper.findAll('.slash-item')).toHaveLength(1)

    await wrapper.find('textarea').setValue('/zzz')
    expect(wrapper.find('.slash-menu').exists()).toBe(false)
    wrapper.unmount()
  })

  it('出现空格退出补全语境（进入参数输入）', async () => {
    const wrapper = mountComposer()
    await wrapper.find('textarea').setValue('/model ')
    expect(wrapper.find('.slash-menu').exists()).toBe(false)
    wrapper.unmount()
  })

  it('Enter 接受补全而不是直接发送', async () => {
    const wrapper = mountComposer()
    const textarea = wrapper.find('textarea')
    await textarea.setValue('/mod')
    await textarea.trigger('keydown', { key: 'Enter' })
    await nextTick()

    expect(draftOf(wrapper)).toBe('/model ')
    expect(wrapper.find('.slash-menu').exists()).toBe(false)
    wrapper.unmount()
  })

  it('方向键移动选中项，Tab 接受当前项', async () => {
    const wrapper = mountComposer()
    const textarea = wrapper.find('textarea')
    await textarea.setValue('/')
    await textarea.trigger('keydown', { key: 'ArrowDown' })
    await textarea.trigger('keydown', { key: 'Tab' })
    await nextTick()

    expect(draftOf(wrapper)).toBe('/model ')
    wrapper.unmount()
  })

  it('Esc 关闭补全菜单', async () => {
    const wrapper = mountComposer()
    const textarea = wrapper.find('textarea')
    await textarea.setValue('/')
    await textarea.trigger('keydown', { key: 'Escape' })
    expect(wrapper.find('.slash-menu').exists()).toBe(false)
    wrapper.unmount()
  })

  it('omp 未上报命令清单时回落到内置核心命令（按来源分组，条数受展示上限约束）', async () => {
    const wrapper = mountComposer([])
    await wrapper.find('textarea').setValue('/')

    // 兜底清单已扩充到 40+ 条（omp 真实内置命令），展示上限放宽到 60：应全部列出
    expect(BUILTIN_SLASH_COMMANDS.length).toBeGreaterThan(30)
    expect(wrapper.findAll('.slash-item')).toHaveLength(BUILTIN_SLASH_COMMANDS.length)
    // 按来源分组：内置清单至少有一个分组表头
    expect(wrapper.findAll('.slash-group').length).toBeGreaterThan(0)
    expect(wrapper.text()).toContain('/compact')
    expect(wrapper.text()).toContain('/usage')
    // 菜单底部给出未截断的命中总数
    expect(wrapper.find('.slash-footer').exists()).toBe(true)
    expect(wrapper.find('.slash-footer').text()).toContain(String(BUILTIN_SLASH_COMMANDS.length))
    wrapper.unmount()
  })

  it('会话启动中仍可编辑，发送等待期间保留用户新输入', async () => {
    const session = makeSession()
    let resolvePrompt!: () => void
    const pendingPrompt = new Promise<void>((resolve) => {
      resolvePrompt = resolve
    })
    session.prompt = vi.fn(() => pendingPrompt)

    const wrapper = mount(ComposerBar, {
      props: { session: session as never, ready: false },
      global: {
        plugins: [i18n, ElementPlus, createPinia()],
        stubs: { ElInput: ElInputStub },
      },
      attachTo: document.body,
    })
    const textarea = wrapper.find('textarea')
    expect(textarea.attributes('disabled')).toBeUndefined()
    expect(wrapper.find('.composer-bar').attributes('aria-busy')).toBe('true')

    await textarea.setValue('第一条消息')
    await textarea.trigger('keydown', { key: 'Enter' })
    expect(session.prompt).toHaveBeenCalledTimes(1)

    // 发送 promise 尚未完成时仍可继续输入，成功回调不能把这段新草稿清掉。
    await textarea.setValue('等待期间的新草稿')
    resolvePrompt()
    await flushPromises()
    expect(draftOf(wrapper)).toBe('等待期间的新草稿')
    wrapper.unmount()
  })
})

describe('ComposerBar 极速模式开关可见性', () => {
  it('功能门默认关闭：不提供极速开关', () => {
    // 默认关闭是产品决定（该模式尚不完善），因此支持极速的模型也不出开关
    expect(fastToggleCount('anthropic/claude-sonnet-4-6', false)).toBe(0)
  })

  it('当前模型能切服务层级时展示', () => {
    expect(fastToggleCount('anthropic/claude-sonnet-4-6')).toBe(1)
    expect(fastToggleCount('openai/gpt-5.2')).toBe(1)
    expect(fastToggleCount('google/gemini-3-pro')).toBe(1)
    // OpenRouter 按 model id 命名空间归类
    expect(fastToggleCount('openrouter/openai/gpt-5.2')).toBe(1)
  })

  it('不支持服务层级的模型不展示（无层级旋钮就别摆一个必然报错的开关）', () => {
    expect(fastToggleCount('my-gateway/deepseek-chat')).toBe(0)
    expect(fastToggleCount('openrouter/deepseek/deepseek-v4-flash')).toBe(0)
    // Fireworks 自持 priority 开关、GitHub Copilot 拒绝 service_tier 字段
    expect(fastToggleCount('fireworks/deepseek-v4-flash')).toBe(0)
    // 未选中模型 / 未知一律隐藏
    expect(fastToggleCount('')).toBe(0)
  })

  it('引擎上报 fastModeSupported 优先于模型族启发式（omp 19.8.3+）', () => {
    const countWithReported = (reported: boolean | undefined, model: string) => {
      const pinia = createPinia()
      setActivePinia(pinia)
      useOmpSettingsStore(pinia).fastModeFeatureEnabled = true
      const session = makeSession(COMMANDS, model)
      if (reported !== undefined) {
        ;(session.state.status as Record<string, unknown>).fastModeSupported = reported
      }
      const wrapper = mount(ComposerBar, {
        props: { session: session as never },
        global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
        attachTo: document.body,
      })
      const count = wrapper.findAllComponents({ name: 'MyToggle' }).length
      wrapper.unmount()
      return count
    }
    // 引擎判定不支持（如账号 / 网关无服务层级）：模型族支持也不出开关
    expect(countWithReported(false, 'anthropic/claude-sonnet-4-6')).toBe(0)
    // 引擎判定支持：启发式名单外的模型也出开关
    expect(countWithReported(true, 'my-gateway/deepseek-chat')).toBe(1)
    // 老版本未上报：回落启发式
    expect(countWithReported(undefined, 'anthropic/claude-sonnet-4-6')).toBe(1)
  })
})

describe('ComposerBar 会话切换草稿隔离', () => {
  afterEach(() => {
    // 快照 Map 是模块级的（键 = tabId），清掉残留让用例互不污染
    discardComposerState('tab-a')
    discardComposerState('tab-b')
  })

  function mountWithTask(session: unknown, taskId: string) {
    return mount(ComposerBar, {
      props: { session: session as never, taskId },
      global: {
        plugins: [i18n, ElementPlus, createPinia()],
        stubs: { ElInput: ElInputStub },
      },
      attachTo: document.body,
    })
  }

  it('切到另一个会话草稿清空，切回原会话草稿恢复', async () => {
    const sessionA = { ...makeSession(), tabId: 'tab-a' }
    const sessionB = { ...makeSession(), tabId: 'tab-b' }
    const wrapper = mountWithTask(sessionA, 'task-a')
    await wrapper.find('textarea').setValue('会话A的草稿')

    await wrapper.setProps({ session: sessionB as never, taskId: 'task-b' })
    expect(draftOf(wrapper)).toBe('')

    await wrapper.setProps({ session: sessionA as never, taskId: 'task-a' })
    expect(draftOf(wrapper)).toBe('会话A的草稿')
    wrapper.unmount()
  })

  it('在第二个会话输入的内容不串回第一个会话', async () => {
    const sessionA = { ...makeSession(), tabId: 'tab-a' }
    const sessionB = { ...makeSession(), tabId: 'tab-b' }
    const wrapper = mountWithTask(sessionA, 'task-a')
    await wrapper.find('textarea').setValue('会话A的草稿')
    await wrapper.setProps({ session: sessionB as never, taskId: 'task-b' })
    await wrapper.find('textarea').setValue('会话B的草稿')

    await wrapper.setProps({ session: sessionA as never, taskId: 'task-a' })
    expect(draftOf(wrapper)).toBe('会话A的草稿')

    await wrapper.setProps({ session: sessionB as never, taskId: 'task-b' })
    expect(draftOf(wrapper)).toBe('会话B的草稿')
    wrapper.unmount()
  })

  it('切到欢迎态（组件卸载）再重新挂载原会话，草稿保留', async () => {
    const sessionA = { ...makeSession(), tabId: 'tab-a' }
    const first = mountWithTask(sessionA, 'task-a')
    await first.find('textarea').setValue('卸载前的草稿')
    first.unmount()

    const second = mountWithTask(sessionA, 'task-a')
    expect(draftOf(second)).toBe('卸载前的草稿')
    second.unmount()
  })

  it('主动关闭的会话（dispose 后卸载）不留草稿，再挂载不复活', async () => {
    const sessionA = { ...makeSession(), tabId: 'tab-a', isDisposed: true }
    const first = mountWithTask(sessionA, 'task-a')
    await first.find('textarea').setValue('将被作废的草稿')
    first.unmount()

    const second = mountWithTask(sessionA, 'task-a')
    expect(draftOf(second)).toBe('')
    second.unmount()
  })

  it('taskId 迁移（新建会话 new-<ts> 换成文件 id，tabId 不变）不清空草稿', async () => {
    const sessionA = { ...makeSession(), tabId: 'tab-a' }
    const wrapper = mountWithTask(sessionA, 'new-1')
    await wrapper.find('textarea').setValue('启动期间的草稿')

    // adoptSessionFileId：omp 文件 id 就位后 openTask.taskId 改键，session/tabId 不变
    await wrapper.setProps({ session: sessionA as never, taskId: '01a1144b-file-id' })
    expect(draftOf(wrapper)).toBe('启动期间的草稿')

    // 迁移后切走再切回，草稿仍按同一会话恢复
    const sessionB = { ...makeSession(), tabId: 'tab-b' }
    await wrapper.setProps({ session: sessionB as never, taskId: 'task-b' })
    expect(draftOf(wrapper)).toBe('')
    await wrapper.setProps({ session: sessionA as never, taskId: '01a1144b-file-id' })
    expect(draftOf(wrapper)).toBe('启动期间的草稿')
    wrapper.unmount()
  })

  it('优化在途切会话：带首尾空白的草稿也不把回退原文漏进新会话', async () => {
    // optimizeDraft 存进 originalPrompt 的是 trim 后的原文：清理守卫必须同形比较，
    // 否则带空白的草稿让守卫恒不命中，旧会话的回退原文留到新会话（点回退即串稿）
    let resolveOptimize!: (value: string) => void
    vi.mocked(optimizePrompt).mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveOptimize = resolve
        }),
    )
    const sessionA = { ...makeSession(), tabId: 'tab-a' }
    const sessionB = { ...makeSession(), tabId: 'tab-b' }
    const wrapper = mountWithTask(sessionA, 'task-a')
    await wrapper.find('textarea').setValue('  待优化的草稿  ')
    await wrapper.find('.optimize-btn').trigger('click')

    await wrapper.setProps({ session: sessionB as never, taskId: 'task-b' })
    resolveOptimize('优化:待优化的草稿')
    await flushPromises()

    expect(wrapper.find('.restore-btn').exists()).toBe(false)
    expect(draftOf(wrapper)).toBe('')
    wrapper.unmount()
  })

  it('taskId 迁移窗口发送在途：多段提示词的后续分段照常入队，不因 taskId 变化被丢弃', async () => {
    const sessionA = { ...makeSession(), tabId: 'tab-a' }
    const prompts: string[] = []
    let resolveFirstPrompt!: () => void
    const firstPrompt = new Promise<void>((resolve) => {
      resolveFirstPrompt = resolve
    })
    sessionA.prompt = vi.fn((text?: string) => {
      prompts.push(text ?? '')
      // 首段挂起模拟 omp 冷启动等待——新建会话的 taskId 恰好在这段窗口内迁移
      return prompts.length === 1 ? firstPrompt : Promise.resolve()
    })
    const wrapper = mountWithTask(sessionA, 'new-1')

    // 多段提示词（首段直发 + 单独一行 enter + 第二段排队）：宿主经 composerRef 调用。
    // applyPrompt 会挂起在首段 prompt 上（模拟 omp 冷启动），不能 await，否则永远走不到迁移
    const sending = (wrapper.vm as { applyPrompt: (text: string) => Promise<void> }).applyPrompt(
      '第一段\n\nenter\n第二段',
    )
    await flushPromises()
    expect(prompts).toHaveLength(1)

    // 首段还在途时 omp 文件 id 就位：taskId 迁移是同一会话，不构成切换
    await wrapper.setProps({ session: sessionA as never, taskId: '01a1144b-file-id' })
    resolveFirstPrompt()
    await flushPromises()
    await sending

    // 首段发出、第二段从待提交队列按序下发，一条都不少
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('第二段')
    expect(draftOf(wrapper)).toBe('')
    wrapper.unmount()
  })
})

describe('ComposerBar 历史会话的提问回填', () => {
  it('打开历史会话后 ↑ 能召回历史提问，且剥掉注入的模式指令', async () => {
    discardPromptHistory('tab-1')
    const directive = i18n.global.t('omp.modeFullDirective')
    const session = makeSession() as unknown as { state: { messages: unknown[] } }
    session.state.messages = [
      { role: 'user', text: `${directive}\n\n第一问`, tools: [] },
      { role: 'assistant', text: '回答', tools: [] },
      { role: 'user', text: '第二问', tools: [] },
    ]
    const pinia = createPinia()
    const wrapper = mount(ComposerBar, {
      props: { session: session as never },
      global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
      attachTo: document.body,
    })
    await flushPromises()
    // 修前：内存历史为空（step 返回 null），恢复的会话按 ↑ 毫无反应
    expect(stepPromptHistory('tab-1', -1, '', 50)).toBe('第二问')
    expect(stepPromptHistory('tab-1', -1, '', 50)).toBe('第一问')
    // 注入段没有混进输入框
    expect(stepPromptHistory('tab-1', -1, '', 50)).toBeNull()
    wrapper.unmount()
    discardPromptHistory('tab-1')
  })
})
