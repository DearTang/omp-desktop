/**
 * 预览窗口的地址口径，与 Rust `project_preview::private_preview_url` 保持一致：
 * 无凭据的 HTTP(S)，只允许 localhost / 回环 / RFC1918 私网地址。
 *
 * 只用于「按钮能不能点」的前置提示；真正的拦截在 Rust 侧，这里判定不一致
 * 只会让按钮可点后报错（或该点的点不了），不会放宽导航限制。
 */
export function isPrivatePreviewUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  // URL 会把 IPv6 主机写成 "[::1]"；比较时去掉方括号
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost') return true
  if (host.includes(':')) return host === '::1'
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN))
  if (octets.some((octet) => Number.isNaN(octet) || octet > 255)) return false
  const [a, b] = octets
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
