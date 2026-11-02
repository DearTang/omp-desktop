/**
 * 页脚占用读数与「一键释放内存」的空闲候选口径。
 *
 * 守两件事：
 * 1. **只释放空闲会话** —— 正在流式输出 / 有工具在跑 / 有子代理在跑的会话一律不碰，
 *    结束它们会腰斩当前回合。
 * 2. **口径不许漂移** —— 主读数是**整棵进程树的工作集**（与任务管理器「内存」列
 *    同源），提交量作为对照一并带回但不作主读数；工作集不能当「释放成功」的判据
 *    （它能被 EmptyWorkingSet 压低而不释放任何真实内存：实测整树截断 2.9GB，
 *    提交量 4131MB→4131MB，代价是 3 秒 +52100 次缺页，正在跑的会话会卡顿）。
 *
 * 进程性质分解（界面 / 引擎 / MCP / 用户项目工具）的判据在 Rust 侧
 * （src-tauri/src/perf.rs），那边有对应单测。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { reactive } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import {
  disposeAllSessions,
  idleLiveSessions,
  registerSession,
} from '@/services/omp/session-registry'

// 采样命令的返回由这里喂：useAppPerf 是模块级单例，
// mock 必须在 import 被测模块之前挂好。
const snapshotMock = vi.hoisted(() => vi.fn())
vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, appPerfSnapshot: () => snapshotMock() }
})

function fakeSession(
  tabId: string,
  mutate: (state: ReturnType<typeof createTranscriptState>) => void = () => {},
): OmpSession {
  const state = reactive(createTranscriptState())
  mutate(state)
  let disposed = false
  const session = {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    onRuntimeRelease: undefined as ((reason: string) => void) | undefined,
    dispose: vi.fn(() => {
      disposed = true
      session.onRuntimeRelease?.('disposed')
    }),
  } as unknown as OmpSession
  return session
}

afterEach(() => {
  disposeAllSessions()
})

describe('idleLiveSessions（可释放候选）', () => {
  it('空闲且存活的会话进入候选', () => {
    registerSession(fakeSession('tab-idle'))
    expect(idleLiveSessions().map((item) => item.tabId)).toEqual(['tab-idle'])
  })

  it('正在流式输出的会话不进候选（结束它会腰斩当前回合）', () => {
    registerSession(fakeSession('tab-streaming', (state) => {
      state.status.streaming = true
    }))
    expect(idleLiveSessions()).toHaveLength(0)
  })

  it('有工具在跑的会话不进候选', () => {
    registerSession(fakeSession('tab-tool', (state) => {
      state.messages.push({
        id: 'm1',
        role: 'assistant',
        text: '',
        thinking: '',
        tools: [{ id: 't1', name: 'Bash', argsText: '', output: '', status: 'running' }],
        streaming: false,
      })
    }))
    expect(idleLiveSessions()).toHaveLength(0)
  })

  it('有子智能体在跑的会话不进候选', () => {
    registerSession(fakeSession('tab-sub', (state) => {
      state.subagents.push({ id: 'sub-1', index: 0, agent: 'scout', status: 'running', lastUpdate: Date.now() })
      // 子智能体活着就在发帧：帧流静默会被判死，帧流新鲜才是真在跑
      state.lastFrameAt = Date.now()
    }))
    expect(idleLiveSessions()).toHaveLength(0)
  })

  it('已退出的会话不进候选（进程都不在了，释放没有意义）', () => {
    registerSession(fakeSession('tab-exited', (state) => {
      state.status.exitCode = 0
    }))
    expect(idleLiveSessions()).toHaveLength(0)
  })

  it('候选按 tabId 排序，结果稳定可预期', () => {
    // 用 2 个会话而不是 3 个：live 上限是 2（每个 live runtime 是一整棵进程树），
    // 第 3 个注册进来会被 LRU 降级成 snapshot——而 snapshot 没有进程，
    // 本来就不该出现在「可释放」候选里。此处要验的是**排序**，不该被上限牵连。
    registerSession(fakeSession('tab-b'))
    registerSession(fakeSession('tab-a'))
    expect(idleLiveSessions().map((item) => item.tabId)).toEqual(['tab-a', 'tab-b'])
  })
})

describe('占用读数口径（源码契约）', () => {
  const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8')

  it('主读数取整棵树的工作集，提交量只作对照', () => {
    const source = read('src/composables/useAppPerf.ts')
    // 展示文本必须来自 workingSetBytes（与任务管理器「内存」列同源）
    expect(source).toContain('formatFileSize(workingSetBytes.value, 1)')
    // 提交量不得混进展示文本
    expect(source).not.toMatch(/memoryText[\s\S]{0,160}commitBytes/)
  })

  it('Rust 侧按性质分解进程，界面/引擎/MCP/用户项目工具四类齐备', () => {
    const source = read('src-tauri/src/perf.rs')
    for (const variant of ['Ui', 'Engine', 'Mcp', 'UserTool']) {
      expect(source).toContain(`${variant},`)
    }
  })
})

describe('占用轮询（useAppPerf）', () => {
  beforeEach(() => {
    snapshotMock.mockReset()
    vi.useFakeTimers()
    // useAppPerf 是模块级单例：上一条用例留下的「平台不支持」终态会污染下一条，
    // 重置模块注册表拿到干净的实例。
    vi.resetModules()
  })

  afterEach(() => {
    vi.useRealTimers()
  })
  it('连续 3 拍平台不支持才停轮询：单次 false 可能是采样异常', async () => {
    const { useAppPerf } = await import('@/composables/useAppPerf')
    const { mount } = await import('@vue/test-utils')
    const { defineComponent, h } = await import('vue')

    snapshotMock.mockResolvedValue({
      available: false,
      cpuPercent: null,
      workingSetBytes: 0,
      commitBytes: 0,
      processCount: 0,
      categories: [],
      top: [],
    })

    const Host = defineComponent({
      setup() {
        useAppPerf()
        return () => h('div')
      },
    })
    const wrapper = mount(Host)
    await flushPromises()
    expect(snapshotMock).toHaveBeenCalledTimes(1)

    // 第 1、2 拍还不够定性：仍在轮询
    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshotMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshotMock).toHaveBeenCalledTimes(3)

    // 第 3 拍（累计 streak=3）确认「平台不支持」：停掉定时器，不再有第 4 拍
    await vi.advanceTimersByTimeAsync(10_000)
    expect(snapshotMock).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })

  it('单拍 available=false 后恢复可用，读数继续更新（不锁死终态）', async () => {
    const { useAppPerf } = await import('@/composables/useAppPerf')
    const { mount } = await import('@vue/test-utils')
    const { defineComponent, h } = await import('vue')

    // 第一拍 false（采样异常），之后都 true
    snapshotMock
      .mockResolvedValueOnce({
        available: false,
        cpuPercent: null,
        workingSetBytes: 0,
        commitBytes: 0,
        processCount: 0,
        categories: [],
        top: [],
      })
      .mockResolvedValue({
        available: true,
        cpuPercent: 3,
        workingSetBytes: 1024,
        commitBytes: 2048,
        processCount: 2,
        categories: [],
        top: [],
      })

    const Host = defineComponent({
      setup() {
        useAppPerf()
        return () => h('div')
      },
    })
    const wrapper = mount(Host)
    await flushPromises()
    expect(snapshotMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshotMock).toHaveBeenCalledTimes(2)
    // 恢复后仍在轮询
    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshotMock).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })

  it('采样成功后把整树工作集写入回收闸门读数；平台不支持时清空', async () => {
    // 必须动态 import：本组用例靠 vi.resetModules() 重置模块级单例（静态导入会拿到旧实例）
    const { useAppPerf } = await import('@/composables/useAppPerf')
    const { recordAppWorkingSetBytes, appWorkingSetBytes, resetAppWorkingSetBytesForTest } = await import(
      '@/services/omp/memory-pressure'
    )
    const { mount } = await import('@vue/test-utils')
    const { defineComponent, h } = await import('vue')

    resetAppWorkingSetBytesForTest()
    snapshotMock.mockResolvedValue({
      available: true,
      cpuPercent: 3,
      workingSetBytes: 6 * 1024 ** 3,
      commitBytes: 8 * 1024 ** 3,
      processCount: 2,
      categories: [],
      top: [],
    })
    const Host = defineComponent({
      setup() {
        useAppPerf()
        return () => h('div')
      },
    })
    const wrapper = mount(Host)
    await flushPromises()
    expect(appWorkingSetBytes()).toBe(6 * 1024 ** 3)

    // 平台不支持 = 无证据：闸门必须看到 null，而不是 0 或上一拍的高值
    snapshotMock.mockResolvedValue({
      available: false,
      cpuPercent: null,
      workingSetBytes: 0,
      commitBytes: 0,
      processCount: 0,
      categories: [],
      top: [],
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(appWorkingSetBytes()).toBeNull()
    wrapper.unmount()
    recordAppWorkingSetBytes(1)
    resetAppWorkingSetBytesForTest()
  })

  it('平台支持时按 5 秒一拍继续轮询', async () => {
    const { useAppPerf } = await import('@/composables/useAppPerf')
    const { mount } = await import('@vue/test-utils')
    const { defineComponent, h } = await import('vue')

    snapshotMock.mockResolvedValue({
      available: true,
      cpuPercent: 3,
      workingSetBytes: 1024,
      commitBytes: 2048,
      processCount: 2,
      categories: [],
      top: [],
    })

    const Host = defineComponent({
      setup() {
        useAppPerf()
        return () => h('div')
      },
    })
    const wrapper = mount(Host)
    await flushPromises()
    expect(snapshotMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(snapshotMock).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})
