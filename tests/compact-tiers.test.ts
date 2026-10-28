/**
 * 压缩阈值分档的计算契约。
 *
 * 锁的是三件容易写错、且错了会静默失效的事：
 * 1. **引擎的默认触发点算法**（窗口 − max(15%, 16384)）——桌面端展示的「无阈值模型
 *    将按引擎默认压缩」必须和引擎算出来的一致，否则用户看到的百分比是假的；
 * 2. **引擎的匹配顺序**（精确键优先，通配取最长前缀）——复刻错会让弹窗里显示的
 *    「当前生效值」与实际执行值不符；
 * 3. **自动分档不得覆盖用户手改过的值**——否则每次目录刷新都把用户的调整冲掉。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_COMPACT_TIERS,
  buildThresholds,
  engineDefaultPercent,
  formatThresholdPercent,
  formatThresholdTokens,
  parseThresholdPercent,
  pickTierPercent,
  resolveModelThreshold,
  sortTiersDesc,
  syncThresholdsWithTiers,
  thresholdKey,
  validateTiers,
} from '@/config/compactTiers'

describe('引擎默认触发点', () => {
  it('200k 窗口按 15% 预留，触发点约 85%', () => {
    // 200000 − max(30000, 16384) = 170000 → 85%
    expect(engineDefaultPercent(200_000)).toBeCloseTo(85, 5)
  })

  it('1M 窗口同样按 15% 预留（引擎默认只有一档，与 200k 同比例）', () => {
    expect(engineDefaultPercent(1_000_000)).toBeCloseTo(85, 5)
  })

  it('小窗口受 16384 兜底抬升，触发点高于 85%', () => {
    // 50000 − max(7500, 16384) = 33616 → 67.2%
    expect(engineDefaultPercent(50_000)).toBeCloseTo(67.232, 3)
  })

  it('窗口未知或非法时返回 0（调用方不得当成有效百分比用）', () => {
    expect(engineDefaultPercent(0)).toBe(0)
    expect(engineDefaultPercent(-1)).toBe(0)
    expect(engineDefaultPercent(Number.NaN)).toBe(0)
  })
})

describe('按窗口分档', () => {
  const tiers = sortTiersDesc(DEFAULT_COMPACT_TIERS)

  it('1M 窗口命中 512k 档 → 60%', () => {
    expect(pickTierPercent(1_000_000, tiers)).toBe(60)
  })

  it('200k 窗口命中 200k 档 → 85%', () => {
    expect(pickTierPercent(200_000, tiers)).toBe(85)
    expect(pickTierPercent(199_999, tiers)).toBe(90)
  })

  it('128k 窗口落兜底档 → 90%', () => {
    expect(pickTierPercent(128_000, tiers)).toBe(90)
  })

  it('窗口未知走兜底档，不抛错也不猜', () => {
    expect(pickTierPercent(undefined, tiers)).toBe(90)
    expect(pickTierPercent(0, tiers)).toBe(90)
  })

  // ocr delegate 审计回归：弹窗让用户可编辑窗口下界，编辑后数组顺序可能不再是降序，
  // 而 pickTierPercent 是「首个命中」语义——顺序一乱，档位就会错配。
  // 用户把 512k 档的窗口改小到 128k 后，200k 的模型绝不能落到那条 60% 上。
  it('档位顺序被打乱时仍按窗口正确选档（不依赖数组顺序）', () => {
    const scrambled = [
      { minWindow: 0, percent: 90 },
      { minWindow: 200_000, percent: 85 },
      { minWindow: 128_000, percent: 60 }, // 用户改小，原本排在最后
    ]
    // 逐档按「下界最大且 ≤ 窗口」命中，与它们在数组里的位置无关。
    // 档位：0→90、128k→60、200k→85，所以边界是 128k / 200k 两处。
    const probe = [127_999, 128_000, 130_000, 190_000, 199_999, 200_000, 600_000].map((w) =>
      `${w}=${pickTierPercent(w, scrambled)}`,
    )
    expect(probe).toEqual(['127999=90', '128000=60', '130000=60', '190000=60', '199999=60', '200000=85', '600000=85'])
  })

  it('两档窗口下界相等时取数组里靠前的那档（结果稳定即可）', () => {
    const dup = [
      { minWindow: 200_000, percent: 85 },
      { minWindow: 200_000, percent: 70 },
    ]
    // validateTiers 会把这种规则拒掉，但 pickTierPercent 仍不得抛错
    expect(() => pickTierPercent(200_000, dup)).not.toThrow()
  })
})

describe('阈值记录生成', () => {
  const tiers = sortTiersDesc(DEFAULT_COMPACT_TIERS)

  it('为每个模型生成 provider/model 精确键', () => {
    const { records, added } = buildThresholds(
      [
        { provider: 'zhipu-coding-plan', modelId: 'glm-5.3', contextWindow: 200_000 },
        { provider: 'zhipu-coding-plan', modelId: 'glm-5.3-flash', contextWindow: 128_000 },
      ],
      tiers,
    )
    expect(records).toEqual({
      'zhipu-coding-plan/glm-5.3': '85%',
      'zhipu-coding-plan/glm-5.3-flash': '90%',
    })
    expect(added).toBe(2)
  })

  it('已存在的键一律保留原值——自动分档无权覆盖用户手改', () => {
    const { records, added } = buildThresholds(
      [
        { provider: 'zhipu-coding-plan', modelId: 'glm-5.3', contextWindow: 200_000 },
        { provider: 'openai', modelId: 'gpt-5.2', contextWindow: 400_000 },
      ],
      tiers,
      { 'zhipu-coding-plan/glm-5.3': '70%' },
    )
    expect(records['zhipu-coding-plan/glm-5.3']).toBe('70%')
    expect(records['openai/gpt-5.2']).toBe('85%')
    expect(added).toBe(1)
  })

  it('provider 或 model 为空的条目直接跳过，不生成坏键', () => {
    const { records, added } = buildThresholds(
      [
        { provider: '', modelId: 'glm-5.3' },
        { provider: 'openai', modelId: '  ' },
      ],
      tiers,
    )
    expect(records).toEqual({})
    expect(added).toBe(0)
  })
})

describe('生效来源解析（复刻引擎 ale 的匹配顺序）', () => {
  it('精确键优先于通配键', () => {
    const resolved = resolveModelThreshold(
      { provider: 'zhipu-coding-plan', modelId: 'glm-5.3', contextWindow: 200_000 },
      { 'zhipu-coding-plan/glm-5.3': '70%', 'zhipu-coding-plan/*': '60%' },
    )
    expect(resolved).toMatchObject({ raw: '70%', source: 'exact', percent: 70 })
  })

  it('无精确键时被通配键覆盖', () => {
    const resolved = resolveModelThreshold(
      { provider: 'zhipu-coding-plan', modelId: 'glm-5.3-flash', contextWindow: 128_000 },
      { 'zhipu-coding-plan/*': '60%' },
    )
    expect(resolved).toMatchObject({ raw: '60%', source: 'wildcard', percent: 60 })
  })

  it('两者都没有时回落引擎默认触发点', () => {
    const resolved = resolveModelThreshold(
      { provider: 'openai', modelId: 'gpt-5.2', contextWindow: 200_000 },
      { 'zhipu-coding-plan/*': '60%' },
    )
    expect(resolved).toMatchObject({ raw: null, source: 'default' })
    expect(resolved.percent).toBeCloseTo(85, 5)
  })

  it('多个通配命中取最长前缀（与引擎一致）', () => {
    const resolved = resolveModelThreshold(
      { provider: 'zhipu-coding-plan', modelId: 'glm-5.3' },
      { 'zhipu-coding-plan/*': '60%', 'zhipu/*': '50%' },
    )
    expect(resolved).toMatchObject({ raw: '60%', source: 'wildcard' })
  })
})

describe('阈值原文解析', () => {
  it('百分比直接归一', () => {
    expect(parseThresholdPercent('85%')).toBe(85)
    expect(parseThresholdPercent(' 70.5% ')).toBe(70.5)
  })

  it('token 数需窗口才能换算成百分比', () => {
    expect(parseThresholdPercent('170k', 200_000)).toBe(85)
    expect(parseThresholdPercent('200000', 200_000)).toBe(100)
    expect(parseThresholdPercent('1M', 1_000_000)).toBe(100)
  })

  it('token 数但没有窗口时返回 0（不得伪装成有效百分比）', () => {
    expect(parseThresholdPercent('170k')).toBe(0)
  })

  it('固定触发点前缀 f 与裸数字等价', () => {
    expect(parseThresholdPercent('f170k', 200_000)).toBe(parseThresholdPercent('170k', 200_000))
  })

  it('非法原文返回 0，不抛错', () => {
    expect(parseThresholdPercent('')).toBe(0)
    expect(parseThresholdPercent('off')).toBe(0)
    expect(parseThresholdPercent('0%')).toBe(0)
    expect(parseThresholdPercent('-5%')).toBe(0)
  })
})

describe('原文格式化', () => {
  it('百分比夹取到 (0,100] 并去掉多余小数', () => {
    expect(formatThresholdPercent(85)).toBe('85%')
    expect(formatThresholdPercent(85.0)).toBe('85%')
    expect(formatThresholdPercent(70.5)).toBe('70.5%')
    expect(formatThresholdPercent(0)).toBe('1%')
    expect(formatThresholdPercent(150)).toBe('100%')
  })

  it('token 数取最简单位后缀', () => {
    expect(formatThresholdTokens(90_000)).toBe('90k')
    expect(formatThresholdTokens(170_000)).toBe('170k')
    expect(formatThresholdTokens(1_000_000)).toBe('1M')
    expect(formatThresholdTokens(2_000_000_000)).toBe('2B')
    expect(formatThresholdTokens(95_000)).toBe('95k')
    expect(formatThresholdTokens(95_500)).toBe('95500')
    expect(formatThresholdTokens(0)).toBe('')
  })
})

describe('分档规则校验', () => {
  it('默认档位合法', () => {
    expect(validateTiers(DEFAULT_COMPACT_TIERS)).toBe('')
  })

  it('空规则 / 非法百分比 / 重复兜底档都被拒', () => {
    expect(validateTiers([])).toBe('empty')
    expect(validateTiers([{ minWindow: 0, percent: 0 }])).toBe('percent')
    expect(validateTiers([{ minWindow: 0, percent: 101 }])).toBe('percent')
    expect(validateTiers([{ minWindow: 0, percent: 90 }, { minWindow: 0, percent: 80 }])).toBe(
      'duplicate-fallback',
    )
    expect(validateTiers([{ minWindow: -1, percent: 90 }])).toBe('minWindow')
    expect(validateTiers([{ minWindow: 1.5, percent: 90 }])).toBe('minWindow')
  })
})

describe('匹配键构造', () => {
  it('provider/model 两段齐全才成键', () => {
    expect(thresholdKey({ provider: 'openai', modelId: 'gpt-5.2' })).toBe('openai/gpt-5.2')
    expect(thresholdKey({ provider: ' openai ', modelId: ' gpt-5.2 ' })).toBe('openai/gpt-5.2')
  })

  it('缺段返回空串，由调用方过滤', () => {
    expect(thresholdKey({ provider: '', modelId: 'gpt-5.2' })).toBe('')
    expect(thresholdKey({ provider: 'openai', modelId: '' })).toBe('')
  })
})

describe('分档变化后同步已有阈值', () => {
  const oldTiers = sortTiersDesc(DEFAULT_COMPACT_TIERS)
  // 用户把 512k 档从 60% 调到 55%
  const newTiers = sortTiersDesc([{ minWindow: 512_000, percent: 55 }, ...DEFAULT_COMPACT_TIERS.slice(1)])
  const targets = [
    { provider: 'openai', modelId: 'gpt-5.2', contextWindow: 1_000_000 },
    { provider: 'openai', modelId: 'gpt-5.2-mini', contextWindow: 1_000_000 },
    { provider: 'zhipu-coding-plan', modelId: 'glm-5.3', contextWindow: 200_000 },
  ]

  it('残留旧档值的精确键按新档改写', () => {
    const { records, changed } = syncThresholdsWithTiers(
      targets,
      { 'openai/gpt-5.2': '60%', 'openai/gpt-5.2-mini': '72%', 'zhipu-coding-plan/glm-5.3': '85%' },
      oldTiers,
      newTiers,
    )
    // 60% 正是旧档给 1M 窗口的值 → 改；72% 是手调的 → 留；85% 档没变 → 不动
    expect(records).toEqual({
      'openai/gpt-5.2': '55%',
      'openai/gpt-5.2-mini': '72%',
      'zhipu-coding-plan/glm-5.3': '85%',
    })
    expect(changed).toBe(1)
  })

  it('没有精确键的模型不会被凭空补上（只改已有记录）', () => {
    const { records, changed } = syncThresholdsWithTiers(targets, {}, oldTiers, newTiers)
    expect(records).toEqual({})
    expect(changed).toBe(0)
  })

  it('固定 token / 通配键不参与同步：前者是绝对值，后者无单一窗口', () => {
    const { records, changed } = syncThresholdsWithTiers(
      targets,
      { 'openai/gpt-5.2': '170k', 'openai/*': '60%' },
      oldTiers,
      newTiers,
    )
    expect(records).toEqual({ 'openai/gpt-5.2': '170k', 'openai/*': '60%' })
    expect(changed).toBe(0)
  })

  it('档位边界本身变化时按新档重新判定', () => {
    // 200k 这一档的下界被抬到 256k：200k 的模型从 85% 档落回兜底档 90%
    const shifted = sortTiersDesc([
      { minWindow: 512_000, percent: 60 },
      { minWindow: 256_000, percent: 85 },
      { minWindow: 0, percent: 90 },
    ])
    const { records, changed } = syncThresholdsWithTiers(
      targets,
      { 'zhipu-coding-plan/glm-5.3': '85%' },
      oldTiers,
      shifted,
    )
    expect(records['zhipu-coding-plan/glm-5.3']).toBe('90%')
    expect(changed).toBe(1)
  })
})
