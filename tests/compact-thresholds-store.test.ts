/**
 * 压缩阈值引擎通路的契约（ocr delegate 审计回归）。
 *
 * 审计发现的三个问题都落在「阈值怎么写进引擎」这一层，且都不被 UI 测试覆盖：
 * 1. **保存失败必须让界面回到已保存状态**——否则用户以为改生效了，omp 读到的
 *    还是旧配置，这类假象比丢编辑更难发现；
 * 2. **空闲压缩只写改过的键**——整份提交会把「未设置」的键也写成默认值，
 *    将来 omp 升级改了内置默认，用户这边反被旧默认钉住；
 * 3. **孤儿清理必须精确匹配 provider 前缀**——`provider` 与 `provider-plus`
 *    只差一个后缀，用裸前缀会把另一家的键一起扫掉。
 */
import { describe, expect, it } from 'vitest'

/** 记录 saveOmpConfigEntries 收到的 entries，断言写入形状 */
const saved: Array<Array<{ key: string; kind: string; value: string | null }>> = []
/** listOmpConfigEntries 的桩数据（每次 read 返回） */
let listed: Array<{ key: string; kind: string; value: string }> = []

vi.mock('@/api/omp/commands', () => ({
  listOmpConfigEntries: vi.fn(async () => listed),
  saveOmpConfigEntries: vi.fn(async (entries: Array<{ key: string; kind: string; value: string | null }>) => {
    saved.push(entries)
    return { path: '', providers: [] }
  }),
}))

import {
  dropThresholdsForProvider,
  ensureThresholdsForModels,
  parseThresholdRecords,
  readCompactIdleState,
  resolveCompactTiers,
  saveCompactIdleState,
  saveCompactThresholds,
  serializeThresholdRecords,
} from '@/composables/useCompactThresholds'
import { DEFAULT_COMPACT_TIERS } from '@/config/compactTiers'

/** 复位桩状态 */
function reset(): void {
  saved.length = 0
  listed = []
}

describe('阈值表读写', () => {
  it('空表序列化成空串，保存时走删键分支（回退引擎默认）', async () => {
    reset()
    await saveCompactThresholds({})
    expect(saved[0][0]).toMatchObject({ key: 'compaction.modelThresholds', value: null })
  })

  it('非空表序列化成 JSON 原文', () => {
    expect(serializeThresholdRecords({ 'openai/gpt-5.2': '85%' })).toBe('{"openai/gpt-5.2":"85%"}')
  })

  it('读到的坏 JSON 按空表处理，不把坏数据当有效阈值', () => {
    expect(parseThresholdRecords('not json')).toEqual({})
    expect(parseThresholdRecords('[1,2]')).toEqual({})
    expect(parseThresholdRecords(undefined)).toEqual({})
  })

  it('数字值归一成字符串（omp config list 可能回显数字）', () => {
    expect(parseThresholdRecords('{"openai/gpt-5.2":170000}')).toEqual({ 'openai/gpt-5.2': '170000' })
  })

  it('只补缺失的键，已存在的一律保留原值', async () => {
    reset()
    listed = [{ key: 'compaction.modelThresholds', kind: 'record', value: '{"zhipu/glm-5.3":"70%"}' }]
    const result = await ensureThresholdsForModels([
      { provider: 'zhipu', modelId: 'glm-5.3', contextWindow: 200_000 },
      { provider: 'openai', modelId: 'gpt-5.2', contextWindow: 400_000 },
    ])
    // 只新增 1 条（openai 那条），zhipu 那条保留用户手改的 70%
    expect(result).toEqual({ added: 1, total: 2 })
    const written = JSON.parse(saved[0][0].value as string)
    expect(written['zhipu/glm-5.3']).toBe('70%')
    expect(written['openai/gpt-5.2']).toBe('85%')
  })

  it('一个都没补时不写盘（避免无谓的配置变更）', async () => {
    reset()
    listed = [{ key: 'compaction.modelThresholds', kind: 'record', value: '{"zhipu/glm-5.3":"70%"}' }]
    const result = await ensureThresholdsForModels([{ provider: 'zhipu', modelId: 'glm-5.3', contextWindow: 200_000 }])
    expect(result.added).toBe(0)
    expect(saved).toHaveLength(0)
  })

  it('provider 或 model 为空的条目不参与补阈值', async () => {
    reset()
    const result = await ensureThresholdsForModels([
      { provider: '', modelId: 'glm-5.3' },
      { provider: 'openai', modelId: '  ' },
    ])
    expect(result).toEqual({ added: 0, total: 0 })
    expect(saved).toHaveLength(0)
  })
})

describe('空闲压缩：只写改过的键', () => {
  it('未设置过时读到引擎默认值', async () => {
    reset()
    listed = []
    const state = await readCompactIdleState()
    expect(state).toEqual({ enabled: false, thresholdTokens: 200_000, timeoutSeconds: 300 })
  })

  it('一个键都没改时不写盘', async () => {
    reset()
    await saveCompactIdleState({})
    expect(saved).toHaveLength(0)
  })

  it('只提交差异字段，未涉及的键不出现在 entries 里', async () => {
    reset()
    await saveCompactIdleState({ enabled: true })
    expect(saved[0]).toHaveLength(1)
    expect(saved[0][0]).toMatchObject({ key: 'compaction.idleEnabled', value: 'true' })
  })

  it('token 数与秒数有下限夹取', async () => {
    reset()
    await saveCompactIdleState({ thresholdTokens: 1, timeoutSeconds: 1 })
    expect(saved[0]).toEqual([
      { key: 'compaction.idleThresholdTokens', kind: 'number', value: '10000' },
      { key: 'compaction.idleTimeoutSeconds', kind: 'number', value: '60' },
    ])
  })
})

describe('孤儿阈值清理：前缀必须精确', () => {
  it('只删该供应商的键与通配键，不动同名开头的另一家', async () => {
    reset()
    listed = [
      {
        key: 'compaction.modelThresholds',
        kind: 'record',
        value: JSON.stringify({
          'zhipu/glm-5.3': '85%',
          'zhipu/*': '85%',
          'zhipu-plus/glm-5.3': '60%',
          'openai/gpt-5.2': '85%',
        }),
      },
    ]
    const removed = await dropThresholdsForProvider('zhipu')
    expect(removed).toBe(2)
    const written = JSON.parse(saved[0][0].value as string)
    // zhipu-plus 与 openai 必须原样保留——裸前缀匹配会把它们一起扫掉
    expect(written).toEqual({ 'zhipu-plus/glm-5.3': '60%', 'openai/gpt-5.2': '85%' })
  })

  it('没有任何键时不写盘', async () => {
    reset()
    const removed = await dropThresholdsForProvider('nonexistent')
    expect(removed).toBe(0)
    expect(saved).toHaveLength(0)
  })

  it('空 provider id 直接返回，不发请求', async () => {
    reset()
    expect(await dropThresholdsForProvider('  ')).toBe(0)
    expect(saved).toHaveLength(0)
  })
})

describe('分档规则解析', () => {
  it('store 里没存过时用内置默认', () => {
    expect(resolveCompactTiers(undefined)).toEqual(sortDesc(DEFAULT_COMPACT_TIERS))
    expect(resolveCompactTiers([])).toEqual(sortDesc(DEFAULT_COMPACT_TIERS))
  })

  it('用户改过的规则优先，且不修改传入数组', () => {
    const stored = [
      { minWindow: 0, percent: 75 },
      { minWindow: 200_000, percent: 80 },
    ]
    const resolved = resolveCompactTiers(stored)
    // 降序排列：pickTierPercent 依赖这个顺序做首个命中
    expect(resolved.map((tier) => tier.minWindow)).toEqual([200_000, 0])
    expect(resolved[1].percent).toBe(75)
  })

  it('坏规则（重复兜底档 / 非法百分比）回落到内置默认', () => {
    const broken = [
      { minWindow: 0, percent: 90 },
      { minWindow: 0, percent: 80 },
    ]
    expect(resolveCompactTiers(broken)).toEqual(sortDesc(DEFAULT_COMPACT_TIERS))
  })

  it('按用户分档补阈值：200k 窗口拿到用户档而非默认 85%', async () => {
    reset()
    await ensureThresholdsForModels(
      [{ provider: 'zhipu', modelId: 'glm-5.3', contextWindow: 200_000 }],
      resolveCompactTiers([
        { minWindow: 0, percent: 95 },
        { minWindow: 200_000, percent: 70 },
      ]),
    )
    expect(JSON.parse(saved[0][0].value as string)).toEqual({ 'zhipu/glm-5.3': '70%' })
  })
})

function sortDesc<T extends { minWindow: number }>(tiers: readonly T[]): T[] {
  return [...tiers].sort((a, b) => b.minWindow - a.minWindow)
}
