import { describe, expect, it } from 'vitest'
import {
  normalizeRecordedSelector,
  sessionSpawnModelArgs,
  usableRecordedModel,
} from '@/services/omp/session-start-args'

/**
 * 撞名场景的真实目录快照：models.yml 的 `stepFun` 改成 `stepfun`（与内置同名）
 * 之后 `omp models --json` 的可用行——注意 provider 段是**小写**的规范写法，
 * 而 26 个历史会话文件里记的是 `stepFun/step-5-preview`。
 */
const CATALOG = [
  'stepfun/step-5-preview',
  'openrouter/inclusionai/ling-3.1-flash',
  'wu-gateway/deepseek-v4.1-flash',
  'zhipu-coding-plan/glm-5.3-flash',
]

describe('normalizeRecordedSelector', () => {
  it('大小写不一致时按目录归一（撞名修复的起点）', () => {
    expect(normalizeRecordedSelector('stepFun/step-5-preview', CATALOG)).toBe('stepfun/step-5-preview')
    expect(normalizeRecordedSelector('openRouter/inclusionai/ling-3.1-flash', CATALOG)).toBe(
      'openrouter/inclusionai/ling-3.1-flash',
    )
  })

  it('大小写一致时原样返回（不改变已有行为）', () => {
    expect(normalizeRecordedSelector('wu-gateway/deepseek-v4.1-flash', CATALOG)).toBe('wu-gateway/deepseek-v4.1-flash')
    expect(normalizeRecordedSelector('stepfun/step-5-preview', CATALOG)).toBe('stepfun/step-5-preview')
  })

  it('目录里没有（模型真被删/改名）：原样返回，交给失效回退', () => {
    expect(normalizeRecordedSelector('zcode-plan/glm-5.3-flash', CATALOG)).toBe('zcode-plan/glm-5.3-flash')
  })

  it('空串与空白串：返回空串', () => {
    expect(normalizeRecordedSelector('', CATALOG)).toBe('')
    expect(normalizeRecordedSelector('   ', CATALOG)).toBe('')
  })

  it('id 段也参与大小写比较（openrouter 的 id 带子路径）', () => {
    expect(normalizeRecordedSelector('openRouter/INCLUSIONAI/Ling-3.1-Flash', CATALOG)).toBe(
      'openrouter/inclusionai/ling-3.1-flash',
    )
  })

  it('空目录 = 「有记录值就当它可用」（对齐 workbench 回退分支的旧语义）', () => {
    // 旧代码：`known.size === 0 || known.has(recorded)` 才认为可用——空 catalog 时
    // 不否掉记录值。归一函数必须保持这一点，否则 catalog 未加载时撞名会话的回退
    // 会从「重试」降级成「提示用户去设置里挑模型」。
    expect(normalizeRecordedSelector('stepFun/step-5-preview', [])).toBe('stepFun/step-5-preview')
    expect(normalizeRecordedSelector('anything/at-all', [])).toBe('anything/at-all')
  })

  it('目录非空但查不到：原样返回（调用方据此判定「模型真失效」）', () => {
    // 与旧语义 `known.has(recorded)` 一致：目录加载了却没有这个选择器 → 不可用
    expect(normalizeRecordedSelector('zcode-plan/glm-5.3-flash', CATALOG)).toBe('zcode-plan/glm-5.3-flash')
  })
})

describe('sessionSpawnModelArgs — resume 撞名归一', () => {
  const base = { resumeId: '01a16309', defaultModel: '', defaultThinking: '' }

  it('记录值与目录大小写不一致：显式传归一后的选择器', () => {
    // 修前：不传 model → omp 抛 Could not restore model → exit 1 → 回退重开 → 弹提示
    expect(
      sessionSpawnModelArgs({ ...base, recordedModel: 'stepFun/step-5-preview', knownSelectors: CATALOG }),
    ).toEqual({ model: 'stepfun/step-5-preview' })
  })

  it('记录值与目录一致：也显式下发（命中目录就下发，不等启动失败再回退）', () => {
    // 撞名两行在目录里查得到、大小写也一致，但 omp 的 provider 索引大小写不敏感，
    // restore 时仍会撞成歧义。只要记录值命中目录就显式下发，不赌 restore 成功。
    expect(
      sessionSpawnModelArgs({ ...base, recordedModel: 'wu-gateway/deepseek-v4.1-flash', knownSelectors: CATALOG }),
    ).toEqual({ model: 'wu-gateway/deepseek-v4.1-flash' })
  })

  it('没有目录（catalog 未加载）：不猜，原样交给 omp 还原', () => {
    expect(
      sessionSpawnModelArgs({ ...base, recordedModel: 'stepFun/step-5-preview', knownSelectors: [] }),
    ).toEqual({})
    expect(sessionSpawnModelArgs({ ...base, recordedModel: 'stepFun/step-5-preview' })).toEqual({})
  })

  it('记录模型未知（会话文件没有 model_change）：不传 model', () => {
    expect(sessionSpawnModelArgs({ ...base, recordedModel: '', knownSelectors: CATALOG })).toEqual({})
  })

  it('forceModel 优先于撞名归一（自动切换登记是用户明确要求的改写）', () => {
    expect(
      sessionSpawnModelArgs({
        ...base,
        forceModel: 'minimax/MiniMax-M3.1-Flash',
        recordedModel: 'stepFun/step-5-preview',
        knownSelectors: CATALOG,
      }),
    ).toEqual({ model: 'minimax/MiniMax-M3.1-Flash' })
  })

  it('归一绝不带上全局默认（恢复会话带默认是历史 bug 的成因）', () => {
    expect(
      sessionSpawnModelArgs({
        ...base,
        defaultModel: 'zhipu-coding-plan/glm-5.3-flash',
        recordedModel: 'stepFun/step-5-preview',
        knownSelectors: CATALOG,
      }),
    ).toEqual({ model: 'stepfun/step-5-preview' })
  })

  it('新会话不受影响：仍按设置里的默认模型起步', () => {
    expect(
      sessionSpawnModelArgs({
        resumeId: '',
        defaultModel: 'zhipu-coding-plan/glm-5.3-flash',
        defaultThinking: 'high',
        recordedModel: 'stepFun/step-5-preview',
        knownSelectors: CATALOG,
      }),
    ).toEqual({ model: 'zhipu-coding-plan/glm-5.3-flash', thinking: 'high' })
  })

  it('归一时 thinking 仍不传：思考等级由会话文件还原', () => {
    const args = sessionSpawnModelArgs({
      ...base,
      defaultThinking: 'high',
      recordedModel: 'stepFun/step-5-preview',
      knownSelectors: CATALOG,
    })
    expect(args).not.toHaveProperty('thinking')
  })
})

describe('sessionSpawnModelArgs — 被禁用供应商', () => {
  const base = {
    resumeId: '01a16309',
    defaultModel: 'live/fallback',
    defaultThinking: '',
    disabledProviders: ['dead'],
  }

  it('记录模型所属供应商被禁用：显式改用可用默认模型，不省略 --model', () => {
    expect(
      sessionSpawnModelArgs({
        ...base,
        recordedModel: 'dead/model-x',
        knownSelectors: ['dead/model-x', 'live/fallback'],
      }),
    ).toEqual({ model: 'live/fallback' })
  })

  it('目录未加载时记录模型所属供应商被禁用：仍改用可用默认模型', () => {
    expect(
      sessionSpawnModelArgs({
        ...base,
        recordedModel: 'dead/model-x',
        knownSelectors: [],
      }),
    ).toEqual({ model: 'live/fallback' })
  })

  it('forceModel 被禁用时回退到可用的记录模型', () => {
    expect(
      sessionSpawnModelArgs({
        ...base,
        forceModel: 'dead/model-x',
        recordedModel: 'live/recorded',
        knownSelectors: ['live/recorded', 'live/fallback'],
      }),
    ).toEqual({ model: 'live/recorded' })
  })

  it('默认模型与记录模型都被禁用：不传 model，不把禁用值下发给 omp', () => {
    expect(
      sessionSpawnModelArgs({
        ...base,
        defaultModel: 'dead/fallback',
        recordedModel: 'dead/model-x',
        knownSelectors: ['dead/model-x', 'dead/fallback'],
      }),
    ).toEqual({})
  })

  it('新会话默认模型被禁用：不传 model', () => {
    expect(
      sessionSpawnModelArgs({
        resumeId: '',
        defaultModel: 'dead/model-x',
        defaultThinking: '',
        disabledProviders: ['dead'],
      }),
    ).toEqual({ model: undefined, thinking: undefined })
  })
})

/**
 * workbench 回退分支的 `usableRecordedModel`：与 `normalizeRecordedSelector` 的
 * 差别在「目录加载了却查不到」时返回**空串**（判定失效、不重试），而那个原样返回。
 */
describe('usableRecordedModel', () => {
  it('撞名：大小写不敏感命中，返回目录真实写法', () => {
    expect(usableRecordedModel('stepFun/step-5-preview', CATALOG)).toBe('stepfun/step-5-preview')
  })

  it('模型真失效：目录有数据但查不到 → 空串（不重试，提示用户挑模型）', () => {
    expect(usableRecordedModel('zcode-plan/glm-5.3-flash', CATALOG)).toBe('')
  })

  it('catalog 未加载：原样返回（宁可试一次，与旧语义一致）', () => {
    expect(usableRecordedModel('stepFun/step-5-preview', [])).toBe('stepFun/step-5-preview')
  })

  it('空记录值：空串', () => {
    expect(usableRecordedModel('', CATALOG)).toBe('')
  })

  it('大小写一致：原样返回（不改变既有行为）', () => {
    expect(usableRecordedModel('wu-gateway/deepseek-v4.1-flash', CATALOG)).toBe('wu-gateway/deepseek-v4.1-flash')
  })
})
