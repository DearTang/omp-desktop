import { beforeEach, describe, expect, it } from 'vitest'
import {
  buildReloadUrl,
  buildVersionUrl,
  chunkReloadStorageKey,
  claimChunkReload,
  isBuildUpdate,
  isChunkLoadError,
  storageNamespace,
  versionStorageKeys,
} from '@/utils/version-core'

describe('version metadata', () => {
  it('uses buildId inequality instead of semver ordering', () => {
    expect(
      isBuildUpdate('release-z', {
        buildId: 'release-a',
        semver: '0.1.0',
        buildTime: '2026-09-11T00:00:00.000Z',
      }),
    ).toBe(true)
    expect(
      isBuildUpdate('same-build', {
        buildId: 'same-build',
        semver: '99.0.0',
        buildTime: '2026-09-11T00:00:00.000Z',
      }),
    ).toBe(false)
    expect(isBuildUpdate('current', { buildId: 'next' })).toBe(false)
  })

  it('builds version.json URL below BASE_URL with cache busters', () => {
    const url = buildVersionUrl(
      'https://example.com/app/#/dashboard',
      '/app/',
      'build 42',
      123456,
    )

    expect(url.pathname).toBe('/app/version.json')
    expect(url.searchParams.get('_v')).toBe('build 42')
    expect(url.searchParams.get('t')).toBe('123456')
  })

  it('namespaces persistence keys by normalized BASE_URL', () => {
    expect(storageNamespace('/')).toBe('myui:/')
    expect(storageNamespace('//tenant-a///')).toBe('myui:/tenant-a')
    expect(versionStorageKeys('/tenant-a/')).toEqual({
      buildId: 'myui:/tenant-a:build-id',
      remindUntil: 'myui:/tenant-a:version-remind-until',
    })
  })
})

describe('reload recovery', () => {
  beforeEach(() => sessionStorage.clear())

  it('uses the build ID in a replace-compatible reload URL', () => {
    const url = new URL(buildReloadUrl('https://example.com/app/?tab=1#/orders', 'deploy-9'))
    expect(url.searchParams.get('tab')).toBe('1')
    expect(url.searchParams.get('_v')).toBe('deploy-9')
    expect(url.hash).toBe('#/orders')
  })

  it('claims only one chunk reload per BASE_URL and build ID', () => {
    expect(claimChunkReload(sessionStorage, '/app/', 'deploy-9')).toBe(true)
    expect(claimChunkReload(sessionStorage, '/app/', 'deploy-9')).toBe(false)
    expect(claimChunkReload(sessionStorage, '/other/', 'deploy-9')).toBe(true)
    expect(sessionStorage.getItem(chunkReloadStorageKey('/app/', 'deploy-9'))).toBe('1')
  })

  it.each([
    new Error('Failed to fetch dynamically imported module: /assets/page.js'),
    new Error('Loading chunk 42 failed'),
    Object.assign(new Error('network'), { name: 'ChunkLoadError' }),
    'Importing a module script failed',
  ])('recognizes chunk-load failures', (error) => {
    expect(isChunkLoadError(error)).toBe(true)
  })

  it('does not classify ordinary router errors as chunk failures', () => {
    expect(isChunkLoadError(new Error('Navigation aborted by guard'))).toBe(false)
  })
})
