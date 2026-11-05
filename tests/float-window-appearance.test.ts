/**
 * 辅助小窗（悬浮球 / 悬浮面板 / 桌宠）的外观独立契约。
 *
 * 起因（2026-11-05 用户报「悬浮窗看不清了」）：三个小窗与主界面共用同一份
 * `App.vue`，`applyTheme(isDark)` 在它们里面同样执行。配色一旦跟着明暗翻转：
 *  - 悬浮球的球面是写死的深色渐变（float.css），中心数字却取 `--text-primary`，
 *    亮色档把它变成近黑 → 深字压深球，基本不可见；
 *  - 悬浮面板亮色档的卡片是 0.88 不透明的近白色，浮在浅色桌面上失去边界；
 *  - 壁纸透出档再把卡片压到 0.66/0.42，而透明窗口禁了 backdrop-filter，
 *    只剩桌面内容原样透上来。
 *
 * 所以小窗固定暗色 + 实底 + 不透出，主题色相与字号仍跟随（不影响可读性）。
 * 这里测的是**挂载 App 之后 <html> 上的实际结果**，不是源码文本。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createRouter, createWebHashHistory } from 'vue-router'
import { i18n } from '@/languages'
import App from '@/App.vue'
import { useGlobalStore } from '@/stores/modules/global'
import type { GlobalState } from '@/stores/interface'

/** 用例前置要覆盖的外观字段（只列本测试关心的几个） */
type StoreSeed = Partial<
  Pick<GlobalState, 'backgroundMode' | 'backgroundImage' | 'accentHue' | 'uiFontScale'>
>

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

/** 由各用例在 mount 前设置：isAuxWindow() 的返回值 */
let auxFlag = false

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return {
    ...actual,
    isAuxWindow: () => auxFlag,
    isTauriRuntime: () => false,
  }
})

// App.vue 顶层有 useRoute()：给一个只认 catch-all 的最小 router。
// shallow 会把 router-view / el-config-provider 等子组件 stub 掉，
// 但 setup 里的 document 操作照常执行——断言只看 <html>。
const router = createRouter({
  history: createWebHashHistory(),
  routes: [{ path: '/:rest(.*)', component: { template: '<div />' } }],
})

/** 挂载 App 并落定首帧（applyTheme / applyBackground / applyAppearance 都在里面） */
async function mountApp(options: { aux: boolean; isDark?: boolean; seed?: StoreSeed }): Promise<void> {
  auxFlag = options.aux
  const pinia = createPinia()
  setActivePinia(pinia)
  const store = useGlobalStore()
  if (options.isDark !== undefined) store.isDark = options.isDark
  if (options.seed) Object.assign(store, options.seed)
  mount(App, { shallow: true, global: { plugins: [pinia, i18n, router] } })
  await flushPromises()
}

const html = () => document.documentElement

beforeEach(() => {
  for (const name of ['dark', 'light', 'aux-window']) html().classList.remove(name)
  html().removeAttribute('data-translucent')
  html().removeAttribute('style')
})

afterEach(() => {
  auxFlag = false
})

describe('辅助小窗固定暗色', () => {
  it('主界面切浅色时，小窗仍挂 dark、不挂 light', async () => {
    await mountApp({ aux: true, isDark: false })

    expect(html().classList.contains('dark')).toBe(true)
    expect(html().classList.contains('light')).toBe(false)
  })

  it('主界面切深色时，小窗同样是 dark', async () => {
    await mountApp({ aux: true, isDark: true })

    expect(html().classList.contains('dark')).toBe(true)
    expect(html().classList.contains('light')).toBe(false)
  })

  it('对照组：主窗口仍跟随明暗设置', async () => {
    await mountApp({ aux: false, isDark: false })
    expect(html().classList.contains('light')).toBe(true)
    expect(html().classList.contains('dark')).toBe(false)

    html().removeAttribute('style')
    await mountApp({ aux: false, isDark: true })
    expect(html().classList.contains('dark')).toBe(true)
    expect(html().classList.contains('light')).toBe(false)
  })
})

describe('辅助小窗固定实底', () => {
  it('界面/弹窗实心度在小窗里恒为 1，不跟随主界面滑杆', async () => {
    await mountApp({ aux: true, isDark: false })

    expect(html().style.getPropertyValue('--ui-solidity')).toBe('1')
    expect(html().style.getPropertyValue('--ui-popup-solidity')).toBe('1')
  })

  it('对照组：主窗口的实心度来自 store 默认值', async () => {
    await mountApp({ aux: false, isDark: false })

    expect(html().style.getPropertyValue('--ui-solidity')).toBe('0')
    expect(html().style.getPropertyValue('--ui-popup-solidity')).toBe('0.5')
  })

  it('壁纸模式下小窗不进入透出档', async () => {
    await mountApp({
      aux: true,
      seed: { backgroundMode: 'image', backgroundImage: 'data:image/png;base64,iVBORw0KGgo=' },
    })

    expect(html().dataset.translucent).toBe('0')
  })

  it('对照组：主窗口壁纸模式正常进入透出档', async () => {
    await mountApp({
      aux: false,
      seed: { backgroundMode: 'image', backgroundImage: 'data:image/png;base64,iVBORw0KGgo=' },
    })

    expect(html().dataset.translucent).toBe('1')
  })
})

describe('辅助小窗仍跟随不影响可读性的两项', () => {
  it('主题色相与字号缩放照常写入', async () => {
    await mountApp({ aux: true, seed: { accentHue: 260, uiFontScale: 1.25 } })

    expect(html().style.getPropertyValue('--accent-hue')).toBe('260')
    expect(html().style.getPropertyValue('--fs-scale')).toBe('1.25')
  })
})

describe('强调色上的文字令牌', () => {
  const floatCss = read('src/styles/float.css')
  const tokens = read('src/styles/tokens.scss')

  it('float.css 不再引用未定义的 --bg-primary', () => {
    expect(floatCss).not.toContain('--bg-primary')
    // 强调色底上的文字统一走 --accent-fg（暗色档深字、亮色档白字）
    expect(floatCss).toContain('var(--accent-fg)')
  })

  it('--accent-fg 在明暗两档都有定义', () => {
    expect(tokens.match(/--accent-fg:/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
  })
})
