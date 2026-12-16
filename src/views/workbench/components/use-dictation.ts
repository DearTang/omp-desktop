/**
 * 输入栏语音听写：麦克风由 omp 进程采，这里只发起 / 停止采集并把最终文本交回草稿。
 *
 * 只在桌面端本地 omp 可用（调用方负责显隐）：omp 采的是**它所在机器**的麦克风，
 * 远程端（手机 / 浏览器）与 SSH 远端会话上不提供。会话输入栏用当前会话；
 * 新建会话页还没有会话，经 `ensureSession` 懒起临时承载进程。
 *
 * omp 默认关闭语音识别（`stt.enabled = false`）：首次使用时确认后由这里写开配置再重试，
 * 免得按钮因为一个用户从没听说过的开关而永远灰着。
 */
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue'
import { confirmDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { saveOmpConfigEntries } from '@/api/omp/commands'
import { logWarn } from '@/services/logger'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'
import { DICTATION_IDLE, reduceDictation, type DictationState } from '@/services/omp/dictation'

/** omp 的设置轮询 500ms + 防抖 200ms：写完 `stt.enabled` 要等它落进引擎再发 start */
const SETTINGS_SETTLE_MS = 1200

export interface DictationController {
  state: Ref<DictationState>
  active: ComputedRef<boolean>
  toggle: () => Promise<void>
  stop: () => Promise<void>
}

export function useDictation(options: {
  session: () => OmpSession | null
  /** 没有现成会话时按需准备一个（欢迎态懒起临时承载进程）；返回 null 表示放弃 */
  ensureSession?: () => Promise<OmpSession | null>
  /** 采集结束：把最终文本写进草稿 */
  applyText: (text: string) => void
}): DictationController {
  const { t, locale } = useLocale()
  const state = ref<DictationState>(DICTATION_IDLE)
  const active = computed(() => state.value.phase !== 'idle')
  /** 识别语言跟随界面语言（omp 默认 en，中文用户不开这一项就只能说出英文） */
  const language = computed(() => (locale.value.startsWith('zh') ? 'zh' : 'en'))
  let captureSeq = 0
  /** 本次采集绑定的会话：只有它被换掉才算会话切换 */
  let captureSession: OmpSession | null = null
  let disposed = false
  /** 会话切换/停止/卸载时递增：取消进行中的「首次启用并启动」流程 */
  let generation = 0
  let enabling = false
  let stopping = false

  function fail(reason: string, type: 'warning' | 'error' = 'warning'): void {
    toast(t('omp.dictationFailed', { reason }), { type })
  }

  /** omp 侧不把模型下载/麦克风初始化的具体原因透出 RPC，只回通用文案；映射成可操作提示 */
  function failStart(reason: string): void {
    if (reason === 'Failed to start dictation' || reason === 'Dictation is unavailable') {
      toast(t('omp.dictationStartFailed'), { type: 'warning' })
      return
    }
    fail(reason)
  }

  /** 解绑捕获会话的回调：避免旧会话残留回调把迟到帧喂进当前实例 */
  function detachCapture(): void {
    const bound = captureSession
    captureSession = null
    if (bound && bound.onDictation === onDictationFrame) bound.onDictation = undefined
  }

  function settle(final: { text: string; error?: string }, session: OmpSession | null): void {
    state.value = DICTATION_IDLE
    if (final.error) {
      fail(final.error, 'error')
      return
    }
    if (disposed) return
    const text = final.text.trim()
    // 只把文本写回发起采集的会话；切走后的迟到结果不能污染新会话草稿
    if (text && session && options.session() === session) options.applyText(text)
  }

  /** 帧入口：状态与预览进 state；结束帧落定文本（stop 的响应先到时这里已是 idle，帧被忽略） */
  function onDictationFrame(frame: RawFrame): void {
    const result = reduceDictation(state.value, frame)
    state.value = result.state
    if (result.final) settle(result.final, captureSession)
  }

  async function start(retried = false): Promise<void> {
    detachCapture()
    const captureId = `dict-${Date.now()}-${++captureSeq}`
    // 先进入 starting：欢迎态临时会话冷启动期间预览行要先立起来
    state.value = { phase: 'starting', captureId, preview: '' }
    let session = options.session()
    if (!session && options.ensureSession) {
      try {
        session = await options.ensureSession()
      } catch (error) {
        if (state.value.captureId === captureId) state.value = DICTATION_IDLE
        fail(error instanceof Error ? error.message : String(error))
        return
      }
    }
    if (disposed || !session || session.isDisposed) {
      if (state.value.captureId === captureId) state.value = DICTATION_IDLE
      return
    }
    // 等会话期间用户又点了一次结束：过期的那次不再启动采集
    if (state.value.captureId !== captureId) return
    captureSession = session
    session.onDictation = onDictationFrame
    try {
      await session.startDictation(captureId)
    } catch (error) {
      // 取消/切换会话触发的 stop 已在路上：迟到的 start 拒绝属于预期取消，静默丢弃
      if (state.value.captureId !== captureId || stopping) return
      const message = error instanceof Error ? error.message : String(error)
      if (/stt\.enabled/.test(message)) {
        state.value = DICTATION_IDLE
        detachCapture()
        await enableAndStart()
        return
      }
      // 上一次超时/崩溃留下的采集还活着：先发 stop 清理，再重试一次
      if (!retried && /already active/i.test(message)) {
        state.value = DICTATION_IDLE
        detachCapture()
        try {
          await session.stopDictation()
        } catch (stopError) {
          logWarn('session', '清理残留语音采集失败', {
            message: stopError instanceof Error ? stopError.message : String(stopError),
          })
        }
        if (disposed || stopping) return
        await start(true)
        return
      }
      state.value = DICTATION_IDLE
      detachCapture()
      failStart(message)
    }
  }

  /** omp 报语音识别未开启：确认后写 `stt.enabled`（识别语言跟随界面语言），等引擎重载再启动 */
  async function enableAndStart(): Promise<void> {
    if (enabling || disposed) return
    enabling = true
    const token = ++generation
    try {
      const confirmed = await confirmDialog({
        title: t('omp.dictationEnableTitle'),
        message: t('omp.dictationEnableBody', { language: language.value }),
        type: 'warning',
      })
      if (!confirmed || disposed || token !== generation) return
      // 写配置 + 等 omp 轮询生效期间也显示准备态（按钮禁用、可取消），避免点了没反应的假死
      state.value = { phase: 'starting', captureId: `enable-${++captureSeq}`, preview: '' }
      try {
        await saveOmpConfigEntries([
          { key: 'stt.enabled', kind: 'boolean', value: 'true' },
          { key: 'stt.language', kind: 'string', value: language.value },
        ])
      } catch (error) {
        if (!disposed && token === generation) {
          state.value = DICTATION_IDLE
          fail(error instanceof Error ? error.message : String(error), 'error')
        }
        return
      }
      await new Promise<void>((resolve) => setTimeout(resolve, SETTINGS_SETTLE_MS))
      if (disposed || token !== generation) return
      await start()
    } finally {
      enabling = false
    }
  }

  async function stop(): Promise<void> {
    if (stopping) return
    stopping = true
    generation += 1
    const bound = captureSession
    const captureId = state.value.captureId
    try {
      if (!bound || !captureId) {
        state.value = DICTATION_IDLE
        return
      }
      try {
        const final = await bound.stopDictation()
        // 结束帧可能先到并把 captureId 清空：仍属于本次采集才落字，避免重复写入
        if (state.value.captureId === captureId) settle(final, bound)
      } catch (error) {
        logWarn('session', '停止语音听写失败', { message: error instanceof Error ? error.message : String(error) })
        if (state.value.captureId === captureId) state.value = DICTATION_IDLE
      }
    } finally {
      stopping = false
      if (captureSession === bound) detachCapture()
    }
  }

  /** 点一下开始，再点一下结束并落字；准备阶段的按钮为 aria-disabled，取消走预览行按钮 */
  async function toggle(): Promise<void> {
    if (enabling) return
    if (state.value.phase === 'starting') return
    try {
      if (active.value) await stop()
      else await start()
    } catch (error) {
      logWarn('session', '语音听写切换失败', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // 切换会话 / 组件卸载时不能让采集悬着：omp 那头会一直录到进程退出。
  // 停止必须发给发起采集的会话（captureSession），不能用已经切走的当前会话。
  watch(() => options.session(), (next) => {
    if (captureSession && captureSession !== next) {
      void stop()
      return
    }
    // 启用流程等待期（写配置/等 omp 重载，尚未绑定会话）切换会话：取消后续自动重试；
    // 普通 starting 期间欢迎页会把临时会话写进 session（null → 新进程），不能当成切换取消
    if (!captureSession) {
      if (active.value && state.value.captureId?.startsWith('enable-')) void stop()
      else if (!active.value) generation += 1
    }
  })
  onBeforeUnmount(() => {
    disposed = true
    generation += 1
    if (active.value || captureSession) void stop()
  })

  return { state, active, toggle, stop }
}
