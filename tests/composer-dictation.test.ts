/**
 * 输入栏语音听写：按钮只在桌面端的本地 omp 会话上出现；点一下发起采集，
 * omp 的 dictation_* 帧驱动预览，结束帧把文本落进草稿。
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { defineComponent, h } from 'vue'
import { enableAutoUnmount, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'
import type { RawFrame } from '@/api/omp/types'
import type * as Bridge from '@/api/omp/bridge'

const runtime = vi.hoisted(() => ({ tauri: false }))

vi.mock('@/api/omp/bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof Bridge>()),
  isTauriRuntime: () => runtime.tauri,
}))

// vi.mock 的工厂会被提升到所有 import 之前，拿不到顶层导入，只能在这里动态取内置清单
vi.mock('@/services/omp/skill-commands', async () => {
  const { BUILTIN_SLASH_COMMANDS: builtin } = await import('@/config/ompCommands')
  return { fallbackSlashCommands: () => builtin, loadSkillCommands: vi.fn(async () => undefined) }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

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
  backend: 'omp' | 'hermes'
  remoteHostId?: string
  state: Record<string, unknown>
  onDictation?: (frame: RawFrame) => void
  startDictation: Mock<(captureId: string) => Promise<void>>
  stopDictation: Mock<() => Promise<{ text: string }>>
  [key: string]: unknown
}

function makeSession(overrides: Partial<FakeSession> = {}): FakeSession {
  return {
    tabId: 'tab-1',
    backend: 'omp',
    state: { status: { streaming: false, exited: false, exitCode: null, model: '', thinkingLevel: '', fastMode: false }, models: [], commands: [] },
    setModel: async () => undefined,
    setThinkingLevel: async () => undefined,
    setFastMode: async () => undefined,
    prompt: async () => undefined,
    abort: async () => undefined,
    startDictation: vi.fn(async () => undefined),
    stopDictation: vi.fn(async () => ({ text: '' })),
    ...overrides,
  }
}

function mountComposer(session: FakeSession) {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(ComposerBar, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus, pinia], stubs: { ElInput: ElInputStub } },
    attachTo: document.body,
  })
}

function draftOf(wrapper: VueWrapper): string {
  return (wrapper.find('textarea').element as HTMLTextAreaElement).value
}

describe('输入栏语音听写', () => {
  it('按钮只在桌面端的本地 omp 会话上出现', () => {
    runtime.tauri = false
    expect(mountComposer(makeSession()).findAll('.dictation-btn')).toHaveLength(0)

    runtime.tauri = true
    expect(mountComposer(makeSession()).findAll('.dictation-btn')).toHaveLength(1)
    // 远端会话：omp 采的是服务器麦克风，不显示
    expect(mountComposer(makeSession({ remoteHostId: 'srv-1' })).findAll('.dictation-btn')).toHaveLength(0)
    expect(mountComposer(makeSession({ backend: 'hermes' })).findAll('.dictation-btn')).toHaveLength(0)
  })

  it('点击发起采集，预览随帧刷新，结束帧把文本写进草稿', async () => {
    runtime.tauri = true
    const session = makeSession()
    const wrapper = mountComposer(session)
    await wrapper.find('.dictation-btn').trigger('click')
    await vi.waitFor(() => expect(session.startDictation).toHaveBeenCalledTimes(1))
    const captureId = session.startDictation.mock.calls[0]![0]
    expect(session.onDictation).toBeTypeOf('function')

    session.onDictation!({ type: 'dictation_state', captureId, state: 'recording' })
    session.onDictation!({ type: 'dictation_transcript', captureId, text: '修复终止' })
    await vi.waitFor(() => expect(wrapper.find('.dictation-preview').text()).toBe('修复终止'))
    expect(wrapper.find('.dictation-btn').classes()).toContain('is-dictating')

    session.onDictation!({ type: 'dictation_end', captureId, text: '修复终止行' })
    await vi.waitFor(() => expect(draftOf(wrapper)).toBe('修复终止行'))
    expect(wrapper.find('.dictation-preview').exists()).toBe(false)
    expect(wrapper.find('.dictation-btn').classes()).not.toContain('is-dictating')
  })

  it('准备阶段按钮为禁用态并显示模型下载提示，预览行可取消', async () => {
    runtime.tauri = true
    const session = makeSession({ tabId: 'tab-preparing' })
    const wrapper = mountComposer(session)
    await wrapper.find('.dictation-btn').trigger('click')
    await vi.waitFor(() => expect(session.startDictation).toHaveBeenCalledTimes(1))

    const btn = wrapper.find('.dictation-btn')
    expect(btn.attributes('aria-disabled')).toBe('true')
    expect(btn.classes()).toContain('is-preparing')
    expect(btn.classes()).not.toContain('is-dictating')
    expect(btn.attributes('aria-label')).toContain('800 MB')
    const preview = wrapper.find('.dictation-preview')
    expect(preview.text()).toContain('首次使用需下载约 800 MB 语音模型')
    expect(preview.find('.dictation-cancel').exists()).toBe(true)

    // 准备阶段再点按钮不能取消或重发，取消只走预览行按钮
    await btn.trigger('click')
    expect(session.startDictation).toHaveBeenCalledTimes(1)
    expect(session.stopDictation).not.toHaveBeenCalled()

    await preview.find('.dictation-cancel').trigger('click')
    await vi.waitFor(() => expect(wrapper.find('.dictation-preview').exists()).toBe(false))
    expect(session.stopDictation).toHaveBeenCalledTimes(1)
    expect(draftOf(wrapper)).toBe('')
  })

  it('结束帧带 error 时不写入草稿；别的采集的迟到帧被忽略', async () => {
    runtime.tauri = true
    // 草稿按会话落盘：换一个 tabId，避免读回上一个用例写进草稿的文本
    const session = makeSession({ tabId: 'tab-error' })
    const wrapper = mountComposer(session)
    await wrapper.find('.dictation-btn').trigger('click')
    await vi.waitFor(() => expect(session.startDictation).toHaveBeenCalledTimes(1))
    const captureId = session.startDictation.mock.calls[0]![0]

    session.onDictation!({ type: 'dictation_end', captureId: 'other', text: '迟到的旧采集' })
    expect(wrapper.find('.dictation-preview').exists()).toBe(true)

    session.onDictation!({ type: 'dictation_end', captureId, text: '', error: 'microphone busy' })
    await vi.waitFor(() => expect(wrapper.find('.dictation-preview').exists()).toBe(false))
    expect(draftOf(wrapper)).toBe('')
  })
})
