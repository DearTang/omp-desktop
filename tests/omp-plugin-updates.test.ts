import { describe, expect, it, vi } from 'vitest'
import type * as OmpCommands from '@/api/omp/commands'
import type * as OmpBridge from '@/api/omp/bridge'
import { usePluginUpdates } from '@/composables/usePluginUpdates'

/**
 * 市场插件更新检查：刷新市场源 → 已装版本 vs 市场目录版本。
 * 静默语义：市场刷新失败 / omp 不可用时不弹任何东西。
 *
 * composable 是模块级单例（与 useOmpHealth 同款）：先跑失败用例再跑成功用例，
 * 避免成功用例写入的 outdated 状态泄到失败用例的断言里。
 */
const commandMocks = vi.hoisted(() => ({
  updatePluginMarketplace: vi.fn(),
  listPlugins: vi.fn(),
  listMarketplacePlugins: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof OmpCommands>()
  return { ...actual, ...commandMocks }
})

// isTauriRuntime() 在浏览器测试环境为 false，composable 会走 preview 分支短路——
// 用 mock 把它钉成 true（vi.mock 提升到 import 之前，模块初始化时已生效）
vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof OmpBridge>()
  return { ...actual, isTauriRuntime: () => true }
})

function installed(id: string, version: string) {
  return {
    id,
    name: id.split('@')[0] ?? id,
    marketplace: 'default',
    scope: 'user',
    version,
    enabled: true,
    shadowed: false,
    installPath: `C:/plugins/${id}`,
  }
}

function catalogEntry(id: string, version: string) {
  return {
    id,
    name: id.split('@')[0] ?? id,
    marketplace: 'default',
    description: '',
    version,
    category: '',
    author: '',
    homepage: '',
    sourceKind: 'path',
    installed: true,
  }
}

describe('市场插件更新检查', () => {
  it('市场刷新失败时静默放弃，不拉清单不弹卡片', async () => {
    commandMocks.updatePluginMarketplace.mockResolvedValue({
      ok: false,
      command: '',
      output: 'network down',
      exitCode: 1,
      error: '',
    })
    // 单例状态跨用例共享：先记录进入本条时的结果，断言「一条都没变」而非「变成空」
    const before = usePluginUpdates().outdated.value

    await usePluginUpdates().recheck()

    expect(commandMocks.listPlugins).not.toHaveBeenCalled()
    expect(usePluginUpdates().outdated.value).toEqual(before)
  })

  it('已装版本落后于市场目录时列出更新项', async () => {
    commandMocks.updatePluginMarketplace.mockResolvedValue({ ok: true, command: '', output: '', exitCode: 0, error: '' })
    commandMocks.listPlugins.mockResolvedValue({
      npm: [],
      marketplace: [installed('old@market', '1.0.0'), installed('fresh@market', '2.0.0')],
      error: '',
    })
    commandMocks.listMarketplacePlugins.mockResolvedValue([
      catalogEntry('old@market', '1.1.0'),
      catalogEntry('fresh@market', '2.0.0'),
    ])

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'old@market', name: 'old', current: '1.0.0', latest: '1.1.0' },
    ])
    expect(usePluginUpdates().visible.value).toBe(true)
  })

  /**
   * 回归：同一插件在 user / project 两个 scope 各装一份时，`omp plugin list` 返回两行
   * （Rust list_plugins_impl 不按 id 去重）。直接 flatMap 会让卡片把同一个插件报两次，
   * 且把被遮蔽的旧 scope 当成「当前版本」报一个并不需要的升级。
   */
  it('同 id 双 scope 安装只报一行，取版本较高者为当前', async () => {
    commandMocks.updatePluginMarketplace.mockResolvedValue({ ok: true, command: '', output: '', exitCode: 0, error: '' })
    const userCopy = { ...installed('dup@market', '1.0.0'), scope: 'user' }
    const projectCopy = { ...installed('dup@market', '1.1.0'), scope: 'project', shadowed: false }
    commandMocks.listPlugins.mockResolvedValue({
      npm: [],
      // project 份在前：旧实现会先把它报成 1.1.0→1.2.0，再报 user 份 1.0.0→1.2.0
      marketplace: [projectCopy, userCopy],
      error: '',
    })
    commandMocks.listMarketplacePlugins.mockResolvedValue([catalogEntry('dup@market', '1.2.0')])

    await usePluginUpdates().recheck()

    expect(usePluginUpdates().outdated.value).toEqual([
      { id: 'dup@market', name: 'dup', current: '1.1.0', latest: '1.2.0' },
    ])
  })

  /** 回归：市场目录读取抛错（marketplaces.json 损坏）时静默放弃，保留上一次结果 */
  it('市场目录读取抛错时静默放弃，保留上一次结果', async () => {
    // composable 是模块级单例、没有重置入口：先自己跑成功一轮把 outdated 填上，
    // 不依赖前面用例的执行顺序（声明顺序一变，原写法就断言到空数组）。
    commandMocks.updatePluginMarketplace.mockResolvedValue({ ok: true, command: '', output: '', exitCode: 0, error: '' })
    commandMocks.listPlugins.mockResolvedValue({
      npm: [],
      marketplace: [installed('keep@market', '1.0.0')],
      error: '',
    })
    commandMocks.listMarketplacePlugins.mockResolvedValue([catalogEntry('keep@market', '1.1.0')])
    await usePluginUpdates().recheck()
    const before = usePluginUpdates().outdated.value
    expect(before).toEqual([{ id: 'keep@market', name: 'keep', current: '1.0.0', latest: '1.1.0' }])

    // 第二轮：市场目录读取抛错
    commandMocks.listPlugins.mockResolvedValue({ npm: [], marketplace: [], error: '' })
    commandMocks.listMarketplacePlugins.mockRejectedValue(new Error('解析 marketplaces.json 失败'))

    // 不能抛给启动路径
    await expect(usePluginUpdates().recheck()).resolves.toBeUndefined()
    // 也不能把上一轮的结果清空（「静默放弃」= 保持现状）
    expect(usePluginUpdates().outdated.value).toEqual(before)
  })
})
