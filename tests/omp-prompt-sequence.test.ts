/**
 * 提示词「单独一行 enter」语法。
 *
 * 约定：内容里整行只有 enter（不分大小写）即表示「按下回车发送」——
 * `1 enter 2 enter 3 enter` 读作「1 直接发出，2、3 按顺序排进待提交队列」。
 *
 * 这里锁两件事：
 * - 解析规则（哪些行算分隔、分段怎么切、什么时候不触发自动发送）；
 * - 输入栏的真实联动（首段直发 / 执行中整条入队 / 回合结束后按序发出 / 草稿非空不动手）。
 */
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { createTranscriptState, type TranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { parsePromptSequence } from '@/utils/prompt-sequence'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'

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
    // 真实 el-input 有 focus/blur，MyTextArea 的 expose 会直接调它；桩不补就是「点提示词必崩」
    expose({ focus: () => undefined, blur: () => undefined })
    return () =>
      h('textarea', {
        value: props.modelValue,
        placeholder: props.placeholder,
        disabled: props.disabled,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})

interface ComposerVm {
  applyPrompt: (text: string) => Promise<void>
}

function makeSession(tabId: string): { session: OmpSession; state: TranscriptState; prompt: ReturnType<typeof vi.fn> } {
  const state = reactive(createTranscriptState())
  const prompt = vi.fn(async () => undefined)
  const session = {
    tabId,
    state,
    prompt,
    steer: vi.fn(async () => undefined),
    abortAndPrompt: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(async () => undefined),
    setFastMode: vi.fn(async () => undefined),
  } as unknown as OmpSession
  return { session, state, prompt }
}

function mountComposer(session: OmpSession, taskId: string, pinia: ReturnType<typeof createPinia>, props: Record<string, unknown> = {}) {
  return mount(ComposerBar, {
    props: { session, taskId, ready: true, ...props },
    global: {
      plugins: [i18n, ElementPlus, pinia],
      stubs: { ElInput: ElInputStub },
    },
    attachTo: document.body,
  })
}

/** 每次挂载一份干净的 pinia，并关掉智能计划附录（否则正文会带指令前缀，不便断言原文） */
function setup(): ReturnType<typeof createPinia> {
  const pinia = createPinia()
  setActivePinia(pinia)
  useOmpSettingsStore(pinia).smartPlanEnabled = false
  return pinia
}

function applyPrompt(wrapper: ReturnType<typeof mountComposer>, text: string): Promise<void> {
  return (wrapper.vm as unknown as ComposerVm).applyPrompt(text)
}

function draftOf(wrapper: ReturnType<typeof mountComposer>): string {
  return (wrapper.find('textarea').element as HTMLTextAreaElement).value
}

describe('提示词 enter 分隔语法：解析', () => {
  it('示例 1/2/3 切成三段，并标记为自动发送', () => {
    expect(parsePromptSequence('1\nenter\n2\nenter\n3\nenter')).toEqual({
      segments: ['1', '2', '3'],
      autoSend: true,
    })
  })

  it('结尾多余的 enter 不产生空段', () => {
    expect(parsePromptSequence('1\nenter\n2\nenter\n').segments).toEqual(['1', '2'])
  })

  it('没有 enter 行：只回填，不自动发送', () => {
    const result = parsePromptSequence('请帮我审查这段代码\n重点看安全与性能')
    expect(result.autoSend).toBe(false)
    expect(result.segments).toEqual(['请帮我审查这段代码\n重点看安全与性能'])
  })

  it('单个 enter 段也算自动发送（只有一个 enter 就是「立即发这一条」）', () => {
    expect(parsePromptSequence('只发这一条\nenter')).toEqual({ segments: ['只发这一条'], autoSend: true })
  })

  it('分段本身可以是多行，段内空行保留', () => {
    expect(parsePromptSequence('第一段第一行\n第一段第二行\nenter\n第二段\nenter')).toEqual({
      segments: ['第一段第一行\n第一段第二行', '第二段'],
      autoSend: true,
    })
  })

  it('enter 行不分大小写、前后空格不算内容', () => {
    expect(parsePromptSequence('a\n  Enter  \nb').segments).toEqual(['a', 'b'])
  })

  it('正文里的「按下 enter 继续」不算分隔行', () => {
    const result = parsePromptSequence('第一步\n按下 enter 继续\n第二步')
    expect(result.autoSend).toBe(false)
    expect(result.segments).toHaveLength(1)
  })

  it('内容里全是 enter 行：没有可发内容，退回只回填', () => {
    expect(parsePromptSequence('enter\nenter')).toEqual({ segments: [], autoSend: false })
  })
})

describe('输入栏应用多段提示词', () => {
  it('空闲会话：首段直接发出，不等回合', async () => {
    const pinia = setup()
    const { session, prompt } = makeSession('session-a')
    const wrapper = mountComposer(session, 'task-a', pinia)

    await applyPrompt(wrapper, '1\nenter\n2')
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled())

    expect(prompt.mock.calls[0][0]).toBe('1')
    wrapper.unmount()
  })

  it('会话执行中：整条序列按书写顺序进队列，回合结束后依次发出', async () => {
    const pinia = setup()
    const { session, state, prompt } = makeSession('session-a')
    const queue = useOmpQueueStore(pinia)
    const wrapper = mountComposer(session, 'task-a', pinia)

    // 上一回合还在流式：点提示词不该抢发，整条序列排队
    state.status.streaming = true
    await applyPrompt(wrapper, '1\nenter\n2\nenter\n3')
    await flushPromises()
    expect(prompt).not.toHaveBeenCalled()
    expect(queue.items.map((item) => item.preview)).toEqual(['1', '2', '3'])

    // 每段回合结束后发下一段，顺序不变
    for (let sent = 1; sent <= 3; sent += 1) {
      state.status.streaming = false
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(sent))
      state.status.streaming = true
      await flushPromises()
    }
    expect(prompt.mock.calls.map((call) => call[0])).toEqual(['1', '2', '3'])
    expect(queue.items).toHaveLength(0)
    wrapper.unmount()
  })

  it('草稿非空：不覆盖也不发送，用户正在写的内容不动', async () => {
    const pinia = setup()
    const { session, prompt } = makeSession('session-a')
    const queue = useOmpQueueStore(pinia)
    const wrapper = mountComposer(session, 'task-a', pinia)

    await wrapper.find('textarea').setValue('我正在写的内容')
    await applyPrompt(wrapper, '1\nenter\n2')
    await flushPromises()

    expect(draftOf(wrapper)).toBe('我正在写的内容')
    expect(prompt).not.toHaveBeenCalled()
    expect(queue.items).toHaveLength(0)
    wrapper.unmount()
  })

  it('没有 enter 行的提示词仍然只回填草稿', async () => {
    const pinia = setup()
    const { session, prompt } = makeSession('session-a')
    const queue = useOmpQueueStore(pinia)
    const wrapper = mountComposer(session, 'task-a', pinia)

    await applyPrompt(wrapper, '普通提示词')
    await flushPromises()

    expect(draftOf(wrapper)).toBe('普通提示词')
    expect(prompt).not.toHaveBeenCalled()
    expect(queue.items).toHaveLength(0)
    wrapper.unmount()
  })

  it('pendingSequence：欢迎页多段提示词的剩余分段，挂载即入队', async () => {
    const pinia = setup()
    const { session, state, prompt } = makeSession('session-a')
    const queue = useOmpQueueStore(pinia)
    state.status.streaming = true

    const wrapper = mountComposer(session, 'task-a', pinia, { pendingSequence: ['2', '3'] })
    await flushPromises()

    expect(queue.items.map((item) => item.preview)).toEqual(['2', '3'])
    expect(prompt).not.toHaveBeenCalled()

    state.status.streaming = false
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt.mock.calls[0][0]).toBe('2')
    wrapper.unmount()
  })
})
