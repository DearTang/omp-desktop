/**
 * 供应商预设（快捷导入）：
 * - 目录自身完整性（id 唯一、线协议合法、地址可用、预置模型 id 不重复）；
 * - 导入/合并纯函数（不覆盖用户已改条目、只补缺失、去重去空白）；
 * - 智谱「调用通道」三态：端点识别、三个方向的切换、套餐通道预设。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CONTEXT_WINDOW,
  OMP_PROVIDER_PRESETS,
  ZHIPU_ANTHROPIC_MAX_TOKENS_CAP,
  applyZcodeChannel,
  filterDeclaredModels,
  filterDisabledModels,
  filterDisabledSelectors,
  isChatModelApi,
  isZcodePlanChannel,
  mergeDeclaredMissing,
  mergeModelIds,
  mergePresetModels,
  presetModelToCustom,
  presetToProvider,
  supportsZcodeParity,
  zhipuChannelOf,
} from '@/config/ompProviders'
import { OMP_WIRE_APIS } from '@/stores/modules/omp-settings'
import type { OmpCustomProvider } from '@/api/omp/types'

describe('供应商预设目录', () => {
  it('id 唯一且非空（id 会写进 models.yml 并作为模型选择器前缀）', () => {
    const ids = OMP_PROVIDER_PRESETS.map((preset) => preset.id)
    expect(ids.every((id) => id.trim().length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('线协议都是桌面端支持的白名单值', () => {
    for (const preset of OMP_PROVIDER_PRESETS) {
      expect(OMP_WIRE_APIS).toContain(preset.api)
    }
  })

  it('baseUrl 为 http(s)，本地部署允许 http，其余必须 https', () => {
    for (const preset of OMP_PROVIDER_PRESETS) {
      expect(preset.baseUrl).toMatch(/^https?:\/\//)
      if (preset.region !== 'local') expect(preset.baseUrl.startsWith('https://')).toBe(true)
    }
  })

  it('预置模型：id 非空、同一预设内不重复、数值字段非负', () => {
    for (const preset of OMP_PROVIDER_PRESETS) {
      const ids = preset.models.map((model) => model.id)
      expect(ids.every((id) => id.trim().length > 0)).toBe(true)
      expect(new Set(ids).size).toBe(ids.length)
      for (const model of preset.models) {
        expect(model.contextWindow ?? 0).toBeGreaterThanOrEqual(0)
        expect(model.maxTokens ?? 0).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it('云端供应商都有密钥入口；自建/本地预设允许留空', () => {
    for (const preset of OMP_PROVIDER_PRESETS) {
      if (preset.region === 'local') continue
      expect(preset.consoleUrl.startsWith('https://')).toBe(true)
    }
  })
})

describe('供应商预设：转换与合并', () => {
  const preset = OMP_PROVIDER_PRESETS.find((item) => item.id === 'deepseek')!

  function emptyProvider(overrides: Partial<OmpCustomProvider> = {}): OmpCustomProvider {
    return { id: 'deepseek', alias: '', baseUrl: '', apiKey: '', api: 'openai-completions', authHeader: false, models: [], ...overrides }
  }

  it('presetToProvider 带出连接配置与预置模型，apiKey 留空由用户粘贴', () => {
    const provider = presetToProvider(preset)
    expect(provider.id).toBe('deepseek')
    expect(provider.baseUrl).toBe(preset.baseUrl)
    expect(provider.apiKey).toBe('')
    expect(provider.models.map((model) => model.id)).toEqual(preset.models.map((model) => model.id))
  })

  it('presetModelToCustom：上下文缺省 200k，图片能力落到 input，能力缺省为文本 + 支持工具', () => {
    expect(presetModelToCustom({ id: 'm', name: '' })).toMatchObject({
      name: 'm',
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: 0,
      reasoning: false,
      input: ['text'],
      supportsTools: true,
    })
    // 已知窗口按实际值保留，不被缺省值覆盖
    expect(presetModelToCustom({ id: 'k', contextWindow: 131_072 }).contextWindow).toBe(131_072)
    // 显式 0（未知）同样回落到缺省
    expect(presetModelToCustom({ id: 'z', contextWindow: 0 }).contextWindow).toBe(DEFAULT_CONTEXT_WINDOW)
    expect(presetModelToCustom({ id: 'v', image: true }).input).toEqual(['text', 'image'])
  })

  it('mergePresetModels 只补缺失项，用户改过的同 id 条目不受影响', () => {
    const provider = emptyProvider({
      models: [{ id: preset.models[0].id, alias: '', name: '我改过的名字', contextWindow: 1_234, maxTokens: 0, reasoning: false, input: ['text'], supportsTools: true }],
    })
    const added = mergePresetModels(provider, preset)
    expect(added).toBe(preset.models.length - 1)
    expect(provider.models[0].name).toBe('我改过的名字')
    expect(provider.models[0].contextWindow).toBe(1_234)
    // 再次合并不会重复添加
    expect(mergePresetModels(provider, preset)).toBe(0)
  })

  it('mergeModelIds 去空白、去重、忽略空串', () => {
    const provider = emptyProvider()
    const added = mergeModelIds(provider, [' a ', 'b', 'a', '', '  '])
    expect(added).toBe(2)
    expect(provider.models.map((model) => model.id)).toEqual(['a', 'b'])
  })
})

describe('模型候选按声明清单收紧（omp 内置目录同名追加的逆向过滤）', () => {
  const models = [
    { provider: 'zhipu-coding-plan', id: 'glm-5.3-flash' },
    { provider: 'zhipu-coding-plan', id: 'glm-4.5' },
    { provider: 'anthropic', id: 'claude-sonnet-4-6' },
    { id: 'bare-model' },
  ]

  function declared(ids: string[]) {
    return [
      {
        id: 'zhipu-coding-plan',
        models: ids.map((id) => ({ id })),
      },
    ]
  }

  it('声明了 models 的 provider 只保留声明的 id，其余供应商与无 provider 条目不动', () => {
    const out = filterDeclaredModels(models, declared(['glm-5.3-flash', 'glm-5.3']))
    expect(out.map((model) => model.id)).toEqual(['glm-5.3-flash', 'claude-sonnet-4-6', 'bare-model'])
  })

  it('声明的 id 不在 omp 上报清单里时不会无中生有', () => {
    const out = filterDeclaredModels(models, declared(['glm-9.9']))
    expect(out.map((model) => model.id)).toEqual(['claude-sonnet-4-6', 'bare-model'])
  })

  it('models 为空（纯 baseUrl 覆盖 / discovery 型）与未自定义的供应商不过滤', () => {
    expect(filterDeclaredModels(models, [{ id: 'zhipu-coding-plan', models: [] }])).toHaveLength(4)
    expect(filterDeclaredModels(models, [{ id: 'other', models: [{ id: 'x' }] }])).toHaveLength(4)
  })
})

describe('禁用供应商后各选择界面查不到它', () => {
  const models = [
    { provider: 'zhipu-coding-plan', id: 'glm-5.3-flash' },
    { provider: 'anthropic', id: 'claude-sonnet-4-6' },
    { id: 'bare-model' },
  ]

  it('被禁用的供应商名下的模型被剔除，其余不动', () => {
    const out = filterDisabledModels(models, ['zhipu-coding-plan'])
    expect(out.map((model) => model.id)).toEqual(['claude-sonnet-4-6', 'bare-model'])
  })

  it('禁用名单为空时原样返回（不多一次拷贝外的加工）', () => {
    expect(filterDisabledModels(models, [])).toHaveLength(3)
  })

  it('provider 缺失的条目无从判定归属，保留', () => {
    const out = filterDisabledModels(models, ['anthropic'])
    expect(out.map((model) => model.id)).toEqual(['glm-5.3-flash', 'bare-model'])
  })

  it('选择器按 provider 前缀剔除，裸 id 保留', () => {
    const selectors = ['zhipu-coding-plan/glm-5.3-flash', 'anthropic/claude-sonnet-4-6', 'bare-model']
    expect(filterDisabledSelectors(selectors, ['zhipu-coding-plan'])).toEqual([
      'anthropic/claude-sonnet-4-6',
      'bare-model',
    ])
  })

  it('禁用名单里有空白项时按空处理，不误伤任何供应商', () => {
    expect(filterDisabledSelectors(['a/b', 'c/d'], ['  '])).toEqual(['a/b', 'c/d'])
  })
})

describe('非对话模型不进会话选择器', () => {
  it('isChatModelApi：空值 / 对话协议为真，生图 / 语音 / 向量 / 重排为假', () => {
    expect(isChatModelApi(undefined)).toBe(true)
    expect(isChatModelApi('')).toBe(true)
    expect(isChatModelApi('openai-completions')).toBe(true)
    expect(isChatModelApi('openrouter-images')).toBe(false)
    expect(isChatModelApi('openai-images')).toBe(false)
    expect(isChatModelApi('openai-speech')).toBe(false)
    expect(isChatModelApi('openai-transcriptions')).toBe(false)
    expect(isChatModelApi('openai-embeddings')).toBe(false)
    expect(isChatModelApi('openrouter-rerank')).toBe(false)
  })

  it('mergeDeclaredMissing 跳过声明了非对话协议的模型（生图模型不该出现在输入栏）', () => {
    const providers = [
      {
        id: 'or',
        alias: 'or',
        models: [
          { id: 'gemini-2.5-flash', alias: 'flash' },
          { id: 'gemini-2.5-flash-image', alias: 'nano-banana', api: 'openrouter-images' },
        ],
      },
    ]
    const merged = mergeDeclaredMissing([], providers, (seed) => ({
      id: seed.id,
      provider: seed.provider,
      name: seed.name,
    }))
    expect(merged.map((model) => model.id)).toEqual(['gemini-2.5-flash'])
  })
})

/**
 * 智谱 Coding Plan 供应商 fixture。
 * glm-5.3 恰好在 maxTokens 上限、glm-5.3-flash 超上限，用来同时钉住
 * 「没超限的保持原值」与「超限的压到上限」两条钳制路径。
 */
function codingPlanProvider(): OmpCustomProvider {
  return {
    id: 'zhipu-coding-plan',
    alias: 'zhipu-coding-plan',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKey: 'k',
    api: 'openai-completions',
    authHeader: false,
    models: [
      { id: 'glm-5.3', alias: 'glm-5.3', name: '', contextWindow: 1310720, maxTokens: 131072, reasoning: true, input: ['text'], supportsTools: true },
      { id: 'glm-5.3-flash', alias: 'glm-5.3-flash', name: '', contextWindow: 1310720, maxTokens: 943718, reasoning: true, input: ['text'], supportsTools: true },
    ],
  }
}

/**
 * ZCode 套餐通道（ultra 路径）。
 *
 * 2026-10-04 实测：`zcode.z.ai/api/v1/ultra/anthropic/v1/messages` 用 Coding Plan
 * key 直连返回 200，而 `zcode-plan/anthropic` 与 `off-peak/anthropic` 被风控拦
 * （code 3012，且不返回可解的验证码挑战头）。ultra 路径是服务器下发给客户端的
 * 端点重写目标（见 TriDefender/zcode-api 的 endpoint-routing），额度记在套餐平面。
 */
describe('ZCode 套餐通道预设', () => {
  const preset = OMP_PROVIDER_PRESETS.find((item) => item.id === 'zcode-plan')

  it('目录里有该预设，指向 ultra 端点且用 Anthropic Messages 协议', () => {
    expect(preset).toBeDefined()
    expect(preset!.baseUrl).toBe('https://zcode.z.ai/api/v1/ultra/anthropic')
    expect(preset!.api).toBe('anthropic-messages')
    // Anthropic 客户端自带 Bearer，不能再叠加 Authorization 头
    expect(preset!.authHeader).toBe(false)
  })

  it('识别 ultra 端点（含国际站同构路径与尾斜杠），不误判其它端点', () => {
    expect(isZcodePlanChannel({ baseUrl: 'https://zcode.z.ai/api/v1/ultra/anthropic' })).toBe(true)
    expect(isZcodePlanChannel({ baseUrl: 'https://zcode.z.ai/api/v1/ultra/anthropic/' })).toBe(true)
    expect(isZcodePlanChannel({ baseUrl: 'https://zcode.z.ai/api/v1/ultra-zai/anthropic' })).toBe(true)
    // 被风控拦截的路径与普通端点都不算套餐通道
    expect(isZcodePlanChannel({ baseUrl: 'https://zcode.z.ai/api/v1/zcode-plan/anthropic' })).toBe(false)
    expect(isZcodePlanChannel({ baseUrl: 'https://open.bigmodel.cn/api/anthropic' })).toBe(false)
    expect(isZcodePlanChannel({ baseUrl: 'not a url' })).toBe(false)
  })

  it('套餐通道本身也提供通道选择（可从套餐切回标准/兼容端点）', () => {
    // 套餐通道没有可还原的裸端点，但用户可以显式选回标准或兼容端点
    expect(supportsZcodeParity({ baseUrl: preset!.baseUrl, api: preset!.api })).toBe(true)
    expect(supportsZcodeParity({ baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', api: 'openai-completions' })).toBe(true)
    expect(supportsZcodeParity({ baseUrl: 'https://open.bigmodel.cn/api/anthropic', api: 'anthropic-messages' })).toBe(true)
    // 无关网关不适用
    expect(supportsZcodeParity({ baseUrl: 'https://relay.example.com/v1', api: 'openai-completions' })).toBe(false)
  })

  it('导入后的供应商可直接用（协议与鉴权形态一致）', () => {
    const provider = presetToProvider(preset!)
    expect(provider.baseUrl).toBe('https://zcode.z.ai/api/v1/ultra/anthropic')
    expect(provider.api).toBe('anthropic-messages')
    expect(provider.authHeader).toBe(false)
    expect(provider.models.map((m) => m.id)).toContain('glm-5.3-flash')
  })
})

/**
 * 三态「调用通道」：标准端点 ↔ 同 host 的 Anthropic 兼容端点 ↔ ZCode 套餐通道。
 *
 * 套餐通道是绝对地址（换 host 到 zcode.z.ai 网关），另两条落在智谱官方站点
 * （国内 open.bigmodel.cn / 国际 api.z.ai）——「同 host」仅指官方站点内部不变站，
 * 套餐网关与本地转发器都不是官方站点，切回时按国内站回落。
 * 这条链路让界面上的下拉能双向切换，而不是只能单向「开启同款通道」。
 */
describe('智谱调用通道三态切换', () => {
  it('识别当前通道：标准 / 兼容 / 套餐（含国际站同构 ultra 路径）', () => {
    const p = codingPlanProvider()
    expect(zhipuChannelOf(p)).toBe('standard')

    applyZcodeChannel(p, 'anthropic')
    expect(zhipuChannelOf(p)).toBe('anthropic')

    applyZcodeChannel(p, 'plan')
    expect(zhipuChannelOf(p)).toBe('plan')

    expect(zhipuChannelOf({ baseUrl: 'https://zcode.z.ai/api/v1/ultra-zai/anthropic', api: 'anthropic-messages' })).toBe('plan')
  })

  it('适用性：智谱系端点给通道选择，无关网关、非法 URL 与协议半态不给', () => {
    expect(supportsZcodeParity(codingPlanProvider())).toBe(true)
    // 按量付费端点（非 Coding Plan）不算；国际 z.ai 的同构 Coding Plan 端点算
    expect(supportsZcodeParity({ baseUrl: 'https://open.bigmodel.cn/api/paas/v4', api: 'openai-completions' })).toBe(false)
    expect(supportsZcodeParity({ baseUrl: 'https://api.z.ai/api/coding/paas/v4', api: 'openai-completions' })).toBe(true)
    expect(supportsZcodeParity({ baseUrl: 'https://relay.example.com/v1', api: 'openai-completions' })).toBe(false)
    expect(supportsZcodeParity({ baseUrl: 'not a url', api: 'openai-completions' })).toBe(false)
    // anthropic 路径必须配 anthropic-messages 协议：手改协议造出的半态不显示下拉，
    // 否则回退显示的「标准端点」与输入框里的真实端点矛盾
    expect(supportsZcodeParity({ baseUrl: 'https://open.bigmodel.cn/api/anthropic', api: 'openai-completions' })).toBe(false)
  })

  it('标准 → 套餐：换 host 到 zcode.z.ai 网关并写 Anthropic 形态（超限 maxTokens 压到上限）', () => {
    const p = codingPlanProvider()
    expect(applyZcodeChannel(p, 'plan')).toBe(true)
    expect(p.baseUrl).toBe('https://zcode.z.ai/api/v1/ultra/anthropic')
    expect(p.api).toBe('anthropic-messages')
    expect(p.authHeader).toBe(false)
    expect(p.headers?.['x-zcode-agent']).toBe('glm')
    // 切换全程不触碰 apiKey
    expect(p.apiKey).toBe('k')
    for (const m of p.models) {
      expect(m.thinking).toMatchObject({ mode: 'anthropic-adaptive', defaultLevel: 'max' })
      expect(m.maxTokens).toBeLessThanOrEqual(ZHIPU_ANTHROPIC_MAX_TOKENS_CAP)
    }
    // 没超上限的保持原值，超限的精确压到上限（不是一律砍齐）
    expect(p.models[0].maxTokens).toBe(131072)
    expect(p.models[1].maxTokens).toBe(ZHIPU_ANTHROPIC_MAX_TOKENS_CAP)
  })

  it('套餐 → 标准：落到智谱官方国内站并清掉头与思考参数', () => {
    const p = codingPlanProvider()
    applyZcodeChannel(p, 'plan')
    // 套餐网关 zcode.z.ai 不提供标准端点（实测 404 page not found），
    // 切回必须落在官方站点；国内站是默认回落。
    expect(applyZcodeChannel(p, 'standard')).toBe(true)
    expect(p.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
    expect(p.api).toBe('openai-completions')
    expect(p.authHeader).toBe(true)
    expect(p.headers).toBeUndefined()
    expect(p.apiKey).toBe('k')
    for (const m of p.models) expect(m.thinking).toBeUndefined()
  })

  it('套餐 → 兼容端点：同样落到官方国内站的 /api/anthropic', () => {
    const p = codingPlanProvider()
    applyZcodeChannel(p, 'plan')
    expect(applyZcodeChannel(p, 'anthropic')).toBe(true)
    expect(p.baseUrl).toBe('https://open.bigmodel.cn/api/anthropic')
    expect(p.api).toBe('anthropic-messages')
  })

  it('官方站点之间切通道不变站：国内站留在 bigmodel，国际站留在 api.z.ai', () => {
    const cn = codingPlanProvider()
    applyZcodeChannel(cn, 'anthropic')
    applyZcodeChannel(cn, 'standard')
    expect(cn.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')

    // 国际站的标准端点 ↔ 兼容端点之间切，不搬去国内站
    const intl = codingPlanProvider()
    intl.baseUrl = 'https://api.z.ai/api/coding/paas/v4'
    expect(applyZcodeChannel(intl, 'anthropic')).toBe(true)
    expect(intl.baseUrl).toBe('https://api.z.ai/api/anthropic')
    expect(applyZcodeChannel(intl, 'standard')).toBe(true)
    expect(intl.baseUrl).toBe('https://api.z.ai/api/coding/paas/v4')
  })

  it('套餐的国际路径（ultra-zai）切回时落 api.z.ai，国内 ultra 落 bigmodel', () => {
    const zai = codingPlanProvider()
    zai.baseUrl = 'https://zcode.z.ai/api/v1/ultra-zai/anthropic'
    expect(applyZcodeChannel(zai, 'anthropic')).toBe(true)
    expect(zai.baseUrl).toBe('https://api.z.ai/api/anthropic')

    const cn = codingPlanProvider()
    applyZcodeChannel(cn, 'plan')
    expect(applyZcodeChannel(cn, 'anthropic')).toBe(true)
    expect(cn.baseUrl).toBe('https://open.bigmodel.cn/api/anthropic')
  })

  it('从国际站 ultra 路径切回标准：沿用 api.z.ai，不搬回国内站', () => {
    const p = codingPlanProvider()
    p.baseUrl = 'https://zcode.z.ai/api/v1/ultra-zai/anthropic'
    expect(applyZcodeChannel(p, 'standard')).toBe(true)
    expect(p.baseUrl).toBe('https://api.z.ai/api/coding/paas/v4')
  })

  it('从本地转发器切回标准：loopback 不是官方站点，回落国内站', () => {
    const p = codingPlanProvider()
    p.baseUrl = 'http://127.0.0.1:48770/zhipu-coding-plan/anthropic'
    p.api = 'anthropic-messages'
    expect(applyZcodeChannel(p, 'standard')).toBe(true)
    expect(p.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
  })

  it('兼容端点与套餐通道都写 ZCode 标识头（思考档位一致）', () => {
    const a = codingPlanProvider()
    applyZcodeChannel(a, 'anthropic')
    expect(a.headers?.['x-zcode-agent']).toBe('glm')
    expect(a.models[0].thinking).toMatchObject({ mode: 'anthropic-adaptive' })

    const b = codingPlanProvider()
    applyZcodeChannel(b, 'plan')
    expect(b.headers?.['x-zcode-agent']).toBe('glm')
    expect(b.models[0].thinking).toMatchObject({ mode: 'anthropic-adaptive' })
  })

  it('同通道重复设置是无操作；无关端点与非法 URL 都不适用', () => {
    const p = codingPlanProvider()
    expect(applyZcodeChannel(p, 'standard')).toBe(false)
    applyZcodeChannel(p, 'plan')
    expect(applyZcodeChannel(p, 'plan')).toBe(false)

    const other = { ...codingPlanProvider(), baseUrl: 'https://relay.example.com/v1' }
    expect(applyZcodeChannel(other, 'plan')).toBe(false)
    expect(other.baseUrl).toBe('https://relay.example.com/v1')

    const broken = { ...codingPlanProvider(), baseUrl: 'not a url' }
    expect(applyZcodeChannel(broken, 'plan')).toBe(false)
    expect(broken.api).toBe('openai-completions')
  })

  it('端点优先于协议：Coding Plan 端点手改成 anthropic-messages 仍判 standard（可见可还原）', () => {
    const half = codingPlanProvider()
    half.api = 'anthropic-messages'
    expect(zhipuChannelOf(half)).toBe('standard')
    expect(supportsZcodeParity(half)).toBe(true)
    // 重选「标准端点」是无操作（已在该通道）
    expect(applyZcodeChannel(half, 'standard')).toBe(false)
  })

  it('手写带尾斜杠的 Anthropic 端点也能识别并切回', () => {
    const handEdited = codingPlanProvider()
    applyZcodeChannel(handEdited, 'anthropic')
    handEdited.baseUrl = 'https://open.bigmodel.cn/api/anthropic/'
    // 判不出端点会让下拉消失且无法切回，尾斜杠必须归一
    expect(zhipuChannelOf(handEdited)).toBe('anthropic')
    expect(supportsZcodeParity(handEdited)).toBe(true)
    expect(applyZcodeChannel(handEdited, 'standard')).toBe(true)
    expect(handEdited.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
  })
})
