/**
 * 会话启动参数（模型 / 思考等级）契约。
 *
 * 实测（omp 18.10.3，2026-10-13）：
 * - 只 `--resume` → omp 从会话文件恢复该会话最后的模型与思考等级；
 * - `--resume` + `--model` / `--thinking` → 命令行值覆盖会话记录。
 *
 * 所以恢复历史会话时**不能**带全局默认（那正是「每次打开旧会话都变成默认模型」的成因），
 * 只有新会话与「会话模型已失效」重试才显式给。
 */
import { describe, expect, it } from 'vitest'
import { sessionSpawnModelArgs } from '@/services/omp/session-start-args'

describe('sessionSpawnModelArgs', () => {
  it('新会话：带上设置里的默认模型与思考等级', () => {
    expect(
      sessionSpawnModelArgs({ resumeId: undefined, defaultModel: 'zhipu/glm-5.3', defaultThinking: 'high' }),
    ).toEqual({ model: 'zhipu/glm-5.3', thinking: 'high' })
  })

  it('恢复历史会话：model 与 thinking 都不传（交给 omp 按会话记录还原）', () => {
    const args = sessionSpawnModelArgs({
      resumeId: '01a100cc-1b13-7000-b879-caeb59812544',
      defaultModel: 'minimax/MiniMax-M3',
      defaultThinking: 'high',
    })
    expect(args).toEqual({})
    expect(args).not.toHaveProperty('model')
    expect(args).not.toHaveProperty('thinking')
  })

  it('会话模型已失效的重试：只覆盖 model，思考等级仍由会话恢复', () => {
    expect(
      sessionSpawnModelArgs({
        resumeId: '01a100cc',
        defaultModel: 'minimax/MiniMax-M3',
        defaultThinking: 'high',
        forceModel: 'zhipu-coding-plan/glm-5.3',
      }),
    ).toEqual({ model: 'zhipu-coding-plan/glm-5.3' })
  })

  it('默认模型为空时新会话不传该 flag（交给 omp 自己挑），不落成空串', () => {
    expect(sessionSpawnModelArgs({ resumeId: undefined, defaultModel: '', defaultThinking: 'medium' })).toEqual({
      model: undefined,
      thinking: 'medium',
    })
  })

  it('默认思考等级为空时同样省略（老配置可能没设过）', () => {
    expect(sessionSpawnModelArgs({ resumeId: undefined, defaultModel: 'a/b', defaultThinking: '' })).toEqual({
      model: 'a/b',
      thinking: undefined,
    })
  })

  it('forceModel 为空串（默认模型也没配）时仍不传 model，让 omp 自己兜底', () => {
    const args = sessionSpawnModelArgs({
      resumeId: '01a100cc',
      defaultModel: '',
      defaultThinking: 'high',
      forceModel: undefined,
    })
    expect(args).toEqual({})
  })

  // 2026-10-30 回归：自定义 provider `stepFun` 与内置 `stepfun` 撞名时，
  // 会话记录的 `stepFun/step-5-preview` 在目录里大小写**一致**、也确实存在，
  // 但 omp 的 restore 路径（provider 索引按 toLowerCase 归键 → 两行撞成歧义）
  // 必抛 `Could not restore model` 并 exit 1。CLI 的 --model 路径能挑到有鉴权
  // 那行，所以只要记录值命中目录就显式下发，不等启动失败后再回退。
  it('撞名场景（记录值与目录大小写一致）：resume 也显式下发 --model', () => {
    expect(
      sessionSpawnModelArgs({
        resumeId: '01a100cc',
        defaultModel: 'zhipu-coding-plan/glm-5.3-flash',
        defaultThinking: 'high',
        recordedModel: 'stepFun/step-5-preview',
        knownSelectors: ['stepFun/step-5-preview', 'zhipu-coding-plan/glm-5.3-flash'],
      }),
    ).toEqual({ model: 'stepFun/step-5-preview' })
  })

  it('记录值与目录大小写不一致：归一成目录真实写法后下发', () => {
    expect(
      sessionSpawnModelArgs({
        resumeId: '01a100cc',
        defaultModel: '',
        defaultThinking: 'high',
        recordedModel: 'stepFun/step-5-preview',
        knownSelectors: ['stepfun/step-5-preview'],
      }),
    ).toEqual({ model: 'stepfun/step-5-preview' })
  })

  it('目录为空（尚未加载）时不下发 --model：冷启动语义不变，交给 omp 还原', () => {
    const args = sessionSpawnModelArgs({
      resumeId: '01a100cc',
      defaultModel: 'zhipu-coding-plan/glm-5.3-flash',
      defaultThinking: 'high',
      recordedModel: 'stepFun/step-5-preview',
      knownSelectors: [],
    })
    expect(args).toEqual({})
  })

  it('记录模型不在目录里（真被删/改名）：不下发，交给既有失效回退', () => {
    const args = sessionSpawnModelArgs({
      resumeId: '01a100cc',
      defaultModel: 'zhipu-coding-plan/glm-5.3-flash',
      defaultThinking: 'high',
      recordedModel: 'gone-provider/gone-model',
      knownSelectors: ['stepFun/step-5-preview', 'zhipu-coding-plan/glm-5.3-flash'],
    })
    expect(args).toEqual({})
  })
})
