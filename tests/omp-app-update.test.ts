/**
 * 应用更新检查（桌面版）：semver 比较、远端版本判定、Gitee release 响应解析。
 *
 * 背景：桌面版曾复用 Web 的 version.json 清单（与应用同源 = 自己这份构建的产物），
 * buildId 恒等，检查结果永远是「已是最新」；现改为比对发布平台 release tag。
 */
import { describe, expect, it } from 'vitest'
import { compareSemver, fetchLatestRelease, isRemoteNewer, parseReleasePayload } from '@/services/omp/app-update'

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

describe('应用更新：远端版本判定与响应解析', () => {
  it('只在远端更高时判定有新版本', () => {
    expect(isRemoteNewer('0.13.0', '0.14.0')).toBe(true)
    expect(isRemoteNewer('0.14.0', '0.14.0')).toBe(false)
    expect(isRemoteNewer('0.15.0', '0.14.0')).toBe(false)
  })

  it('解析 releases/latest 响应并生成下载页地址', () => {
    const release = parseReleasePayload({ tag_name: 'v0.14.0', created_at: '2026-09-19T21:13:35+08:00' })
    expect(release?.version).toBe('0.14.0')
    expect(release?.tag).toBe('v0.14.0')
    expect(release?.url).toBe('https://gitee.com/argustang/omp-desktop/releases/tag/v0.14.0')
    expect(release?.publishedAt).toContain('2026-09-19')
  })

  it('响应异常（缺 tag / 非对象）返回 null，交给调用方显示「检查失败」', () => {
    expect(parseReleasePayload({ name: 'x' })).toBeNull()
    expect(parseReleasePayload({ tag_name: '   ' })).toBeNull()
    expect(parseReleasePayload(null)).toBeNull()
    expect(parseReleasePayload('oops')).toBeNull()
  })

  it('解析安装器附件：优先 *-setup.exe，忽略非 exe 资产', () => {
    const release = parseReleasePayload({
      tag_name: 'v0.15.0',
      assets: [
        { name: 'source.zip', browser_download_url: 'https://gitee.com/x/source.zip', size: 10 },
        { name: 'OMP Desktop_0.15.0_x64_en-US.msi', browser_download_url: 'https://gitee.com/x/app.msi', size: 20 },
        { name: 'OMP Desktop_0.15.0_x64-setup.exe', browser_download_url: 'https://gitee.com/x/setup.exe', size: 5_700_000 },
      ],
    })
    expect(release?.assetUrl).toBe('https://gitee.com/x/setup.exe')
    expect(release?.assetName).toBe('OMP Desktop_0.15.0_x64-setup.exe')
    expect(release?.assetSize).toBe(5_700_000)
  })

  it('没有 *-setup.exe 时退而取第一个 exe；完全没有 exe 则 assetUrl 为空', () => {
    const fallback = parseReleasePayload({
      tag_name: 'v0.15.0',
      assets: [{ name: 'app-setup-x64.exe', browser_download_url: 'https://gitee.com/x/a.exe', size: 3 }],
    })
    expect(fallback?.assetUrl).toBe('https://gitee.com/x/a.exe')

    const missing = parseReleasePayload({ tag_name: 'v0.15.0', assets: [] })
    expect(missing?.assetUrl).toBe('')
    expect(missing?.assetName).toBe('')
    // 兼容没有 assets 字段的响应（早期 release / API 裁剪）
    expect(parseReleasePayload({ tag_name: 'v0.15.0' })?.assetUrl).toBe('')
  })

  it('浏览器预览模式返回模拟版本，不发网络请求', async () => {
    const release = await fetchLatestRelease()
    expect(release?.version).toBe('0.99.0')
    expect(release?.url).toContain('/releases/tag/v0.99.0')
    // 预览也要有可点的安装包地址，整条更新链路才走得通（下载走 mock 层）
    expect(release?.assetUrl).not.toBe('')
  })
})
