/**
 * 语音听写：omp RPC `dictation_*` 帧的归并（纯函数，输入栏与测试共用）。
 *
 * 麦克风由 omp 进程自己采（RPC `dictation_start` / `dictation_stop`），识别文本经帧流回
 * 宿主，只填草稿、不发送。一次采集（captureId）的生命周期：
 * `dictation_state`（starting → recording → transcribing）→ 若干 `dictation_transcript`
 * （全量预览，后到覆盖先到）→ 恰好一帧 `dictation_end`（带最终文本，或 `error`）。
 * 这三类帧绕过 omp 的事件过滤直达宿主，不进转录。
 */

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing'

export interface DictationState {
  phase: DictationPhase
  /** 当前采集的 id；idle 时为 null */
  captureId: string | null
  /** 实时预览文本（采集结束后清空；最终文本由调用方从结束结果取） */
  preview: string
  /** 准备阶段（首次下载语音模型）的百分比；无下载时缺省 */
  progress?: number
  /** 录制期间的麦克风电平（RMS 0–1，19.8.3+ dictation_levels，至多每 100ms 一帧） */
  level?: number
}

/** 一次采集的结束结果 */
export interface DictationFinal {
  text: string
  error?: string
}

export const DICTATION_IDLE: DictationState = { phase: 'idle', captureId: null, preview: '' }

const PHASES: readonly string[] = ['starting', 'recording', 'transcribing']

export function isDictationFrame(frame: Record<string, unknown>): boolean {
  return (
    frame.type === 'dictation_state' ||
    frame.type === 'dictation_transcript' ||
    frame.type === 'dictation_levels' ||
    frame.type === 'dictation_end'
  )
}

/**
 * 归并一帧听写事件。不是当前采集的帧一律忽略：`dictation_stop` 的响应文本会先落定
 * 并清空采集，随后才到的 `dictation_end` 不能再把新一轮的状态清掉。
 */
export function reduceDictation(
  state: DictationState,
  frame: Record<string, unknown>,
): { state: DictationState; final?: DictationFinal } {
  const captureId = frame.captureId
  if (!state.captureId || captureId !== state.captureId) return { state }
  if (frame.type === 'dictation_state') {
    const phase = frame.state
    if (!PHASES.includes(phase as string)) return { state }
    // 离开录制（starting/transcribing）时清掉电平，免得预览行留着上一次的波形
    return { state: { ...state, phase: phase as DictationPhase, ...(phase === 'recording' ? {} : { level: undefined }) } }
  }
  if (frame.type === 'dictation_transcript') {
    return { state: { ...state, preview: typeof frame.text === 'string' ? frame.text : state.preview } }
  }
  if (frame.type === 'dictation_levels') {
    const raw = frame.level
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return { state }
    // 电平只在录制中有意义：迟到帧不能把已进入 transcribing 的预览行重新点亮
    if (state.phase !== 'recording') return { state }
    return { state: { ...state, level: Math.min(1, Math.max(0, raw)) } }
  }
  if (frame.type === 'dictation_end') {
    return {
      state: DICTATION_IDLE,
      final: {
        text: typeof frame.text === 'string' ? frame.text : '',
        ...(typeof frame.error === 'string' && frame.error ? { error: frame.error } : {}),
      },
    }
  }
  return { state }
}

const WORD_CHAR = /[A-Za-z0-9)\]%.]/

/**
 * 把识别文本接到草稿的光标处，前后各按需补一个空格：只有两侧都是西文/数字时才补，
 * 中文之间不加空格。返回新草稿与文本之后的光标位置。
 */
export function insertDictationText(draft: string, caret: number, text: string): { draft: string; caret: number } {
  const at = Math.min(Math.max(0, caret), draft.length)
  const before = draft.slice(0, at)
  const after = draft.slice(at)
  const lead = WORD_CHAR.test(before.at(-1) ?? '') && WORD_CHAR.test(text.at(0) ?? '') ? ' ' : ''
  const tail = WORD_CHAR.test(text.at(-1) ?? '') && WORD_CHAR.test(after.at(0) ?? '') ? ' ' : ''
  return { draft: `${before}${lead}${text}${tail}${after}`, caret: at + lead.length + text.length + tail.length }
}
