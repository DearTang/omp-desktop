/**
 * 运行态账本收集：与 index 帧的 `sidebar` 解耦。
 *
 * 真实故障是 relay 没转发 sidebar → 远程端 `applySidebar` 整段不执行 →
 * 运行态从不注入 → 侧栏一个点都没有，但界面不报错。所以这层必须能单独跑通。
 */
import { describe, expect, it } from 'vitest'
import { runStatesOf } from '@/mobile/tab-run-states'

describe('runStatesOf', () => {
  it('按键收集：键是侧栏行 id（会话文件 id）', () => {
    expect(
      runStatesOf([
        { sessionId: 'sess-1', runState: 'running' },
        { sessionId: 'sess-2', runState: 'failed' },
      ]),
    ).toEqual({ 'sess-1': 'running', 'sess-2': 'failed' })
  })

  it('空串运行态不进表：否则会把桌面端未提供的条目挤掉', () => {
    expect(runStatesOf([{ sessionId: 'sess-1', runState: '' }])).toEqual({})
  })

  it('缺 sessionId 的条目跳过：没有键就没有可回落的侧栏行', () => {
    expect(runStatesOf([{ sessionId: '', runState: 'running' }])).toEqual({})
  })

  it('空列表给空表：状态点全灭与脏数据无关，是这一路本身没数据', () => {
    expect(runStatesOf([])).toEqual({})
  })
})
