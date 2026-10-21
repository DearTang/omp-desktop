/**
 * 模型能力标签（视觉 / 视频 / 语音 / 文件）的取数规则。
 *
 * 锁的是两条容易写错的判据：
 * 1. **来源必须是 omp 的 `input` 字段**，不能按模型名猜——本机 22 个模型里恰好 4 个带
 *    `image`，而 `glm-4.6v` 带、`glm-5.2` 不带这种分布靠名字里的 v 判断必错。
 * 2. **纯文本模型不显示任何标签**：`text` 是公共基线，逐行挂「文本」只是噪音。
 */
import { describe, expect, it } from 'vitest'
import { isTextOnlyModel, knownModalities, modelCaps } from '@/services/omp/model-caps'
import { applyModels, createTranscriptState } from '@/services/omp/transcript'
import type { OmpModelInfo } from '@/api/omp/types'

const LABELS = { image: '视觉', video: '视频', audio: '语音', file: '文件' }

/** 真实上报样本：zhipu-coding-plan 的视觉模型与 wu-gateway 的纯文本模型 */
const vision = { id: 'glm-4.6v', provider: 'zhipu-coding-plan', input: ['text', 'image'] }
const textOnly = { id: 'glm-5.2', provider: 'wu-gateway', input: ['text'] }

describe('模型能力标签，只标超出文本的能力', () => {
  it('纯文本模型不产生任何标签', () => {
    expect(modelCaps(textOnly, LABELS)).toEqual([])
    expect(isTextOnlyModel(textOnly)).toBe(true)
  })

  it('带 image 的模型只标「视觉」，不把 text 也标出来', () => {
    const caps = modelCaps(vision, LABELS)
    expect(caps.map((cap) => cap.modality)).toEqual(['image'])
    expect(caps[0].label).toBe('视觉')
    expect(isTextOnlyModel(vision)).toBe(false)
  })

  it('多模态按固定顺序输出，不跟随 input 的原序', () => {
    const caps = modelCaps({ id: 'm', input: ['audio', 'image'] }, LABELS)
    expect(caps.map((cap) => cap.modality)).toEqual(['image', 'audio'])
  })

  it('input 缺失时按纯文本处理（降级不报错、不瞎标）', () => {
    expect(modelCaps({ id: 'm' }, LABELS)).toEqual([])
    expect(modelCaps(null, LABELS)).toEqual([])
    expect(isTextOnlyModel({ id: 'm' })).toBe(true)
  })

  it('白名单外的新模态静默忽略，不挂无意义标签', () => {
    const caps = modelCaps({ id: 'm', input: ['text', 'hologram'] }, LABELS)
    expect(caps).toEqual([])
    // knownModalities 保留原始上报，供调试看待收录模态
    expect(knownModalities({ id: 'm', input: ['text', 'hologram'] })).toEqual(['hologram'])
  })

  it('图标落在 myui v0.23.0 内容类型图标白名单内', () => {
    const caps = modelCaps({ id: 'm', input: ['image', 'video', 'audio'] }, LABELS)
    expect(caps.map((cap) => cap.icon)).toEqual(['Picture', 'VideoCamera', 'VoiceWave'])
  })
})

describe('applyModels 解析 input 模态清单', () => {
  it('RPC 通道：input 数组原样落到模型上', () => {
    const state = createTranscriptState()
    applyModels(state, [{ id: 'glm-4.6v', provider: 'zhipu-coding-plan', input: ['text', 'image'] }], undefined)
    expect(state.models[0].input).toEqual(['text', 'image'])
    expect(modelCaps(state.models[0], LABELS).map((cap) => cap.modality)).toEqual(['image'])
  })

  it('纯文本模型的 input 照常解析，不丢字段', () => {
    const state = createTranscriptState()
    applyModels(state, [{ id: 'glm-5.2', provider: 'wu-gateway', input: ['text'] }], undefined)
    expect(state.models[0].input).toEqual(['text'])
    expect(isTextOnlyModel(state.models[0])).toBe(true)
  })

  it('input 缺失 / 非数组 / 全是空串时不留空壳数组', () => {
    const state = createTranscriptState()
    applyModels(state, [{ id: 'a' }, { id: 'b', input: 'text' }, { id: 'c', input: ['', 7] }], undefined)
    for (const model of state.models) {
      expect(model.input).toBeUndefined()
      expect(isTextOnlyModel(model)).toBe(true)
    }
  })

  it('真实上报分布回归：22 个模型里 4 个视觉，其余纯文本', () => {
    const state = createTranscriptState()
    const sample: OmpModelInfo[] = [
      ...['glm-4.6v', 'glm-5.3-flash', 'glm-5v-turbo', 'glm-5.3-flashx'].map((id) => ({
        id,
        provider: 'zhipu-coding-plan',
        input: ['text', 'image'],
      })),
      ...['glm-4.5', 'glm-5', 'glm-5.2', 'deepseek-v4.1-flash', 'kimi-k2.8-preview'].map((id) => ({
        id,
        provider: 'wu-gateway',
        input: ['text'],
      })),
    ]
    applyModels(state, sample, undefined)
    const visionCount = state.models.filter((model) => !isTextOnlyModel(model)).length
    expect(visionCount).toBe(4)
    expect(state.models).toHaveLength(9)
  })
})
