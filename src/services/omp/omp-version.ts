/**
 * omp 版本比较与「最新版本」查询。
 *
 * 「最新版本」按**安装渠道**取天花板，而不是固定先 npm 后 GitHub：
 * npm / bun 渠道装的是 npm 包，天花板就是 npm registry 上的版本；官方安装脚本装的是
 * 独立二进制，跟的是 GitHub 发行版。两边发布节奏并不同步（2026-09-27 上午实测：GitHub
 * 已发 18.3.4，npm 仍停在 18.3.2，且 script 渠道那份连 `omp update` 也自认已是最新；
 * 同日下午 npm 才补发 18.3.4），拿 GitHub 的版本去判「npm 装的那份是否过期」，只会
 * 造出一个永远升不上的更新提示：用户每次启动都被告知有更新，点下去版本纹丝不动。
 *
 * 上游版本（GitHub）另取一份，只在「本渠道已是最新」时用于说明上游领先，不参与过时判定。
 * 浏览器预览模式不联网，返回固定值以便预览 UI 的「有更新」态。
 *
 * npm 渠道的天花板还必须做**原生二进制对齐**（2026-10-01 实测事故）：omp 主包对
 * `@oh-my-pi/pi-natives-<平台>` 是精确版本钉死的 optional 依赖，主包已发、平台包未跟上
 * （上游漏发或用户镜像源同步滞后）时，npm 会静默跳过 404 的 optional 依赖并返回成功，
 * 装出一个启动即崩的 omp。所以「可更新到」的版本必须两侧都有发布。检查还要用
 * **用户 npm 实际配置的 registry**（.npmrc 可指向镜像）：对着官方源检查、经镜像安装，
 * 两个库的可见版本不一致，同样会造出必坏的更新。
 */
import { isTauriRuntime } from '@/api/omp/bridge'
import { httpGetJson } from '@/services/http-get'

const NPM_OFFICIAL_REGISTRY = 'https://registry.npmjs.org'
const GITHUB_LATEST_URL = 'https://api.github.com/repos/can1357/oh-my-pi/releases/latest'
const REQUEST_TIMEOUT = 8000

/** 浏览器预览模式下的模拟最新版本（仅用于演示「有更新」态） */
const PREVIEW_LATEST = '18.2.0'

export type OmpLatestSource = 'npm' | 'github' | 'preview'

export interface OmpLatestVersion {
  /** 当前渠道能升到的最新版本；空字符串表示取不到（交由调用方提示重试） */
  latest: string
  source: OmpLatestSource | ''
  /** 上游（GitHub 发行版）已发布、但本渠道尚未收录的版本；不领先时为空 */
  upstream: string
}

/** npm 渠道天花板查询的上下文：检查必须与安装同源、同平台 */
export interface OmpLatestContext {
  /** 用户 npm 实际使用的 registry（来自 Rust 读 `npm config get registry`）；缺省官方源 */
  registry?: string
  /** 运行平台：windows / macos / linux */
  platform?: string
  /** CPU 架构：x86_64 / aarch64 */
  arch?: string
}

/**
 * 带超时的 JSON GET：桌面端经 Rust（应用网络代理对 webview fetch 不可见，
 * 企业网里版本检查会静默失败），浏览器预览直连。
 */
async function fetchJson(url: string, timeoutMs: number, accept?: string): Promise<Record<string, unknown>> {
  // 沿用旧有形态：未显式指定时按 JSON 场景给 Accept
  return httpGetJson<Record<string, unknown>>(url, { timeoutMs, accept: accept ?? 'application/json' })
}

function normalize(value: string): string {
  return value.trim().replace(/^v/i, '')
}

/** registry 归一成无尾斜杠的 https URL；空的回退官方源 */
function normalizeRegistry(registry?: string): string {
  const trimmed = (registry ?? '').trim().replace(/\/+$/, '')
  return /^https?:\/\//.test(trimmed) ? trimmed : NPM_OFFICIAL_REGISTRY
}

async function readNpmLatest(registry: string): Promise<string> {
  try {
    const doc = await fetchJson(`${registry}/@oh-my-pi/pi-coding-agent/latest`, REQUEST_TIMEOUT)
    return typeof doc.version === 'string' ? normalize(doc.version) : ''
  } catch {
    // registry 不可达（离线 / 代理限制）
    return ''
  }
}

async function readGithubVersion(): Promise<string> {
  try {
    const release = await fetchJson(GITHUB_LATEST_URL, REQUEST_TIMEOUT)
    return typeof release.tag_name === 'string' ? normalize(release.tag_name) : ''
  } catch {
    return ''
  }
}

/* ---------- 原生二进制对齐 ---------- */

/** 平台 + 架构 → 二进制包后缀；未知平台返回 null（该机器无从对齐，交由健康检查兜底） */
function nativesPackageSuffix(platform?: string, arch?: string): string | null {
  const os = platform === 'windows' ? 'win32' : platform === 'macos' ? 'darwin' : platform === 'linux' ? 'linux' : null
  const cpu = arch === 'x86_64' ? 'x64' : arch === 'aarch64' || arch === 'arm64' ? 'arm64' : null
  return os && cpu ? `${os}-${cpu}` : null
}

/** 二进制包版本列表的会话级缓存：列表只增不减，重复检查不必反复拉几百 KB 元数据 */
const nativesVersionsCache = new Map<string, string[]>()

/** 测试用：清空版本列表缓存，避免用例间互相污染 */
export function resetNativesVersionsCacheForTests(): void {
  nativesVersionsCache.clear()
}

async function readNativesVersions(registry: string, pkg: string): Promise<string[]> {
  const cacheKey = `${registry}/${pkg}`
  const cached = nativesVersionsCache.get(cacheKey)
  if (cached) return cached
  try {
    // 精简元数据（npm 的 install 视图）只含版本号等必要字段；镜像源不认这个 Accept
    // 时会回全量 packument，形状一致只是更大，仍可解析
    const doc = await fetchJson(`${registry}/${pkg}`, REQUEST_TIMEOUT, 'application/vnd.npm.install-v1+json')
    const versions = Object.keys((doc.versions as Record<string, unknown> | undefined) ?? {})
    nativesVersionsCache.set(cacheKey, versions)
    return versions
  } catch {
    return []
  }
}

async function readNativesDistLatest(registry: string, pkg: string): Promise<string> {
  try {
    const doc = await fetchJson(`${registry}/-/package/${pkg}/dist-tags`, REQUEST_TIMEOUT)
    const latest = (doc.latest as unknown) ?? ''
    return typeof latest === 'string' ? normalize(latest) : ''
  } catch {
    return ''
  }
}

/** 纯数字点分版本（对齐候选要参与排序与拼接，预发布后缀一律不认） */
function isPlainVersion(version: string): boolean {
  return /^\d+(\.\d+)*$/.test(version.trim())
}

/**
 * 主包最新版与二进制包已发布版本取交集上限：主包版本在二进制侧精确存在则直接用；
 * 否则取二进制侧 ≤ 主包最新、且有发布的最高版本。两侧对不上（返回 null）由调用方
 * 回退主包版本 —— 对齐检查是「别主动推一个必坏版本」，最后的防线是更新后健康检查。
 */
export function pickAlignedLatest(mainLatest: string, nativesVersions: string[]): string | null {
  if (!mainLatest) return null
  if (nativesVersions.includes(mainLatest)) return mainLatest
  const candidates = nativesVersions.filter((version) => isPlainVersion(version) && compareVersions(version, mainLatest) <= 0)
  if (!candidates.length) return null
  return candidates.reduce((best, current) => (compareVersions(best, current) >= 0 ? best : current))
}

/** 单个包与 mainLatest 对齐的上限；探测不到更低版本时返回 null（不降级） */
async function alignedCapForPackage(
  registry: string,
  pkg: string,
  mainLatest: string,
): Promise<string | null> {
  const latest = await readNativesDistLatest(registry, pkg)
  if (latest && latest === mainLatest) return mainLatest
  const versions = await readNativesVersions(registry, pkg)
  if (versions.length) {
    return pickAlignedLatest(mainLatest, versions) ?? mainLatest
  }
  // 版本列表拿不到：dist-tag 有值且不超前时信 dist-tag（镜像同步滞后的常见形态）
  return latest && !isVersionOutdated(mainLatest, latest) ? latest : null
}

/**
 * npm 渠道天花板对齐原生二进制包。
 *
 * 主包精确钉死中间包 `@oh-my-pi/pi-natives`，中间包再钉死平台包
 * `@oh-my-pi/pi-natives-<平台>`：两侧都可能滞后。只查平台包会漏掉中间包缺失
 * （2026-12-24 实测镜像的平台包已到 19.8.14、中间包停在 19.8.13，bun 报
 * `@oh-my-pi/pi-natives@19.8.14 failed to resolve`），两个包都要对齐取交集上限。
 *
 * 快路径走 dist-tags（一次小请求，两边一致即对齐）；不一致再拉版本列表找交集上限。
 * 所有探测都失败时回退主包版本（fail-open：更新侧还有健康检查 + 自动回滚兜底）。
 */
async function alignWithNatives(
  registry: string,
  mainLatest: string,
  context?: OmpLatestContext,
): Promise<string> {
  const suffix = nativesPackageSuffix(context?.platform, context?.arch)
  if (!suffix) return mainLatest
  let target = mainLatest
  for (const pkg of ['@oh-my-pi/pi-natives', `@oh-my-pi/pi-natives-${suffix}`]) {
    const cap = await alignedCapForPackage(registry, pkg, target)
    if (cap && compareVersions(cap, target) < 0) target = cap
  }
  return target
}

/**
 * 该渠道的版本天花板来自哪个源：npm / bun 装的是 npm 包，只有 script / brew /
 * nix / mise 这类装独立二进制的渠道才跟 GitHub 发行版。
 */
export function latestSourceForChannel(channel: string): 'npm' | 'github' {
  return channel === 'npm' || channel === 'bun' ? 'npm' : 'github'
}

/**
 * 查询当前渠道能升到的最新版本。
 *
 * @param channel Rust 侧推断出的安装渠道，决定版本天花板取自哪个源
 * @param context npm 渠道的对齐上下文（registry / platform / arch）
 */
export async function fetchLatestOmpVersion(channel = 'unknown', context?: OmpLatestContext): Promise<OmpLatestVersion> {
  if (!isTauriRuntime()) return { latest: PREVIEW_LATEST, source: 'preview', upstream: '' }

  if (latestSourceForChannel(channel) === 'npm') {
    const registry = normalizeRegistry(context?.registry)
    const mainLatest = await readNpmLatest(registry)
    if (!mainLatest) {
      // registry 取不到时**不**拿 GitHub 顶替：GitHub 往往领先，那会把「上游已发布」
      // 误判成「你这份可以更新」，重新造出升不上的提示。宁可报检测失败让用户重试。
      return { latest: '', source: '', upstream: await readGithubVersion() }
    }
    const latest = await alignWithNatives(registry, mainLatest, context)
    // 只有「本渠道已是最新」时才多问一次上游：这时「上游有更新、只是本渠道还没发」
    // 才是用户需要知道的事；本渠道本身落后时这句提示没有意义。
    const github = await readGithubVersion()
    return { latest, source: 'npm', upstream: isVersionOutdated(latest, github) ? github : '' }
  }

  const github = await readGithubVersion()
  if (github) return { latest: github, source: 'github', upstream: '' }
  // GitHub 取不到才回落 npm：npm 的版本只会更低，判不出过时是保守方向，不会误报。
  const npm = await readNpmLatest(NPM_OFFICIAL_REGISTRY)
  return { latest: npm, source: npm ? 'npm' : '', upstream: '' }
}

/** 版本号拆成数字段；忽略预发布后缀（18.1.20-beta.1 视作 18.1.20） */
function segments(version: string): number[] {
  const core = normalize(version).split('-')[0] ?? ''
  return core.split('.').map((part) => {
    const value = Number.parseInt(part, 10)
    return Number.isFinite(value) ? value : 0
  })
}

/** 语义化版本比较：a > b 返回 1，a < b 返回 -1，相等返回 0 */
export function compareVersions(a: string, b: string): number {
  const left = segments(a)
  const right = segments(b)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

/** 当前版本是否落后于最新版本 */
export function isVersionOutdated(current: string, latest: string): boolean {
  if (!current || !latest) return false
  return compareVersions(current, latest) < 0
}
