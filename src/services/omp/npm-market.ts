/**
 * npm 侧插件市场（pi 包生态）：搜索 / 详情。
 *
 * 为什么与 omp 自己的插件市场分开：omp 的市场源只能是 git 仓库（根带
 * `marketplace.json`），而 pi 生态的分发在 npm（`pi install npm:xxx`），
 * 两边目录互不相通。`pi-marketplace` 插件内部也是直连 registry
 * （`/-/v1/search` 与 `/<name>/latest`），这里保持同一数据口径。
 *
 * 出网一律走 `httpGetJson`：桌面端的应用代理只注入 Rust 侧 reqwest，
 * webview 的 fetch 读不到（见 `src/services/http-get.ts` 模块文档）。
 *
 * 安装不在这里做：npm 包名交给 `installPlugin('npm:<name>')` 走
 * `omp plugin install`，安装链路（进度 / 冲突 / 装后自动安检）与市场条目共用。
 */
import { httpGetJson } from '@/services/http-get'
import type { NpmPackageDetail, NpmPackageEntry, NpmPackageType } from '@/api/omp/types'

const REGISTRY = 'https://registry.npmjs.org'
const SEARCH_ENDPOINT = `${REGISTRY}/-/v1/search`
/** npm 对单次 search 的 size 上限 */
const MAX_SEARCH_SIZE = 250
/** 单包 manifest 拉取的并发上限（与 pi-marketplace 插件同档） */
const MANIFEST_CONCURRENCY = 8
/** pi manifest 字段 → 面板资源类型 */
const MANIFEST_TYPE_KEYS: Array<[string, NpmPackageType]> = [
  ['extensions', 'extension'],
  ['skills', 'skill'],
  ['prompts', 'prompt'],
  ['themes', 'theme'],
]

/** `/<name>/latest` 精简文档里我们消费的字段（registry 返回的远不止这些） */
interface NpmLatestDoc {
  name?: unknown
  version?: unknown
  description?: unknown
  license?: unknown
  author?: unknown
  homepage?: unknown
  repository?: unknown
  keywords?: unknown
  dependencies?: unknown
  peerDependencies?: unknown
  devDependencies?: unknown
  maintainers?: unknown
  pi?: unknown
  dist?: { tarball?: unknown; fileCount?: unknown; unpackedSize?: unknown }
}

/** 搜索响应里单个命中的形状（registry 的 `objects[]` 元素） */
interface NpmSearchObject {
  package?: {
    name?: unknown
    version?: unknown
    description?: unknown
    keywords?: unknown
    publisher?: unknown
    date?: unknown
    links?: { npm?: unknown; homepage?: unknown; repository?: unknown }
  }
  downloads?: { monthly?: unknown; weekly?: unknown }
  score?: { final?: unknown }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** 从对象里取一个字符串字段；不是对象或缺字段时给空串（registry 数据不保证齐全） */
function objStr(value: unknown, key: string): string {
  if (!value || typeof value !== 'object' || !(key in value)) return ''
  return str((value as Record<string, unknown>)[key])
}

/** license 可能是 SPDX 字符串，也可能是 `{ type }` 旧式对象；统一成可展示文本 */
export function normalizeLicense(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  return objStr(value, 'type').trim()
}

/** 依赖表：非对象或值非字符串的项一律丢弃，避免模板里渲染出 undefined */
export function normalizeDependencies(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!value || typeof value !== 'object') return out
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

/** 主页优先 homepage，其次 repository（字符串或 `{ url }`） */
export function normalizeHomepage(doc: { homepage?: unknown; repository?: unknown }): string {
  const homepage = str(doc.homepage).trim()
  if (homepage) return homepage
  if (typeof doc.repository === 'string' && doc.repository.trim()) return doc.repository.trim()
  const url = objStr(doc.repository, 'url').trim().replace(/^git\+/, '').replace(/\.git$/, '')
  return url
}

/** author 可能是字符串或 `{ name, email }`；没有则退到第一个 maintainer。
 *  字符串分支原样返回（registry 的 author 由发布者自填，什么形态都有，
 *  例如 pi-marketplace 自己填的就是数字串 "507"）——展示层不替上游美化。 */
export function normalizeAuthor(author: unknown, maintainers: unknown): string {
  if (typeof author === 'string' && author.trim()) return author.trim()
  const name = objStr(author, 'name').trim()
  if (name) return name
  const first = Array.isArray(maintainers) ? maintainers[0] : undefined
  return objStr(first, 'name').trim()
}

/** 从包的 `pi` manifest 判定资源类型：只认非空数组字段 */
export function inferNpmPackageTypes(manifest: unknown): NpmPackageType[] {
  if (!manifest || typeof manifest !== 'object') return []
  const types: NpmPackageType[] = []
  for (const [key, type] of MANIFEST_TYPE_KEYS) {
    const field = (manifest as Record<string, unknown>)[key]
    if (Array.isArray(field) && field.length > 0) types.push(type)
  }
  return types
}

/** npm 市场排序口径 */
export type NpmSortKey = 'relevance' | 'downloads' | 'recent'

/**
 * 按口径重排当前已加载的条目（纯函数，不打网络）。
 *
 * 为什么本地排序而不是换 registry 参数：npm search 只按相关度排，没有
 * 「按下载量 / 按时间」的开关。下载量与发布时间在搜索响应里本来就有，
 * 拿到手重排一次即可，零额外请求。
 *
 * 局限：排序只作用于已加载页（默认 250 条）。pi-simple 这类相关度低、
 * 不在前 250 的包，换排序也不会出现——要找到它得用搜索框输名字。
 */
export function sortNpmPackages(entries: NpmPackageEntry[], key: NpmSortKey): NpmPackageEntry[] {
  if (key === 'relevance') return entries
  const sorted = [...entries]
  if (key === 'downloads') {
    sorted.sort((a, b) => b.monthlyDownloads - a.monthlyDownloads)
  } else {
    // publishedAt 是 ISO 串，字典序即时间序；空值（registry 未给 date）垫底
    sorted.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
  }
  return sorted
}

/** 搜索结果单条 → 面板行（纯函数） */
export function mapNpmSearchObject(object: NpmSearchObject): NpmPackageEntry {
  const pkg = object.package ?? {}
  return {
    name: str(pkg.name),
    version: str(pkg.version),
    description: str(pkg.description),
    keywords: strArray(pkg.keywords),
    author: objStr(pkg.publisher, 'username'),
    homepage: str(pkg.links?.homepage).trim() || str(pkg.links?.repository).trim(),
    monthlyDownloads: typeof object.downloads?.monthly === 'number' ? object.downloads.monthly : 0,
    publishedAt: str(pkg.date),
    installed: false,
    types: [],
  }
}

/** `/<name>/latest` 文档 → 详情（纯函数） */
export function mapNpmLatestDoc(doc: NpmLatestDoc, fallbackName: string): NpmPackageDetail {
  const dist = doc.dist ?? {}
  return {
    name: str(doc.name) || fallbackName,
    version: str(doc.version),
    description: str(doc.description),
    keywords: strArray(doc.keywords),
    author: normalizeAuthor(doc.author, doc.maintainers),
    homepage: normalizeHomepage(doc),
    license: normalizeLicense(doc.license),
    dependencies: normalizeDependencies(doc.dependencies),
    peerDependencies: normalizeDependencies(doc.peerDependencies),
    devDependencies: normalizeDependencies(doc.devDependencies),
    tarball: str(dist.tarball),
    fileCount: typeof dist.fileCount === 'number' ? dist.fileCount : 0,
    unpackedSize: typeof dist.unpackedSize === 'number' ? dist.unpackedSize : 0,
    types: inferNpmPackageTypes(doc.pi),
  }
}

/** 并发受限的 map：类型筛选要逐包补 manifest，几百个同时打会瞬间把连接打满 */
async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await mapper(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 搜索 pi 包。
 *
 * 默认一页拉满 250（npm 单次 search 的上限）：`keywords:pi-package` 在 npm 上有
 * 上万条，只给 30 条等于让用户以为生态只有这么点东西。
 *
 * `type` 传了才逐包拉 manifest 判类型（多一倍请求，只在用户真的按类型筛时
 * 发生）。`from` 是 npm search 的分页偏移，供「加载更多」续拉。
 */
export async function searchNpmPackages(
  query: string,
  options: { type?: NpmPackageType | ''; limit?: number; from?: number } = {},
): Promise<NpmPackageEntry[]> {
  const text = ['keywords:pi-package', query.trim()].filter(Boolean).join(' ')
  const size = Math.min(Math.max(options.limit ?? MAX_SEARCH_SIZE, 1), MAX_SEARCH_SIZE)
  const from = Math.max(options.from ?? 0, 0)
  const data = await httpGetJson<{ objects?: NpmSearchObject[] }>(
    `${SEARCH_ENDPOINT}?text=${encodeURIComponent(text)}&size=${size}${from > 0 ? `&from=${from}` : ''}`,
    {
      accept: 'application/json',
      timeoutMs: 20_000,
    },
  )
  const entries = (data.objects ?? []).map(mapNpmSearchObject).filter((entry) => entry.name)
  if (!options.type) return entries
  return mapWithConcurrency(entries, MANIFEST_CONCURRENCY, async (entry) => ({
    ...entry,
    types: await npmPackageTypesOf(entry.name),
  }))
}

/** 单包的 pi manifest 类型；manifest 拉不到（404 / 网络）时返回空数组 */
async function npmPackageTypesOf(name: string): Promise<NpmPackageType[]> {
  try {
    const doc = await httpGetJson<NpmLatestDoc>(`${REGISTRY}/${encodeURIComponent(name)}/latest`, {
      timeoutMs: 15_000,
    })
    return inferNpmPackageTypes(doc.pi)
  } catch {
    return []
  }
}

/** 包详情：manifest、依赖、体积、许可证一次给全（安装前的评估材料）。
 *
 * 走 `/<name>/latest` 完整文档（实测 2~5 KB，与精简视图体积相当）：
 * 精简视图（`Accept: application/vnd.npm.install-v1+json`）registry 的支持
 * 逐包不一致，实测 pi-purge / pi-marketplace / @types/node 都返回 406，
 * 那些包的详情与类型判定会整片落空。 */
export async function npmPackageDetail(name: string): Promise<NpmPackageDetail> {
  const doc = await httpGetJson<NpmLatestDoc>(`${REGISTRY}/${encodeURIComponent(name)}/latest`, {
    timeoutMs: 15_000,
  })
  return mapNpmLatestDoc(doc, name)
}

/** 标记已安装：npm 插件名不带 `npm:` 前缀，两侧按裸名比对 */
export function markInstalledNpmPackages(entries: NpmPackageEntry[], installedNames: Iterable<string>): NpmPackageEntry[] {
  const installed = new Set(installedNames)
  return entries.map((entry) => ({ ...entry, installed: installed.has(entry.name) }))
}

/**
 * 查 npm registry 上某个包的最新版本号。
 *
 * 为什么需要它：omp 的 `plugin upgrade --dry-run` **只覆盖市场插件**，
 * npm 插件不在其中（实测输出恒为「All marketplace plugins are up to date」）。
 * npm 插件的更新判定只能自己查 registry。
 *
 * **不请求精简视图**（`Accept: application/vnd.npm.install-v1+json`）：
 * registry 对它的支持逐包不一致——实测 cc-safety-net 返回 200，pi-purge /
 * pi-marketplace / @types/node 返回 **406**。精简视图省不了多少字节
 * （`/<name>/latest` 完整文档实测只有 2~5 KB），却会让大半包查不到版本。
 *
 * 取不到（404 / 网络失败）时返回空串：包没发布到 npm（如本地装的三方包）
 * 或网络不通，两者都不该当成「有更新」——宁可漏报也不误报。
 */
export async function npmLatestVersion(name: string): Promise<string> {
  const trimmed = name.trim()
  if (!trimmed) return ''
  try {
    const doc = await httpGetJson<NpmLatestDoc>(`${REGISTRY}/${encodeURIComponent(trimmed)}/latest`, {
      timeoutMs: 15_000,
    })
    return str(doc.version).trim()
  } catch {
    return ''
  }
}

/**
 * 批量查最新版本（并发受限）：包名 → 最新版本号，查不到的包不在结果里。
 *
 * 启动路径上跑，每个已装 npm 插件一个请求；并发必须夹住，否则插件一多就会
 * 同时打满连接。
 */
export async function npmLatestVersions(names: string[]): Promise<Map<string, string>> {
  const latest = new Map<string, string>()
  const wanted = [...new Set(names.map((name) => name.trim()).filter(Boolean))]
  if (wanted.length === 0) return latest
  await mapWithConcurrency(wanted, MANIFEST_CONCURRENCY, async (name) => {
    const version = await npmLatestVersion(name)
    if (version) latest.set(name, version)
  })
  return latest
}
