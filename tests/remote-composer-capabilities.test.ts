import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'
import ModelPicker from '@/views/workbench/components/ModelPicker.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { discardComposerState, useComposerExtras } from '@/views/workbench/components/composer-extras'

vi.mock('@/services/omp/skill-commands', () => ({
  fallbackSlashCommands: () => [],
  loadSkillCommands: vi.fn(async () => undefined),
}))

setupMyUII18n(i18n)

afterEach(() => {
  document.body.innerHTML = ''
})

const ElInputStub = defineComponent({
  name: 'ElInput',
  inheritAttrs: true,
  props: { modelValue: { type: String, default: '' }, type: { type: String, default: 'text' } },
  emits: ['update:modelValue'],
  setup(props, { emit, expose }) {
    expose({ focus: () => undefined })
    return () => h('textarea', {
      value: props.modelValue,
      onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
    })
  },
})

function session(tabId: string, remoteHostId?: string) {
  return {
    tabId,
    remoteHostId,
    backend: 'omp' as const,
    chatMode: 'plan',
    state: {
      status: {
        streaming: false,
        exited: false,
        exitCode: null,
        model: 'server/remote-model',
        thinkingLevel: 'high',
        thinkingLevels: ['high'],
        fastMode: false,
        slowModeSupported: true,
      },
      models: [{ id: 'remote-model', provider: 'server', name: '服务器模型', input: ['text'] }],
      commands: [{ name: 'review', description: '服务器命令', source: 'extension' }],
      messages: [],
    },
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(async () => undefined),
    setFastMode: vi.fn(async () => undefined),
    setSlowMode: vi.fn(async () => true),
    switchApprovalTier: vi.fn(async () => true),
    prompt: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  }
}

function mountComposer(value: ReturnType<typeof session>) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const settings = useOmpSettingsStore(pinia)
  settings.chatMode = 'full'
  settings.fastModeFeatureEnabled = true
  settings.defaultThinking = 'low'
  settings.providers = [{
    id: 'server',
    alias: 'server',
    baseUrl: '',
    apiKey: '',
    api: 'openai-completions',
    authHeader: false,
    models: [{ id: 'remote-model', alias: '', name: '服务器模型', contextWindow: 200000, maxTokens: 8192, reasoning: true, input: ['text'], supportsTools: true }],
  }]
  const wrapper = mount(ComposerBar, {
    props: { session: value as never, taskId: value.tabId },
    global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
    attachTo: document.body,
  })
  return { wrapper, settings }
}

describe('远端输入栏能力隔离', () => {
  it('只展示服务器模型与思考档位，隐藏本机模式、附件、目标、规则和流程', async () => {
    const value = session('remote-tab', 'host-1')
    const { wrapper, settings } = mountComposer(value)
    await flushPromises()

    expect(wrapper.findComponent(ModelPicker).props('models')).toEqual(value.state.models)
    expect(wrapper.findComponent(ModelPicker).props('modelValue')).toBe('server/remote-model')
    expect(wrapper.findComponent(ModelPicker).props('canManage')).toBe(false)
    expect(wrapper.find('.mode-btn').exists()).toBe(false)
    expect(wrapper.find('.goal-btn').exists()).toBe(false)
    expect(wrapper.find('.rule-btn').exists()).toBe(false)
    expect(wrapper.find('.flow-save-btn').exists()).toBe(false)
    expect(wrapper.find('.optimize-btn').exists()).toBe(false)
    expect(wrapper.findAll('.tool-btn')).toHaveLength(0)
    expect(wrapper.text()).toContain('服务器模型')
    expect(wrapper.text()).toContain('思考: high')
    expect(wrapper.text()).not.toContain('本机')
    expect(settings.modelChoiceStats['server/remote-model']).toBeUndefined()
    wrapper.unmount()
  })

  it('发送正文不拼本机模式指令，远端 slash 使用服务器清单', async () => {
    const value = session('remote-tab', 'host-1')
    value.state.commands = [{ name: 'review', description: '服务器命令', source: 'extension' }]
    const { wrapper } = mountComposer(value)
    await flushPromises()
    const textarea = wrapper.find('textarea')
    await textarea.setValue('检查远端项目')
    await textarea.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(value.prompt).toHaveBeenCalledWith('检查远端项目', 'followUp', [])
    expect(value.chatMode).toBe('plan')
    expect(value.switchApprovalTier).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('切到远端会话时丢弃附件快照，切回本机时仍恢复本机附件', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpSettingsStore(pinia).providers = []
    const local = session('local-tab')
    const remote = session('remote-tab', 'host-1')
    const wrapper = mount(ComposerBar, {
      props: { session: local as never, taskId: local.tabId },
      global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
      attachTo: document.body,
    })
    const vm = wrapper.vm as unknown as { addDroppedPathsSplit: (paths: string[]) => Promise<{ images: number; files: number }> }
    await vm.addDroppedPathsSplit(['C:/local/note.txt'])
    expect(wrapper.find('.attach-chip').exists()).toBe(true)

    await wrapper.setProps({ session: remote as never, taskId: remote.tabId })
    expect(wrapper.find('.attach-chip').exists()).toBe(false)
    expect(await vm.addDroppedPathsSplit(['C:/local/secret.txt'])).toEqual({ images: 0, files: 0 })

    await wrapper.setProps({ session: local as never, taskId: local.tabId })
    expect(wrapper.find('.attach-chip').text()).toContain('note.txt')
    expect(wrapper.find('.attach-chip').text()).not.toContain('secret.txt')
    wrapper.unmount()
    discardComposerState(local.tabId)
    discardComposerState(remote.tabId)
  })

  it('远端纯文件粘贴被阻止，纯文本粘贴仍放行', async () => {
    const value = session('remote-tab', 'host-1')
    const { wrapper } = mountComposer(value)
    await flushPromises()
    const textarea = wrapper.find('textarea')

    const fileEvent = {
      clipboardData: {
        getData: () => '',
        items: [{ kind: 'file', type: 'image/png' }],
      },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent
    await textarea.trigger('paste', fileEvent)
    expect(fileEvent.preventDefault).toHaveBeenCalledOnce()

    const textEvent = {
      clipboardData: {
        getData: (type: string) => type === 'text/plain' ? '远端文本' : '',
        items: [],
      },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent
    await textarea.trigger('paste', textEvent)
    expect(textEvent.preventDefault).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('从本机切到 Hermes 时隐藏模型选择与全部本机控制', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpSettingsStore(pinia).providers = []
    const local = session('local-tab')
    const hermes = { ...session('hermes-tab', 'host-1'), backend: 'hermes' as const }
    const wrapper = mount(ComposerBar, {
      props: { session: local as never, taskId: local.tabId },
      global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
      attachTo: document.body,
    })
    await wrapper.setProps({ session: hermes as never, taskId: hermes.tabId })
    expect(wrapper.find('.mode-btn').exists()).toBe(false)
    expect(wrapper.find('.goal-btn').exists()).toBe(false)
    expect(wrapper.find('.tool-btn').exists()).toBe(false)
    expect(wrapper.findComponent(ModelPicker).props('disabled')).toBe(true)
    expect(wrapper.find('.level-select').exists()).toBe(false)
    wrapper.unmount()
  })
})

const ExtrasHarness = defineComponent({
  setup(_, { expose }) {
    expose({ extras: useComposerExtras() })
    return () => h('div')
  },
})

describe('远端消息拼装', () => {
  it('remoteHostId 会话始终原样发送，不依赖全局模式或智能计划设置', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settings = useOmpSettingsStore(pinia)
    settings.chatMode = 'plan'
    settings.smartPlanEnabled = true
    const wrapper = mount(ExtrasHarness, { global: { plugins: [i18n, ElementPlus, pinia] } })
    const vm = wrapper.vm as unknown as { extras: ReturnType<typeof useComposerExtras> }
    const remote = { backend: 'omp' as const, remoteHostId: 'host-1', chatMode: 'plan' as const, modeSignature: null, modeDirectiveSent: false }
    expect(vm.extras.buildMessage('只改服务器', remote)).toBe('只改服务器')
    expect(vm.extras.takeModeDirectiveCommit()).toBeNull()
    wrapper.unmount()
  })
})
