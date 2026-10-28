/**
 * 「max_tokens 超上限」自动修复的纯函数层。
 *
 * 背景（线上实测）：模型配的 `maxTokens` 大于上游声明的输出上限时，omp 原样发出，
 * 每次请求都 400（`valid range of max_tokens is [1, 393216]`），与对话长短无关。
 * 修法是从报错里读出上界、改写 models.yml 里该模型的值。
 *
 * 这里只测纯函数（选择器拆分 / 落盘值 / 是否该动手）——
 * 真正的读写走 Tauri 命令，属于集成面，不在此文件桩里假装验证。
 */
import { describe, expect, it } from 'vitest'
import { repairValueFor, shouldRepair, splitSelector } from '@/services/omp/max-tokens-repair'

describe('splitSelector', () => {
  it('常规 provider/id 拆开', () => {
    expect(splitSelector('wu-gateway/deepseek-v4.1-flash')).toEqual({
      provider: 'wu-gateway',
      modelId: 'deepseek-v4.1-flash',
    })
  })

  it('只按第一个斜杠切 —— 模型 id 本身可能带斜杠', () => {
    expect(splitSelector('openrouter/anthropic/claude-sonnet-4-6')).toEqual({
      provider: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4-6',
    })
  })

  it('裸 id 视为无 provider（历史上 model 字段可能不带前缀）', () => {
    expect(splitSelector('deepseek-flash')).toEqual({ provider: '', modelId: 'deepseek-flash' })
  })

  it('空串 / 只有斜杠返回 null', () => {
    expect(splitSelector('')).toBeNull()
    expect(splitSelector('   ')).toBeNull()
  })
})

describe('repairValueFor', () => {
  it('按报文上界留一点余量（刚好等于上限可能仍被个别网关拒绝）', () => {
    expect(repairValueFor(393216)).toBe(385351)
    expect(repairValueFor(131072)).toBe(128450)
  })

  it('非法上界返回 0（调用方据此不动手）', () => {
    expect(repairValueFor(0)).toBe(0)
    expect(repairValueFor(-1)).toBe(0)
    expect(repairValueFor(Number.NaN)).toBe(0)
    expect(repairValueFor(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('极小上界仍至少为 1', () => {
    expect(repairValueFor(1)).toBe(1)
  })
})

describe('shouldRepair', () => {
  it('当前值超过上界才动手', () => {
    expect(shouldRepair(943718, 393216)).toBe(true)
    expect(shouldRepair(393217, 393216)).toBe(true)
  })

  it('当前值本来合法就不动 —— 不把用户已改对的值再压一遍', () => {
    expect(shouldRepair(131072, 393216)).toBe(false)
    expect(shouldRepair(393216, 393216)).toBe(false)
  })

  it('未设置（0）不触发，上界非法也不触发', () => {
    expect(shouldRepair(0, 393216)).toBe(false)
    expect(shouldRepair(943718, 0)).toBe(false)
    expect(shouldRepair(943718, Number.NaN)).toBe(false)
  })
})
