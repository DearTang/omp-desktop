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
})
