import { describe, expect, it } from 'vitest'
import { isPrivatePreviewUrl } from '@/utils/preview-url'

describe('预览地址私网判定（与 Rust project_preview 同口径）', () => {
  it('放行本机与私网地址', () => {
    expect(isPrivatePreviewUrl('http://localhost:5173')).toBe(true)
    expect(isPrivatePreviewUrl('http://127.0.0.1:5173/app')).toBe(true)
    expect(isPrivatePreviewUrl('http://127.9.9.9')).toBe(true)
    expect(isPrivatePreviewUrl('https://10.0.0.8')).toBe(true)
    expect(isPrivatePreviewUrl('http://172.16.0.1')).toBe(true)
    expect(isPrivatePreviewUrl('http://172.31.255.254')).toBe(true)
    expect(isPrivatePreviewUrl('http://192.168.1.20:8080')).toBe(true)
    expect(isPrivatePreviewUrl('http://[::1]:5173')).toBe(true)
  })

  it('拒绝公网、跨网段与非 HTTP(S)', () => {
    expect(isPrivatePreviewUrl('http://example.com')).toBe(false)
    expect(isPrivatePreviewUrl('http://localhost.evil.com')).toBe(false)
    expect(isPrivatePreviewUrl('http://172.15.0.1')).toBe(false)
    expect(isPrivatePreviewUrl('http://172.32.0.1')).toBe(false)
    expect(isPrivatePreviewUrl('http://192.169.0.1')).toBe(false)
    expect(isPrivatePreviewUrl('http://8.8.8.8')).toBe(false)
    expect(isPrivatePreviewUrl('file:///C:/Windows')).toBe(false)
    expect(isPrivatePreviewUrl('javascript:alert(1)')).toBe(false)
    expect(isPrivatePreviewUrl('not a url')).toBe(false)
  })

  it('拒绝带凭据的地址（Rust 侧同样拒绝）', () => {
    expect(isPrivatePreviewUrl('http://user:pass@127.0.0.1:5173')).toBe(false)
    expect(isPrivatePreviewUrl('http://user@localhost')).toBe(false)
  })
})
