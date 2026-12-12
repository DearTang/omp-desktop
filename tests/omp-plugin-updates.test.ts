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
  upgradePlugins: vi.fn(),
  skillSecurityState: vi.fn(),
  scanPluginSkills: vi.fn(),
}))

const npmMarketMocks = vi.hoisted(() => ({
  npmLatestVersions: vi.fn(),
}))

const uiMocks = vi.hoisted(() => ({
  toast: vi.fn(),
  notify: vi.fn(),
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

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, toast: uiMocks.toast, notify: uiMocks.notify }
})

const marketplaceOk = { ok: true, command: '', output: '', exitCode: 0, error: '' }

function npmEntry(
  name: string,
  version: string,
  overrides: { isLinked?: boolean; managedBy?: string } = {},
) {
  return {
    name,
    version,
    path: `C:/plugins/node_modules/${name}`,
    isLinked: overrides.isLinked ?? false,
    managedBy: overrides.managedBy ?? '',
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
  commandMocks.upgradePlugins.mockReset()
  commandMocks.skillSecurityState.mockReset()
  commandMocks.scanPluginSkills.mockReset()
  uiMocks.toast.mockReset()
  uiMocks.notify.mockReset()
  commandMocks.updatePluginMarketplace.mockResolvedValue(marketplaceOk)
  // 默认：没有 npm 插件、市场检查无更新
  commandMocks.checkPluginUpdates.mockResolvedValue({ updates: [], error: '' })
  commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })
  npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map())
  commandMocks.upgradePlugins.mockResolvedValue({ ok: true, command: '', output: '', exitCode: 0, error: '' })
  commandMocks.skillSecurityState.mockResolvedValue({ records: [], blacklist: [], installed: [] })
  commandMocks.scanPluginSkills.mockResolvedValue({ status: 'clean', quarantined: [] })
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

  it('本地链接与应用内置插件不进入普通升级清单', async () => {
    commandMocks.listPlugins.mockResolvedValue({
      npm: [
        npmEntry('linked-pkg', '1.0.0', { isLinked: true }),
        npmEntry('@quintinshaw/pi-dynamic-workflows', '3.16.0', {
          isLinked: true,
          managedBy: 'ompDesktop',
        }),
        npmEntry('normal-pkg', '1.0.0'),
      ],
      marketplace: [],
      error: '',
    })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(
      new Map([
        ['linked-pkg', '2.0.0'],
        ['@quintinshaw/pi-dynamic-workflows', '9.0.0'],
        ['normal-pkg', '1.1.0'],
      ]),
    )

    await usePluginUpdates().recheck()

    expect(npmMarketMocks.npmLatestVersions).toHaveBeenCalledWith(['normal-pkg'])
    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'normal-pkg', name: 'normal-pkg', current: '1.0.0', latest: '1.1.0', source: 'npm' },
    ])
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

/** 卡片「更新」与面板「升级全部」共用的执行路径 */
describe('升级全部待更新插件', () => {
  /** 塞入两类待更新项（composable 是单例，直接经一次 recheck 构造） */
  async function seedOutdated(): Promise<void> {
    commandMocks.checkPluginUpdates.mockResolvedValue({
      updates: [{ id: 'mkt@market', name: 'mkt', current: '1.0.0', latest: '1.1.0' }],
      error: '',
    })
    commandMocks.listPlugins.mockResolvedValue({
      npm: [npmEntry('pkg-a', '1.0.0'), npmEntry('pkg-b', '2.0.0')],
      marketplace: [],
      error: '',
    })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(
      new Map([
        ['pkg-a', '1.3.0'],
        ['pkg-b', '2.5.0'],
      ]),
    )
    await usePluginUpdates().recheck()
  }

  it('市场插件走一条无参命令，npm 插件逐个指定包名', async () => {
    await seedOutdated()
    // 升级后重查：清单收敛为空，卡片据此消失
    commandMocks.checkPluginUpdates.mockResolvedValue({ updates: [], error: '' })
    commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })
    npmMarketMocks.npmLatestVersions.mockResolvedValue(new Map())

    const result = await usePluginUpdates().upgradeAll('test/model')

    const calls = commandMocks.upgradePlugins.mock.calls.map((args) => args[0])
    expect(calls).toContain(undefined)
    expect(calls).toContain('pkg-a')
    expect(calls).toContain('pkg-b')
    expect(result.failed).toEqual([])
    expect(usePluginUpdates().outdated.value).toEqual([])
    expect(usePluginUpdates().upgrading.value).toBe(false)
  })

  it('部分命令失败时列出失败项，不中断后续插件', async () => {
    await seedOutdated()
    commandMocks.upgradePlugins.mockImplementation((name?: string) =>
      Promise.resolve(
        name === 'pkg-a'
          ? { ok: false, command: '', output: '', exitCode: 1, error: 'boom' }
          : { ok: true, command: '', output: '', exitCode: 0, error: '' },
      ),
    )

    const result = await usePluginUpdates().upgradeAll('test/model')

    expect(result.failed).toContain('pkg-a')
    expect(result.failed).not.toContain('pkg-b')
    // 权限不足 / 命令报错的真实原因要带给 UI，不能被吞成一串插件名
    expect(result.reason).toBe('boom')
    expect(commandMocks.upgradePlugins).toHaveBeenCalledTimes(3)
  })

  it('命令抛异常时把异常文案作为失败原因（远程只读房间会抛权限错误）', async () => {
    await seedOutdated()
    commandMocks.upgradePlugins.mockRejectedValue(new Error('需要可控制权限'))

    const result = await usePluginUpdates().upgradeAll('test/model')

    expect(result.failed.length).toBeGreaterThan(0)
    expect(result.reason).toBe('需要可控制权限')
  })

  it('没有待更新项时不发任何升级命令', async () => {
    commandMocks.checkPluginUpdates.mockResolvedValue({ updates: [], error: '' })
    commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })
    await usePluginUpdates().recheck()

    const result = await usePluginUpdates().upgradeAll('test/model')

    expect(result.failed).toEqual([])
    expect(commandMocks.upgradePlugins).not.toHaveBeenCalled()
  })

  it('升级后对内容已变的技能做后台重扫', async () => {
    await seedOutdated()
    commandMocks.skillSecurityState.mockResolvedValue({
      records: [],
      blacklist: [],
      installed: [
        { pluginId: 'mkt@market', name: 'mkt', version: '1.1.0', source: 'market', status: 'unscanned', stale: true, skillCount: 2, quarantinedSkills: [], scannedAt: '' },
        { pluginId: 'pkg-a', name: 'pkg-a', version: '1.3.0', source: 'npm', status: 'clean', stale: false, skillCount: 0, quarantinedSkills: [], scannedAt: '' },
      ],
    })

    await usePluginUpdates().upgradeAll('test/model')
    // rescanUpgraded 是 fire-and-forget：等一轮微任务让它跑完
    await vi.waitFor(() => expect(commandMocks.scanPluginSkills).toHaveBeenCalled())

    expect(commandMocks.scanPluginSkills).toHaveBeenCalledWith('mkt@market', 'test/model')
    expect(commandMocks.scanPluginSkills).not.toHaveBeenCalledWith('pkg-a', expect.anything())
  })
})
