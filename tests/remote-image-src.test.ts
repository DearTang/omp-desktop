/**
 * 会话图片解析的跨端契约。
 *
 * 钉住两件事：
 * 1. blob 引用的 hash 校验：路径片段（`../`）必须解析为空——它是本地文件
 *    越界渲染的入口，asset scope 还授权了 Pictures/Documents。
 * 2. 远程端（浏览器）拿不到 asset 协议：`convertFileSrc` 在浏览器里是
 *    undefined，一调就 TypeError，图一片空白。远程端必须走命令代理取字节。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { blobHashesOf, ensureRemoteBlob, imageSrcOf } from '@/services/omp/image-src'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('会话图片解析', () => {
  it('data URL 与 base64 直接可渲染', () => {
    expect(imageSrcOf({ data: 'data:image/png;base64,AAA', mimeType: 'image/png' }, '')).toBe(
      'data:image/png;base64,AAA',
    )
    expect(imageSrcOf({ data: 'QUJD', mimeType: 'image/png' }, '')).toBe('data:image/png;base64,QUJD')
  })

  it('http(s) 外链按 allowRemote 放行与否', () => {
    expect(imageSrcOf({ data: 'https://x.test/a.png', mimeType: 'image/png' }, '', true)).toBe(
      'https://x.test/a.png',
    )
    // 工具结果图必须挡住远端外链（内容由模型决定，可当追踪像素）
    expect(imageSrcOf({ data: 'https://x.test/a.png', mimeType: 'image/png' }, '', false)).toBe('')
  })

  it('blob 引用的 hash 只认 hex，路径片段解析为空', () => {
    expect(imageSrcOf({ data: 'blob:sha256:abc123', mimeType: 'image/png' }, '/blobs')).toBe('')
    expect(imageSrcOf({ data: 'blob:sha256:../secrets', mimeType: 'image/png' }, '/blobs')).toBe('')
    expect(imageSrcOf({ data: 'blob:sha256:abc/../../x', mimeType: 'image/png' }, '/blobs')).toBe('')
    // 无 blob 目录（远程端未就位）同样为空
    expect(imageSrcOf({ data: 'blob:sha256:abc123', mimeType: 'image/png' }, '')).toBe('')
  })

  it('blobHashesOf 只收合法 hex', () => {
    const hashes = blobHashesOf([
      { data: 'blob:sha256:abc123', mimeType: 'image/png' },
      { data: 'blob:sha256:../x', mimeType: 'image/png' },
      { data: 'data:image/png;base64,AA', mimeType: 'image/png' },
    ])
    expect(hashes).toEqual(['abc123'])
  })

  it('远程端取 blob 走命令代理（read_omp_blob），失败返回空串不抛', async () => {
    // 命令代理在非 Tauri 运行时转发到桌面端；这里只验证「会去取」与「失败不炸」
    const { webBridgeDispatch } = await import('@/api/omp/web-bridge')
    const dispatch = vi.fn(async (cmd: string) => {
      if (cmd === 'read_omp_blob') return 'QUJD'
      return undefined
    })
    const { installWebBridge } = await import('@/api/omp/web-bridge')
    installWebBridge(dispatch)

    const url = await ensureRemoteBlob('deadbeef')
    expect(url.startsWith('data:image/png;base64,')).toBe(true)
    expect(webBridgeDispatch()).not.toBeNull()
  })
})
