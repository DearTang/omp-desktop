import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as OmpCommands from '@/api/omp/commands'
import { usePluginUpdates } from '@/composables/usePluginUpdates'

/**
 * 插件更新检查分两条来源：
 * - 市场插件：结论来自 `omp plugin upgrade --dry-run`（Rust `plugin_check_updates`），
 *   前端不再自己比对市场清单的 version 字段——多数市场条目根本没写 version，
 *   旧实现比对结果恒为空。
 * - npm 插件：omp 的 dry-run **只覆盖市场插件**（实测输出恒为「All marketplace
 *   plugins are up to date」），npm 侧只能自己查 registry 比对版本。
 *
 * 静默语义：检查失败 / 市场刷新失败都不弹东西、不清空既有结果，且两类来源
 * 互不连坐（一边失败不动另一边）。
 *
 * composable 是模块级单例（与 useOmpHealth 同款）：没有重置入口，用例断言
 * 一律基于「进入本条时的状态」，避免执行顺序一变换就断言到别的状态。
 */
const commandMocks = vi.hoisted(() => ({
  checkPluginUpdates: vi.fn(),
  updatePluginMarketplace: vi.fn(),
  listPluginMarketplaces: vi.fn(),
  listPlugins: vi.fn(),
}))

const npmMarketMocks = vi.hoisted(() => ({
  npmLatestVersions: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof OmpCommands>()
  return { ...actual, ...commandMocks }
})

vi.mock('@/services/omp/npm-market', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/npm-market')>()
  return { ...actual, ...npmMarketMocks }
})

// 命令层可用性：composable 用 canInvokeCommands() 判定是否真的去检查
// （浏览器预览没有命令层，远程端经命令桥有）。测试环境两者都没有，钉成 true。
vi.mock('@/api/omp/web-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/web-bridge')>()
  return { ...actual, canInvokeCommands: () => true }
})

vi.mock('@/services/omp/plugin-markets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/plugin-markets')>()
  return { ...actual, addMissingRecommended: vi.fn(async () => ({ missing: 0, added: 0 })) }
})

const marketplaceOk = { ok: true, command: '', output: '', exitCode: 0, error: '' }

function npmEntry(name: string, version: string) {
  return {
    name,
    version,
    path: `C:/plugins/node_modules/${name}`,
    description: '',
    enabled: true,
    enabledFeatures: [],
    availableFeatures: [],
    extensionCount: 0,
    skillCount: 0,
    skillRoots: [],
  }
}

beforeEach(() => {
  localStorage.clear()
  commandMocks.checkPluginUpdates.mockReset()
  commandMocks.updatePluginMarketplace.mockReset()
  commandMocks.listPluginMarketplaces.mockReset()
  commandMocks.listPlugins.mockReset()
  npmMarketMocks.npmLatestVersions.mockReset()
  commandMocks.updatePluginMarketplace.mockResolvedValue(marketplaceOk)
  // 默认：没有 npm 插件、市场检查无更新
  commandMocks.checkPluginUpdates.mockResolvedValue({ updates: [], error: '' })
  commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })
  npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map())
})

describe('市场插件更新检查', () => {
  it('dry-run 报出待升级项时列入卡片，name 取 id 的 @ 前缀', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'old@market', name: 'old', current: '1.0.0', latest: '1.1.0' }],
      error: '',
    })

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'old@market', name: 'old', current: '1.0.0', latest: '1.1.0', source: 'market' },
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
      { id: 'still@market', name: 'still', current: '2.0.0', latest: '2.1.0', source: 'market' },
    ])
  })
})

describe('npm 插件更新检查', () => {
  it('registry 上版本更新时列入待更新清单', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('old-pkg', '1.0.0')],
      marketplace: [],
      error: '',
    })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map([['old-pkg', '1.2.0']]))

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'old-pkg', name: 'old-pkg', current: '1.0.0', latest: '1.2.0', source: 'npm' },
    ])
  })

  it('版本相同时不进清单：没有更新的插件不该被提示可升级', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('same-pkg', '1.0.0')],
      marketplace: [],
      error: '',
    })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map([['same-pkg', '1.0.0']]))

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([])
    expect(usePluginUpdates().visible.value).toBe(false)
  })

  it('registry 查不到该包时跳过，不当成有更新（未发布到 npm 的本地包）', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('local-pkg', '0.1.0')],
      marketplace: [],
      error: '',
    })
    // registry 404 / 网络失败：包名不在结果里
    npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map())

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([])
  })

  it('registry 查询失败时静默保留上一次结果，不抛给启动路径', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('pkg', '1.0.0')],
      marketplace: [],
      error: '',
    })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map([['pkg', '1.5.0']]))
    await usePluginUpdates().recheck()
    const before = usePluginUpdates().outdated.value
    expect(before).toHaveLength(1)

    npmMarketMocks.npmLatestVersions.mockRejectedValue(new Error('registry unreachable'))

    await expect(usePluginUpdates().recheck()).resolves.toBeUndefined()
    expect(usePluginUpdates().outdated.value).toEqual(before)
  })

  /** 回归：npm 插件被卸载后，失败路径保留的旧结果不该把它算成待更新 */
  it('npm 插件已卸载时不再列为待更新', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('gone-pkg', '1.0.0')],
      marketplace: [],
      error: '',
    })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map([['gone-pkg', '1.5.0']]))
    await usePluginUpdates().recheck()
    expect(
      usePluginUpdates().outdated.value.filter((item) => item.source === 'npm'),
    ).toHaveLength(1)

    // 卸载后再查：列表里没有它了，就不该再提示升级
    commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value.filter((item) => item.source === 'npm')).toEqual([])
  })

  /** 两类来源互不连坐：npm 侧挂了不能把市场结论冲掉 */
  it('npm 检查失败不影响市场插件的结论', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'mkt@market', name: 'mkt', current: '1.0.0', latest: '1.1.0' }],
      error: '',
    })
    commandMocks.listPlugins.mockRejectedValue(new Error('omp unavailable'))
    // 单例状态跨用例留存：npm 侧的失败语义是「保留上一次结果」，
    // 这里只断言市场那半没被冲掉，不对 npm 那半做全等断言。
    const before = usePluginUpdates().outdated.value

    await usePluginUpdates().recheck()

    const after = usePluginUpdates().outdated.value
    expect(after.filter((item) => item.source === 'market')).toEqual([
      { id: 'mkt@market', name: 'mkt', current: '1.0.0', latest: '1.1.0', source: 'market' },
    ])
    expect(after.filter((item) => item.source === 'npm')).toEqual(
      before.filter((item) => item.source === 'npm'),
    )
  })
})
