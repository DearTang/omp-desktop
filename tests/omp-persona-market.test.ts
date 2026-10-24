/**
 * 人格市场：多渠道抽象、清单缓存与「失败不致失效」语义。
 *
 * 覆盖四条不变量（改动这几处前先读）：
 * 1. **失败绝不清缓存**：fetch 或解析失败时旧缓存原地不动，读到的还是上一份；
 * 2. **空清单不当成功**：上游改版返回空数组时，不能把好缓存换成空；
 * 3. **渠道隔离**：一个渠道的缓存、判重互不影响，同 id 专家在两个渠道算两条；
 * 4. **手写人格永远不受市场影响**：判重只认 origin 的渠道限定键，手写条目没有它。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchPersonaMarket,
  importPersonaFromMarket,
  isExpertImported,
  listPersonaChannels,
  parsePersonaMarket,
  personaChannelOf,
  readMarketCache,
} from '@/services/omp/persona-market'
import {
  createPersona,
  listPersonas,
  resetPersonasForTest,
  selectPersona,
} from '@/stores/modules/omp-personas'
import {
  refreshPersonaMarket,
  resetPersonaMarketEngineForTest,
} from '@/services/omp/persona-market-engine'

/** 一份最小可用的 manifest（含两位专家 + 一个分类） */
function manifest(expertCount = 2): unknown {
  const experts = Array.from({ length: expertCount }, (_, index) => ({
    id: `E${index}`,
    categoryId: '02-Engineering',
    displayName: { zh: `专家${index}`, en: `Expert ${index}` },
    profession: { zh: '工程师', en: 'Engineer' },
    description: { zh: '描述', en: 'Description' },
    tags: [{ zh: '标签' }],
    promptFile: `/plugins/e${index}/agents/e${index}.md`,
  }))
  return { categories: [{ id: '02-Engineering', name: { zh: '技术工程', en: 'Engineering' } }], experts }
}

const CHANNEL = 'workbuddy'

/** 把 fetch 打桩成返回给定 payload 或给定错误 */
function stubFetch(handler: (url: string) => Promise<Response> | Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      return handler(url)
    }),
  )
}

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as Response
}

function textResponse(text: string, ok = true, status = 200): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'text/markdown' }),
    json: async () => JSON.parse(text),
    text: async () => text,
  } as Response
}

beforeEach(() => {
  resetPersonasForTest()
  resetPersonaMarketEngineForTest()
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('渠道清单', () => {
  it('默认只展示官方渠道（镜像不可靠，不作默认；见 CHANNELS 注释）', () => {
    const channels = listPersonaChannels('zh')
    expect(channels.map((item) => item.id)).toEqual(['workbuddy'])
    // 备用渠道仍可被解析：缓存与历史导入不因默认收起而失效
    expect(personaChannelOf('workbuddy-mirror')?.promptFilePrefix).toBe('experts/prompts')
    expect(personaChannelOf('workbuddy')?.promptFilePrefix).toBe('')
  })

  it('渠道名跟随界面语言', () => {
    expect(listPersonaChannels('zh')[0].name).toContain('专家中心')
    expect(listPersonaChannels('en')[0].name).toContain('WorkBuddy')
  })

  it('未知渠道 id 一律拒绝，不猜默认渠道', () => {
    expect(personaChannelOf('nope')).toBeNull()
  })
})

describe('清单缓存：失败不致失效', () => {
  it('成功后写入缓存，可原样读回', async () => {
    stubFetch(() => jsonResponse(manifest()))
    const market = await fetchPersonaMarket(CHANNEL, 'zh')
    expect(market.experts).toHaveLength(2)
    const cached = readMarketCache(CHANNEL)
    expect(cached?.market.experts).toHaveLength(2)
    expect(cached?.fetchedAt).toBeGreaterThan(0)
  })

  it('拉取失败时旧缓存原地不动（核心不变量）', async () => {
    // 先成功一次，留下缓存
    stubFetch(() => jsonResponse(manifest(3)))
    await fetchPersonaMarket(CHANNEL, 'zh')
    const before = readMarketCache(CHANNEL)

    // 再打桩成网络错误：必须拒绝，且缓存内容与时间戳都没变
    stubFetch(() => {
      throw new Error('network down')
    })
    await expect(fetchPersonaMarket(CHANNEL, 'zh')).rejects.toThrow('network down')
    const after = readMarketCache(CHANNEL)
    expect(after).toEqual(before)
    expect(after?.market.experts).toHaveLength(3)
  })

  it('HTTP 非 2xx 同样不清缓存', async () => {
    stubFetch(() => jsonResponse(manifest()))
    await fetchPersonaMarket(CHANNEL, 'zh')
    stubFetch(() => jsonResponse({}, false, 503))
    await expect(fetchPersonaMarket(CHANNEL, 'zh')).rejects.toThrow('HTTP 503')
    expect(readMarketCache(CHANNEL)?.market.experts).toHaveLength(2)
  })

  it('空清单不当成功：不覆盖已有好缓存', async () => {
    stubFetch(() => jsonResponse(manifest()))
    await fetchPersonaMarket(CHANNEL, 'zh')
    stubFetch(() => jsonResponse({ categories: [], experts: [] }))
    await expect(fetchPersonaMarket(CHANNEL, 'zh')).rejects.toThrow('empty expert list')
    expect(readMarketCache(CHANNEL)?.market.experts).toHaveLength(2)
  })

  it('未知渠道不写缓存也不拉取', async () => {
    stubFetch(() => jsonResponse(manifest()))
    await expect(fetchPersonaMarket('bogus', 'zh')).rejects.toThrow('未知渠道')
    expect(readMarketCache('bogus')).toBeNull()
  })

  it('渠道间缓存互不影响', async () => {
    stubFetch((url) => {
      // 按 URL 区分渠道：COS 地址给 5 位，GitHub 地址给 2 位
      const count = url.includes('cos.') ? 5 : 2
      return jsonResponse(manifest(count))
    })
    await fetchPersonaMarket('workbuddy', 'zh')
    await fetchPersonaMarket('workbuddy-mirror', 'zh')
    expect(readMarketCache('workbuddy')?.market.experts).toHaveLength(5)
    expect(readMarketCache('workbuddy-mirror')?.market.experts).toHaveLength(2)
  })
})

describe('导入与判重', () => {
  it('导入用渠道限定键，同专家在两个渠道算两条', async () => {
    stubFetch((url) => (url.endsWith('.md') ? textResponse(url.includes('cos.') ? '正文主站' : '正文镜像') : jsonResponse(manifest(1))))
    const experts = parsePersonaMarket(manifest(1), 'zh').experts

    await importPersonaFromMarket('workbuddy', experts[0])
    expect(isExpertImported('workbuddy', 'E0')).toBe(true)
    // 镜像渠道同一专家 id 尚未导入——不能被主渠道的导入记录挡住
    expect(isExpertImported('workbuddy-mirror', 'E0')).toBe(false)

    await importPersonaFromMarket('workbuddy-mirror', experts[0])
    expect(listPersonas()).toHaveLength(2)
    expect(isExpertImported('workbuddy-mirror', 'E0')).toBe(true)
    // 两条来源不同：正文分别来自各自渠道
    expect(listPersonas().map((item) => item.body)).toEqual(['正文主站', '正文镜像'])
  })

  it('手写人格不参与判重，也不会被市场改动影响', async () => {
    stubFetch((url) => (url.endsWith('.md') ? textResponse('正文') : jsonResponse(manifest(1))))
    const hand = createPersona('我的手写人格', '手写正文')!
    const experts = parsePersonaMarket(manifest(1), 'zh').experts
    await importPersonaFromMarket('workbuddy', experts[0])

    // 手写条目没有 origin：任何渠道都判它「未导入」，且它本身原样还在
    expect(isExpertImported('workbuddy', hand.id)).toBe(false)
    expect(listPersonas().find((item) => item.id === hand.id)).toMatchObject({ source: 'manual', body: '手写正文' })
    expect(hand.origin).toBeUndefined()
  })

  it('正文拉取失败时不落半条人格', async () => {
    // 清单给 manifest，正文（.md）给 404
    stubFetch((url) => (url.endsWith('.md') ? jsonResponse({}, false, 404) : jsonResponse(manifest(1))))
    const experts = parsePersonaMarket(manifest(1), 'zh').experts
    await expect(importPersonaFromMarket('workbuddy', experts[0])).rejects.toThrow('HTTP 404')
    expect(listPersonas()).toHaveLength(0)
  })

  it('导入失败不影响当前选中的人格', async () => {
    stubFetch((url) => (url.endsWith('.md') ? textResponse('正文') : jsonResponse(manifest(1))))
    const keep = createPersona('保留', '正文')!
    selectPersona(keep.id)
    stubFetch((url) => (url.endsWith('.md') ? jsonResponse({}, false, 500) : jsonResponse(manifest(1))))
    const experts = parsePersonaMarket(manifest(1), 'zh').experts
    await expect(importPersonaFromMarket('workbuddy', experts[0])).rejects.toThrow()
    expect(listPersonas().find((item) => item.id === keep.id)?.id).toBe(keep.id)
  })
})

describe('每日刷新引擎', () => {
  it('今天已刷过则不再刷（不重复请求）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(manifest()))
    stubFetch(() => fetchMock())
    await refreshPersonaMarket()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await refreshPersonaMarket()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('刷新成功后标记日期，同一天再跑不再请求', async () => {
    stubFetch(() => jsonResponse(manifest()))
    expect(await refreshPersonaMarket()).toBe(1)
    const fetchMock = vi.fn(async () => jsonResponse(manifest()))
    stubFetch(() => fetchMock())
    await refreshPersonaMarket()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('全部渠道失败时不标记日期，下次启动会重试', async () => {
    stubFetch(() => {
      throw new Error('offline')
    })
    expect(await refreshPersonaMarket()).toBe(0)
    // 没标记：立刻再跑仍会真的去请求
    const fetchMock = vi.fn(async () => jsonResponse(manifest()))
    stubFetch(() => fetchMock())
    await refreshPersonaMarket()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('刷新失败时旧缓存原地不动（用户看到的还是昨天那份）', async () => {
    stubFetch(() => jsonResponse(manifest(3)))
    await refreshPersonaMarket()
    const before = readMarketCache('workbuddy')
    // 模拟「第二天启动」：清掉日期戳，否则到期检查会直接跳过本次刷新
    resetPersonaMarketEngineForTest()
    stubFetch(() => {
      throw new Error('offline')
    })
    expect(await refreshPersonaMarket()).toBe(0)
    expect(readMarketCache('workbuddy')).toEqual(before)
    expect(readMarketCache('workbuddy')?.market.experts).toHaveLength(3)
  })
})
