/**
 * 应用更新检查（桌面版）：semver 比较、远端版本判定、Gitee release 列表页解析。
 *
 * 背景：桌面版曾复用 Web 的 version.json 清单（与应用同源 = 自己这份构建的产物），
 * buildId 恒等，检查结果永远是「已是最新」；改用发布平台 release tag 后又撞上
 * Gitee 把 API v5 的匿名调用限流成 403，于是改成解析匿名可读的 releases HTML。
 */
import { describe, expect, it } from 'vitest'
import { compareSemver, fetchLatestRelease, isRemoteNewer, parseReleasesPage } from '@/services/omp/app-update'

/** 真实页面片段（2026-10-21 抓自 gitee.com/argustang/omp-desktop/releases，节选） */
const PAGE = `
<div class='releases-sidebar'>
<a class='releases-sidebar-item' data-tag='v1.58.0' href='#release-v1.58.0'>
<span class='tag-text' title='v1.58.0'>v1.58.0</span>
<span class='ui label latest-version'>最新版</span>
</a>
</div>
<div class='release-tag-item' data-tag='v1.58.0' id='release-v1.58.0'>
<span class='release-time' data-commit-date='2026-10-21 20:16:34 +0800'>
2026-10-21 20:17
</span>
<div class='footer'>
<a href="/argustang/omp-desktop/releases/download/v1.58.0/OMP%20Desktop_1.58.0_x64-setup.exe"><i class='file archive outline icon'></i>
OMP Desktop_1.58.0_x64-setup.exe
</a>
<a class="download-archive" href="/argustang/omp-desktop/archive/refs/tags/v1.58.0.zip">Source code (zip)</a>
</div>
</div>
<div class='release-tag-item' data-tag='v1.57.0' id='release-v1.57.0'>
<a href="/argustang/omp-desktop/releases/download/v1.57.0/OMP%20Desktop_1.57.0_x64-setup.exe">old</a>
</div>
`

describe('应用更新：semver 比较', () => {
  it('主/次/补丁逐段比较，忽略 v 前缀', () => {
    expect(compareSemver('0.14.0', '0.13.0')).toBe(1)
    expect(compareSemver('0.13.0', '0.14.0')).toBe(-1)
    expect(compareSemver('0.14.0', '0.14.0')).toBe(0)
    expect(compareSemver('v0.14.1', '0.14.0')).toBe(1)
    expect(compareSemver('1.0.0', '0.99.99')).toBe(1)
  })

  it('段数不同时短的一侧按 0 补齐', () => {
    expect(compareSemver('0.14', '0.14.0')).toBe(0)
    expect(compareSemver('0.14.0.1', '0.14.0')).toBe(1)
  })

  it('非法段按 0 处理且不抛异常', () => {
    expect(compareSemver('0.x.0', '0.0.0')).toBe(0)
    expect(compareSemver('abc', '0.0.0')).toBe(0)
  })
})

describe('应用更新：远端版本判定与列表页解析', () => {
  it('只在远端更高时判定有新版本', () => {
    expect(isRemoteNewer('0.13.0', '0.14.0')).toBe(true)
    expect(isRemoteNewer('0.14.0', '0.14.0')).toBe(false)
    expect(isRemoteNewer('0.15.0', '0.14.0')).toBe(false)
  })

  it('解析列表页首个 release：tag、发布页地址、时间', () => {
    const release = parseReleasesPage(PAGE, 'windows')
    expect(release?.version).toBe('1.58.0')
    expect(release?.tag).toBe('v1.58.0')
    expect(release?.url).toBe('https://gitee.com/argustang/omp-desktop/releases/tag/v1.58.0')
    expect(release?.publishedAt).toContain('2026-10-21')
  })

  it('安装器直链还原成绝对地址并解码文件名', () => {
    const release = parseReleasesPage(PAGE, 'windows')
    expect(release?.assetUrl).toBe(
      'https://gitee.com/argustang/omp-desktop/releases/download/v1.58.0/OMP%20Desktop_1.58.0_x64-setup.exe',
    )
    expect(release?.assetName).toBe('OMP Desktop_1.58.0_x64-setup.exe')
    // 列表页不给字节数：进度条的 total 由 Rust 从 Content-Length 推
    expect(release?.assetSize).toBe(0)
  })

  it('取最新那条（首块），不取后面更旧的 release', () => {
    // 页面第二块挂的是 v1.57.0 的安装器；若实现取了「最后一个」就会拿到旧版
    expect(parseReleasesPage(PAGE, 'windows')?.tag).toBe('v1.58.0')
  })

  it('页面异常（空串 / 无 release 块 / 非字符串）返回 null，交给调用方显示「检查失败」', () => {
    expect(parseReleasesPage('')).toBeNull()
    expect(parseReleasesPage('<html><body>登录后查看</body></html>')).toBeNull()
    expect(parseReleasesPage(null as unknown as string)).toBeNull()
    expect(parseReleasesPage(undefined as unknown as string)).toBeNull()
  })

  it('没有 exe 附件时 assetUrl 为空（前端退化为「打开下载页」）', () => {
    // 只挂源码包、不挂安装器的 release（真实存在过的形态）
    const noAsset = `
<div class='release-tag-item' data-tag='v1.59.0' id='release-v1.59.0'>
<a class="download-archive" href="/argustang/omp-desktop/archive/refs/tags/v1.59.0.zip">Source code (zip)</a>
</div>`
    const release = parseReleasesPage(noAsset, 'windows')
    expect(release?.tag).toBe('v1.59.0')
    expect(release?.assetUrl).toBe('')
    expect(release?.assetName).toBe('')
  })

  it('最新 release 没挂安装器时不能捡旧版本的直链（否则会把旧版当新版装）', () => {
    // 最新块只有源码包，下面那块挂 v1.57.0 的安装器：
    // 在整页里搜 exe 会命中它 → 应用下载 1.57.0 却以为是 1.58.0 的更新
    const mixed = `
<div class='release-tag-item' data-tag='v1.58.0' id='release-v1.58.0'>
<span class='release-time' data-commit-date='2026-10-21 20:16:34 +0800'>2026-10-21</span>
<a class="download-archive" href="/argustang/omp-desktop/archive/refs/tags/v1.58.0.zip">Source code (zip)</a>
</div>
<div class='release-tag-item' data-tag='v1.57.0' id='release-v1.57.0'>
<a href="/argustang/omp-desktop/releases/download/v1.57.0/OMP%20Desktop_1.57.0_x64-setup.exe">old</a>
</div>`
    const release = parseReleasesPage(mixed, 'windows')
    expect(release?.tag).toBe('v1.58.0')
    // 首个块里没有 exe：必须为空，让前端退化为「打开下载页」
    expect(release?.assetUrl).toBe('')
    expect(release?.assetName).toBe('')
    // 发布时间仍取自首个块
    expect(release?.publishedAt).toBe('2026-10-21 20:16:34 +0800')
  })

  it('浏览器预览模式返回模拟版本，不发网络请求', async () => {
    const release = await fetchLatestRelease()
    expect(release?.version).toBe('0.99.0')
    expect(release?.url).toContain('/releases/tag/v0.99.0')
    // 预览也要有可点的安装包地址，整条更新链路才走得通（下载走 mock 层）
    expect(release?.assetUrl).not.toBe('')
  })
})

/**
 * 按平台挑发布产物。
 *
 * 背景：同一个 release tag 会同时挂多个平台的产物（Windows 的
 * `*-setup.exe` 与 Linux 的 `*.deb`）。v1.74.0 只挂了 deb，Windows 端此前
 * 在块内只找 `.exe`，于是「有更新 v1.74.0」却永远装不上。
 */
describe('应用更新：按平台挑发布产物', () => {
  /** 两个平台产物都在首个 release 块里的真实形态 */
  const BOTH = `
<div class='release-tag-item' data-tag='v1.74.0' id='release-v1.74.0'>
<span class='release-time' data-commit-date='2026-11-01 16:47:49 +0800'>2026-11-01</span>
<div class='footer'>
<a href="/argustang/omp-desktop/releases/download/v1.74.0/OMP%20Desktop_1.74.0_amd64.deb"><i class='file archive outline icon'></i>
OMP Desktop_1.74.0_amd64.deb
</a>
<a href="/argustang/omp-desktop/releases/download/v1.74.0/OMP%20Desktop_1.74.0_x64-setup.exe"><i class='file archive outline icon'></i>
OMP Desktop_1.74.0_x64-setup.exe
</a>
<a class="download-archive" href="/argustang/omp-desktop/archive/refs/tags/v1.74.0.zip">Source code (zip)</a>
</div>
</div>
`

  /** 只有 Linux deb 的形态（v1.74.0 的真实状况） */
  const DEB_ONLY = `
<div class='release-tag-item' data-tag='v1.74.0' id='release-v1.74.0'>
<div class='footer'>
<a href="/argustang/omp-desktop/releases/download/v1.74.0/OMP%20Desktop_1.74.0_amd64.deb"><i class='file archive outline icon'></i>
OMP Desktop_1.74.0_amd64.deb
</a>
</div>
</div>
`

  it('Windows 端挑 exe，不拿 deb 当自己的更新', () => {
    const release = parseReleasesPage(BOTH, 'windows')
    expect(release?.assetName).toBe('OMP Desktop_1.74.0_x64-setup.exe')
    expect(release?.assetUrl).toContain('-setup.exe')
  })

  it('Linux 端挑 deb，不拿 exe 当自己的更新', () => {
    const release = parseReleasesPage(BOTH, 'linux')
    expect(release?.assetName).toBe('OMP Desktop_1.74.0_amd64.deb')
    expect(release?.assetUrl).toContain('.deb')
  })

  it('本平台没有产物时留空（退化为打开下载页），不跨平台拿别人的包', () => {
    // 只有 deb 时 Windows 端拿不到可安装的包：宁可空着也不要给出装不上的链接
    const windows = parseReleasesPage(DEB_ONLY, 'windows')
    expect(windows?.tag).toBe('v1.74.0')
    expect(windows?.assetUrl).toBe('')
    expect(windows?.assetName).toBe('')

    // 反过来：只有 exe 时 Linux 端同样拿不到
    const exeOnly = `
<div class='release-tag-item' data-tag='v1.73.0' id='release-v1.73.0'>
<a href="/argustang/omp-desktop/releases/download/v1.73.0/OMP%20Desktop_1.73.0_x64-setup.exe">win</a>
</div>`
    expect(parseReleasesPage(exeOnly, 'linux')?.assetUrl).toBe('')
  })

  it('macOS 本项目不发产物，永远取不到可安装的包', () => {
    expect(parseReleasesPage(BOTH, 'macos')?.assetUrl).toBe('')
  })

  it('源码包（archive/refs/tags/*.zip）不算发布产物', () => {
    const sourceOnly = `
<div class='release-tag-item' data-tag='v1.72.0' id='release-v1.72.0'>
<a class="download-archive" href="/argustang/omp-desktop/archive/refs/tags/v1.72.0.zip">Source code (zip)</a>
</div>`
    expect(parseReleasesPage(sourceOnly, 'windows')?.assetUrl).toBe('')
  })
})
