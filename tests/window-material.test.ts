/**
 * 主窗口背景材质（透明 / Windows 亚克力）的接线契约。
 *
 * 透明效果本身只能真机确认（DWM 合成器），这里锁住容易静默坏掉的部分：
 * 取值归一、远程命令策略 deny、窗口创建透明、设置页桌面端门控、
 * 透明模式 token 存在且与壁纸透出互斥。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { clampWindowFrost, normalizeWindowMaterial, WINDOW_FROST_DEFAULT } from '@/utils/appearance'
import { classifyRemoteCmd } from '@/services/omp/remote-cmd-policy'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

describe('窗口材质取值归一', () => {
  it('只认三个合法档位，其余回落不透明', () => {
    expect(normalizeWindowMaterial('opaque')).toBe('opaque')
    expect(normalizeWindowMaterial('clear')).toBe('clear')
    expect(normalizeWindowMaterial('acrylic')).toBe('acrylic')
    expect(normalizeWindowMaterial('mica')).toBe('opaque')
    expect(normalizeWindowMaterial(undefined)).toBe('opaque')
    expect(normalizeWindowMaterial(null)).toBe('opaque')
    expect(normalizeWindowMaterial(42)).toBe('opaque')
  })

  it('磨砂强度夹取到 0-1，非有限值回落默认值', () => {
    expect(clampWindowFrost(-0.5)).toBe(0)
    expect(clampWindowFrost(0.45)).toBe(0.45)
    expect(clampWindowFrost(2)).toBe(1)
    expect(clampWindowFrost(Number.NaN)).toBe(WINDOW_FROST_DEFAULT)
    expect(clampWindowFrost(Number.POSITIVE_INFINITY)).toBe(WINDOW_FROST_DEFAULT)
  })
})

describe('窗口材质接线', () => {
  it('主窗口创建时透明，系统材质由 Rust 命令切换', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
      app: { windows: Array<{ transparent?: boolean }> }
    }
    expect(conf.app.windows[0]?.transparent).toBe(true)
    expect(read('src-tauri/src/lib.rs')).toContain('window_material::set_window_material')
    const app = read('src/App.vue')
    expect(app).toContain('html.dataset.windowMaterial')
    expect(app).toContain("setProperty('--window-frost'")
    // 透明档隐藏应用内壁纸层，且不让壁纸透出档覆盖透明 token
    expect(app).toContain('!transparentWindow.value && safeUrl')
    expect(app).toContain('!transparentWindow && backgroundMode ===')
  })

  it('远程端不能切换桌面窗口材质，白名单把它归为 deny', () => {
    expect(classifyRemoteCmd('set_window_material')).toBe('deny')
    // 两端表条目数一致由 Rust 侧 rust_tables_match_typescript 守护
    expect(read('src-tauri/src/remote/cmd_policy.rs')).toContain('"set_window_material"')
  })

  it('透明模式 token 覆盖实色表面，样式关闭 backdrop-filter 与光晕', () => {
    const tokens = read('src/styles/tokens.scss')
    expect(tokens).toContain("html[data-window-material='acrylic']")
    expect(tokens).toContain('--window-alpha-base: calc(')
    expect(tokens).toContain('--window-frost: 0.45')
    const reset = read('src/styles/reset.scss')
    expect(reset).toContain("html[data-window-material='clear']")
    expect(reset).toContain('backdrop-filter: none !important')
  })

  it('设置页只在桌面端渲染窗口材质，磨砂强度仅在非不透明档出现', () => {
    const settings = read('src/views/settings/index.vue')
    expect(settings).toContain('v-if="isTauriRuntime()" class="settings-block"')
    expect(settings).toContain('v-model="globalStore.windowMaterial"')
    expect(settings).toContain("v-if=\"globalStore.windowMaterial !== 'opaque'\"")
  })
})
