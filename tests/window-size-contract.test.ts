/**
 * 主窗口初始尺寸的单一真值契约。
 *
 * 尺寸同时出现在两处：
 * - `src-tauri/tauri.conf.json` 的 `windows[0].width/height`（Tauri 真正用来开窗的值）；
 * - `src-tauri/src/lib.rs` 的 `MAIN_WINDOW_WIDTH/HEIGHT`（启动时「屏幕放不下就最大化」
 *   的判定依据）。
 *
 * 两处曾经各自硬编码（1200×700），只改配置不改常量就会出现「屏幕明明放得下 1300×800
 * 却仍被最大化」这类只在特定分辨率下复现的问题，且没有任何报错。故用测试钉住。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

function read(file: string): string {
  return readFileSync(resolve(ROOT, file), 'utf8')
}

const WRAP_DEFAULTS = ['msWebOOUI', 'msPdfOOUI', 'msSmartScreenProtection']

describe('webview 启动参数', () => {
  it('配置里的参数与 Rust 常量完全一致（参数不同会让同目录 webview 冲突）', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
      app: { windows: Array<{ additionalBrowserArgs?: string }> }
    }
    const configured = conf.app.windows[0].additionalBrowserArgs
    const lib = read('src-tauri/src/lib.rs')
    const constant = /const WEBVIEW_BROWSER_ARGS:\s*&str\s*=\s*"([^"]*)"/.exec(lib)?.[1]
    expect(constant, 'lib.rs 里应定义 WEBVIEW_BROWSER_ARGS').toBeTruthy()
    expect(configured).toBe(constant)
  })

  it('wry 的三个默认屏蔽项与 HideCursorWhileTyping 开关都在其中', () => {
    const lib = read('src-tauri/src/lib.rs')
    const constant = /const WEBVIEW_BROWSER_ARGS:\s*&str\s*=\s*"([^"]*)"/.exec(lib)?.[1] ?? ''
    for (const feature of [...WRAP_DEFAULTS, 'HideCursorWhileTyping']) {
      expect(constant).toContain(feature)
    }
  })
})

const EXPECTED = { width: 1300, height: 800 }

describe('主窗口初始尺寸', () => {
  it('tauri.conf.json 的初始尺寸是 1300×800', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
      app: { windows: Array<{ title: string; width: number; height: number }> }
    }
    const main = conf.app.windows.find((w) => w.title === 'OMP Desktop') ?? conf.app.windows[0]
    expect(main.width).toBe(EXPECTED.width)
    expect(main.height).toBe(EXPECTED.height)
  })

  it('Rust 常量与配置一致（否则最大化判定会用错尺寸）', () => {
    const lib = read('src-tauri/src/lib.rs')
    const width = /const MAIN_WINDOW_WIDTH:\s*f64\s*=\s*([\d.]+);/.exec(lib)?.[1]
    const height = /const MAIN_WINDOW_HEIGHT:\s*f64\s*=\s*([\d.]+);/.exec(lib)?.[1]
    expect(width, 'lib.rs 里应定义 MAIN_WINDOW_WIDTH').toBeTruthy()
    expect(height, 'lib.rs 里应定义 MAIN_WINDOW_HEIGHT').toBeTruthy()
    expect(Number(width)).toBe(EXPECTED.width)
    expect(Number(height)).toBe(EXPECTED.height)
  })

  it('最大化判定用的是常量而非再次硬编码', () => {
    const lib = read('src-tauri/src/lib.rs')
    // 判定式里不允许再出现字面量尺寸，否则改了常量判断仍按旧值走
    expect(lib).toContain('MAIN_WINDOW_WIDTH * scale')
    expect(lib).toContain('MAIN_WINDOW_HEIGHT * scale')
    expect(lib).not.toMatch(/width\s*>=\s*\d{3,4}\.\d\s*\*\s*scale/)
  })

  it('最小尺寸不大于初始尺寸（否则一开窗就是最小尺寸）', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
      app: { windows: Array<{ minWidth: number; minHeight: number }> }
    }
    const main = conf.app.windows[0]
    expect(main.minWidth).toBeLessThanOrEqual(EXPECTED.width)
    expect(main.minHeight).toBeLessThanOrEqual(EXPECTED.height)
  })
})
