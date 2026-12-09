import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const bridge = vi.hoisted(() => ({
  tauri: true,
  bridged: true,
  label: 'main',
  invokeCommand: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<void>>(),
}))


vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => bridge.tauri,
  canInvokeCommands: () => bridge.bridged,
  getTauriWindowLabel: () => bridge.label,
  invokeCommand: bridge.invokeCommand,
}))

// 错误上报属于独立服务；本测试只验证日志聚合行为，不启动网络调用。
vi.mock('@/services/omp/telemetry-errors', () => ({ reportTelemetryError: vi.fn() }))

const plugin = vi.hoisted(() => ({
  debug: vi.fn<(line: string) => Promise<void>>(),
  info: vi.fn<(line: string) => Promise<void>>(),
  warn: vi.fn<(line: string) => Promise<void>>(),
  error: vi.fn<(line: string) => Promise<void>>(),
}))
vi.mock('@tauri-apps/plugin-log', () => plugin)

/** 落盘行（warn/error 走 plugin 的对应级别） */
function lines(fn: Mock<(line: string) => Promise<void>>): string[] {
  return fn.mock.calls.map(([line]) => line)
}

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'))
  bridge.tauri = true
  bridge.bridged = true
  bridge.label = 'main'
  bridge.invokeCommand.mockReset().mockResolvedValue(undefined)
  for (const fn of Object.values(plugin)) fn.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('logger 错误聚合', () => {
  it('窗口内同键只写首条，窗口结束后补一条带次数与首末时间的汇总', async () => {
    const { logWarn, flushLogAggregatesForTest, resetLogAggregatesForTest, flushLogWritesForTest } = await import('@/services/logger')
    resetLogAggregatesForTest()

    logWarn('transcript', 'ResizeObserver loop completed with undelivered notifications.')
    logWarn('transcript', 'ResizeObserver loop completed with undelivered notifications.')
    logWarn('transcript', 'ResizeObserver loop completed with undelivered notifications.')
    await flushLogWritesForTest()

    expect(lines(plugin.warn)).toHaveLength(1)
    expect(lines(plugin.warn)[0]).toContain('ResizeObserver loop')

    vi.setSystemTime(new Date('2026-12-03T00:00:31Z'))
    flushLogAggregatesForTest(Date.now())
    await flushLogWritesForTest()

    const all = lines(plugin.warn)
    expect(all).toHaveLength(2)
    const summary = all[1]!
    expect(summary).toContain('同类日志聚合')
    expect(summary).toContain('"count":3')
    expect(summary).toContain('"firstAt":"2026-12-03T00:00:00.000Z"')
    expect(summary).toContain('"lastAt":"2026-12-03T00:00:00.000Z"')
  })

  it('不同消息 / 不同级别互不合并，info 不参与聚合', async () => {
    const { logWarn, logError, logInfo, resetLogAggregatesForTest, flushLogWritesForTest } = await import('@/services/logger')
    resetLogAggregatesForTest()

    logWarn('a', '第一条')
    logWarn('a', '第二条')
    logError('a', '第一条')
    logInfo('a', '重复的信息')
    logInfo('a', '重复的信息')
    await flushLogWritesForTest()

    expect(lines(plugin.warn)).toHaveLength(2)
    expect(lines(plugin.error)).toHaveLength(1)
    expect(lines(plugin.info)).toHaveLength(2)
  })

  it('窗口过期后的同键重新按首条写入，并先结算旧窗口', async () => {
    const { logWarn, resetLogAggregatesForTest, flushLogWritesForTest } = await import('@/services/logger')
    resetLogAggregatesForTest()

    logWarn('a', '同一条')
    logWarn('a', '同一条')
    vi.setSystemTime(new Date('2026-12-03T00:01:00Z'))
    logWarn('a', '同一条')
    await flushLogWritesForTest()

    const all = lines(plugin.warn)
    // 首条 + 旧窗口汇总 + 新窗口首条
    expect(all).toHaveLength(3)
    expect(all[1]).toContain('同类日志聚合')
    expect(all[2]).toContain('同一条')
    expect(all[2]).not.toContain('同类日志聚合')
  })

  it('聚合键超过上限时淘汰最久未出现的条目', async () => {
    const { logWarn, resetLogAggregatesForTest, flushLogWritesForTest } = await import('@/services/logger')
    resetLogAggregatesForTest()

    logWarn('a', 'key-0')
    for (let index = 1; index < 70; index += 1) logWarn('a', `key-${index}`)
    await flushLogWritesForTest()
    expect(lines(plugin.warn)).toHaveLength(70)

    // key-0 已被淘汰：再次出现按新首条写入，而不是被窗口内去重挡掉
    logWarn('a', 'key-0')
    await flushLogWritesForTest()
    expect(lines(plugin.warn)).toHaveLength(71)
  })
})

describe('logger 视图上下文', () => {
  it('warn/error 自动并入上下文，且调用方字段优先', async () => {
    const { logWarn, registerLogContext, resetLogAggregatesForTest, flushLogWritesForTest } = await import('@/services/logger')
    resetLogAggregatesForTest()
    registerLogContext(() => ({ activeTab: 'wb-1', messages: 42, tabId: 'from-provider' }))

    logWarn('a', '带上下文', { tabId: 'from-caller', requestType: 'get_state' })
    await flushLogWritesForTest()

    const line = lines(plugin.warn)[0]!
    expect(line).toContain('"activeTab":"wb-1"')
    expect(line).toContain('"messages":42')
    expect(line).toContain('"tabId":"from-caller"')
    expect(line).not.toContain('from-provider')
    expect(line).toContain('"requestType":"get_state"')
  })

  it('上下文提供者抛错时日志照常落盘', async () => {
    const { logError, registerLogContext, resetLogAggregatesForTest, flushLogWritesForTest } = await import('@/services/logger')
    resetLogAggregatesForTest()
    registerLogContext(() => {
      throw new Error('context boom')
    })

    logError('a', '仍然要写', { requestId: 'r1' })
    await flushLogWritesForTest()

    expect(lines(plugin.error)).toHaveLength(1)
    expect(lines(plugin.error)[0]).toContain('仍然要写')
    expect(lines(plugin.error)[0]).toContain('"requestId":"r1"')
  })
})
