/**
 * 思考等级 × 模型适配。
 *
 * 权威来源是 omp 逐模型上报的 `Model.thinking`（实测形态）：
 * - RPC `get_available_models` 是对象 `{mode, efforts:[…], defaultLevel, requiresEffort, …}`；
 * - CLI `omp models --json` 是裸数组 `["low","high","max"]`。
 *
 * 本机实测的关键差异（正是靠模型名猜家族会错的地方）：
 * - `glm-5.2` 只吃 `high/max`（无 minimal/medium/low）
 * - `glm-5.3` 家族吃 `low/high/max`，且 `defaultLevel=max`、`requiresEffort=true`
 * - `glm-5.3-flashx` 吃 `minimal/low/medium/high`（无 max），与同前缀的 5.3 不同
 * - `minimax-m3` 吃 `minimal/low/medium/high/xhigh`
 */
import { describe, expect, it } from 'vitest'
import { applySnapshot, createTranscriptState, parseThinkingSpec } from '@/services/omp/transcript'
import {
  configuredLevelOf,
  defaultLevelOf,
  effortsOf,
  normalizeThinkingLevel,
  supportsThinking,
  thinkingLevelsFor,
  thinkingLevelsForSpec,
} from '@/services/omp/thinking-levels'
import { THINKING_LEVELS } from '@/stores/modules/omp-settings'
import type { OmpModelInfo, OmpThinkingSpec } from '@/api/omp/types'

function model(id: string, reasoning: boolean, thinking?: unknown): OmpModelInfo {
  return { id, provider: 'p', reasoning, thinking: parseThinkingSpec(thinking) ?? (thinking as OmpThinkingSpec | undefined) }
}

/** 本机实测的 RPC 形态 */
const RPC_GLM53 = { mode: 'effort', efforts: ['low', 'high', 'max'], defaultLevel: 'max', requiresEffort: true }
const RPC_GLM52 = { mode: 'effort', efforts: ['high', 'max'] }
const RPC_MINIMAX = { mode: 'effort', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] }

describe('parseThinkingSpec：兼容两种上报形态', () => {
  it('RPC 对象形态解析出全部字段', () => {
    const spec = parseThinkingSpec(RPC_GLM53)
    expect(spec).toMatchObject({
      mode: 'effort',
      efforts: ['low', 'high', 'max'],
      defaultLevel: 'max',
      requiresEffort: true,
    })
  })

  it('CLI 裸数组形态解析出 efforts（欢迎页走这条通道）', () => {
    expect(parseThinkingSpec(['low', 'high', 'max'])).toEqual({ efforts: ['low', 'high', 'max'] })
  })

  it('空 / 无效输入返回 undefined（不留空壳对象，避免支持判定失真）', () => {
    expect(parseThinkingSpec(null)).toBeUndefined()
    expect(parseThinkingSpec(undefined)).toBeUndefined()
    expect(parseThinkingSpec({})).toBeUndefined()
    expect(parseThinkingSpec([])).toBeUndefined()
    expect(parseThinkingSpec('low')).toBeUndefined()
    // 只有未知类型键（全被过滤）也算空
    expect(parseThinkingSpec({ efforts: [1, 2] })).toBeUndefined()
  })

  it('effortMap / effortRouting 只收字符串值（minimax 的 adaptive 映射）', () => {
    const spec = parseThinkingSpec({
      mode: 'anthropic-adaptive',
      efforts: ['low', 'medium', 'high'],
      effortMap: { low: 'adaptive', medium: 'adaptive', high: 'adaptive', bogus: 5 },
    })
    expect(spec?.effortMap).toEqual({ low: 'adaptive', medium: 'adaptive', high: 'adaptive' })
  })
})

describe('supportsThinking', () => {
  it('reasoning=false 明确不支持；thinking 缺失时按支持处理等上报', () => {
    expect(supportsThinking(model('hy4-preview-f', false))).toBe(false)
    expect(supportsThinking(model('glm-5.3-flash', true, RPC_GLM53))).toBe(true)
    // 清单未就绪（无模型信息）：按支持处理
    expect(supportsThinking(undefined)).toBe(true)
  })
})

describe('thinkingLevelsFor：用 omp 的清单而不是模型名猜', () => {
  it('glm-5.2 只给 high/max（此前靠名字猜会错误地给出 minimal/medium）', () => {
    expect(thinkingLevelsFor(model('glm-5.2', true, RPC_GLM52))).toEqual(['off', 'high', 'max'])
  })

  it('glm-5.3 家族给 low/high/max，且一律附带 off', () => {
    expect(thinkingLevelsFor(model('glm-5.3-flash', true, RPC_GLM53))).toEqual(['off', 'low', 'high', 'max'])
  })

  it('同前缀的 flashx 与 5.3 清单不同（证明必须逐模型取，不能按前缀归类）', () => {
    const flashx = model('glm-5.3-flashx', true, { mode: 'effort', efforts: ['minimal', 'low', 'medium', 'high'] })
    expect(thinkingLevelsFor(flashx)).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(thinkingLevelsFor(flashx)).not.toContain('max')
  })

  it('CLI 数组形态同样生效', () => {
    expect(thinkingLevelsFor(model('deepseek-v4.1-flash', true, ['low', 'high', 'max']))).toEqual(['off', 'low', 'high', 'max'])
  })

  it('不支持思考的模型返回空（选择器整体隐藏）', () => {
    expect(thinkingLevelsFor(model('hy4-preview-f', false))).toEqual([])
  })

  it('omp 上报了未收录的新等级时忽略之（下拉不出现未知项）', () => {
    const spec = { mode: 'effort', efforts: ['low', 'ultra', 'max'] }
    expect(thinkingLevelsFor(model('future-model', true, spec))).toEqual(['off', 'low', 'max'])
  })

  it('有 reasoning 但无 efforts → 全量兜底（提交由 omp 校验）', () => {
    const levels = thinkingLevelsFor(model('mystery', true, { mode: 'effort' }))
    expect(levels).toContain('off')
    expect(levels.length).toBeGreaterThan(4)
  })

  it('effortsOf 严格模式：无 thinking 信息时返回 null 而不是空数组', () => {
    expect(effortsOf(model('mystery', true, { mode: 'effort' }))).toBeNull()
    expect(effortsOf(model('no-think', false))).toBeNull()
    expect(effortsOf(model('glm-5.2', true, RPC_GLM52))).toEqual(['high', 'max'])
  })
})

describe('defaultLevelOf', () => {
  it('取 omp 认为的默认档（glm-5.3 家族为 max）', () => {
    expect(defaultLevelOf(model('glm-5.3-flash', true, RPC_GLM53))).toBe('max')
  })

  it('未上报默认档时返回 null', () => {
    expect(defaultLevelOf(model('glm-5.2', true, RPC_GLM52))).toBeNull()
    expect(defaultLevelOf(undefined)).toBeNull()
  })
})

describe('normalizeThinkingLevel：切换模型时就近迁移等级', () => {
  const glm52 = model('glm-5.2', true, RPC_GLM52)
  const glm53 = model('glm-5.3-flash', true, RPC_GLM53)
  const minimax = model('minimax-m3', true, RPC_MINIMAX)

  it('目标等级本就支持时原样保留', () => {
    expect(normalizeThinkingLevel(glm52, 'high')).toBe('high')
    expect(normalizeThinkingLevel(glm53, 'low')).toBe('low')
  })

  it('off 永远保留（关闭思考是通用的，不走 efforts 校验）', () => {
    expect(normalizeThinkingLevel(glm52, 'off')).toBe('off')
    expect(normalizeThinkingLevel(minimax, 'off')).toBe('off')
  })

  it('minimal → glm-5.2 时上调到 high（对齐 omp 的「取不低于目标的最接近档」）', () => {
    // glm-5.2 的清单是 high/max，minimal 比 high 低 → 取最低可用档 high
    expect(normalizeThinkingLevel(glm52, 'minimal')).toBe('high')
  })

  it('medium → glm-5.2 时上调到 high', () => {
    expect(normalizeThinkingLevel(glm52, 'medium')).toBe('high')
  })

  it('xhigh → glm-5.3（无 xhigh）时下调到不高于它的最接近档 high', () => {
    // glm-5.3 清单 low/high/max：xhigh 落在 high 与 max 之间，
    // 「不超过目标的最大档」= high（不会越级提到 max）
    expect(normalizeThinkingLevel(glm53, 'xhigh')).toBe('high')
  })

  it('max → minimax（无 max）时下调到最接近的 xhigh', () => {
    expect(normalizeThinkingLevel(minimax, 'max')).toBe('xhigh')
  })

  it('persistent → glm-5.3（无 persistent）时下调到不高于它的最接近档 max', () => {
    expect(normalizeThinkingLevel(glm53, 'persistent')).toBe('max')
  })

  it('模型信息缺失或清单未知时返回 null（调用方保持原值，不擅自改动）', () => {
    expect(normalizeThinkingLevel(null, 'high')).toBeNull()
    expect(normalizeThinkingLevel(undefined, 'high')).toBeNull()
    expect(normalizeThinkingLevel(model('mystery', true, { mode: 'effort' }), 'high')).toBeNull()
  })
})

/**
 * 模型管理只有原始字段（`reasoning` 布尔 + `thinking` 原始对象/数组），
 * 拼不出完整的 OmpModelInfo。这两个函数让「哪些档可选」的规则对两种输入一致，
 * 免得模型管理自己再写一份判断而与输入栏分叉。
 */
describe('thinkingLevelsForSpec：模型管理的原始字段入口', () => {
  it('与 thinkingLevelsFor 对同一模型给出一致清单', () => {
    const viaModel = thinkingLevelsFor(model('glm-5.2', true, RPC_GLM52))
    const viaSpec = thinkingLevelsForSpec(true, parseThinkingSpec(RPC_GLM52))
    expect(viaSpec).toEqual(viaModel)
    expect(viaSpec).toEqual(['off', 'high', 'max'])
  })

  it('reasoning=false 返回空（选择器整体隐藏）', () => {
    expect(thinkingLevelsForSpec(false, parseThinkingSpec(RPC_GLM53))).toEqual([])
  })

  it('reasoning 未知（undefined）按支持处理：全量兜底而不是空', () => {
    // 清单未就绪时不该把选择器藏掉——omp 上报后会收敛
    expect(thinkingLevelsForSpec(undefined, undefined)).toEqual(THINKING_LEVELS)
    expect(thinkingLevelsForSpec(undefined, undefined).length).toBeGreaterThan(1)
  })

  it('有 reasoning 但无 thinking 规格 → 全量兜底', () => {
    expect(thinkingLevelsForSpec(true, undefined)).toEqual(THINKING_LEVELS)
    expect(thinkingLevelsForSpec(true, parseThinkingSpec({ mode: 'effort' }))).toEqual(THINKING_LEVELS)
  })

  it('CLI 裸数组形态（模型管理的目录快照走 parseThinkingSpec 归一）同样收敛', () => {
    expect(thinkingLevelsForSpec(true, parseThinkingSpec(['low', 'high', 'max']))).toEqual(['off', 'low', 'high', 'max'])
  })
})

describe('configuredLevelOf：模型档案里的默认思考强度', () => {
  it('取档案里配置的档位', () => {
    expect(configuredLevelOf({ thinkingLevel: 'max' })).toBe('max')
    expect(configuredLevelOf({ thinkingLevel: 'off' })).toBe('off')
  })

  it('未配置 / 空串 / 档案缺失返回 null（调用方沿用原有策略）', () => {
    expect(configuredLevelOf({})).toBeNull()
    expect(configuredLevelOf({ thinkingLevel: '' })).toBeNull()
    expect(configuredLevelOf(null)).toBeNull()
    expect(configuredLevelOf(undefined)).toBeNull()
  })

  it('未知等级返回 null（不把垃圾值塞进 set_thinking_level）', () => {
    expect(configuredLevelOf({ thinkingLevel: 'ultra' })).toBeNull()
    expect(configuredLevelOf({ thinkingLevel: 'MAX' })).toBeNull()
  })
})

describe('get_state.thinkingLevels：引擎上报的档位清单', () => {
  it('字符串数组去重、去空白，非法项忽略', () => {
    const state = createTranscriptState()
    applySnapshot(state, { thinkingLevels: ['off', 'low', 'low', '', ' high ', 42, null] })
    expect(state.status.thinkingLevels).toEqual(['off', 'low', 'high'])
  })

  it('非数组不改动既有清单（异常快照不把选择器清空）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { thinkingLevels: ['off', 'low', 'high'] })
    applySnapshot(state, { thinkingLevels: 'off' })
    expect(state.status.thinkingLevels).toEqual(['off', 'low', 'high'])
  })

  it('空数组是有效值：模型不支持思考时选择器据此隐藏', () => {
    const state = createTranscriptState()
    applySnapshot(state, { thinkingLevels: ['off', 'low'] })
    applySnapshot(state, { thinkingLevels: [] })
    expect(state.status.thinkingLevels).toEqual([])
  })
})
