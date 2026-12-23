import { describe, expect, it } from 'vitest'
import {
  DICTATION_IDLE,
  insertDictationText,
  isDictationFrame,
  reduceDictation,
  type DictationState,
} from '@/services/omp/dictation'

const recording: DictationState = { phase: 'recording', captureId: 'c1', preview: '' }

describe('语音听写：omp dictation_* 帧归并', () => {
  it('识别四类听写帧（含 19.8.3+ dictation_levels）', () => {
    expect(isDictationFrame({ type: 'dictation_state' })).toBe(true)
    expect(isDictationFrame({ type: 'dictation_transcript' })).toBe(true)
    expect(isDictationFrame({ type: 'dictation_levels' })).toBe(true)
    expect(isDictationFrame({ type: 'dictation_end' })).toBe(true)
    expect(isDictationFrame({ type: 'message_update' })).toBe(false)
  })

  it('电平帧：录制中写入并钳制到 0–1，非录制阶段与非法值忽略，离开录制清掉电平', () => {
    const loud = reduceDictation(recording, { type: 'dictation_levels', captureId: 'c1', level: 1.7 }).state
    expect(loud.level).toBe(1)
    const quiet = reduceDictation(recording, { type: 'dictation_levels', captureId: 'c1', level: -0.2 }).state
    expect(quiet.level).toBe(0)
    expect(reduceDictation(recording, { type: 'dictation_levels', captureId: 'c1', level: 'x' }).state).toBe(recording)
    // 迟到帧 / 非当前采集
    const transcribing: DictationState = { ...recording, phase: 'transcribing' }
    expect(reduceDictation(transcribing, { type: 'dictation_levels', captureId: 'c1', level: 0.5 }).state).toBe(transcribing)
    expect(reduceDictation(recording, { type: 'dictation_levels', captureId: 'c0', level: 0.5 }).state).toBe(recording)
    // 进入 transcribing 时清掉上一轮电平
    const moved = reduceDictation({ ...recording, level: 0.8 }, { type: 'dictation_state', captureId: 'c1', state: 'transcribing' }).state
    expect(moved.phase).toBe('transcribing')
    expect(moved.level).toBeUndefined()
  })

  it('状态帧推进阶段，预览帧后到覆盖先到，结束帧清空并带出最终文本', () => {
    let current = recording
    current = reduceDictation(current, { type: 'dictation_state', captureId: 'c1', state: 'transcribing' }).state
    expect(current.phase).toBe('transcribing')
    current = reduceDictation(current, { type: 'dictation_transcript', captureId: 'c1', text: '你好' }).state
    current = reduceDictation(current, { type: 'dictation_transcript', captureId: 'c1', text: '你好世界' }).state
    expect(current.preview).toBe('你好世界')
    const ended = reduceDictation(current, { type: 'dictation_end', captureId: 'c1', text: '你好 世界' })
    expect(ended.state).toEqual(DICTATION_IDLE)
    expect(ended.final).toEqual({ text: '你好 世界' })
  })

  it('结束帧带 error 时原样带出，不生成文本', () => {
    const ended = reduceDictation(recording, { type: 'dictation_end', captureId: 'c1', text: '', error: 'microphone busy' })
    expect(ended.state).toEqual(DICTATION_IDLE)
    expect(ended.final).toEqual({ text: '', error: 'microphone busy' })
  })

  it('不是当前采集的帧一律忽略（stop 响应先落定后迟到的 end 帧不能清掉新一轮）', () => {
    const stale = reduceDictation(recording, { type: 'dictation_end', captureId: 'c0', text: '旧文本' })
    expect(stale).toEqual({ state: recording })
    const idle = reduceDictation(DICTATION_IDLE, { type: 'dictation_end', captureId: 'c1', text: 'x' })
    expect(idle).toEqual({ state: DICTATION_IDLE })
    const unknownPhase = reduceDictation(recording, { type: 'dictation_state', captureId: 'c1', state: 'done' })
    expect(unknownPhase.state).toBe(recording)
  })
})

describe('语音听写：识别文本落到草稿光标处', () => {
  it('西文两侧补空格，中文之间不补', () => {
    expect(insertDictationText('fix the', 7, 'bug')).toEqual({ draft: 'fix the bug', caret: 11 })
    expect(insertDictationText('修复', 2, '这个')).toEqual({ draft: '修复这个', caret: 4 })
    expect(insertDictationText('run', 3, 'npm test')).toEqual({ draft: 'run npm test', caret: 12 })
  })

  it('插在光标处而不是末尾，光标越过文本；越界光标按末尾处理', () => {
    expect(insertDictationText('ab', 1, 'X Y')).toEqual({ draft: 'a X Y b', caret: 6 })
    expect(insertDictationText('ab', 99, 'end')).toEqual({ draft: 'ab end', caret: 6 })
  })
})
