import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const get = vi.hoisted(() => vi.fn())
const set = vi.hoisted(() => vi.fn())
const acknowledge = vi.hoisted(() => vi.fn())
const runtime = vi.hoisted(() => ({ tauri: true }))
vi.mock('@/api/omp/commands', () => ({
  telemetryGet: get,
  telemetrySet: set,
  telemetryAcknowledge: acknowledge,
}))
vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => runtime.tauri }))

const snapshot = {
  enabled: true,
  configured: false,
  locked: false,
  installationId: 'install-id',
  pending: 0,
  lastSentAt: 0,
  lastError: '',
}

beforeEach(() => {
  vi.resetModules()
  runtime.tauri = true
  get.mockReset().mockResolvedValue({ ...snapshot })
  set.mockReset().mockResolvedValue({ ...snapshot, enabled: false })
  acknowledge.mockReset().mockResolvedValue({ ...snapshot, consentRequired: false })
})

afterEach(() => vi.unstubAllEnvs())

describe('useTelemetry 一次性决策', () => {
  it('旧状态缺 consentRequired 按未读处理，默认 enabled 仍为 true', async () => {
    // 动态加载用于隔离单例状态，避免测试间复用模块缓存。
    const { useTelemetry } = await import('@/composables/useTelemetry')
    const telemetry = useTelemetry()
    await telemetry.load()
    expect(telemetry.status.value?.consentRequired).toBe(true)
    expect(telemetry.status.value?.enabled).toBe(true)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('同意只在确认命令成功后清除待确认状态', async () => {
    // 动态加载用于隔离单例状态，避免测试间复用模块缓存。
    const { useTelemetry } = await import('@/composables/useTelemetry')
    const telemetry = useTelemetry()
    await telemetry.load()
    acknowledge.mockResolvedValueOnce({ ...snapshot, consentRequired: false })
    expect(await telemetry.acknowledge(true)).toBe(true)
    expect(acknowledge).toHaveBeenCalledWith(true)
    expect(telemetry.status.value?.consentRequired).toBe(false)
  })

  it('保存失败不改变状态，首次说明可重试', async () => {
    // 动态加载用于隔离单例状态，避免测试间复用模块缓存。
    const { useTelemetry } = await import('@/composables/useTelemetry')
    const telemetry = useTelemetry()
    await telemetry.load()
    acknowledge.mockRejectedValueOnce(new Error('cannot save'))
    expect(await telemetry.acknowledge(false)).toBe(false)
    expect(telemetry.status.value?.consentRequired).toBe(true)
    expect(telemetry.status.value?.enabled).toBe(true)
    expect(telemetry.errorText.value).toBe('cannot save')
    expect(await telemetry.acknowledge(false)).toBe(true)
    expect(telemetry.status.value?.consentRequired).toBe(false)
  })

  it('设置开关也清除已读状态；并发保存只提交一次', async () => {
    // 动态加载用于隔离单例状态，避免测试间复用模块缓存。
    const { useTelemetry } = await import('@/composables/useTelemetry')
    const telemetry = useTelemetry()
    await telemetry.load()
    const pending = Promise.withResolvers<typeof snapshot & { consentRequired: boolean }>()
    set.mockReturnValueOnce(pending.promise)
    const first = telemetry.set(false)
    const second = telemetry.set(true)
    pending.resolve({ ...snapshot, enabled: false, consentRequired: false })
    await Promise.all([first, second])
    await flushPromises()
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(false)
    expect(telemetry.status.value?.consentRequired).toBe(false)
  })

  it('测试版本强制开启时拦截关闭请求，不调用后端关闭接口', async () => {
    get.mockResolvedValueOnce({ ...snapshot, consentRequired: false, mandatory: true })
    // 动态加载用于隔离单例状态，避免测试间复用模块缓存。
    const { useTelemetry } = await import('@/composables/useTelemetry')
    const telemetry = useTelemetry()
    await telemetry.load()
    expect(telemetry.status.value?.mandatory).toBe(true)
    expect(await telemetry.set(false)).toBe(false)
    expect(set).not.toHaveBeenCalled()
    expect(telemetry.status.value?.enabled).toBe(true)
  })

  it('远程生产 Web 不调用遥测读取', async () => {
    runtime.tauri = false
    vi.stubEnv('DEV', false)
    // 动态加载用于隔离单例状态，避免测试间复用模块缓存。
    const { useTelemetry } = await import('@/composables/useTelemetry')
    const telemetry = useTelemetry()
    await telemetry.load()
    expect(get).not.toHaveBeenCalled()
    expect(telemetry.ready.value).toBe(true)
  })
})
