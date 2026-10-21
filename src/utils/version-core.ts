export interface BuildMetadata {
  buildId: string
  semver: string
  buildTime: string
}

const CACHE_BUSTER_KEY = '_v'

export function storageNamespace(baseUrl: string): string {
  const normalizedBase = `/${baseUrl}`.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/'
  return `myui:${normalizedBase}`
}

export function versionStorageKeys(baseUrl: string) {
  const namespace = storageNamespace(baseUrl)
  return {
    buildId: `${namespace}:build-id`,
    remindUntil: `${namespace}:version-remind-until`,
  }
}

export function chunkReloadStorageKey(baseUrl: string, buildId: string): string {
  return `${storageNamespace(baseUrl)}:chunk-reload:${buildId}`
}

export function claimChunkReload(storage: Storage, baseUrl: string, buildId: string): boolean {
  const key = chunkReloadStorageKey(baseUrl, buildId)
  try {
    if (storage.getItem(key) === '1') return false
    storage.setItem(key, '1')
    return true
  } catch {
    return false
  }
}

export function isBuildUpdate(currentBuildId: string, remote: unknown): remote is BuildMetadata {
  if (!remote || typeof remote !== 'object') return false
  const candidate = remote as Partial<BuildMetadata>
  return (
    typeof candidate.buildId === 'string' &&
    candidate.buildId.length > 0 &&
    typeof candidate.semver === 'string' &&
    typeof candidate.buildTime === 'string' &&
    candidate.buildId !== currentBuildId
  )
}

export function buildVersionUrl(
  href: string,
  baseUrl: string,
  buildId: string,
  timestamp: number,
): URL {
  const appBaseUrl = new URL(baseUrl, href)
  const versionUrl = new URL('version.json', appBaseUrl)
  versionUrl.searchParams.set(CACHE_BUSTER_KEY, buildId)
  versionUrl.searchParams.set('t', timestamp.toString())
  return versionUrl
}

export function isChunkLoadError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /ChunkLoadError|Loading (?:CSS )?chunk [\w-]+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(
    `${name} ${message}`,
  )
}

export function buildReloadUrl(href: string, buildId: string): string {
  const url = new URL(href)
  url.searchParams.set(CACHE_BUSTER_KEY, buildId)
  return url.toString()
}
