/**
 * 应用平台判定（更新链路用）。
 *
 * 判定口径错一次的后果：Windows 端把 Linux 的 deb 当成自己的更新包下载，
 * Linux 端把 Windows 的 exe 当成自己的——两者都必然装不上，且报错信息
 * 指向「安装失败」，很难反推到是平台选错。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { detectAppPlatform } from '@/services/omp/app-platform'

/** 临时改写 navigator.platform（用 defineProperty，happy-dom 的 navigator 可写） */
function withPlatform(value: string): () => void {
  const original = Object.getOwnPropertyDescriptor(window.navigator, 'platform')
  Object.defineProperty(window.navigator, 'platform', { value, configurable: true })
  return () => {
    if (original) Object.defineProperty(window.navigator, 'platform', original)
  }
}

describe('应用平台判定', () => {
  const restores: (() => void)[] = []

  afterEach(() => {
    while (restores.length) restores.pop()?.()
  })

  it('识别 Windows（WebView2 报 Win32）', () => {
    restores.push(withPlatform('Win32'))
    expect(detectAppPlatform()).toBe('windows')
  })

  it('识别 Windows 的变体形态（前缀不是 Win）', () => {
    // happy-dom 报的就是这个：X11 开头，只 contains 才认得出
    restores.push(withPlatform('X11; Win32 x64'))
    expect(detectAppPlatform()).toBe('windows')
  })

  it('识别 macOS，且不被 darwin 里的 win 误判成 Windows', () => {
    restores.push(withPlatform('MacIntel'))
    expect(detectAppPlatform()).toBe('macos')
    restores.push(withPlatform('darwin'))
    expect(detectAppPlatform()).toBe('macos')
  })

  it('识别 Linux', () => {
    restores.push(withPlatform('Linux x86_64'))
    expect(detectAppPlatform()).toBe('linux')
  })

  it('取不到平台信息时按 linux 兜底（不抛错）', () => {
    restores.push(withPlatform(''))
    expect(detectAppPlatform()).toBe('linux')
  })
})
