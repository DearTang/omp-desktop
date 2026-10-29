import { describe, expect, it } from 'vitest'
import { SESSION_INJECT_SOFT_LIMIT, sessionInjectSoftLimit } from '@/config/ompSettings'

/**
 * 会话注入软上限的判定回归。
 *
 * 背景：2026-10-29 起注入（人格 + 会话记忆 + 固定文案）改走 Rust 的文件通道，
 * Windows 命令行的 8191 上限不再是故障；但 system prompt 每轮请求都带全文，
 * 人格/记忆无限增长会悄悄拖慢每一轮。软上限只提示、不阻断——硬拦会把已有
 * 长内容的用户挡在会话外（正是这次事故的那类用户）。
 */
describe('sessionInjectSoftLimit', () => {
  it('未超限返回 null（含等于上限的边界：等于即合规）', () => {
    expect(sessionInjectSoftLimit(0)).toBeNull()
    expect(sessionInjectSoftLimit(1000)).toBeNull()
    expect(sessionInjectSoftLimit(SESSION_INJECT_SOFT_LIMIT)).toBeNull()
  })

  it('超过一字符即提示，并带上实测总量与上限（供 toast 文案展示）', () => {
    const result = sessionInjectSoftLimit(SESSION_INJECT_SOFT_LIMIT + 1)
    expect(result).toEqual({ total: SESSION_INJECT_SOFT_LIMIT + 1, limit: SESSION_INJECT_SOFT_LIMIT })
  })

  it('上限就是 20000：改动它是产品决策，别让测试静默跟着漂', () => {
    expect(SESSION_INJECT_SOFT_LIMIT).toBe(20000)
  })
})
