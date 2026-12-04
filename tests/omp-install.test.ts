import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'
import { checkOmpInstall, updateOmp } from '@/api/omp/commands'
import { compareVersions, fetchLatestOmpVersion, isVersionOutdated } from '@/services/omp/omp-version'
import { guidesForPlatform, installCommandOf, OMP_RECOMMENDED_VERSION, resolveGuide } from '@/config/ompInstall'

describe('omp 版本比较', () => {
  it('按段比较语义化版本', () => {
    expect(compareVersions('18.1.20', '18.1.20')).toBe(0)
    expect(compareVersions('18.1.20', '18.2.0')).toBe(-1)
    expect(compareVersions('18.10.0', '18.2.0')).toBe(1)
    expect(compareVersions('19.0', '18.9.9')).toBe(1)
  })

  it('容忍 v 前缀与位数不齐', () => {
    expect(compareVersions('v18.1.20', '18.1.20')).toBe(0)
    expect(compareVersions('18.1', '18.1.0')).toBe(0)
    expect(compareVersions('18.1.20-beta.1', '18.1.20')).toBe(0)
  })

  it('只有当前版本落后于最新版才算过时', () => {
    expect(isVersionOutdated('18.1.20', '18.2.0')).toBe(true)
    expect(isVersionOutdated('18.2.0', '18.2.0')).toBe(false)
    expect(isVersionOutdated('18.3.0', '18.2.0')).toBe(false)
    expect(isVersionOutdated('', '18.2.0')).toBe(false)
    expect(isVersionOutdated('18.1.20', '')).toBe(false)
  })
})

describe('omp 安装渠道指引', () => {
  it('Windows 上不提供 Homebrew 与 Nix', () => {
    const channels = guidesForPlatform('windows').map((guide) => guide.channel)
    expect(channels).toContain('script')
    expect(channels).toContain('bun')
    expect(channels).not.toContain('brew')
    expect(channels).not.toContain('nix')
  })

  it('macOS 上提供 Homebrew 与 Nix', () => {
    const channels = guidesForPlatform('macos').map((guide) => guide.channel)
    expect(channels).toContain('brew')
    expect(channels).toContain('nix')
  })

  it('安装命令按平台展开', () => {
    const script = resolveGuide('script', 'windows')
    expect(installCommandOf(script, 'windows')).toContain('omp.sh/install.ps1')
    expect(installCommandOf(script, 'linux')).toContain('curl -fsSL https://omp.sh/install')
  })

  it('渠道与平台不匹配时回落到官方脚本', () => {
    expect(resolveGuide('brew', 'windows').channel).toBe('script')
    expect(resolveGuide('unknown', 'linux').channel).toBe('script')
    expect(resolveGuide('bun', 'windows').channel).toBe('bun')
  })

  it('每个渠道都给出更新命令', () => {
    for (const guide of guidesForPlatform('macos')) {
      expect(guide.update.length).toBeGreaterThan(0)
    }
  })
})

describe('omp 安装引导文案', () => {
  const keys = [
    'omp.selectProject',
    'omp.checkUpdate',
    'omp.statusMissing',
    'omp.statusOutdated',
    'omp.updateNow',
    'omp.updating',
    'omp.updateSuccess',
    'omp.updateFailed',
    'omp.openWith',
    'omp.openWithExplorer',
    'omp.openWithVscode',
    'omp.openedWith',
    'omp.closeTerminal',
  ]

  it('中英文都具备安装/更新引导键', () => {
    for (const key of keys) {
      expect(i18n.global.t(key, {}, { locale: 'zh-CN' })).not.toBe(key)
      expect(i18n.global.t(key, {}, { locale: 'en' })).not.toBe(key)
    }
  })
})

describe('omp 安装检测', () => {
  it('浏览器预览模式回落到 mock 安装状态', async () => {
    const status = await checkOmpInstall()
    expect(status.installed).toBe(true)
    // 预览态版本跟 mock 走（mock 与建议版本同源），不写死字面量：
    // 版本一升级，这条断言就会假失败。
    expect(status.version).toBe(OMP_RECOMMENDED_VERSION)
    expect(status.channel).toBe('bun')
  })

  it('预览模式不联网查询最新版本', async () => {
    const result = await fetchLatestOmpVersion()
    expect(result.source).toBe('preview')
    expect(result.latest).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('后台静默更新按渠道回显命令', async () => {
    const bun = await updateOmp('bun')
    expect(bun.ok).toBe(true)
    expect(bun.command).toContain('bun update -g')
    expect(bun.versionAfter).toBe(OMP_RECOMMENDED_VERSION)

    const script = await updateOmp('script')
    expect(script.command).toBe('omp update')
  })
})
