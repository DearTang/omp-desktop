import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'

/**
 * 「最新版本」必须按安装渠道取天花板。
 *
 * 真实故障（2026-09-27 本机）：GitHub 已发布 v18.3.4，npm registry 仍是 18.3.2。
 * 旧实现固定「先 npm、失败回落 GitHub」，npm 一旦慢或被代理挡住就回落到 18.3.4，
 * 于是把 npm 装的那份（`G:\npmRepo`）判成「有更新」—— 而 npm 渠道的更新命令
 * 无论跑多少次都只能装到 18.3.2，`omp update` 自己也报 Already up to date。
 * 用户每次启动都被提示更新，点下去版本纹丝不动，且没有任何办法解决。
 *
 * 出网经 Rust（应用网络代理对 webview fetch 不可见，见 `services/http-get.ts`），
 * 所以这里打桩的是 `http_fetch_text` 命令而不是全局 fetch。
 */
vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => true, canInvokeCommands: () => true }))

/** URL → 响应 payload 的分发函数；每个用例经 stub* 替换。不可达 = 抛错（同真实 invoke 拒绝） */
const state = vi.hoisted(() => ({
  handler: async (_url: string): Promise<unknown> => {
    throw new Error('network unreachable')
  },
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: { url: string }) => {
    if (command !== 'http_fetch_text') throw new Error(`unexpected command: ${command}`)
    return JSON.stringify(await state.handler(args.url))
  }),
}))

import { fetchLatestOmpVersion, latestSourceForChannel, pickAlignedLatest, resetNativesVersionsCacheForTests } from '@/services/omp/omp-version'

/** 2026-09-27 实测的一组真实数值：GitHub 领先 npm 一个版本 */
const NPM_VERSION = '18.3.2'
const GITHUB_VERSION = '18.3.4'

/** 已发起的请求 URL（按调用顺序）；断言「没去拉某个源」用它 */
function requestedUrls(): string[] {
  return vi.mocked(invoke).mock.calls.map(([, args]) => String((args as { url: string }).url))
}

/** 按 URL 返回对应版本；传 null 表示该源不可达 */
function stubSources(versions: { npm?: string | null; github?: string | null }) {
  state.handler = async (url: string) => {
    const isNpm = url.includes('registry.npmjs.org')
    const value = isNpm ? versions.npm : versions.github
    if (value === undefined || value === null) throw new Error('network unreachable')
    return isNpm ? { version: value } : { tag_name: `v${value}` }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetNativesVersionsCacheForTests()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('版本天花板按渠道选择', () => {
  it('npm / bun 装的是 npm 包，天花板取 npm', () => {
    expect(latestSourceForChannel('npm')).toBe('npm')
    expect(latestSourceForChannel('bun')).toBe('npm')
  })

  it('独立二进制渠道跟 GitHub 发行版', () => {
    expect(latestSourceForChannel('script')).toBe('github')
    expect(latestSourceForChannel('brew')).toBe('github')
    expect(latestSourceForChannel('nix')).toBe('github')
    expect(latestSourceForChannel('mise')).toBe('github')
    // 判不出渠道时按独立二进制处理：GitHub 才是发布二进制的地方
    expect(latestSourceForChannel('unknown')).toBe('github')
  })
})

describe('npm 渠道不得被 GitHub 的领先版本造出假更新', () => {
  it('npm 落后于 GitHub 时只把 GitHub 版本记为上游，不当作可更新', async () => {
    stubSources({ npm: NPM_VERSION, github: GITHUB_VERSION })

    const result = await fetchLatestOmpVersion('npm')

    expect(result.latest).toBe(NPM_VERSION)
    expect(result.source).toBe('npm')
    expect(result.upstream).toBe(GITHUB_VERSION)
  })

  it('npm 不可达时也不拿 GitHub 顶替（否则又会把上游领先判成可更新）', async () => {
    stubSources({ npm: null, github: GITHUB_VERSION })

    const result = await fetchLatestOmpVersion('npm')

    expect(result.latest).toBe('')
    expect(result.source).toBe('')
    expect(result.upstream).toBe(GITHUB_VERSION)
  })

  it('npm 与 GitHub 同步时不报上游领先', async () => {
    stubSources({ npm: GITHUB_VERSION, github: GITHUB_VERSION })

    const result = await fetchLatestOmpVersion('npm')

    expect(result.latest).toBe(GITHUB_VERSION)
    expect(result.upstream).toBe('')
  })
})

describe('独立二进制渠道', () => {
  it('以 GitHub 发行版为天花板', async () => {
    stubSources({ npm: NPM_VERSION, github: GITHUB_VERSION })

    const result = await fetchLatestOmpVersion('script')

    expect(result.latest).toBe(GITHUB_VERSION)
    expect(result.source).toBe('github')
    expect(result.upstream).toBe('')
  })

  it('GitHub 不可达时回落 npm：版本只会更低，判不出过时是保守方向', async () => {
    stubSources({ npm: NPM_VERSION, github: null })

    const result = await fetchLatestOmpVersion('script')

    expect(result.latest).toBe(NPM_VERSION)
    expect(result.source).toBe('npm')
  })

  it('两个源都不可达时交由调用方提示重试', async () => {
    stubSources({ npm: null, github: null })

    const result = await fetchLatestOmpVersion('script')

    expect(result).toEqual({ latest: '', source: '', upstream: '' })
  })
})

/**
 * npm 渠道的天花板必须与原生二进制包对齐。
 *
 * 真实故障（2026-10-01 本机）：主包 pi-coding-agent@18.4.8 已发布，平台二进制包
 * 仍停在 18.4.6（上游漏发，或用户镜像源同步滞后）。omp 主包对二进制包是精确版本
 * 钉死的 optional 依赖，npm 解析不到就静默跳过并返回成功 —— 提示「可更新到 18.4.8」
 * 并安装会得到一个启动即崩的 omp，所有会话秒退。
 */
const CTX = { registry: 'https://registry.npmjs.org', platform: 'windows', arch: 'x86_64' }

/** 按 URL 精确分发 registry / dist-tags / 版本列表 / GitHub 四类请求；null = 该源不可达 */
function stubNpmSources(options: {
  registry?: string
  main?: string | null
  middleLatest?: string | null
  middleVersions?: string[] | null
  nativesLatest?: string | null
  nativesVersions?: string[] | null
  github?: string | null
}) {
  const registry = options.registry ?? 'https://registry.npmjs.org'
  state.handler = async (url: string) => {
    const target = String(url)
    if (target.startsWith('https://api.github.com')) {
      if (options.github == null) throw new Error('github unreachable')
      return { tag_name: `v${options.github}` }
    }
    if (target === `${registry}/@oh-my-pi/pi-coding-agent/latest`) {
      if (options.main == null) throw new Error('registry unreachable')
      return { version: options.main }
    }
    // 中间包未单独指定时跟平台包同一状态（历史用例只给了平台包数据）
    if (target === `${registry}/-/package/@oh-my-pi/pi-natives/dist-tags`) {
      const latest = options.middleLatest === undefined ? options.nativesLatest : options.middleLatest
      if (latest == null) throw new Error('dist-tags unreachable')
      return { latest }
    }
    if (target === `${registry}/@oh-my-pi/pi-natives`) {
      const versions = options.middleVersions === undefined ? options.nativesVersions : options.middleVersions
      if (versions == null) throw new Error('versions unreachable')
      const map: Record<string, unknown> = {}
      for (const version of versions) map[version] = {}
      return { versions: map }
    }
    if (target === `${registry}/-/package/@oh-my-pi/pi-natives-win32-x64/dist-tags`) {
      if (options.nativesLatest == null) throw new Error('dist-tags unreachable')
      return { latest: options.nativesLatest }
    }
    if (target === `${registry}/@oh-my-pi/pi-natives-win32-x64`) {
      if (options.nativesVersions == null) throw new Error('versions unreachable')
      const versions: Record<string, unknown> = {}
      for (const version of options.nativesVersions) versions[version] = {}
      return { versions }
    }
    throw new Error(`unexpected url: ${target}`)
  }
  return { mock: { calls: vi.mocked(invoke).mock.calls } }
}

describe('npm 天花板与原生二进制对齐', () => {
  it('主包与二进制 dist-tag 一致时直接对齐，不拉版本列表', async () => {
    stubNpmSources({ main: '18.4.6', nativesLatest: '18.4.6', github: '18.4.6' })

    const result = await fetchLatestOmpVersion('npm', CTX)

    expect(result.latest).toBe('18.4.6')
    expect(result.source).toBe('npm')
    expect(
      requestedUrls().some((url) => url.endsWith('/@oh-my-pi/pi-natives-win32-x64')),
    ).toBe(false)
  })

  it('主包先行、二进制未跟上时天花板回落到两侧都有发布的版本（2026-10-01 事故形态）', async () => {
    stubNpmSources({
      main: '18.4.8',
      nativesLatest: '18.4.6',
      nativesVersions: ['18.4.5', '18.4.6'],
      github: '18.4.8',
    })

    const result = await fetchLatestOmpVersion('npm', CTX)

    expect(result.latest).toBe('18.4.6')
    expect(result.source).toBe('npm')
  })

  it('版本检查用用户 npm 实际配置的镜像源，不再对官方源检查、经镜像安装', async () => {
    stubNpmSources({
      registry: 'https://registry.npmmirror.com',
      main: '18.4.8',
      nativesLatest: '18.4.8',
      github: '18.4.8',
    })

    const result = await fetchLatestOmpVersion('npm', { ...CTX, registry: 'https://registry.npmmirror.com' })

    expect(result.latest).toBe('18.4.8')
    for (const url of requestedUrls()) {
      if (url.startsWith('https://api.github.com')) continue
      expect(url).toContain('registry.npmmirror.com')
    }
  })

  it('平台包已同步、中间包滞后时回落到中间包最高版本（2026-12-24 镜像同步事故形态）', async () => {
    stubNpmSources({
      registry: 'https://registry.npmmirror.com',
      main: '19.8.14',
      middleLatest: '19.8.12',
      middleVersions: ['19.8.12', '19.8.13'],
      nativesLatest: '19.8.14',
      nativesVersions: ['19.8.13', '19.8.14'],
      github: '19.8.14',
    })

    const result = await fetchLatestOmpVersion('npm', {
      ...CTX,
      registry: 'https://registry.npmmirror.com',
    })

    expect(result.latest).toBe('19.8.13')
    expect(result.source).toBe('npm')
  })

  it('平台或架构未知时无从对齐，天花板照旧取主包版本（健康检查兜底）', async () => {
    stubNpmSources({ main: '18.4.8', github: '18.4.8' })

    const result = await fetchLatestOmpVersion('npm')

    expect(result.latest).toBe('18.4.8')
    expect(requestedUrls().some((url) => url.includes('pi-natives'))).toBe(false)
  })

  it('二进制侧探测全部失败时回退主包版本（fail-open）', async () => {
    stubNpmSources({ main: '18.4.8', nativesLatest: null, nativesVersions: null, github: null })

    const result = await fetchLatestOmpVersion('npm', CTX)

    expect(result.latest).toBe('18.4.8')
  })
})

describe('pickAlignedLatest 交集上限', () => {
  it('主包版本在二进制侧精确存在时直接采用', () => {
    expect(pickAlignedLatest('18.4.6', ['18.4.5', '18.4.6'])).toBe('18.4.6')
  })

  it('二进制落后时取 ≤ 主包的最新一个', () => {
    expect(pickAlignedLatest('18.4.8', ['18.4.5', '18.4.6', '18.5.0-beta.1'])).toBe('18.4.6')
  })

  it('预发布与脏数据不参与候选', () => {
    expect(pickAlignedLatest('18.4.8', ['18.4.8-beta.1', 'v18.4.7', 'latest'])).toBeNull()
  })

  it('二进制侧没有 ≤ 主包的版本时返回 null（调用方回退主包版本）', () => {
    expect(pickAlignedLatest('18.4.8', ['18.5.0'])).toBeNull()
    expect(pickAlignedLatest('', ['18.4.6'])).toBeNull()
  })
})
