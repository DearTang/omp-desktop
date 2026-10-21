import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'
import { parseChangelog } from '@/utils/changelog'
import changelogRaw from '../CHANGELOG.md?raw'
import pkg from '../package.json'

function expectBilingual(key: string): void {
  expect(i18n.global.t(key, {}, { locale: 'zh-CN' })).not.toBe(key)
  expect(i18n.global.t(key, {}, { locale: 'en' })).not.toBe(key)
}

const SAMPLE = `# Changelog

## 0.13.0 - 2026-09-15

### Added

- 新功能 A
- 新功能 B

### Fixed

- 修复 X

## 0.12.0 - 2026-09-14

### Changed

- 调整 Y
`

describe('更新历史解析（CHANGELOG.md）', () => {
  it('按版本/分组/条目结构化解析', () => {
    const entries = parseChangelog(SAMPLE)
    expect(entries).toHaveLength(2)
    expect(entries[0].version).toBe('0.13.0')
    expect(entries[0].date).toBe('2026-09-15')
    expect(entries[0].sections).toEqual([
      { title: 'Added', items: ['新功能 A', '新功能 B'] },
      { title: 'Fixed', items: ['修复 X'] },
    ])
    expect(entries[1].sections[0].items).toEqual(['调整 Y'])
  })

  it('limit 限制返回的版本数量，标题前的前言不产生条目', () => {
    expect(parseChangelog(SAMPLE, 1)).toHaveLength(1)
    expect(parseChangelog(SAMPLE)[0].version).toBe('0.13.0')
  })

  it('真实 CHANGELOG 可解析且最新版本与 package.json 一致', () => {
    const entries = parseChangelog(changelogRaw)
    expect(entries.length).toBeGreaterThan(0)
    expect(entries[0].version).toBe(pkg.version)
  })
})

describe('关于对话框文案', () => {
  it('中英双语齐备', () => {
    for (const key of [
      'omp.aboutTitle',
      'omp.aboutAppVersion',
      'omp.aboutBuildTime',
      'omp.aboutUpdateHistory',
      'omp.aboutChangelogEmpty',
      'omp.aboutClose',
      'omp.appUpToDate',
      'omp.appNewVersion',
      'omp.appCheckFailed',
      'omp.checkUpdate',
      'omp.statusLatest',
      'omp.statusOutdated',
      'omp.statusMissing',
      'omp.sidebarCollapse',
      'omp.sidebarExpand',
      'omp.collapseAllProjects',
      'omp.expandAllProjects',
      'omp.awaitingInputBadge',
      'omp.terminalRunning',
      'omp.terminalRunningBadge',
    ]) {
      expectBilingual(key)
    }
  })
})
