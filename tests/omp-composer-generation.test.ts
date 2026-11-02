import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { createTranscriptState, type TranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import { useOmpQueueStore, type QueuedMessage } from '@/stores/modules/omp-queue'
import type * as ompCommands from '@/api/omp/commands'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'
import QueueEditDialog from '@/views/workbench/components/QueueEditDialog.vue'

/** 编辑对话框「添加附件」要读图：桌面端走 Rust 的 read_image_file，这里给桩 */
const pickFilesMock = vi.hoisted(() => vi.fn(async (): Promise<string[]> => []))
const readImageFileMock = vi.hoisted(() =>
  vi.fn(async (path: string) => ({ data: `base64-of-${path}`, mimeType: 'image/png' })),
)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof ompCommands>()
  return { ...actual, pickFiles: pickFilesMock, readImageFile: readImageFileMock }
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
  setup(props, { emit }) {
    return () =>
      h('textarea', {
        value: props.modelValue,
        placeholder: props.placeholder,
        disabled: props.disabled,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSession(tabId: string): {
  session: OmpSession
  state: TranscriptState
  prompt: ReturnType<typeof vi.fn>
  steer: ReturnType<typeof vi.fn>
  abortAndPrompt: ReturnType<typeof vi.fn>
} {
  const state = reactive(createTranscriptState())
  const prompt = vi.fn(async () => undefined)
  const steer = vi.fn(async () => undefined)
  const abortAndPrompt = vi.fn(async () => undefined)
  const session = {
    tabId,
    state,
    prompt,
    steer,
    abortAndPrompt,
    abort: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    setThinkingLevel: vi.fn(async () => undefined),
    setFastMode: vi.fn(async () => undefined),
  } as unknown as OmpSession
  return { session, state, prompt, steer, abortAndPrompt }
}

function mountComposer(session: OmpSession, taskId: string, pinia: ReturnType<typeof createPinia>) {
  return mount(ComposerBar, {
    props: { session, taskId, ready: true },
    global: {
      plugins: [i18n, ElementPlus, pinia],
      stubs: { ElInput: ElInputStub },
    },
    attachTo: document.body,
  })
}

function draftOf(wrapper: ReturnType<typeof mountComposer>): string {
  return (wrapper.find('textarea').element as HTMLTextAreaElement).value
}

describe('ComposerBar 异步发送与队列绑定', () => {
  it('切换任务后旧发送成功回调不能 emit sent 或清掉新任务草稿', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const old = makeSession('session-a')
    const current = makeSession('session-b')
    const pending = deferred<void>()
    old.prompt.mockReturnValue(pending.promise)
    const wrapper = mountComposer(old.session, 'task-a', pinia)
    const textarea = wrapper.find('textarea')

    await textarea.setValue('旧任务消息')
    const sending = (wrapper.vm as unknown as { submit: () => Promise<void> }).submit()
    await nextTick()
    expect(old.prompt).toHaveBeenCalledTimes(1)

    await wrapper.setProps({ session: current.session, taskId: 'task-b' })
    await textarea.setValue('新任务草稿')
    pending.resolve()
    await sending
    await flushPromises()

    expect(wrapper.emitted('sent')).toBeUndefined()
    expect(draftOf(wrapper)).toBe('新任务草稿')
    wrapper.unmount()
  })

  it('切换任务后旧 drain 的 restore/finally 不得污染新任务队列', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const old = makeSession('session-a')
    const current = makeSession('session-b')
    const oldPrompt = deferred<void>()
    const currentPrompt = deferred<void>()
    old.prompt.mockReturnValue(oldPrompt.promise)
    current.prompt.mockReturnValue(currentPrompt.promise)
    const wrapper = mountComposer(old.session, 'task-a', pinia)
    const queue = useOmpQueueStore(pinia)
    const oldCommit = vi.fn()
    queue.enqueue({
      text: '旧任务队列消息',
      preview: '旧任务队列消息',
      behavior: 'followUp',
      images: [],
      attachments: [],
      summary: '',
      modeCommit: oldCommit,
    })
    old.state.status.streaming = true
    await nextTick()
    old.state.status.streaming = false
    await vi.waitFor(() => expect(old.prompt).toHaveBeenCalledTimes(1))
    expect(queue.draining).toBe(true)

    await wrapper.setProps({ session: current.session, taskId: 'task-b' })
    await nextTick()
    expect(queue.items).toHaveLength(0)
    current.state.status.streaming = true
    queue.enqueue({
      text: '新任务队列消息',
      preview: '新任务队列消息',
      behavior: 'followUp',
      images: [],
      attachments: [],
      summary: '',
    })
    await nextTick()
    current.state.status.streaming = false
    await vi.waitFor(() => expect(current.prompt).toHaveBeenCalledTimes(1))
    expect(queue.draining).toBe(true)

    oldPrompt.reject(new Error('旧任务失败'))
    await flushPromises()

    expect(queue.items.map((item: QueuedMessage) => item.preview)).not.toContain('旧任务队列消息')
    expect(oldCommit).not.toHaveBeenCalled()
    expect(queue.draining).toBe(true)

    currentPrompt.resolve()
    await flushPromises()
    wrapper.unmount()
  })
})

describe('ComposerBar 待提交队列的编辑对话框', () => {
  /** 挂载并塞一条待提交项；streaming 打开以免 watcher 立刻把它发出去 */
  async function mountWithQueued(preview: string, over: Partial<QueuedMessage> = {}) {
    const pinia = createPinia()
    setActivePinia(pinia)
    const { session, state } = makeSession('session-edit')
    state.status.streaming = true
    const wrapper = mountComposer(session, 'task-edit', pinia)
    const queue = useOmpQueueStore(pinia)
    queue.enqueue({
      text: preview,
      preview,
      behavior: 'followUp',
      images: [],
      attachments: [],
      summary: '',
      ...over,
    })
    await nextTick()
    return { wrapper, queue, session }
  }

  /** 非编辑态的行内按钮顺序固定为 编辑 → 立即执行 → 删除（见 ui-accessibility-contract） */
  function editButton(wrapper: ReturnType<typeof mountComposer>) {
    return wrapper.findAll('.queue-item .queue-btn')[0]
  }

  /** 打开编辑对话框：MyDialog teleport 到 body，要从 document 上找 */
  function dialogBox() {
    return document.querySelector('.qe-body')
  }

  it('点编辑打开对话框，改完保存把正文写回队列项', async () => {
    const { wrapper, queue } = await mountWithQueued('原消息')

    expect(editButton(wrapper).attributes('aria-label')).toBeTruthy()
    await editButton(wrapper).trigger('click')
    await flushPromises()

    const box = dialogBox()
    expect(box).not.toBeNull()
    const textarea = box!.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea.value).toBe('原消息')

    textarea.value = '改后的消息'
    textarea.dispatchEvent(new Event('input'))
    await flushPromises()

    // 保存按钮
    const save = [...box!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('保存'),
    ) as HTMLButtonElement
    save.click()
    await flushPromises()

    expect(queue.items[0]?.preview).toBe('改后的消息')
    wrapper.unmount()
  })

  it('取消编辑：队列项保持原样', async () => {
    const { wrapper, queue } = await mountWithQueued('原消息')

    await editButton(wrapper).trigger('click')
    await flushPromises()

    const textarea = dialogBox()!.querySelector('textarea') as HTMLTextAreaElement
    textarea.value = '改了但不该生效'
    textarea.dispatchEvent(new Event('input'))
    await flushPromises()

    const cancel = [...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('取消'),
    ) as HTMLButtonElement
    cancel.click()
    await flushPromises()

    expect(queue.items[0]?.preview).toBe('原消息')
    wrapper.unmount()
  })

  it('图片可逐张删除，删除后随保存一起写回', async () => {
    const { wrapper, queue } = await mountWithQueued('带图消息', {
      images: [
        { id: 'i1', mimeType: 'image/png', data: 'AAA', preview: 'data:image/png;base64,AAA' },
        { id: 'i2', mimeType: 'image/png', data: 'BBB', preview: 'data:image/png;base64,BBB' },
      ],
    })

    await editButton(wrapper).trigger('click')
    await flushPromises()

    // 原先图片只能看不能删，想去掉误附的一张只能重发整条消息
    const removes = dialogBox()!.querySelectorAll('.qe-image-remove')
    expect(removes).toHaveLength(2)
    ;(removes[0] as HTMLButtonElement).click()
    await flushPromises()

    const save = [...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('保存'),
    ) as HTMLButtonElement
    save.click()
    await flushPromises()

    expect(queue.items[0]?.images.map((img) => img.id)).toEqual(['i2'])
    wrapper.unmount()
  })

  it('附件可逐条删除，正文里的附件清单同步收窄', async () => {
    const { wrapper, queue } = await mountWithQueued('带附件消息', {
      attachments: ['F:\\a.txt', 'F:\\b.txt'],
    })

    await editButton(wrapper).trigger('click')
    await flushPromises()

    const removes = dialogBox()!.querySelectorAll('.qe-attach-remove')
    expect(removes).toHaveLength(2)
    ;(removes[0] as HTMLButtonElement).click()
    await flushPromises()

    const save = [...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('保存'),
    ) as HTMLButtonElement
    save.click()
    await flushPromises()

    expect(queue.items[0]?.attachments).toEqual(['F:\\b.txt'])
    wrapper.unmount()
  })

  it('编辑打开时不出队：改到一半的消息不会被自动发送带走', async () => {
    const { wrapper, session } = await mountWithQueued('待改的消息')

    await editButton(wrapper).trigger('click')
    await flushPromises()

    // 回合结束后出队 watcher 会醒；编辑开着就不该动这条
    session.state.status.streaming = false
    await flushPromises()
    await new Promise((r) => setTimeout(r, 20))

    expect(session.prompt).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('正在编辑的项被移出队列时关闭对话框', async () => {
    const { wrapper, queue } = await mountWithQueued('将被删掉的消息')

    await editButton(wrapper).trigger('click')
    await flushPromises()
    expect(dialogBox()).not.toBeNull()

    queue.remove(queue.items[0]!.id)
    await flushPromises()
    await nextTick()

    // 断言组件状态而不是 DOM：MyDialog teleport 到 body，document 上可能残留
    // 上一个用例的对话框，querySelector 会撞上它
    expect(wrapper.findComponent(QueueEditDialog).props('open')).toBe(false)
    wrapper.unmount()
  })

  it('可添加附件与图片：按扩展名分流，保存后写回队列项', async () => {
    pickFilesMock.mockResolvedValueOnce(['C:\\img\\shot.png', 'C:\\doc\\note.txt'])
    const { wrapper, queue } = await mountWithQueued('待加附件的消息')

    await editButton(wrapper).trigger('click')
    await flushPromises()

    const addButton = [...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('添加附件'),
    ) as HTMLButtonElement
    addButton.click()
    await flushPromises()

    // 图片走 images 通道（base64 进 RPC），普通文件走附件通道（omp 按路径读）
    expect(readImageFileMock).toHaveBeenCalledWith('C:\\img\\shot.png')
    expect(dialogBox()!.querySelectorAll('.qe-image')).toHaveLength(1)
    expect(dialogBox()!.querySelectorAll('.qe-attach')).toHaveLength(1)

    const save = [...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('保存'),
    ) as HTMLButtonElement
    save.click()
    await flushPromises()

    const item = queue.items[0]
    expect(item?.attachments).toEqual(['C:\\doc\\note.txt'])
    expect(item?.images).toHaveLength(1)
    expect(item?.images[0]?.data).toBe('base64-of-C:\\img\\shot.png')
    // 附件清单必须跟着新附件重建：只写 images/attachments 不重建 text 会发错文件
    expect(item?.text).toContain('C:\\doc\\note.txt')
    expect(item?.summary).toBe('1 个附件 · 1 张图片')
    wrapper.unmount()
  })

  it('重复选同一个附件不叠加，图片可多次添加', async () => {
    pickFilesMock.mockResolvedValueOnce(['C:\\doc\\note.txt', 'C:\\img\\a.png'])
    const { wrapper, queue } = await mountWithQueued('待加附件的消息', {
      attachments: ['C:\\doc\\note.txt'],
    })

    await editButton(wrapper).trigger('click')
    await flushPromises()
    ;([...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('添加附件'),
    ) as HTMLButtonElement).click()
    await flushPromises()

    const save = [...dialogBox()!.closest('.my-dialog')!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('保存'),
    ) as HTMLButtonElement
    save.click()
    await flushPromises()

    // 附件按路径去重（同输入栏 addAttachmentPaths），图片不设路径去重
    expect(queue.items[0]?.attachments).toEqual(['C:\\doc\\note.txt'])
    expect(queue.items[0]?.images).toHaveLength(1)
    wrapper.unmount()
  })
})

/**
 * 回合「刚起步、模型还没吐出任何字」的空窗期（awaitingResponse）里输入栏必须仍可提交。
 *
 * 用户报的正是这段：prompt 刚发出，streaming 还是 false，界面上一个输出字都没有，
 * 但回车被 busy 弹回来、草稿纹丝不动 —— 看上去就是「无法输入另一条内容」。
 * 这段窗口里回车的正确去处是待提交队列（回合起来后由 watcher 按序发出），
 * 不是被静默丢弃。
 */
describe('ComposerBar 回合起始空窗期（awaitingResponse）仍可提交', () => {
  /** 挂载并置 awaitingResponse：prompt 已发出、首个回应帧未到，streaming 尚为 false */
  async function mountAwaiting(tabId = 'session-awaiting') {
    const pinia = createPinia()
    setActivePinia(pinia)
    const made = makeSession(tabId)
    made.state.status.streaming = false
    made.state.status.awaitingResponse = true
    const wrapper = mountComposer(made.session, `task-${tabId}`, pinia)
    await nextTick()
    return { wrapper, ...made, queue: useOmpQueueStore(pinia) }
  }

  it('回车把草稿排进队列而不是被忙态弹回', async () => {
    const { wrapper, queue, session } = await mountAwaiting()

    await wrapper.find('textarea').setValue('第二条')
    await wrapper.find('textarea').trigger('keydown', { key: 'Enter' })
    await nextTick()

    // 既没被丢弃，也没被并发直发抢槽
    expect(session.prompt).not.toHaveBeenCalled()
    expect(queue.items.map((item) => item.preview)).toEqual(['第二条'])
    expect(draftOf(wrapper)).toBe('')
    wrapper.unmount()
  })

  it('首个回应帧到达、回合真正结束后自动按序发出', async () => {
    const { wrapper, queue, state, session, prompt } = await mountAwaiting()

    await wrapper.find('textarea').setValue('排队消息')
    await wrapper.find('textarea').trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(queue.size).toBe(1)

    // omp 侧窗口关闭：awaitingResponse 转 false 且无 streaming
    state.status.awaitingResponse = false
    await flushPromises()

    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1))
    // 载荷带模式指令前缀（智能计划默认档位），正文在末尾 —— 只断言归属与形态
    const [payload, behavior, images] = prompt.mock.calls[0] as unknown as [string, string, unknown]
    expect(payload.endsWith('排队消息')).toBe(true)
    expect(behavior).toBe('followUp')
    expect(images).toEqual([])
    expect(queue.size).toBe(0)
    wrapper.unmount()
  })

  it('Ctrl+Enter 在这段窗口被挡回（回合未开跑，打断/插话都无从谈起），但回车仍可排队', async () => {
    const { wrapper, queue, session } = await mountAwaiting()

    await wrapper.find('textarea').setValue('打断内容')
    await wrapper.find('textarea').trigger('keydown', { key: 'Enter', ctrlKey: true })
    await nextTick()

    // 没有第二个回合槽可插，也不该丢掉内容
    expect(session.prompt).not.toHaveBeenCalled()
    expect(session.abortAndPrompt).not.toHaveBeenCalled()
    expect(draftOf(wrapper)).toBe('打断内容')
    expect(queue.size).toBe(0)

    // 普通回车照旧能排队
    await wrapper.find('textarea').trigger('keydown', { key: 'Enter' })
    await nextTick()
    expect(queue.items.map((item) => item.preview)).toEqual(['打断内容'])
    wrapper.unmount()
  })
})
