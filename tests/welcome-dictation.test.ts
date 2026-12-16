/**
 * 新建会话页语音听写：欢迎态没有会话，首次点击懒起一个不落盘的临时 omp 会话承载听写，
 * 识别文本按光标写进欢迎草稿；离开欢迎态与空闲超时都会回收进程。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import {
  useWelcomeDictation,
  type WelcomeDictation,
} from '@/views/workbench/components/use-welcome-dictation'

interface FakeSession {
  tabId: string
  isDisposed: boolean
  state: { status: { exitCode: number | null } }
  onDictation?: (frame: Record<string, unknown>) => void
  start: Mock
  startDictation: Mock
  stopDictation: Mock
  dispose: Mock
}

const rpc = vi.hoisted(() => ({
  instances: [] as FakeSession[],
  startGate: null as null | (() => Promise<void>),
}))

vi.mock('@/services/omp/rpc-client', () => {
  class FakeOmpSession {
    tabId: string
    isDisposed = false
    state = { status: { exitCode: null as number | null } }
    onDictation?: (frame: Record<string, unknown>) => void
    start = vi.fn(async () => {
      if (rpc.startGate) await rpc.startGate()
    })
    startDictation = vi.fn(async (_captureId: string) => undefined)
    stopDictation = vi.fn(async () => ({ text: '' }))
    dispose = vi.fn(() => {
      this.isDisposed = true
      this.state.status.exitCode = 0
    })

    constructor(tabId: string) {
      this.tabId = tabId
      rpc.instances.push(this as unknown as FakeSession)
    }
  }
  return { OmpSession: FakeOmpSession }
})

enableAutoUnmount(afterEach)

beforeEach(() => {
  rpc.instances.length = 0
  rpc.startGate = null
})

afterEach(() => {
  vi.useRealTimers()
})

function mountHost(draftText = '', cursorAt: number | null = null) {
  const draft = ref(draftText)
  const cursor = ref<number | null>(cursorAt)
  const input = ref(null)
  let dictation!: WelcomeDictation
  const Host = defineComponent({
    setup() {
      dictation = useWelcomeDictation({
        cwd: () => 'F:/demo',
        draft,
        cursor,
        input: input as never,
      })
      return () => h('div')
    },
  })
  const wrapper = mount(Host, { global: { plugins: [i18n] } })
  return { wrapper, draft, cursor, dictation }
}

describe('新建会话页语音听写', () => {
  it('首次点击懒起不落盘的临时会话，识别文本按光标写入草稿', async () => {
    const ctx = mountHost('前缀', 2)
    await ctx.dictation.toggle()

    expect(rpc.instances).toHaveLength(1)
    const session = rpc.instances[0]!
    expect(session.start).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: 'F:/demo', cliFlags: ['--no-session', '--no-title'] }),
    )
    expect(session.startDictation).toHaveBeenCalledTimes(1)
    // 首次拿到会话（null → tabId）不能被当成会话切换，把刚发起的采集停掉
    await nextTick()
    expect(session.stopDictation).not.toHaveBeenCalled()

    const captureId = session.startDictation.mock.calls[0]![0]
    expect(captureId).toMatch(/^dict-/)
    session.onDictation!({ type: 'dictation_state', captureId, state: 'recording' })
    session.onDictation!({ type: 'dictation_transcript', captureId, text: '你好' })
    await nextTick()
    expect(ctx.dictation.state.value.preview).toBe('你好')

    session.onDictation!({ type: 'dictation_end', captureId, text: '世界' })
    await vi.waitFor(() => expect(ctx.draft.value).toBe('前缀世界'))
    expect(ctx.dictation.active.value).toBe(false)
  })

  it('临时会话冷启动期间标记 preparing，就绪后开始采集', async () => {
    const gate = Promise.withResolvers<void>()
    rpc.startGate = () => gate.promise
    const ctx = mountHost()
    const pending = ctx.dictation.toggle()
    await vi.waitFor(() => expect(rpc.instances).toHaveLength(1))
    expect(ctx.dictation.preparing.value).toBe(true)
    expect(ctx.dictation.active.value).toBe(true)
    const session = rpc.instances[0]!
    expect(session.startDictation).not.toHaveBeenCalled()

    gate.resolve()
    await pending
    expect(ctx.dictation.preparing.value).toBe(false)
    expect(session.startDictation).toHaveBeenCalledTimes(1)
  })

  it('采集结束后空闲回收临时进程，再点会重新懒起', async () => {
    vi.useFakeTimers()
    const ctx = mountHost()
    await ctx.dictation.toggle()

    const first = rpc.instances[0]!
    expect(first.startDictation).toHaveBeenCalledTimes(1)
    const captureId = first.startDictation.mock.calls[0]![0]
    first.onDictation!({ type: 'dictation_end', captureId, text: '你好' })
    await nextTick()
    expect(ctx.dictation.active.value).toBe(false)
    expect(ctx.draft.value).toBe('你好')
    expect(first.dispose).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(60_000)
    expect(first.dispose).toHaveBeenCalledTimes(1)

    await ctx.dictation.toggle()
    expect(rpc.instances).toHaveLength(2)
    const second = rpc.instances[1]!
    expect(second.startDictation).toHaveBeenCalledTimes(1)
    expect(second.stopDictation).not.toHaveBeenCalled()
  })

  it('连续两次听写按上次落定的光标继续插入，不会回到旧位置', async () => {
    const ctx = mountHost('前后', 1)
    await ctx.dictation.toggle()
    const session = rpc.instances[0]!
    const firstCapture = session.startDictation.mock.calls[0]![0]
    session.onDictation!({ type: 'dictation_end', captureId: firstCapture, text: '一' })
    await vi.waitFor(() => expect(ctx.draft.value).toBe('前一后'))
    expect(ctx.cursor.value).toBe(2)

    await ctx.dictation.toggle()
    expect(session.startDictation).toHaveBeenCalledTimes(2)
    const secondCapture = session.startDictation.mock.calls[1]![0]
    session.onDictation!({ type: 'dictation_end', captureId: secondCapture, text: '二' })
    await vi.waitFor(() => expect(ctx.draft.value).toBe('前一二后'))
  })

  it('dispose 结束采集并销毁临时进程', async () => {
    const ctx = mountHost()
    await ctx.dictation.toggle()
    const session = rpc.instances[0]!
    expect(ctx.dictation.active.value).toBe(true)

    ctx.dictation.dispose()
    expect(session.dispose).toHaveBeenCalledTimes(1)
    await nextTick()
    expect(ctx.dictation.active.value).toBe(false)
  })
})
