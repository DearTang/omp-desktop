/**
 * MCP 默认加载集（useMcpDefaultSet）的契约。
 *
 * 它决定「新会话加载哪些 MCP 服务器」，算错的后果有两个方向：
 * - 该加载的没加载——用户全局启用了 obsidian，每个新会话都要去能力面板手动打开；
 * - 不该加载的加载了——chrome-devtools 单份实测 1.2 GB / 21 进程，还会和引擎内建
 *   浏览器抢 profile。
 *
 * 最容易漂移的行为：
 * - 排除名单是「减法」而非「加法」：字段语义在 v1.85.0 反转过（旧名单 = 要加载的
 *   白名单），写成加法会让老用户排除的服务器反过来全被加载；
 * - 拉取失败必须回落空集：静默加载一堆服务器比不加载危险；
 * - 默认集按 workspace 算：项目级 mcp.json 的同名服务器以项目级为准。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import {
  invalidateMcpDefaultSetCache,
  useMcpDefaultSet,
  resetMcpDefaultSetCache,
} from '@/composables/useMcpDefaultSet'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { resolveSessionMcpAllowed } from '@/services/omp/session-mcp-overrides'

const listCapabilities = vi.fn()
const listOmpConfigEntries = vi.fn()
vi.mock('@/api/omp/commands', () => ({
  listCapabilities: (...args: unknown[]) => listCapabilities(...args),
  listOmpConfigEntries: (...args: unknown[]) => listOmpConfigEntries(...args),
}))

beforeEach(() => {
  setActivePinia(createPinia())
  listCapabilities.mockReset()
  listOmpConfigEntries.mockReset()
  listOmpConfigEntries.mockResolvedValue([])
  // 缓存是模块级的（启动路径与能力面板共用一份），测试间必须清空，
  // 否则上一个用例的 workspace 名单会漏到下一个用例里。
  resetMcpDefaultSetCache()
})

describe('MCP 默认加载集', () => {
  it('默认集 = 全局启用的服务器（一个都不排除时）', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'myshell', enabled: true },
      ],
    })
    const { defaultSet, load, ready } = useMcpDefaultSet()
    expect(ready.value).toBe(false)
    await load()
    expect(defaultSet.value).toEqual(['obsidian', 'myshell'])
    expect(ready.value).toBe(true)
  })

  it('排除名单做减法：排掉的不进默认集，未排的保留', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'myshell', enabled: true },
        { name: 'dbx', enabled: true },
      ],
    })
    const settings = useOmpSettingsStore()
    settings.mcpExcludedFromDefault = ['myshell']
    const { defaultSet, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual(['obsidian', 'dbx'])
  })

  it('全局停用的服务器不进默认集（那是 enabled:false，不是排除）', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'codegraph', enabled: false },
      ],
    })
    const { defaultSet, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual(['obsidian'])
  })

  it('排除名单对停用的服务器无效（它本来就不在集里，不应报错）', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [{ name: 'codegraph', enabled: false }],
    })
    const settings = useOmpSettingsStore()
    settings.mcpExcludedFromDefault = ['codegraph']
    const { defaultSet, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual([])
  })

  it('拉取失败回落空集并记下原因（不静默加载一堆服务器）', async () => {
    listCapabilities.mockRejectedValue(new Error('读盘失败'))
    const { defaultSet, error, load, ready } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual([])
    expect(error.value).toContain('读盘失败')
    expect(ready.value).toBe(false)
  })

  it('重复 load 不重复打 IPC（启动路径与能力面板会各调一次）', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'obsidian', enabled: true }] })
    const { load } = useMcpDefaultSet()
    await Promise.all([load(), load(), load()])
    expect(listCapabilities).toHaveBeenCalledTimes(1)
  })

  it('load 带上工作区：项目级 mcp.json 的同名服务器要能纳入', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [] })
    const { load } = useMcpDefaultSet()
    await load('F:/work/proj')
    expect(listCapabilities).toHaveBeenCalledWith('F:/work/proj')
  })

  it('排除名单改动后默认集即时跟随（响应式）', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'myshell', enabled: true },
      ],
    })
    const settings = useOmpSettingsStore()
    const { defaultSet, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toHaveLength(2)
    settings.mcpExcludedFromDefault = ['obsidian']
    expect(defaultSet.value).toEqual(['myshell'])
  })

  it('同一 workspace 只拉一次；换 workspace 才重拉（项目级配置不同）', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'obsidian', enabled: true }] })
    const { load } = useMcpDefaultSet()
    await load('F:/a')
    await load('F:/a')
    expect(listCapabilities).toHaveBeenCalledTimes(1)
    // 换工作区必须重拉：项目级 mcp.json 的同名服务器以项目级为准，
    // 复用旧工作区的名单会把项目级专用服务器漏掉。
    await load('F:/b')
    expect(listCapabilities).toHaveBeenCalledTimes(2)
    expect(listCapabilities).toHaveBeenLastCalledWith('F:/b')
  })

  it('模块级缓存跨实例共享：两个调用点不打两次 IPC', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'obsidian', enabled: true }] })
    const a = useMcpDefaultSet()
    const b = useMcpDefaultSet()
    await Promise.all([a.load(), b.load()])
    expect(listCapabilities).toHaveBeenCalledTimes(1)
    // 两实例读到的默认集一致
    expect(a.defaultSet.value).toEqual(b.defaultSet.value)
  })

  /**
   * 回归：默认集曾读空键（load 按工作区缓存、读取却不带工作区）→ 默认集恒空 →
   * 启动时下发空允许集，Rust 反算成「全部已登记服务器都禁用」，一个 MCP 都起不来，
   * 面板还把全局启用的服务器全标成「设置页已排除」。
   */
  it('按实例的工作区读默认集（不是永远空集）', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'dbx', enabled: false },
      ],
    })
    const scoped = useMcpDefaultSet(() => 'F:/work/proj')
    await scoped.load('F:/work/proj')
    expect(scoped.defaultSet.value).toEqual(['obsidian'])
  })

  it('browser.enabled=true 时不把 chrome-devtools 放进默认集', async () => {
    listCapabilities.mockResolvedValue({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'chrome-devtools', enabled: true },
      ],
    })
    listOmpConfigEntries.mockResolvedValue([{ key: 'browser.enabled', kind: 'boolean', value: 'true', set: true }])
    const { defaultSet, globallyEnabledFor, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual(['obsidian'])
    expect(globallyEnabledFor()).toEqual(['obsidian', 'chrome-devtools'])
    expect(listOmpConfigEntries).toHaveBeenCalledWith(undefined)
  })

  it('browser.enabled=false 或未知时不误排重叠 MCP', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'chrome-devtools', enabled: true }] })
    const { defaultSetFor, load } = useMcpDefaultSet()
    listOmpConfigEntries.mockResolvedValue([{ key: 'browser.enabled', kind: 'boolean', value: 'false', set: true }])
    await load('F:/off')
    expect(defaultSetFor('F:/off')).toEqual(['chrome-devtools'])

    listOmpConfigEntries.mockResolvedValue([])
    await load('F:/unknown')
    expect(defaultSetFor('F:/unknown')).toEqual(['chrome-devtools'])
  })

  it('读取 browser.enabled 失败时不误排重叠 MCP', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'chrome-devtools', enabled: true }] })
    listOmpConfigEntries.mockRejectedValue(new Error('旧版引擎不支持'))
    const { defaultSet, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual(['chrome-devtools'])
  })

  it('默认集排除不阻止会话临时覆盖重新加入', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'chrome-devtools', enabled: true }] })
    listOmpConfigEntries.mockResolvedValue([{ key: 'browser.enabled', kind: 'boolean', value: 'true', set: true }])
    const { defaultSet, load } = useMcpDefaultSet()
    await load()
    expect(defaultSet.value).toEqual([])
    expect(resolveSessionMcpAllowed('session-1', defaultSet.value, {
      'session-1': { enabled: ['chrome-devtools'], disabled: [], unlisted: [] },
    })).toEqual(['chrome-devtools'])
  })

  it('browser 可用性按 workspace 隔离，配置切换后不复用旧结果', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'chrome-devtools', enabled: true }] })
    listOmpConfigEntries.mockResolvedValueOnce([{ key: 'browser.enabled', kind: 'boolean', value: 'true', set: true }])
    const { defaultSetFor, load } = useMcpDefaultSet()
    await load('F:/a')
    expect(defaultSetFor('F:/a')).toEqual([])
    await load('F:/b')
    expect(defaultSetFor('F:/b')).toEqual(['chrome-devtools'])
    expect(listOmpConfigEntries).toHaveBeenNthCalledWith(1, 'F:/a')
    expect(listOmpConfigEntries).toHaveBeenNthCalledWith(2, 'F:/b')
  })

  it('缓存失效后重新确认 browser.enabled', async () => {
    listCapabilities.mockResolvedValue({ mcpServers: [{ name: 'chrome-devtools', enabled: true }] })
    listOmpConfigEntries.mockResolvedValueOnce([{ key: 'browser.enabled', kind: 'boolean', value: 'true', set: true }])
    const { defaultSetFor, load } = useMcpDefaultSet()
    await load('F:/work')
    expect(defaultSetFor('F:/work')).toEqual([])
    invalidateMcpDefaultSetCache()
    listOmpConfigEntries.mockResolvedValueOnce([{ key: 'browser.enabled', kind: 'boolean', value: 'false', set: true }])
    await load('F:/work')
    expect(defaultSetFor('F:/work')).toEqual(['chrome-devtools'])
  })

  it('缓存失效后按新配置重拉（设置页改了 mcp.json）', async () => {
    listCapabilities.mockResolvedValueOnce({ mcpServers: [{ name: 'obsidian', enabled: true }] })
    const { defaultSetFor, load } = useMcpDefaultSet()
    await load('F:/work/proj')
    expect(defaultSetFor('F:/work/proj')).toEqual(['obsidian'])

    invalidateMcpDefaultSetCache()
    listCapabilities.mockResolvedValueOnce({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'chrome-devtools', enabled: true },
      ],
    })
    await load('F:/work/proj')
    expect(defaultSetFor('F:/work/proj')).toEqual(['obsidian', 'chrome-devtools'])
  })
})
