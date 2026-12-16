/**
 * 输入栏听写会话绑定：切换会话时停止发起采集的旧会话，不向新会话误发 stop，
 * 旧会话的识别结果也不能写进当前会话草稿。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { useDictation, type DictationController } from '@/views/workbench/components/use-dictation'
import type { RawFrame } from '@/api/omp/types'

const ui = vi.hoisted(() => ({
  toast: vi.fn(),
  confirmDialog: vi.fn(async () => true),
}))

vi.mock('@/components/MyUI', () => ({
  toast: ui.toast,
  confirmDialog: ui.confirmDialog,
}))

enableAutoUnmount(afterEach)
beforeEach(() => {
  ui.toast.mockClear()
})

interface FakeSession {
  tabId: string
  isDisposed: boolean
  onDictation?: (frame: RawFrame) => void
  startDictation: Mock
  stopDictation: Mock
}

function makeSession(tabId: string): FakeSession {
  return {
    tabId,
    isDisposed: false,
    onDictation: undefined,
    startDictation: vi.fn(async () => undefined),
    stopDictation: vi.fn(async () => ({ text: `来自${tabId}的识别文本` })),
  }
}

function mountHost() {
  const session = ref<FakeSession | null>(null)
  const applied: string[] = []
  let dictation!: DictationController
  const Host = defineComponent({
    setup() {
      dictation = useDictation({
        session: () => session.value as never,
        applyText: (text) => applied.push(text),
      })
      return () => h('div')
    },
  })
  const wrapper = mount(Host, { global: { plugins: [i18n] } })
  return { wrapper, session, applied, dictation: () => dictation }
}

describe('输入栏听写的会话绑定', () => {
  it('切换会话时停止旧会话采集，不向新会话发 stop，也不把旧结果写入新会话', async () => {
    const ctx = mountHost()
    const oldSession = makeSession('old')
    const newSession = makeSession('new')
    ctx.session.value = oldSession
    await nextTick()

    await ctx.dictation().toggle()
    expect(oldSession.startDictation).toHaveBeenCalledTimes(1)
    expect(oldSession.onDictation).toBeTypeOf('function')
    expect(ctx.dictation().state.value.phase).toBe('starting')

    ctx.session.value = newSession
    await nextTick()
    await vi.waitFor(() => expect(oldSession.stopDictation).toHaveBeenCalledTimes(1))

    expect(newSession.stopDictation).not.toHaveBeenCalled()
    expect(oldSession.onDictation).toBeUndefined()
    expect(ctx.applied).toEqual([])
    expect(ctx.dictation().state.value.phase).toBe('idle')
  })

  it('准备阶段重复点击不重复发起；取消静默回 idle，不落字不弹失败', async () => {
    const ctx = mountHost()
    const session = makeSession('preparing')
    const deferred = Promise.withResolvers<void>()
    session.startDictation.mockImplementationOnce(() => deferred.promise)
    session.stopDictation.mockImplementationOnce(async () => {
      deferred.resolve()
      return { text: '' }
    })
    ctx.session.value = session
    await nextTick()

    void ctx.dictation().toggle()
    await vi.waitFor(() => expect(session.startDictation).toHaveBeenCalledTimes(1))
    expect(ctx.dictation().state.value.phase).toBe('starting')

    await ctx.dictation().toggle()
    expect(session.startDictation).toHaveBeenCalledTimes(1)
    expect(session.stopDictation).not.toHaveBeenCalled()

    await ctx.dictation().stop()
    expect(ctx.dictation().state.value.phase).toBe('idle')
    expect(ctx.applied).toEqual([])
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('残留采集报 already active 时先 stop 清理再重试一次', async () => {
    const ctx = mountHost()
    const session = makeSession('retry')
    session.startDictation = vi
      .fn()
      .mockRejectedValueOnce(new Error('A dictation capture is already active'))
      .mockResolvedValueOnce(undefined)
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(session.stopDictation).toHaveBeenCalledTimes(1)
    expect(session.startDictation).toHaveBeenCalledTimes(2)
    expect(ctx.dictation().state.value.phase).toBe('starting')
    expect(ctx.applied).toEqual([])
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('启动失败为 omp 通用文案时提示可操作原因', async () => {
    const ctx = mountHost()
    const session = makeSession('fail')
    session.startDictation.mockRejectedValueOnce(new Error('Failed to start dictation'))
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(ctx.dictation().state.value.phase).toBe('idle')
    expect(ui.toast).toHaveBeenCalledTimes(1)
    expect(String(ui.toast.mock.calls[0]![0])).toContain('语音输入启动失败')
  })
})
