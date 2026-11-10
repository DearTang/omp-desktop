/**
 * 会话级 MCP 覆盖表（session-mcp-overrides，白名单语义）的契约。
 *
 * 这块逻辑决定「本会话允许加载哪些 MCP 服务器」，它一旦算错，最坏结果有两个方向：
 * - 该禁的没禁——**本该不加载的服务器被 spawn**（chrome-devtools 单份实测 1.2 GB /
 *   21 进程，且多会话抢同一 profile 时会互相报 "browser is already running"）；
 * - 该开的没开——用户在面板里点开的服务器重启后仍不加载，开关成了纯装饰。
 *
 * 最容易漂移的行为：
 * - 白名单与「本会话临时关闭」的优先级：临时关闭要能盖过白名单；
 * - 两个列表互斥：同一个名字不能既在 enabled 又在 disabled（减法会失效）；
 * - 键是 sessionId：重启铸新 tabId，靠会话 id 才能让覆盖跨重启存活。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import {
  discardSessionMcpOverrides,
  resolveSessionMcpAllowed,
  resetSessionMcpOverrides,
  sessionMcpOverrides,
  sessionUnlistedMcpServers,
  setSessionMcpAllowed,
} from '@/services/omp/session-mcp-overrides'

beforeEach(() => {
  resetSessionMcpOverrides()
})

describe('会话级 MCP 覆盖（白名单）', () => {
  it('没有覆盖时只下发白名单（默认空 = 一个都不加载）', () => {
    expect(resolveSessionMcpAllowed('s1', [])).toEqual([])
    expect(resolveSessionMcpAllowed('s1', ['dbx', 'chrome-devtools'])).toEqual(['dbx', 'chrome-devtools'])
  })

  it('空 sessionId（启动窗口期）按白名单起步', () => {
    setSessionMcpAllowed('', 'dbx', true)
    expect(resolveSessionMcpAllowed('', ['dbx'])).toEqual(['dbx'])
    expect(sessionMcpOverrides.value).toEqual({})
  })

  it('本会话临时打开能越过白名单（默认不加载的服务器按会话用）', () => {
    setSessionMcpAllowed('s1', 'dbx', true)
    expect(resolveSessionMcpAllowed('s1', [])).toEqual(['dbx'])
    // 另一个会话不受影响：这正是「临时打开」的语义
    expect(resolveSessionMcpAllowed('s2', [])).toEqual([])
  })

  it('本会话临时关闭能盖过白名单', () => {
    setSessionMcpAllowed('s1', 'obsidian', false)
    expect(resolveSessionMcpAllowed('s1', ['obsidian', 'dbx']).sort()).toEqual(['dbx'])
  })

  it('同名来回切换后两个列表互斥，最终状态只由最后一次决定', () => {
    setSessionMcpAllowed('s1', 'dbx', true)
    setSessionMcpAllowed('s1', 'dbx', false)
    setSessionMcpAllowed('s1', 'dbx', true)
    const entry = sessionMcpOverrides.value['s1']
    expect(entry.enabled).toEqual(['dbx'])
    expect(entry.disabled).toEqual([])
    expect(resolveSessionMcpAllowed('s1', [])).toEqual(['dbx'])
  })

  it('名字与 sessionId 去掉首尾空白，重复设值不堆积', () => {
    setSessionMcpAllowed(' s1 ', ' dbx ', true)
    setSessionMcpAllowed('s1', 'dbx', true)
    expect(sessionMcpOverrides.value['s1'].enabled).toEqual(['dbx'])
    expect(resolveSessionMcpAllowed('s1', [])).toEqual(['dbx'])
  })

  it('关闭会话时回收覆盖，重开回到白名单', () => {
    setSessionMcpAllowed('s1', 'dbx', true)
    expect(resolveSessionMcpAllowed('s1', [])).toEqual(['dbx'])
    discardSessionMcpOverrides('s1')
    expect(resolveSessionMcpAllowed('s1', [])).toEqual([])
    // 回收不存在的键是幂等的
    discardSessionMcpOverrides('s1')
    expect(sessionMcpOverrides.value).toEqual({})
  })
})

/**
 * 临时解禁（`unlisted`）与「本会话临时打开」（`enabled`）必须分开记。
 *
 * 混在一个列表里的后果：会话关闭时无法判断哪些条目要清理磁盘上的
 * `enabledServers` 名单——那是用户级共享字段，残留会让 CLI 也看到解禁。
 */
describe('会话级 MCP 临时解禁', () => {
  it('解禁的服务器计入允许集（否则 overlay 会把它剔掉）', () => {
    setSessionMcpAllowed('s1', 'codegraph', true, true)
    expect(resolveSessionMcpAllowed('s1', [])).toEqual(['codegraph'])
    expect(sessionUnlistedMcpServers('s1')).toEqual(['codegraph'])
  })

  it('解禁与临时打开分开记账：关闭时的清理范围只含前者', () => {
    setSessionMcpAllowed('s1', 'dbx', true)
    setSessionMcpAllowed('s1', 'codegraph', true, true)
    const entry = sessionMcpOverrides.value['s1']
    expect(entry.enabled).toEqual(['dbx'])
    expect(entry.unlisted).toEqual(['codegraph'])
    // 只清理解禁项；纯 overlay 打开的不碰磁盘
    expect(sessionUnlistedMcpServers('s1')).toEqual(['codegraph'])
  })

  it('关闭解禁项后从 unlisted 消失，不进 disabled（它本就没被全局加载）', () => {
    setSessionMcpAllowed('s1', 'codegraph', true, true)
    setSessionMcpAllowed('s1', 'codegraph', false, true)
    expect(sessionUnlistedMcpServers('s1')).toEqual([])
    expect(resolveSessionMcpAllowed('s1', [])).toEqual([])
  })

  it('同一个名字在解禁与打开之间切换不会同时留在两个列表', () => {
    setSessionMcpAllowed('s1', 'codegraph', true, true)
    setSessionMcpAllowed('s1', 'codegraph', true, false)
    const entry = sessionMcpOverrides.value['s1']
    expect(entry.unlisted).toEqual([])
    expect(entry.enabled).toEqual(['codegraph'])
  })

  it('临时关闭优先于解禁（减法仍然生效）', () => {
    setSessionMcpAllowed('s1', 'codegraph', true, true)
    setSessionMcpAllowed('s1', 'codegraph', false)
    expect(resolveSessionMcpAllowed('s1', [])).toEqual([])
    expect(sessionUnlistedMcpServers('s1')).toEqual([])
  })

  it('不存在的会话返回空解禁清单', () => {
    expect(sessionUnlistedMcpServers('ghost')).toEqual([])
  })
})
