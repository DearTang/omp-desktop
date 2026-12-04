import { beforeEach, describe, expect, it, vi } from 'vitest'
import { remoteControlled, remoteEnabled, startRemoteEnabledSync } from '@/services/omp/remote-flag'
import type { RemoteSnapshot } from '@/api/omp/types'

const mocks = vi.hoisted(() => ({
  listenChannel: vi.fn(),
  remoteSnapshot: vi.fn<() => Promise<RemoteSnapshot>>(),
  logWarn: vi.fn(),
}))

vi.mock('@/api/omp/bridge', () => ({ listenChannel: mocks.listenChannel }))
vi.mock('@/api/omp/commands', () => ({ remoteSnapshot: mocks.remoteSnapshot }))
vi.mock('@/services/logger', () => ({ logWarn: mocks.logWarn }))

function snapshot(enabled: boolean, phones: number): RemoteSnapshot {
  return { config: { enabled }, phones } as RemoteSnapshot
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

let status: (payload: Record<string, unknown>) => void
const unsubscribe = vi.fn()

beforeEach(() => {
  remoteEnabled.value = false
  remoteControlled.value = false
  mocks.listenChannel.mockReset().mockImplementation((_channel, handler) => {
    status = handler
    return unsubscribe
  })
  mocks.remoteSnapshot.mockReset()
  mocks.logWarn.mockReset()
  unsubscribe.mockReset()
})

describe('remoteEnabledSync', () => {
  it('先订阅再拉快照，同时写入 enabled 与 phones 并返回取消订阅', async () => {
    mocks.remoteSnapshot.mockResolvedValue(snapshot(true, 2))

    const stop = await startRemoteEnabledSync()

    expect(mocks.listenChannel).toHaveBeenCalledWith('remote://status', expect.any(Function))
    expect(mocks.listenChannel.mock.invocationCallOrder[0]).toBeLessThan(mocks.remoteSnapshot.mock.invocationCallOrder[0]!)
    expect(remoteEnabled.value).toBe(true)
    expect(remoteControlled.value).toBe(true)
    expect(stop).toBe(unsubscribe)
  })

  it('快照等待期间的新事件代数阻止旧快照覆盖', async () => {
    const gate = deferred<RemoteSnapshot>()
    mocks.remoteSnapshot.mockReturnValue(gate.promise)
    const starting = startRemoteEnabledSync()
    status({ config: { enabled: false }, phones: 0 })
    gate.resolve(snapshot(true, 3))

    const stop = await starting

    expect(remoteEnabled.value).toBe(false)
    expect(remoteControlled.value).toBe(false)
    expect(stop).toBe(unsubscribe)
  })
})
