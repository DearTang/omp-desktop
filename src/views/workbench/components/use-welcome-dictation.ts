/**
 * 新建会话（欢迎态）语音听写：欢迎页还没有 OmpSession，经这里懒起一个不落盘的临时
 * omp 进程承载听写，识别文本插进欢迎草稿。
 *
 * 临时会话不进会话注册表（与 login-carrier 同形），不落盘（--no-session），只在
 * 桌面端本地欢迎态使用（由 index.vue 负责显隐）。停止采集后空闲一段时间回收进程，
 * 离开欢迎态立即回收，避免常驻一个 omp 进程。
 */
import { nextTick, onBeforeUnmount, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import { OmpSession } from '@/services/omp/rpc-client'
import { insertDictationText, type DictationState } from '@/services/omp/dictation'
import type ComposerTextarea from './ComposerTextarea.vue'
import { useDictation } from './use-dictation'

/** 停止采集后临时进程的空闲回收时长（期间再次点语音直接复用） */
const IDLE_DISPOSE_MS = 60_000

export interface WelcomeDictation {
  state: Ref<DictationState>
  active: ComputedRef<boolean>
  preparing: Ref<boolean>
  preparingText: ComputedRef<string>
  toggle: () => Promise<void>
  stop: () => Promise<void>
  dispose: () => void
}

export function useWelcomeDictation(options: {
  cwd: () => string
  draft: Ref<string>
  cursor: Ref<number | null>
  input: Ref<InstanceType<typeof ComposerTextarea> | null>
}): WelcomeDictation {
  const session = shallowRef<OmpSession | null>(null)
  /** 临时进程冷启动中：预览行据此显示「正在准备」而不是「正在聆听」 */
  const preparing = ref(false)
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let starting: Promise<OmpSession | null> | null = null
  let sequence = 0

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  /** 回收临时承载会话：进程退出会一并结束麦克风采集 */
  function dispose(): void {
    clearIdleTimer()
    preparing.value = false
    const current = session.value
    session.value = null
    if (current && !current.isDisposed) current.dispose()
  }

  /** 取或懒起临时承载会话；并发调用共享同一次启动 */
  async function ensureSession(): Promise<OmpSession | null> {
    clearIdleTimer()
    if (starting) return starting
    const existing = session.value
    if (existing && !existing.isDisposed && existing.state.status.exitCode === null) return existing
    if (existing && !existing.isDisposed) existing.dispose()
    session.value = null

    const promise = (async (): Promise<OmpSession | null> => {
      sequence += 1
      const next = new OmpSession(`welcome-dict-${Date.now()}-${sequence}`)
      session.value = next
      preparing.value = true
      try {
        await next.start({
          cwd: options.cwd() || '.',
          thinking: 'minimal',
          // 一次性承载会话不落盘：理由同 oneshot.ts 的 --no-session 注释
          cliFlags: ['--no-session', '--no-title'],
        })
        // 启动期间被离开欢迎态回收了：迟到的进程不能再挂回来
        if (session.value !== next) {
          if (!next.isDisposed) next.dispose()
          return null
        }
        return next
      } catch (error) {
        if (session.value === next) {
          session.value = null
          preparing.value = false
        }
        if (!next.isDisposed) next.dispose()
        throw error
      } finally {
        if (session.value === next) preparing.value = false
      }
    })()
    starting = promise
    try {
      return await promise
    } finally {
      if (starting === promise) starting = null
    }
  }

  const dictation = useDictation({
    session: () => session.value,
    ensureSession,
    applyText: (text) => {
      // 与 ComposerBar 同理：插到光标处，中英边界按需补空格
      const draft = options.draft.value
      const at = Math.min(Math.max(0, options.cursor.value ?? draft.length), draft.length)
      const next = insertDictationText(draft, at, text)
      options.draft.value = next.draft
      options.cursor.value = next.caret
      void nextTick(() => {
        options.input.value?.focus()
        options.input.value?.setCaret(next.caret)
      })
    },
  })

  // 采集结束后过一段空闲时间回收进程；再次开始采集时取消回收
  watch(dictation.active, (active, wasActive) => {
    if (active) {
      clearIdleTimer()
      return
    }
    if (!wasActive || !session.value) return
    clearIdleTimer()
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (!dictation.active.value) dispose()
    }, IDLE_DISPOSE_MS)
  })

  onBeforeUnmount(dispose)

  return {
    state: dictation.state,
    active: dictation.active,
    preparingText: dictation.preparingText,
    toggle: dictation.toggle,
    stop: dictation.stop,
    preparing,
    dispose,
  }
}
