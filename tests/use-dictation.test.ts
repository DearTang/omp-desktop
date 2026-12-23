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

/** 模型准备链路：默认当「已就绪、模型没变」，个别用例再改行为 */
const model = vi.hoisted(() => ({
  syncDictationConfig: vi.fn(async () => ({ modelChanged: false, enabled: true })),
  ensureDictationModel: vi.fn(async () => undefined),
  restartDictationSession: vi.fn(async () => 0),
  dictationLanguageOf: (locale: string) => (locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'),
}))

vi.mock('@/components/MyUI', () => ({
  toast: ui.toast,
  confirmDialog: ui.confirmDialog,
}))

vi.mock('@/services/omp/dictation-model', () => ({
  dictationLanguageOf: model.dictationLanguageOf,
  syncDictationConfig: model.syncDictationConfig,
  ensureDictationModel: model.ensureDictationModel,
  restartDictationSession: model.restartDictationSession,
}))

vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => true }))

vi.mock('@/api/omp/commands', () => ({
  saveOmpConfigEntries: vi.fn(async () => ({})),
}))

enableAutoUnmount(afterEach)
beforeEach(() => {
  ui.toast.mockClear()
  ui.confirmDialog.mockImplementation(async () => true)
  model.syncDictationConfig.mockClear()
  model.ensureDictationModel.mockClear()
  model.restartDictationSession.mockClear()
  model.syncDictationConfig.mockResolvedValue({ modelChanged: false, enabled: true })
  model.ensureDictationModel.mockResolvedValue(undefined)
})

interface FakeSession {
  tabId: string
  isDisposed: boolean
  state: { status: { dictationAvailable?: boolean } }
  onDictation?: (frame: RawFrame) => void
  startDictation: Mock
  stopDictation: Mock
}

function makeSession(tabId: string): FakeSession {
  return {
    tabId,
    isDisposed: false,
    state: { status: {} },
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

  it('首次启动先准备模型：模型角色变了要重启 worker', async () => {
    model.syncDictationConfig.mockResolvedValueOnce({ modelChanged: true, enabled: true })
    const ctx = mountHost()
    const session = makeSession('prepare')
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(model.syncDictationConfig).toHaveBeenCalledWith('zh')
    expect(model.ensureDictationModel).toHaveBeenCalledTimes(1)
    expect(model.restartDictationSession).toHaveBeenCalledTimes(1)
    expect(session.startDictation).toHaveBeenCalledTimes(1)
  })

  it('stt.enabled 还没开时先走确认弹窗，确认后才下载模型', async () => {
    const order: string[] = []
    model.syncDictationConfig.mockResolvedValueOnce({ modelChanged: true, enabled: false })
    model.ensureDictationModel.mockImplementation(async () => {
      order.push('download')
    })
    ui.confirmDialog.mockImplementation(async () => {
      order.push('confirm')
      return true
    })
    const ctx = mountHost()
    const session = makeSession('not-enabled')
    session.startDictation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Speech-to-text is disabled. Enable it in settings: stt.enabled'))
      .mockResolvedValueOnce(undefined)
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(order).toEqual(['confirm', 'download'])
    // 模型角色首次落盘是在 enabled=false 的那次尝试里：那一次就要重启 worker，
    // 不能指望确认后第二次 start 再看到 modelChanged=true
    expect(model.restartDictationSession).toHaveBeenCalledTimes(1)
  })

  it('模型准备失败时回 idle 并提示，不发 dictation_start', async () => {
    model.ensureDictationModel.mockRejectedValueOnce(new Error('下载 whisper-small 失败'))
    const ctx = mountHost()
    const session = makeSession('prepare-fail')
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(session.startDictation).not.toHaveBeenCalled()
    expect(ctx.dictation().state.value.phase).toBe('idle')
    expect(String(ui.toast.mock.calls[0]![0])).toContain('下载 whisper-small 失败')
  })

  it('omp 报 LoadLibrary 冲突时重启 worker 并重试一次', async () => {
    const ctx = mountHost()
    const session = makeSession('loadlib')
    session.startDictation = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('Unable to install or load @huggingface/transformers@4.3.2: LoadLibrary failed: 操作系统无法运行 %1。'),
      )
      .mockResolvedValueOnce(undefined)
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(model.restartDictationSession).toHaveBeenCalledTimes(1)
    expect(session.startDictation).toHaveBeenCalledTimes(2)
    expect(ctx.dictation().state.value.phase).toBe('starting')
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('LoadLibrary 重试等待 worker 重启期间取消，不再重新开始采集', async () => {
    const ctx = mountHost()
    const session = makeSession('loadlib-cancel')
    session.startDictation = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('Unable to install or load @huggingface/transformers@4.3.2: LoadLibrary failed: 操作系统无法运行 %1。'),
      )
    const restart = Promise.withResolvers<number>()
    model.restartDictationSession.mockImplementationOnce(() => restart.promise)
    ctx.session.value = session
    await nextTick()

    const toggling = ctx.dictation().toggle()
    await vi.waitFor(() => expect(model.restartDictationSession).toHaveBeenCalledTimes(1))
    await ctx.dictation().stop()
    restart.resolve(0)
    await toggling
    expect(session.startDictation).toHaveBeenCalledTimes(1)
    expect(ctx.dictation().state.value.phase).toBe('idle')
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

  it('omp 报 Dictation is unavailable 且引擎判定听写不可用：走启用确认并重试', async () => {
    const ctx = mountHost()
    const session = makeSession('unavailable-enable')
    session.state.status.dictationAvailable = false
    session.startDictation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Dictation is unavailable'))
      .mockResolvedValueOnce(undefined)
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(ui.confirmDialog).toHaveBeenCalledTimes(1)
    expect(session.startDictation).toHaveBeenCalledTimes(2)
    expect(ctx.dictation().state.value.phase).toBe('starting')
    expect(ui.toast).not.toHaveBeenCalled()
  })

  it('引擎判定听写可用却仍报 Dictation is unavailable：提示启动失败，不弹启用确认', async () => {
    const ctx = mountHost()
    const session = makeSession('unavailable-fail')
    session.state.status.dictationAvailable = true
    session.startDictation = vi.fn().mockRejectedValueOnce(new Error('Dictation is unavailable'))
    ctx.session.value = session
    await nextTick()

    await ctx.dictation().toggle()
    expect(ui.confirmDialog).not.toHaveBeenCalled()
    expect(ctx.dictation().state.value.phase).toBe('idle')
    expect(ui.toast).toHaveBeenCalledTimes(1)
    expect(String(ui.toast.mock.calls[0]![0])).toContain('语音输入启动失败')
  })
})
