/**
 * 桌面端「应用更新」检查：读 Gitee 公开的 release 列表页，取最新 tag 与安装器直链。
 *
 * 为什么不用 `api/v5/.../releases/latest`：Gitee 对匿名调用该 API 一律返回
 * 403 `Forbidden (Rate Limit Exceeded)`（2026-10-21 实测：任何仓库、任何 UA、
 * 任何出口 IP 都如此，带 access_token 才 200）。应用里不该内置私人令牌，
 * 所以改读仍然匿名可读的 HTML 列表页；解析是纯字符串匹配，失败一律返回 null。
 *
 * 为什么不走 webview 的 fetch：列表页没有 `Access-Control-Allow-Origin`，
 * 会被同源策略挡下，因此由 Rust 侧取 HTML（`fetch_releases_page`）。
 *
 * 为什么不用 version.json：那是 Web 部署时代的做法 —— 清单与应用同源，
 * 桌面版里它就是「当前这份构建」自己的产物，buildId 恒等，永远检测不到新版本。
 */
import { fetchReleasesPage } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { compareVersions } from './omp-version'
import { detectAppPlatform, type AppPlatform } from './app-platform'

const SITE = 'https://gitee.com'
const OWNER = 'argustang'
const REPO = 'omp-desktop'
const RELEASE_TAG_URL = (tag: string) => `${SITE}/${OWNER}/${REPO}/releases/tag/${tag}`

/** 浏览器预览模式的模拟最新版本（仅用于演示「有更新」态，不联网） */
const PREVIEW_RELEASE_VERSION = '0.99.0'
const PREVIEW_ASSET_NAME = `OMP Desktop_${PREVIEW_RELEASE_VERSION}_x64-setup.exe`

export interface AppRelease {
  /** 版本号（已去掉 v 前缀），如 0.15.0 */
  version: string
  /** 原始 tag，如 v0.15.0 */
  tag: string
  /** 发布页地址（兜底「打开下载页」用） */
  url: string
  /** 发布时间（ISO 字符串，可能为空） */
  publishedAt: string
  /**
   * 安装器直链（release 附件；为空表示该 release 没挂**本平台**的安装包，
   * 只能走下载页）。
   *
   * 同一个 tag 可以同时挂多个平台的产物（Windows 的 `*-setup.exe` 与
   * Linux 的 `*.deb`），这里只给本平台可用的那一个——把别的平台的包
   * 当成自己的更新，装上去必然失败。
   */
  assetUrl: string
  /** 安装器文件名（展示与日志用） */
  assetName: string
  /**
   * 安装器字节数。列表页不提供，恒为 0（进度条的 total 由 Rust 从
   * Content-Length 推、经进度事件回传）。保留字段是为了不改状态机契约。
   */
  assetSize: number
}

/**
 * semver 比较：a > b 返回 1，a < b 返回 -1，相等返回 0。
 *
 * 直接复用 omp-version 的 compareVersions：这里原来有一份自己的实现，
 * 它不剥预发布后缀（`1.2.0-rc1` 的 rc1 被当成 0），而那份剥——
 * 同一套版本语义在两个文件里口径相反，改一处忘另一处就会出现
 * 「应用自己说该更新、omp 那边说不用」这类对不上的结论。
 */
export const compareSemver = compareVersions

/** 远端版本是否比当前版本新 */
export function isRemoteNewer(current: string, remote: string): boolean {
  return compareSemver(remote, current) > 0
}

/**
 * 列表页里一个 release 块的起始标记。
 *
 * 不能带 `g`：`exec` 会把 `lastIndex` 留在正则对象上，下一次调用从上次位置
 * 继续找，第二次就找不到首块、`tag` 变 undefined。这里只需要第一个匹配。
 */
const RELEASE_BLOCK = /<div class='release-tag-item' data-tag='([^']+)'/
/** release 块的开头标记（用于切出首个块的内容） */
const BLOCK_START = "class='release-tag-item'"
/** 时间戳：`<span class='release-time' data-commit-date='2026-10-21 20:16:34 +0800'>` */
const RELEASE_TIME = /class='release-time' data-commit-date='([^']+)'/
/**
 * 发布产物直链：release 下载区里指向附件的相对链接。
 *
 * 不写死后缀——同一个 tag 会同时挂 Windows 的 `*-setup.exe` 与 Linux 的
 * `*.deb`，按平台在匹配结果里挑。写死 `.exe` 时 Linux 发布会「有更新但
 * 没有安装包」，Windows 端也会把 deb 认成不存在的资产。
 */
const ASSET_LINK = /href="(\/[^"]*\/releases\/download\/[^"]+)"/g

/**
 * 切出**首个** release 块的内容（不含下一个块的起始标签）。
 *
 * 为什么必须切块：安装器链接在整页里搜的话，最新 release 没挂 exe 时
 * （CI 还没产出、或只发了源码 tag）会命中**旧版本**的安装器直链——
 * 应用于是把旧版本当成新版本下载安装。块内搜才不会跨版本串味。
 */
function firstReleaseBlock(html: string): { tag: string; body: string } | null {
  const match = RELEASE_BLOCK.exec(html)
  if (!match) return null
  const start = match.index
  const next = html.indexOf(BLOCK_START, start + match[0].length)
  return {
    tag: decodeEntities(match[1]).trim(),
    body: next >= 0 ? html.slice(start, next) : html.slice(start),
  }
}

/** HTML 实体反转义（只处理会出现在链接与文本里的几种） */
function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

/**
 * 各平台的发布产物后缀（按文件名结尾匹配）。
 *
 * Windows 用 NSIS 安装器（`*_x64-setup.exe`），Linux 用 deb 包（`*_amd64.deb`）。
 * macOS 本项目不发产物，故没有对应项——macOS 端永远退化为「打开下载页」。
 */
const PLATFORM_ASSET_SUFFIXES: Record<AppPlatform, string[]> = {
  windows: ['-setup.exe', '.exe'],
  linux: ['.deb'],
  macos: [],
}

/**
 * 在 release 块内挑出本平台可用的安装包。
 *
 * 规则：按 `PLATFORM_ASSET_SUFFIXES` 的顺序取第一个命中的后缀——Windows 先认
 * 精确的 `-setup.exe`（NSIS 命名）再退到任意 `.exe`；Linux 只认 `.deb`。
 * **本平台一个都没有时返回 null**：宁可让前端退化成「打开下载页」，
 * 也不能把另一个平台的包当成自己的更新（下载了也装不上）。
 */
function pickPlatformAsset(
  links: { name: string; url: string }[],
  platform: AppPlatform,
): { name: string; url: string } | null {
  for (const suffix of PLATFORM_ASSET_SUFFIXES[platform]) {
    const hit = links.find((item) => item.name.toLowerCase().endsWith(suffix))
    if (hit) return hit
  }
  return null
}

/**
 * release 列表页 HTML → 视图模型；解析失败返回 null。
 *
 * 只取**第一个** release 块（列表按发布时间倒序，首块即最新）。安装包直链按
 * **当前平台**挑（Windows 取 exe、Linux 取 deb）；本平台没有对应产物时
 * assetUrl 为空，前端退化为「打开下载页」。
 */
export function parseReleasesPage(html: string, platform: AppPlatform = detectAppPlatform()): AppRelease | null {
  if (typeof html !== 'string' || !html) return null

  const block = firstReleaseBlock(html)
  if (!block) return null
  const tag = block.tag
  if (!tag) return null

  // 时间与安装包都只在首个块内找：列表页里每块都有，跨块搜会串到旧版本
  const publishedAt = RELEASE_TIME.exec(block.body)?.[1]?.trim() ?? ''

  const links: { name: string; url: string }[] = []
  for (const match of block.body.matchAll(ASSET_LINK)) {
    const url = `${SITE}${decodeEntities(match[1])}`
    const name = decodeURIComponent(url.split('/').pop() ?? '')
    // 源码包（archive/refs/tags/*.zip）不是发布产物，不参与挑选
    if (!name.toLowerCase().endsWith('.exe') && !name.toLowerCase().endsWith('.deb')) continue
    links.push({ name, url })
  }
  const asset = pickPlatformAsset(links, platform)

  return {
    version: tag.replace(/^v/i, ''),
    tag,
    url: RELEASE_TAG_URL(tag),
    publishedAt,
    assetUrl: asset?.url ?? '',
    assetName: asset?.name ?? '',
    assetSize: 0,
  }
}

/** 拉取最新 release；网络失败 / 解析失败返回 null（调用方按「检查失败」处理） */
export async function fetchLatestRelease(): Promise<AppRelease | null> {
  if (!isTauriRuntime()) {
    // 预览模式不联网：返回模拟版本，方便看「有更新」态与整条更新链路
    // （下载/安装走 mock 层，URL 不会真的被访问）
    return {
      version: PREVIEW_RELEASE_VERSION,
      tag: `v${PREVIEW_RELEASE_VERSION}`,
      url: RELEASE_TAG_URL(`v${PREVIEW_RELEASE_VERSION}`),
      publishedAt: '',
      assetUrl: `https://example.com/${encodeURIComponent(PREVIEW_ASSET_NAME)}`,
      assetName: PREVIEW_ASSET_NAME,
      assetSize: 5_700_000,
    }
  }
  try {
    return parseReleasesPage(await fetchReleasesPage())
  } catch {
    return null
  }
}
