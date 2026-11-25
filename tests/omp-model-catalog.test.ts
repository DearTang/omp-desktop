import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OmpCatalogModel } from '@/api/omp/types'

const { listOmpModels } = vi.hoisted(() => ({
  listOmpModels: vi.fn<(cwd?: string) => Promise<OmpCatalogModel[]>>(),
}))

vi.mock('@/api/omp/commands', () => ({ listOmpModels }))

function model(id: string): OmpCatalogModel {
  return {
    provider: 'openai',
    id,
    selector: `openai/${id}`,
    name: id,
    contextWindow: 400_000,
    maxTokens: 128_000,
    reasoning: true,
    input: ['text'],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.resetModules()
  listOmpModels.mockReset()
})

describe('模型目录 single-flight', () => {
  it('普通并发请求共享同一次 listOmpModels', async () => {
    const first = deferred<OmpCatalogModel[]>()
    listOmpModels.mockReturnValueOnce(first.promise)
    const { fetchModelCatalog } = await import('@/services/omp/model-catalog')

    const a = fetchModelCatalog('C:/work')
    const b = fetchModelCatalog('C:/work')

    expect(b).toBe(a)
    expect(listOmpModels).toHaveBeenCalledTimes(1)
    first.resolve([model('gpt-5')])
    await expect(a).resolves.toEqual([model('gpt-5')])
  })

  it('force 请求在当前请求结束后只排队一次，并返回新快照', async () => {
    const first = deferred<OmpCatalogModel[]>()
    listOmpModels
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([model('gpt-5-mini')])
    const { fetchModelCatalog } = await import('@/services/omp/model-catalog')

    const initial = fetchModelCatalog('C:/work')
    const forced = fetchModelCatalog('C:/work', { force: true })
    expect(forced).toBe(initial)
    expect(listOmpModels).toHaveBeenCalledTimes(1)

    first.resolve([model('gpt-5')])
    await expect(forced).resolves.toEqual([model('gpt-5-mini')])
    expect(listOmpModels).toHaveBeenCalledTimes(2)
  })

  it('当前请求失败但已有 force 排队时，仍会再尝试一次', async () => {
    const first = deferred<OmpCatalogModel[]>()
    listOmpModels
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([model('gpt-5-mini')])
    const { fetchModelCatalog } = await import('@/services/omp/model-catalog')

    const initial = fetchModelCatalog('C:/work')
    const forced = fetchModelCatalog('C:/work', { force: true })
    first.reject(new Error('cold start failed'))

    await expect(forced).resolves.toEqual([model('gpt-5-mini')])
    await expect(initial).resolves.toEqual([model('gpt-5-mini')])
    expect(listOmpModels).toHaveBeenCalledTimes(2)
  })
})

describe('catalogToModelInfos：目录条目 → 选择器清单', () => {
  it('字段与 RPC 的 OmpModelInfo 同构，provider/name 缺失回落 undefined', async () => {
    const { catalogToModelInfos } = await import('@/services/omp/model-catalog')
    const infos = catalogToModelInfos([
      {
        provider: 'zhipu-coding-plan',
        id: 'glm-5.3',
        selector: 'zhipu-coding-plan/glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 200_000,
        maxTokens: 128_000,
        reasoning: true,
        input: ['text', 'image'],
      },
      { provider: '', id: 'bare-id', selector: 'bare-id', name: '', contextWindow: 0, maxTokens: 0, reasoning: false, input: [] },
    ])

    expect(infos[0]).toMatchObject({
      id: 'glm-5.3',
      provider: 'zhipu-coding-plan',
      name: 'GLM-5.3',
      input: ['text', 'image'],
    })
    expect(infos[1].provider).toBeUndefined()
    expect(infos[1].name).toBeUndefined()
    expect(infos[1].input).toEqual([])
  })

  it('只保留对话模型：生图 / 语音 / 搜索条目不进选择器', async () => {
    const { catalogToModelInfos } = await import('@/services/omp/model-catalog')
    const infos = catalogToModelInfos([
      { ...model('chat-model'), kind: 'chat' },
      { ...model('image-model'), kind: 'image' },
      { ...model('tts-model'), kind: 'tts' },
      { ...model('search-model'), kind: 'search' },
      // 老版本 omp 不带 kind：按对话模型处理
      model('legacy-model'),
    ])

    expect(infos.map((info) => info.id)).toEqual(['chat-model', 'legacy-model'])
  })

  it('thinking 两种通道形态都归一：CLI 裸数组与 RPC 对象', async () => {
    const { catalogToModelInfos } = await import('@/services/omp/model-catalog')
    const [cli, rpc] = catalogToModelInfos([
      {
        provider: 'p',
        id: 'a',
        selector: 'p/a',
        name: 'a',
        contextWindow: 1,
        maxTokens: 1,
        reasoning: true,
        input: ['text'],
        // CLI `omp models --json` 形态：裸等级数组
        thinking: ['low', 'high', 'max'],
      },
      {
        provider: 'p',
        id: 'b',
        selector: 'p/b',
        name: 'b',
        contextWindow: 1,
        maxTokens: 1,
        reasoning: true,
        input: ['text'],
        // RPC 形态：对象
        thinking: { mode: 'effort', efforts: ['minimal', 'max'], defaultLevel: 'max', requiresEffort: true },
      },
    ])

    expect(cli.thinking).toEqual({ efforts: ['low', 'high', 'max'] })
    expect(rpc.thinking).toMatchObject({ efforts: ['minimal', 'max'], defaultLevel: 'max', requiresEffort: true })
  })
})
