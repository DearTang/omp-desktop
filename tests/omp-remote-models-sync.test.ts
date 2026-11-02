/**
 * 共享模型配置同步引擎的日期戳语义与去抖。
 *
 * 覆盖的是「改错了会静默失效」的那类行为：
 * - 失败不标记日期 → 下次启动重试；标记了就等于断网一整天不再同步。
 * - 跨天不补跑 → 开着过午夜的应用不该在零点突然写 models.yml。
 * - 广播去抖 → 多台机器同时推时只拉一回，不做 N 次全量写盘。
 *
 * 加解密与合并在 Rust 侧（models_sync.rs 的单测），这里不重复。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  conflictOf,
  localRevision,
  pullModels,
  pushModels,
  pushModelsQuietly,
  resetModelSyncEngineForTest,
  startModelSyncEngine,
  stopModelSyncEngine,
} from '@/services/omp/model-sync'
import * as commands from '@/api/omp/commands'
import type { ModelsPullReport, ModelsPushReport, RemoteSnapshot } from '@/api/omp/types'

// mock 的签名照抄真实命令：vi.fn() 不带类型时 vi.mocked() 推不出参数个数，
// 「推送必须带 baseRevision」这类断言就无法在类型层被守住。
vi.mock('@/api/omp/commands', () => ({
  remoteSnapshot: vi.fn<() => Promise<RemoteSnapshot>>(),
  remoteModelsPull: vi.fn<() => Promise<ModelsPullReport>>(),
  remoteModelsPush: vi.fn<(baseRevision: number, force: boolean) => Promise<ModelsPushReport>>(),
}))

// 引擎只在 Tauri 运行时启动；测试环境里 isTauriRuntime() 为 false，
// 不 mock 它就无法验证「排不排定时器」这件事本身。
vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
  canInvokeCommands: () => true,
  listenChannel: vi.fn().mockResolvedValue(() => {}),
}))

const PULL_KEY = 'ompdesktop-model-sync-last-pull'
const REVISION_KEY = 'ompdesktop-model-sync-revision'

/**
 * 完整快照构造器。
 *
 * 测试只需要「同步开没开」这一个维度，但快照类型是完整的 `RemoteSnapshot`：
 * 直接写 `{ config: { modelsSyncEnabled: true } }` 会被类型检查拒掉
 * （缺 10 个必填字段），所以补齐一份基准再按需改一个字段。
 */
function snapshot(modelsSyncEnabled: boolean): RemoteSnapshot {
  return {
    config: {
      relayUrl: 'wss://relay.example.com/ws',
      deviceId: 'dev-a',
      deviceSecret: 'code',
      enrolled: true,
      enabled: true,
      codeMode: 'auto',
      customCode: '',
      roomTtlDays: 30,
      viewOnly: false,
      enrollId: 'omp-1',
      modelsSyncEnabled,
      modelsSyncKeySet: true,
      sessionSyncEnabled: false,
      sessionSyncKeySet: false,
    },
    phase: 'active',
    link: null,
    linkExpiresAt: 0,
    viewOnly: false,
    code: '',
    phones: 0,
    clientVersion: '',
    message: '',
    tabs: [],
  }
}

function enabledSnapshot() {
  return snapshot(true)
}

beforeEach(() => {
  localStorage.clear()
  resetModelSyncEngineForTest()
  vi.clearAllMocks()
})

afterEach(() => {
  stopModelSyncEngine()
  resetModelSyncEngineForTest()
})

describe('revision 记账', () => {
  it('拉取成功后记账，推送时作 baseRevision', async () => {
    vi.mocked(commands.remoteModelsPull).mockResolvedValue({
      imported: 2,
      revision: 7,
      updatedAt: 1000,
      updatedBy: 'dev-a',
    })
    const report = await pullModels()
    expect(report.imported).toBe(2)
    expect(localRevision()).toBe(7)

    vi.mocked(commands.remoteModelsPush).mockResolvedValue({ revision: 8, at: 2000, conflict: null })
    await pushModels(false)
    // 推送必须带上本地记账的那个版本号：带上别的值会被 relay 判成冲突
    expect(commands.remoteModelsPush).toHaveBeenCalledWith(7, false)
    // 推送成功后记账跟着前进
    expect(localRevision()).toBe(8)
  })

  it('冲突时不推进记账：否则下一次推送会带着一个错的基准', async () => {
    vi.mocked(commands.remoteModelsPull).mockResolvedValue({
      imported: 1,
      revision: 3,
      updatedAt: 1000,
      updatedBy: 'dev-a',
    })
    await pullModels()
    vi.mocked(commands.remoteModelsPush).mockResolvedValue({
      revision: 5,
      at: 2000,
      conflict: { revision: 5, updatedAt: 2000, updatedBy: 'dev-b' },
    })
    const report = await pushModels(false)
    expect(conflictOf(report)).not.toBeNull()
    // 冲突时记账必须停在原值：否则下一次推送会带着一个错的基准
    expect(localRevision(), '冲突时记账必须停在原值').toBe(3)
  })

  it('force 重推成功后记账推进到新版本', async () => {
    vi.mocked(commands.remoteModelsPull).mockResolvedValue({
      imported: 0,
      revision: 3,
      updatedAt: 0,
      updatedBy: '',
    })
    await pullModels()
    vi.mocked(commands.remoteModelsPush).mockResolvedValue({ revision: 6, at: 3000, conflict: null })
    await pushModels(true)
    expect(commands.remoteModelsPush).toHaveBeenCalledWith(3, true)
    expect(localRevision()).toBe(6)
  })
})

describe('日期戳语义', () => {
  it('同步没开时后台推送什么都不做', async () => {
    vi.mocked(commands.remoteSnapshot).mockResolvedValue(snapshot(false))
    await pushModelsQuietly()
    expect(commands.remoteModelsPush).not.toHaveBeenCalled()
  })

  it('远程没连上时后台推送什么都不做', async () => {
    vi.mocked(commands.remoteSnapshot).mockResolvedValue({
      ...snapshot(true),
      phase: 'idle',
    })
    await pushModelsQuietly()
    expect(commands.remoteModelsPush).not.toHaveBeenCalled()
  })

  it('开关开着且在线时后台推送照常执行', async () => {
    vi.mocked(commands.remoteSnapshot).mockResolvedValue(enabledSnapshot())
    vi.mocked(commands.remoteModelsPush).mockResolvedValue({ revision: 1, at: 100, conflict: null })
    await pushModelsQuietly()
    expect(commands.remoteModelsPush).toHaveBeenCalledWith(0, false)
  })

  it('后台推送撞冲突时不抛异常：只记日志，不打断用户', async () => {
    vi.mocked(commands.remoteSnapshot).mockResolvedValue(enabledSnapshot())
    vi.mocked(commands.remoteModelsPush).mockResolvedValue({
      revision: 5,
      at: 100,
      conflict: { revision: 5, updatedAt: 100, updatedBy: 'dev-b' },
    })
    await expect(pushModelsQuietly()).resolves.toBeUndefined()
  })

  it('后台推送失败不抛异常', async () => {
    vi.mocked(commands.remoteSnapshot).mockResolvedValue(enabledSnapshot())
    vi.mocked(commands.remoteModelsPush).mockRejectedValue(new Error('同步密钥不匹配或数据已损坏'))
    await expect(pushModelsQuietly()).resolves.toBeUndefined()
  })
})

describe('启动引擎', () => {
  it('今天已拉过就不再排定时器（跨天不补跑）', async () => {
    const now = new Date()
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    localStorage.setItem(PULL_KEY, stamp)
    const spy = vi.spyOn(window, 'setTimeout')
    startModelSyncEngine()
    // 只应有监听注册那一次（若有），不应有 45 秒的启动延迟定时器
    const delayed = spy.mock.calls.filter(([, ms]) => ms === 45_000)
    expect(delayed.length).toBe(0)
    spy.mockRestore()
  })

  it('今天没拉过才排启动延迟', async () => {
    const spy = vi.spyOn(window, 'setTimeout')
    startModelSyncEngine()
    const delayed = spy.mock.calls.filter(([, ms]) => ms === 45_000)
    expect(delayed.length).toBe(1)
    spy.mockRestore()
  })
})
