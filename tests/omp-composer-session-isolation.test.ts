/**
 * 会话级开关的隔离：对话模式 / 极速模式 / 人格都必须是「各会话各记各的」。
 *
 * 工作台是「单个 ComposerBar 换 activeSession」的架构，这层最容易被写成全局默认：
 * 会话里点一下就把 settings 里的新会话起步值改掉，之后每个新会话都带着它起来。
 * 这里逐条锁住三件事：
 * 1. 会话内切对话模式只改该会话，不动 settings.chatMode，切到别的会话显示该会话自己的档位；
 * 2. 会话内切极速模式只改该会话状态，不动 settings.fastMode；
 * 3. 人格按会话归属：A 的人格不出现在 B，也不污染全局默认。
 * 外加切会话必须收掉输入栏自己的瞬时 UI 状态（目标弹窗 / 历史面板）。
 */
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpChatMode } from '@/config/ompPrompts'
import {
  activePersona,
  createPersona,
  resetPersonasForTest,
  sessionPersona,
  setSessionPersona,
} from '@/stores/modules/omp-personas'
import { pushPromptHistory } from '@/views/workbench/components/prompt-history'

setupMyUII18n(i18n)

/** 轻量 textarea 替身：避开 Element Plus autosize 在 happy-dom 下的重构噪音 */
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

interface FakeSession {
  tabId: string
  chatMode: OmpChatMode | null
  state: {
    status: Record<string, unknown>
    models: unknown[]
    commands: unknown[]
  }
  setModel: () => Promise<void>
  setThinkingLevel: () => Promise<void>
  setFastMode: () => Promise<void>
  switchApprovalTier: () => Promise<boolean>
  prompt: () => Promise<void>
  abort: () => Promise<void>
}

/** 假会话：只提供 ComposerBar 读得到的字段（mode / 极速 / 人格定位） */
function makeSession(tabId: string, chatMode: OmpChatMode, model = 'anthropic/claude-sonnet-4-6'): FakeSession {
  return {
    tabId,
    chatMode,
    state: {
      status: { streaming: false, exited: false, exitCode: null, model, thinkingLevel: '', fastMode: false },
      models: [],
      commands: [],
    },
    setModel: async () => undefined,
    setThinkingLevel: async () => undefined,
    setFastMode: async () => undefined,
    switchApprovalTier: async () => true,
    prompt: async () => undefined,
    abort: async () => undefined,
  }
}

function mountComposer(session: FakeSession, taskId: string, pinia: ReturnType<typeof createPinia>): VueWrapper {
  return mount(ComposerBar, {
    props: { session: session as never, taskId },
    global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
    attachTo: document.body,
  }) as VueWrapper
}

describe('会话隔离：对话模式 / 极速模式', () => {
  it('会话内切模式只改该会话：不写 settings.chatMode，切到别的会话显示它自己的档位', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settings = useOmpSettingsStore(pinia)
    settings.chatMode = 'edit'

    const sessionA = makeSession('tab-a', 'edit')
    const wrapper = mountComposer(sessionA, 'sess-a', pinia)
    expect(wrapper.find('.mode-btn-label').text()).toBe('自动编辑')

    // 在 A 里切到「完全访问」（下拉发出 command，与真实点击同一条路径）
    wrapper.findComponent({ name: 'MyDropdown' }).vm.$emit('command', { command: 'full' })
    await wrapper.vm.$nextTick()
    expect(sessionA.chatMode).toBe('full')
    expect(wrapper.find('.mode-btn-label').text()).toBe('完全访问')
    // 全局默认（新会话起步值）不受影响
    expect(settings.chatMode).toBe('edit')

    // 切到 B：显示 B 自己的档位，不是 A 留下的
    const sessionB = makeSession('tab-b', 'plan')
    await wrapper.setProps({ session: sessionB as never, taskId: 'sess-b' })
    expect(wrapper.find('.mode-btn-label').text()).toBe('计划模式')
    expect(settings.chatMode).toBe('edit')

    // B 切档同样不回头污染全局，也不改 A
    wrapper.findComponent({ name: 'MyDropdown' }).vm.$emit('command', { command: 'confirm' })
    await wrapper.vm.$nextTick()
    expect(sessionB.chatMode).toBe('confirm')
    expect(sessionA.chatMode).toBe('full')
    expect(settings.chatMode).toBe('edit')
    wrapper.unmount()
  })

  it('会话内切极速模式只改该会话状态：不写 settings.fastMode（否则新会话默认被污染）', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settings = useOmpSettingsStore(pinia)
    settings.fastModeFeatureEnabled = true
    settings.fastMode = false

    const session = makeSession('tab-a', 'edit')
    const wrapper = mountComposer(session, 'sess-a', pinia)
    const toggle = wrapper.findComponent({ name: 'MyToggle' })
    expect(toggle.exists()).toBe(true)

    toggle.vm.$emit('update:modelValue', true)
    await wrapper.vm.$nextTick()
    expect(session.state.status.fastMode).toBe(true)
    // 关键断言：会话内的开关不回写「新会话起步值」
    expect(settings.fastMode).toBe(false)
    wrapper.unmount()
  })
})

describe('会话隔离：人格按会话归属', () => {
  it('A 选的人格不出现在 B，也不改全局默认', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    resetPersonasForTest()
    const personaA = createPersona('代码审查员', '你只做代码审查。')!
    const personaB = createPersona('文档写手', '你只写文档。')!

    setSessionPersona('sess-a', personaA.id)
    setSessionPersona('sess-b', personaB.id)
    expect(sessionPersona('sess-a')?.id).toBe(personaA.id)
    expect(sessionPersona('sess-b')?.id).toBe(personaB.id)
    // 全局默认（新建任务页的人格 chip）仍未选中
    expect(activePersona()).toBeNull()

    const wrapper = mountComposer(makeSession('tab-a', 'edit'), 'sess-a', pinia)
    expect(wrapper.find('.persona-chip-label').text()).toBe('代码审查员')

    // 切到 B：显示 B 自己的人格，A 的不串过来
    await wrapper.setProps({ session: makeSession('tab-b', 'edit') as never, taskId: 'sess-b' })
    expect(wrapper.find('.persona-chip-label').text()).toBe('文档写手')
    // 切换显示不写全局默认
    expect(activePersona()).toBeNull()
    wrapper.unmount()
  })
})

describe('会话隔离：已发出消息的草稿清理', () => {
  it('发送在途时切走、回包发生在别的会话：切回来不会把已发出的正文铺回输入框', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const gate = Promise.withResolvers<void>()
    const sessionA = makeSession('tab-a', 'edit')
    sessionA.prompt = () => gate.promise
    const sessionB = makeSession('tab-b', 'edit')
    const wrapper = mountComposer(sessionA, 'sess-a', pinia)

    await wrapper.find('textarea').setValue('已经发出的问题')
    await wrapper.find('textarea').trigger('keydown', { key: 'Enter' })
    await flushPromises()

    // 回包之前切到 B：此刻 A 的草稿（等回包中，还没清）随快照存下
    await wrapper.setProps({ session: sessionB as never, taskId: 'sess-b' })
    // 回包落在 B 前台期间：清理必须写到 A 自己的快照上，而不是当前输入框
    gate.resolve()
    await flushPromises()

    await wrapper.setProps({ session: sessionA as never, taskId: 'sess-a' })
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('')
    wrapper.unmount()
  })
})

describe('会话隔离：输入栏瞬时 UI 状态', () => {
  it('切会话收掉目标弹窗与 prompt 历史面板', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    pushPromptHistory('tab-a', '上一个会话说的问题')
    const wrapper = mountComposer(makeSession('tab-a', 'edit'), 'sess-a', pinia)

    // 打开 A 的目标弹窗（GoalChip 走 v-model，与点目标按钮同一条路径）
    wrapper.findComponent({ name: 'GoalChip' }).vm.$emit('update:modelValue', true)
    // 打开 A 的 prompt 历史面板（Ctrl+↑ 的真实入口）
    await wrapper.find('textarea').trigger('keydown', { key: 'ArrowUp', ctrlKey: true })
    expect(wrapper.findComponent({ name: 'GoalChip' }).props('modelValue')).toBe(true)
    expect(wrapper.findComponent({ name: 'MyCommandPalette' }).props('modelValue')).toBe(true)

    await wrapper.setProps({ session: makeSession('tab-b', 'edit') as never, taskId: 'sess-b' })
    expect(wrapper.findComponent({ name: 'GoalChip' }).props('modelValue')).toBe(false)
    expect(wrapper.findComponent({ name: 'MyCommandPalette' }).props('modelValue')).toBe(false)
    wrapper.unmount()
  })
})
