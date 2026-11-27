/**
 * MCP 待应用表：回合进行中翻转开关时的排队记账。
 *
 * 这里只测表本身（去重 / 定向清理 / no-op 语义）；「空闲后如何应用」由工作台的
 * 轮询与源码契约测试覆盖。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearMcpApplyPending,
  markMcpApplyPending,
  pendingMcpApply,
  resetPendingMcpApply,
} from '@/services/omp/mcp-pending'

describe('MCP 待应用表', () => {
  beforeEach(() => resetPendingMcpApply())

  it('同一会话重复登记只留一项', () => {
    markMcpApplyPending('s1')
    markMcpApplyPending('s1')
    expect(Object.keys(pendingMcpApply.value)).toEqual(['s1'])
  })

  it('空白 taskId 不登记', () => {
    markMcpApplyPending('  ')
    expect(pendingMcpApply.value).toEqual({})
  })

  it('清理只删除指定会话', () => {
    markMcpApplyPending('s1')
    markMcpApplyPending('s2')
    clearMcpApplyPending('s1')
    expect(pendingMcpApply.value).toEqual({ s2: true })
  })

  it('清理不存在的键不换引用（避免多余触发轮询）', () => {
    const before = pendingMcpApply.value
    clearMcpApplyPending('missing')
    expect(pendingMcpApply.value).toBe(before)
  })
})
