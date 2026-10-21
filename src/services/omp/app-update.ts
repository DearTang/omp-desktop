/**
 * 桌面端「应用更新」检查：查 Gitee 公开 Release（匿名可读，无需令牌）。
 *
 * 为什么不再用 version.json：那是 Web 部署时代的做法 —— 清单与应用同源，
 * 桌面版里 `version.json` 就是「当前这份构建」自己的产物，buildId 恒等，
 * 比对结果永远是「已是最新」，检测不到任何新版本。
 * 改为比对发布平台的 release tag（与打包流程同源：tag = vX.Y.Z）。
 *
 * 同时解析 release 附件里的 NSIS 安装器直链：应用内下载 + 静默安装都靠它，
 * 正常流程不再跳转 Gitee 下载页（见 services/omp/session… 之外的应用更新 store）。
 */
import { isTauriRuntime } from '@/api/omp/bridge'
import { compareVersions } from './omp-version'

const OWNER = 'argustang'
const REPO = 'omp-desktop'
const RELEASE_LATEST_URL = `https://gitee.com/api/v5/repos/${OWNER}/${REPO}/releases/latest`
const RELEASE_TAG_URL = (tag: string) => `https://gitee.com/${OWNER}/${REPO}/releases/tag/${tag}`
/**
 * 超时按「冷连接实测」定，不按热连接：首次请求要建连 + TLS 握手，
 * 实测 Gitee releases/latest 冷 5.05s / 热 0.35s。8s 只比冷连接多 3s 余量，
 * 弱网下必然踩线，表现为「检查更新失败」或空手而归。
 */
const REQUEST_TIMEOUT = 20_000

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
  /** 安装器直链（release 附件；为空表示该 release 没挂 exe，只能走下载页） */
  assetUrl: string
  /** 安装器文件名（展示与日志用） */
  assetName: string
  /** 安装器字节数（0 = 未提供） */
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

interface ReleaseAsset {
  name: string
  url: string
  size: number
}

/** release 附件 → 安装器条目（只认 .exe，优先 `*-setup.exe` 这个 NSIS 命名） */
function pickInstallerAsset(assets: unknown): ReleaseAsset | null {
  if (!Array.isArray(assets)) return null
  const exes: ReleaseAsset[] = []
  for (const raw of assets) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : ''
    const url = typeof record.browser_download_url === 'string' ? record.browser_download_url : ''
    if (!url || !name.toLowerCase().endsWith('.exe')) continue
    const size = typeof record.size === 'number' && record.size > 0 ? record.size : 0
    exes.push({ name, url, size })
  }
  if (exes.length === 0) return null
  return exes.find((item) => item.name.toLowerCase().endsWith('-setup.exe')) ?? exes[0]
}

/** Gitee releases/latest 响应 → 视图模型（字段缺失即视为解析失败） */
export function parseReleasePayload(payload: unknown): AppRelease | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const tag = typeof record.tag_name === 'string' ? record.tag_name.trim() : ''
  if (!tag) return null
  const asset = pickInstallerAsset(record.assets)
  return {
    version: tag.replace(/^v/i, ''),
    tag,
    url: RELEASE_TAG_URL(tag),
    publishedAt: typeof record.created_at === 'string' ? record.created_at : '',
    assetUrl: asset?.url ?? '',
    assetName: asset?.name ?? '',
    assetSize: asset?.size ?? 0,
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
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT)
  try {
    const response = await fetch(RELEASE_LATEST_URL, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) return null
    return parseReleasePayload(await response.json())
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
