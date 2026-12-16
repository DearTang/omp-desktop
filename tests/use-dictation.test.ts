/**
 * 输入栏听写会话绑定：切换会话时停止发起采集的旧会话，不向新会话误发 stop，
 * 旧会话的识别结果也不能写进当前会话草稿。
 */
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { useDictation, type DictationController } from '@/views/workbench/components/use-dictation'
import type { RawFrame } from '@/api/omp/types'

enableAutoUnmount(afterEach)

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
})
