import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as OmpCommands from '@/api/omp/commands'
import type * as OmpBridge from '@/api/omp/bridge'
import { usePluginUpdates } from '@/composables/usePluginUpdates'

/**
 * 市场插件更新检查：结论来自 `omp plugin upgrade --dry-run`（Rust
 * `plugin_check_updates`），前端不再自己比对市场清单的 version 字段——
 * 多数市场条目根本没写 version，旧实现比对结果恒为空。
 *
 * 静默语义：检查失败 / 市场刷新失败都不弹东西、不清空既有结果。
 *
 * composable 是模块级单例（与 useOmpHealth 同款）：没有重置入口，用例断言
 * 一律基于「进入本条时的状态」，避免执行顺序一变换就断言到别的状态。
 */
const commandMocks = vi.hoisted(() => ({
  checkPluginUpdates: vi.fn(),
  updatePluginMarketplace: vi.fn(),
  listPluginMarketplaces: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof OmpCommands>()
  return { ...actual, ...commandMocks }
})

// isTauriRuntime() 在浏览器测试环境为 false，composable 会走 preview 分支短路——
// 用 mock 把它钉成 true（vi.mock 提升到 import 之前，模块初始化时已生效）
vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof OmpBridge>()
  return { ...actual, isTauriRuntime: () => true, canInvokeCommands: () => true }
})

vi.mock('@/services/omp/plugin-markets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/plugin-markets')>()
  return { ...actual, addMissingRecommended: vi.fn(async () => ({ missing: 0, added: 0 })) }
})

const marketplaceOk = { ok: true, command: '', output: '', exitCode: 0, error: '' }

beforeEach(() => {
  localStorage.clear()
  commandMocks.checkPluginUpdates.mockReset()
  commandMocks.updatePluginMarketplace.mockReset()
  commandMocks.listPluginMarketplaces.mockReset()
  commandMocks.updatePluginMarketplace.mockResolvedValue(marketplaceOk)
})

describe('市场插件更新检查', () => {
  it('dry-run 报出待升级项时列入卡片，name 取 id 的 @ 前缀', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'old@market', name: 'old', current: '1.0.0', latest: '1.1.0' }],
      error: '',
    })

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'old@market', name: 'old', current: '1.0.0', latest: '1.1.0' },
    ])
    expect(usePluginUpdates().visible.value).toBe(true)
  })

  it('检查返回 error 时静默保留上一次结果，不清空也不弹提示', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'keep@market', name: 'keep', current: '1.0.0', latest: '1.1.0' }],
      error: '',
    })
    await usePluginUpdates().recheck()
    const before = usePluginUpdates().outdated.value
    expect(before).toHaveLength(1)

    commandMocks.checkPluginUpdates.mockResolvedValue({ updates: [], error: 'omp exited with code 1' })

    await expect(usePluginUpdates().recheck()).resolves.toBeUndefined()
    expect(usePluginUpdates().outdated.value).toEqual(before)
  })

  it('检查抛错时同保守：不抛给启动路径，结果保持原样', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'keep@market', name: 'keep', current: '1.0.0', latest: '1.1.0' }],
      error: '',
    })
    await usePluginUpdates().recheck()
    const before = usePluginUpdates().outdated.value

    commandMocks.checkPluginUpdates.mockRejectedValue(new Error('spawn failed'))

    await expect(usePluginUpdates().recheck()).resolves.toBeUndefined()
    expect(usePluginUpdates().outdated.value).toEqual(before)
  })

  /** 回归：市场刷新是 git clone 重活，失败不能连坐更新检查（旧实现在它失败时直接 return） */
  it('市场刷新失败不阻断本次更新检查', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'still@market', name: 'still', current: '2.0.0', latest: '2.1.0' }],
      error: '',
    })
    commandMocks.updatePluginMarketplace.mockResolvedValue({
      ok: false,
      command: '',
      output: '',
      exitCode: 1,
      error: 'EPERM: rename busy',
    })

    await usePluginUpdates().refreshMarketplaces()
    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'still@market', name: 'still', current: '2.0.0', latest: '2.1.0' },
    ])
  })
})
