const SAFE_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:'])

/**
 * 将外链规范化为可安全打开的绝对 URL；拒绝 javascript: 等非 HTTP(S) 协议。
 */
export function normalizeExternalUrl(url: string, baseUrl?: string): string | null {
  try {
    const base = baseUrl ?? (typeof window !== 'undefined' ? window.location.href : undefined)
    const parsed = base ? new URL(url, base) : new URL(url)
    return SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol) ? parsed.href : null
  } catch {
    return null
  }
}

/** 在新标签页打开安全外链，并阻断 opener/referrer。 */
export function openExternalUrl(url: string): boolean {
  if (typeof window === 'undefined') return false

  const safeUrl = normalizeExternalUrl(url)
  if (!safeUrl) return false

  const opened = window.open(safeUrl, '_blank', 'noopener,noreferrer')
  if (opened) opened.opener = null
  return true
}
