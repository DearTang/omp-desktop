/**
 * 页脚「资源占用」明细面板（AppPerfPanel）。
 *
 * 守三件事：
 * 1. **「各会话占用」分区存在**，行按占用降序、名称与用量左右分开；
 * 2. **会话标题取侧栏同一份来源**（用户改名后一致），取不到时回落到 tabId
 *    ——不能因为拿不到标题就整行空白，用户认不出是哪条会话；
 * 3. 面板抬头是「资源占用」（原先叫「本应用进程树」，与它现在承载的内容不符）。
 *
 * 口径（工作集 vs 提交量）的判据在 Rust 侧（src-tauri/src/perf.rs），那边有单测。
 */
import { describe, expect, it } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from '@/components/MyUI'
import AppPerfPanel from '@/layouts/components/AppPerfPanel.vue'
import type { AppPerfDaemonUnit, AppPerfSession } from '@/api/omp/types'

setupMyUII18n(i18n)

type PanelWrapper = VueWrapper<unknown>

interface PanelProps {
  sessions?: AppPerfSession[]
  daemonUnits?: AppPerfDaemonUnit[]
  daemonAvailable?: boolean
  sessionTitles?: Record<string, string>
}

function daemonUnit(overrides: Partial<AppPerfDaemonUnit> = {}): AppPerfDaemonUnit {
  return {
    id: 'lsp-1',
    kind: 'lsp',
    label: 'typescript-language-server',
    state: 'ready',
    scopeKind: 'project',
    scopeName: 'F:/demo',
    pids: [1234],
    workingSetBytes: 0,
    leases: 1,
    idleMs: 300_000,
    idleAt: null,
    idleOverdue: false,
    ...overrides,
  }
}

function session(overrides: Partial<AppPerfSession> = {}): AppPerfSession {
  return {
    tabId: 'tab-1',
    workingSetBytes: 1024 * 1024,
    commitBytes: 2 * 1024 * 1024,
    processCount: 3,
    ...overrides,
  }
}

function mountPanel(props: PanelProps = {}): PanelWrapper {
  return mount(AppPerfPanel, {
    props: {
      processCount: 12,
      workingSetBytes: 4 * 1024 * 1024 * 1024,
      commitBytes: 6 * 1024 * 1024 * 1024,
      categories: [
        { category: 'ui' as const, processCount: 2, workingSetBytes: 100 * 1024 * 1024 },
      ],
      top: [
        {
          name: 'bun.exe',
          workingSetBytes: 512 * 1024 * 1024,
          commitBytes: 0,
          category: 'engine' as const,
        },
      ],
      sessions: props.sessions ?? [],
      daemonUnits: props.daemonUnits,
      daemonAvailable: props.daemonAvailable,
      sessionTitles: props.sessionTitles,
    },
    global: { plugins: [i18n] },
  })
}

/** 取某个分组标题之后的行（按 DOM 顺序） */
function rowsAfter(wrapper: PanelWrapper, label: string): string[] {
  const labels = wrapper.findAll('.perf-panel-label')
  const index = labels.findIndex((node) => node.text() === label)
  if (index < 0) return []
  // 分组标题的下一个兄弟节点就是它的行容器
  const rows = labels[index].element.nextElementSibling
  if (!rows) return []
  return Array.from(rows.querySelectorAll('.perf-panel-row')).map((row) => {
    const name = row.querySelector('.perf-panel-name')?.textContent ?? ''
    const size = row.querySelector('.perf-panel-size')?.textContent ?? ''
    return `${name}|${size}`
  })
}

describe('资源占用面板', () => {
  it('抬头是「资源占用」而不是「本应用进程树」', () => {
    const wrapper = mountPanel()
    const head = wrapper.find('.perf-panel-title').text()
    expect(head).toContain('资源占用')
    expect(head).not.toContain('进程树')
    expect(wrapper.find('.perf-panel-total').text()).toBe('4 GB')
  })

  it('有会话时展示「各会话占用」分区，行按占用降序', () => {
    const wrapper = mountPanel({
      sessions: [
        session({ tabId: 'tab-a', workingSetBytes: 100 * 1024 * 1024 }),
        session({ tabId: 'tab-b', workingSetBytes: 900 * 1024 * 1024 }),
        session({ tabId: 'tab-c', workingSetBytes: 400 * 1024 * 1024 }),
      ],
    })
    const rows = rowsAfter(wrapper, '各会话占用')
    expect(rows).toEqual(['tab-b|900 MB', 'tab-c|400 MB', 'tab-a|100 MB'])
  })

  it('会话标题用侧栏那份（改名后一致），取不到时回落到 tabId', () => {
    const wrapper = mountPanel({
      sessions: [session({ tabId: 'tab-a' }), session({ tabId: 'tab-b' })],
      sessionTitles: { 'tab-a': '重构鉴权模块' },
    })
    const rows = rowsAfter(wrapper, '各会话占用')
    expect(rows[0]).toBe('重构鉴权模块|1 MB')
    // 取不到标题的那行不能是空白——用户得认得出是哪条会话
    expect(rows[1]).toBe('tab-b|1 MB')
  })

  it('没有在跑的会话时不显示该分区（不留空标题）', () => {
    const wrapper = mountPanel()
    const labels = wrapper.findAll('.perf-panel-label').map((node) => node.text())
    expect(labels).not.toContain('各会话占用')
  })

  it('会话多时只列前 10 条，避免面板撑出屏幕', () => {
    const sessions = Array.from({ length: 15 }, (_, index) =>
      session({ tabId: `tab-${index}`, workingSetBytes: (index + 1) * 1024 * 1024 }),
    )
    const wrapper = mountPanel({ sessions })
    expect(rowsAfter(wrapper, '各会话占用')).toHaveLength(10)
  })

  it('daemon 单元独立展示租约、作用域、内存与运行状态', () => {
    const wrapper = mountPanel({
      daemonUnits: [
        daemonUnit(),
        daemonUnit({ id: 'mcp-1', kind: 'mcp', label: 'mcp obsidian', leases: 0, workingSetBytes: 412 * 1024 * 1024 }),
      ],
    })
    const rows = rowsAfter(wrapper, 'omp 共享服务（不计入上方总量）')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('语言服务 · typescript-language-server')
    expect(rows[0]).toContain('1 个租约')
    expect(rows[0]).toContain('|ready')
    expect(rows[1]).toContain('412 MB')
    expect(wrapper.find('.perf-panel-row--daemon .perf-panel-name').attributes('title')).toBe('F:/demo · ready')
    expect(wrapper.find('.perf-panel-total').text()).toBe('4 GB')
  })

  it('daemon 单元超过空闲回收时限时告警，不把空闲策略重复叠加', () => {
    const wrapper = mountPanel({
      daemonUnits: [daemonUnit({ leases: 0, idleAt: 1, idleOverdue: true })],
    })
    const row = wrapper.find('.perf-panel-row--daemon')
    expect(row.text()).toContain('已超过 omp 空闲回收时限')
    expect(row.find('.is-overdue').exists()).toBe(true)
  })

  it('daemon 采集不可用时不展示旧单元', () => {
    const wrapper = mountPanel({ daemonUnits: [daemonUnit()], daemonAvailable: false })
    expect(wrapper.find('.perf-panel-row--daemon').exists()).toBe(false)
    expect(rowsAfter(wrapper, 'omp 共享服务（不计入上方总量）')).toEqual([])
  })

  it('性质分解与占用最大的进程两节都在', () => {
    const wrapper = mountPanel()
    const labels = wrapper.findAll('.perf-panel-label').map((node) => node.text())
    expect(labels).toContain('按性质分解')
    expect(labels).toContain('占用最大的进程')
  })
})
