import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

const bridge = vi.hoisted(() => ({
  tauri: false,
  bridged: true,
  label: 'remote-main',
  invokeCommand: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<void>>(),
}))


vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => bridge.tauri,
  canInvokeCommands: () => bridge.bridged,
  getTauriWindowLabel: () => bridge.label,
  invokeCommand: bridge.invokeCommand,
}))

// 错误上报属于独立服务；本测试只验证日志行为，不启动网络调用。
vi.mock('@/services/omp/telemetry-errors', () => ({ reportTelemetryError: vi.fn() }))

const plugin = vi.hoisted(() => ({
  debug: vi.fn<(line: string) => Promise<void>>(),
  info: vi.fn<(line: string) => Promise<void>>(),
  warn: vi.fn<(line: string) => Promise<void>>(),
  error: vi.fn<(line: string) => Promise<void>>(),
}))
vi.mock('@tauri-apps/plugin-log', () => plugin)

let nativeWarn: MockInstance<typeof console.warn>
let nativeError: MockInstance<typeof console.error>
let nativeInfo: MockInstance<typeof console.info>

function resourceTarget(tag: string, url: string): Element {
  return { tagName: tag, getAttribute: (name: string) => name === 'href' || name === 'src' ? url : null } as unknown as Element
}

function remoteCalls(): Array<[string, Record<string, unknown>?]> {
  return bridge.invokeCommand.mock.calls.filter(([cmd]) => cmd === 'remote_client_log') as Array<[string, Record<string, unknown>?]>
}

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) await Promise.resolve()
}

function metadataPrefix(line: string): string {
  return line.match(/^(\[v:[^\]]+\]\[b:[^\]]+\]\[w:[^\]]+\]\[i:[^\]]+\])/)?.[1] ?? ''
}

beforeEach(() => {
  nativeWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  nativeError = vi.spyOn(console, 'error').mockImplementation(() => {})
  nativeInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.resetModules()
  vi.stubEnv('DEV', false)
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'))
  bridge.tauri = false
  bridge.bridged = true
  bridge.label = 'remote-main'
  bridge.invokeCommand.mockReset().mockResolvedValue(undefined)
  for (const fn of Object.values(plugin)) fn.mockReset().mockResolvedValue(undefined)
  nativeWarn.mockClear()
  nativeError.mockClear()
  nativeInfo.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('logger 元数据与全局错误采集', () => {
  it('每条日志带版本/构建/窗口/实例，并在总上限内截断', async () => {
    const { installLogger, logInfo, logWarn } = await import('@/services/logger')
    installLogger()
    logWarn('audit', `正文${'x'.repeat(3000)}`)
    logInfo('audit', `脱敏 authorization=abcdefghijklmnop`)

    const line = nativeInfo.mock.calls[0][0] as string
    const prefix = metadataPrefix(nativeInfo.mock.calls[0][0] as string)
    expect(line.length).toBeLessThanOrEqual(2000)
    expect((nativeWarn.mock.calls[0][0] as string).length).toBeLessThanOrEqual(2000)
    expect(nativeWarn.mock.calls[0][0]).not.toContain('x'.repeat(3000))
    expect(line).toMatch(/^\[v:[^\]]+\]\[b:[^\]]+\]\[w:[^\]]+\]\[i:[^\]]+\] \[audit\] 脱敏/)
    expect(prefix).toContain(`[v:${__APP_VERSION__}]`)
    expect(prefix).toContain('[b:test-')
    expect(prefix).toContain('[w:remote-main]')
    expect(line).toContain('<已遮罩>')
    expect(line).not.toContain('abcdefghijklmnop')
    expect(String(nativeWarn.mock.calls[0][0]).length).toBe(2000)

    logInfo('audit', '第二条')
    expect(nativeInfo).toHaveBeenCalledTimes(2)
    expect(metadataPrefix(nativeInfo.mock.calls[1][0] as string)).toBe(prefix)
    expect(remoteCalls()).toHaveLength(1)
    expect(console.info).toBe(nativeInfo)
  })

  it('截断边界上的凭据不会因先切正文而漏遮罩', async () => {
    const { installLogger, logInfo } = await import('@/services/logger')
    installLogger()
    const prefix = 'x'.repeat(1880)
    logInfo('audit', `${prefix} authorization=abcdefghijklmnop`)
    await settle()

    const line = String(nativeInfo.mock.calls[0][0])
    expect(line).toContain('<已遮罩>')
    expect(line).not.toContain('abcdefghij')
    expect(line.length).toBeLessThanOrEqual(2000)
  })

  it('资源错误记录 tag 与 URL，脚本异常保留 stack，CSP 违规单独采集', async () => {
    const { installLogger, flushLogWritesForTest } = await import('@/services/logger')
    installLogger()

    const img = document.createElement('img')
    img.setAttribute('src', 'https://cdn.example/broken.png')
    document.body.appendChild(img)
    // 真实浏览器中资源加载失败的 error 事件不冒泡，只能由 window 捕获阶段监听截获
    img.dispatchEvent(new Event('error', { bubbles: false }))
    img.remove()

    const resourceEvent = new Event('error')
    Object.defineProperty(resourceEvent, 'target', { value: resourceTarget('STYLE', 'https://cdn.example/app.css') })
    window.dispatchEvent(resourceEvent)

    const errorEvent = new ErrorEvent('error', { message: '脚本异常', filename: 'app.js', lineno: 9, colno: 4 })
    Object.defineProperty(errorEvent, 'error', { value: new Error('脚本 stack 标识') })
    window.dispatchEvent(errorEvent)

    const cspEvent = new Event('securitypolicyviolation')
    Object.assign(cspEvent, {
      effectiveDirective: 'script-src', blockedURI: 'https://blocked.example/x.js', disposition: 'enforce',
    })
    window.dispatchEvent(cspEvent)

    const errorLogs = nativeError.mock.calls.map(([line]) => String(line))
    expect(errorLogs[0]).toContain('[resource] 资源加载失败：img: https://cdn.example/broken.png')
    expect(errorLogs[1]).toContain('[resource] 资源加载失败：style: https://cdn.example/app.css')
    expect(errorLogs[2]).toContain('app.js:9:4')
    expect(errorLogs[2]).toContain('脚本 stack 标识')
    expect(errorLogs[3]).toContain('[csp] 内容安全策略违规')
    expect(errorLogs[3]).toContain('script-src')
    expect(errorLogs[3]).toContain('blocked.example')
    await flushLogWritesForTest()
  })

  it('捕获阶段忽略非资源子元素的 error 事件，不误报为 window 脚本异常', async () => {
    const { installLogger, flushLogWritesForTest } = await import('@/services/logger')
    installLogger()

    const div = document.createElement('div')
    document.body.appendChild(div)
    div.dispatchEvent(new Event('error', { bubbles: false }))
    div.remove()
    await flushLogWritesForTest()

    expect(nativeError).not.toHaveBeenCalled()
  })

  it('ResizeObserver 循环告警不落盘：它是浏览器良性提示', async () => {
    const { installLogger, flushLogWritesForTest } = await import('@/services/logger')
    installLogger()

    window.dispatchEvent(new ErrorEvent('error', {
      message: 'ResizeObserver loop completed with undelivered notifications.',
    }))
    await flushLogWritesForTest()

    expect(nativeError).not.toHaveBeenCalled()
  })

  it('console.log/info 不被接管', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { installLogger } = await import('@/services/logger')
    installLogger()
    console.info('保持原生')
    expect(info).toHaveBeenCalledWith('保持原生')
  })
})

describe('logger 远程回传与队列恢复', () => {
  it('仅回传 warn/error，上下文不含正文，同类错误 10 秒限流', async () => {
    const { installLogger, logInfo, logWarn, logError } = await import('@/services/logger')
    installLogger()
    logInfo('audit', '正文不可回传')
    logWarn('audit', '私密正文', { prompt: '私密 prompt' })
    logWarn('audit', '同类第二条')
    logError('audit', '不同级别')
    logWarn('other', '不同作用域')
    await settle()

    expect(remoteCalls()).toHaveLength(3)
    expect(bridge.invokeCommand.mock.calls).toHaveLength(3)
    for (const [, args] of remoteCalls()) {
      expect(args?.context).toEqual({
        scope: expect.any(String), appVersion: __APP_VERSION__, buildId: expect.any(String),
        window: 'remote-main', instance: expect.any(String),
      })
      expect(JSON.stringify(args?.context)).not.toMatch(/私密|prompt/)
    }

    vi.advanceTimersByTime(9_999)
    logWarn('audit', '仍未到限流窗口')
    await settle()
    expect(remoteCalls()).toHaveLength(3)
    vi.advanceTimersByTime(1)
    logWarn('audit', '窗口已过')
    await settle()
    expect(remoteCalls()).toHaveLength(4)
  })

  it('dev 预览只写 console，即使命令桥可用也不回传', async () => {
    vi.stubEnv('DEV', true)
    const { installLogger, logWarn } = await import('@/services/logger')
    installLogger()
    logWarn('audit', '仅预览')
    await settle()
    expect(nativeWarn).toHaveBeenCalled()
    expect(remoteCalls()).toHaveLength(0)
  })

  it('桌面插件队列溢出后每次成功排水都补报丢失数量', async () => {
    bridge.tauri = true
    plugin.warn.mockRejectedValue(new Error('磁盘暂不可用'))
    const { installLogger, logWarn, flushLogWritesForTest } = await import('@/services/logger')
    installLogger()
    for (let index = 0; index < 201; index += 1) logWarn('audit', `丢弃 ${index}`)
    await flushLogWritesForTest()
    expect(plugin.warn.mock.calls.length).toBeGreaterThan(0)
    expect(plugin.warn.mock.calls.some(([line]) => String(line).includes('日志队列溢出'))).toBe(false)

    plugin.warn.mockResolvedValue(undefined)
    logWarn('audit', '触发恢复排水')
    await flushLogWritesForTest()
    const lines = plugin.warn.mock.calls.map(([line]) => String(line))
    expect(lines.some((line) => line.includes('日志队列溢出，已丢弃'))).toBe(true)
    expect(lines.some((line) => line.includes('触发恢复排水'))).toBe(true)
  })

  it('远程首次失败入队，恢复后补排水且同一 entry 不重复发送', async () => {
    let reject = true
    bridge.invokeCommand.mockImplementation(async () => {
      if (reject) throw new Error('桌面离线')
    })
    const { installLogger, logWarn } = await import('@/services/logger')
    installLogger()
    logWarn('audit', '排队条目')
    await settle()
    expect(remoteCalls()).toHaveLength(1)
    expect(bridge.invokeCommand.mock.calls).toHaveLength(1)

    reject = false
    logWarn('other', '恢复触发')
    await settle()
    const queued = remoteCalls().filter(([, args]) => String(args?.message).includes('排队条目'))
    expect(queued).toHaveLength(2)
    expect(new Set(remoteCalls().slice(1).map(([, args]) => args?.message)).size).toBe(remoteCalls().length - 1)
  })

  it('远程排空后直接发送溢出摘要，失败保留丢失计数', async () => {
    const gate = Promise.withResolvers<void>()
    let first = true
    bridge.invokeCommand.mockImplementation(async (_cmd, args) => {
      if (first) {
        first = false
        await gate.promise
        return
      }
      if (String(args?.message).includes('远程日志队列溢出')) return
    })
    const { installLogger, logWarn } = await import('@/services/logger')
    installLogger()
    for (let index = 0; index < 201; index += 1) logWarn(`audit-${index}`, `丢弃 ${index}`)
    await settle()
    expect(remoteCalls()).toHaveLength(1)

    gate.resolve()
    for (let index = 0; index < 250; index += 1) await Promise.resolve()
    expect(remoteCalls().length).toBeGreaterThan(1)

    bridge.invokeCommand.mockResolvedValue(undefined)
    logWarn('other', '触发恢复排水')
    for (let index = 0; index < 250; index += 1) await Promise.resolve()
    expect(remoteCalls().at(-1)?.length).toBe(2)
  })

  it('远程持续失败每 100 次才向原生 console 提示一次', async () => {
    bridge.invokeCommand.mockRejectedValue(new Error('桌面离线'))
    const { installLogger, logWarn } = await import('@/services/logger')
    installLogger()
    for (let index = 0; index < 99; index += 1) {
      logWarn(`scope-${index}`, '持续失败')
      await settle()
    }
    expect(nativeError).toHaveBeenCalledTimes(0)

    logWarn('scope-100', '第 101 次失败')
    await settle()
    const hints = nativeError.mock.calls.filter(([line]) => String(line).includes('远程日志回传持续失败'))
    expect(hints).toHaveLength(1)
    expect(hints[0][0]).toContain('累计失败 100 次')
  })
})
