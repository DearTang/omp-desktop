/**
 * npm 市场纯函数：registry 响应映射与类型判定。
 *
 * 这些函数是 registry 数据进 UI 的唯一入口——registry 返回的字段不可信
 * （旧包没有 pi manifest、license 可能是对象、downloads 可能缺席），
 * 全部在这里夹成固定形状，模板层不再做任何防御。
 */
import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { NpmPackageEntry } from '@/api/omp/types'
import {
  inferNpmPackageTypes,
  mapNpmLatestDoc,
  mapNpmSearchObject,
  markInstalledNpmPackages,
  normalizeAuthor,
  normalizeDependencies,
  normalizeHomepage,
  normalizeLicense,
  sortNpmPackages,
} from '@/services/omp/npm-market'

describe('inferNpmPackageTypes', () => {
  it('只认非空数组字段', () => {
    expect(inferNpmPackageTypes({ extensions: ['./index.ts'], skills: [], prompts: ['a.md'], themes: ['t.json'] })).toEqual([
      'extension',
      'prompt',
      'theme',
    ])
  })

  it('非对象 manifest 判空类型', () => {
    expect(inferNpmPackageTypes(undefined)).toEqual([])
    expect(inferNpmPackageTypes(null)).toEqual([])
    expect(inferNpmPackageTypes('nope')).toEqual([])
  })
})

describe('mapNpmSearchObject', () => {
  it('完整命中映射为面板行', () => {
    const entry = mapNpmSearchObject({
      package: {
        name: 'pi-mcp-adapter',
        version: '1.2.3',
        description: 'MCP adapter',
        keywords: ['pi-package', 'mcp'],
        publisher: { username: 'someone' },
        date: '2026-01-02T00:00:00.000Z',
        links: { npm: 'https://npm', homepage: 'https://home', repository: 'https://repo' },
      },
      downloads: { monthly: 4200, weekly: 900 },
    })
    expect(entry).toEqual({
      name: 'pi-mcp-adapter',
      version: '1.2.3',
      description: 'MCP adapter',
      keywords: ['pi-package', 'mcp'],
      author: 'someone',
      homepage: 'https://home',
      monthlyDownloads: 4200,
      publishedAt: '2026-01-02T00:00:00.000Z',
      installed: false,
      types: [],
    })
  })

  it('缺字段不抛：空串 / 0 兜底', () => {
    const entry = mapNpmSearchObject({})
    expect(entry.name).toBe('')
    expect(entry.monthlyDownloads).toBe(0)
    expect(entry.types).toEqual([])
  })

  it('homepage 缺失时回落 repository', () => {
    const entry = mapNpmSearchObject({
      package: { name: 'p', links: { repository: 'https://github.com/a/b' } },
    })
    expect(entry.homepage).toBe('https://github.com/a/b')
  })
})

describe('mapNpmLatestDoc', () => {
  it('映射 manifest / 依赖 / 体积 / 许可证', () => {
    const detail = mapNpmLatestDoc(
      {
        name: 'pi-marketplace',
        version: '0.1.3',
        description: 'desc',
        keywords: ['pi-package'],
        license: 'MIT',
        author: { name: 'ssdiwu', email: 'a@b.c' },
        dependencies: { '@earendil-works/pi-ai': '^1.0.0', bad: 42 },
        pi: { extensions: ['./index.ts'] },
        dist: { tarball: 'https://t/1.tgz', fileCount: 16, unpackedSize: 40960 },
      },
      'fallback',
    )
    expect(detail.name).toBe('pi-marketplace')
    expect(detail.types).toEqual(['extension'])
    expect(detail.license).toBe('MIT')
    expect(detail.author).toBe('ssdiwu')
    expect(detail.dependencies).toEqual({ '@earendil-works/pi-ai': '^1.0.0' })
    expect(detail.unpackedSize).toBe(40960)
    expect(detail.fileCount).toBe(16)
  })

  it('name 缺失时用调用方给的包名', () => {
    expect(mapNpmLatestDoc({ version: '1.0.0' }, 'fallback').name).toBe('fallback')
  })

  it('旧式对象 license 与仓库对象 URL 都归一', () => {
    expect(mapNpmLatestDoc({ license: { type: 'MIT' }, repository: { url: 'git+https://github.com/a/b.git' } }, 'p')).toMatchObject({
      license: 'MIT',
      homepage: 'https://github.com/a/b',
    })
  })
})

describe('normalize 系列', () => {
  it('author 依次退到 maintainer 首项', () => {
    expect(normalizeAuthor({ name: 'A' }, [{ name: 'B' }])).toBe('A')
    expect(normalizeAuthor({}, [{ name: 'B' }])).toBe('B')
    expect(normalizeAuthor('C', [])).toBe('C')
    expect(normalizeAuthor(undefined, [])).toBe('')
  })

  it('依赖表丢掉非字符串值', () => {
    expect(normalizeDependencies({ a: '1', b: 2, c: null })).toEqual({ a: '1' })
    expect(normalizeDependencies('nope')).toEqual({})
  })

  it('homepage 优先 homepage，其次 repository 字符串，再其次 repository.url', () => {
    expect(normalizeHomepage({ homepage: 'https://h', repository: 'https://r' })).toBe('https://h')
    expect(normalizeHomepage({ repository: 'https://r' })).toBe('https://r')
    expect(normalizeHomepage({ repository: { url: 'git+https://r.git' } })).toBe('https://r')
    expect(normalizeHomepage({})).toBe('')
  })

  it('license 支持 SPDX 字符串与旧式对象', () => {
    expect(normalizeLicense('MIT')).toBe('MIT')
    expect(normalizeLicense({ type: ' Apache-2.0 ' })).toBe('Apache-2.0')
    expect(normalizeLicense(undefined)).toBe('')
  })
})

describe('sortNpmPackages', () => {
  const rows: NpmPackageEntry[] = [
    { name: 'a', version: '1', description: '', keywords: [], author: '', homepage: '', monthlyDownloads: 10, publishedAt: '2026-01-01T00:00:00.000Z', installed: false, types: [] },
    { name: 'b', version: '1', description: '', keywords: [], author: '', homepage: '', monthlyDownloads: 5000, publishedAt: '2025-06-01T00:00:00.000Z', installed: false, types: [] },
    { name: 'c', version: '1', description: '', keywords: [], author: '', homepage: '', monthlyDownloads: 100, publishedAt: '2026-09-01T00:00:00.000Z', installed: false, types: [] },
  ]

  it('relevance 原样返回（npm 给的相关度序）', () => {
    expect(sortNpmPackages(rows, 'relevance').map((r) => r.name)).toEqual(['a', 'b', 'c'])
  })

  it('downloads 按月度下载降序', () => {
    expect(sortNpmPackages(rows, 'downloads').map((r) => r.name)).toEqual(['b', 'c', 'a'])
  })

  it('recent 按发布时间降序，空时间垫底', () => {
    expect(sortNpmPackages(rows, 'recent').map((r) => r.name)).toEqual(['c', 'a', 'b'])
    const withGap = [...rows, { ...rows[0], name: 'd', publishedAt: '' }]
    expect(sortNpmPackages(withGap, 'recent').map((r) => r.name)).toEqual(['c', 'a', 'b', 'd'])
  })

  it('不改入参', () => {
    const before = rows.map((r) => r.name)
    sortNpmPackages(rows, 'downloads')
    expect(rows.map((r) => r.name)).toEqual(before)
  })
})

describe('markInstalledNpmPackages', () => {
  it('按裸包名标记已安装（不认 npm: 前缀）', () => {
    const rows = markInstalledNpmPackages(
      [mapNpmSearchObject({ package: { name: 'a' } }), mapNpmSearchObject({ package: { name: 'b' } })],
      ['a'],
    )
    expect(rows.map((row) => row.installed)).toEqual([true, false])
  })
})

describe('registry 请求头', () => {
  /**
   * 回归：registry 对精简视图（`Accept: application/vnd.npm.install-v1+json`）
   * 的支持逐包不一致——实测 cc-safety-net 返回 200，pi-purge / pi-marketplace /
   * @types/node 返回 **406**。带上这个头，大半已装插件会查不到版本，
   * 于是「有更新」永远检测不出来；详情页与类型判定也会整片落空。
   *
   * 断言方式：读源码里有没有这个 Accept 值（请求头写死在 httpGetJson 的参数里，
   * 运行时探针需要真联网，不适合做单测）。
   */
  it('不得请求 npm 精简视图（逐包返回 406）', async () => {
    const source = await readFile(
      resolve(process.cwd(), 'src/services/omp/npm-market.ts'),
      'utf8',
    )
    // 只看 accept 参数的取值（注释里提到这个字符串是允许的，
    // 那是解释「为什么不用它」的说明）
    const accepts = [...source.matchAll(/accept:\s*'([^']+)'/g)].map((match) => match[1])
    expect(accepts).not.toContain('application/vnd.npm.install-v1+json')
  })
})
