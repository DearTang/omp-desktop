import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')
const readJson = <T>(file: string): T => JSON.parse(read(file)) as T

/** 窗口最上面那一整排：侧栏工具行 / 项目栏 / 设置顶栏，三者必须同高同排 */
const TOP_ROWS = [
  'src/layouts/WorkbenchSidebar.vue',
  'src/views/workbench/index.vue',
  'src/views/settings/index.vue',
]

describe('自绘标题栏契约（窗口键并入顶排）', () => {
  it('主窗口关闭原生装饰，窗口键改由前端自绘', () => {
    const conf = readJson<{ app: { windows: Array<{ decorations?: boolean; shadow?: boolean }> } }>(
      'src-tauri/tauri.conf.json',
    )
    const main = conf.app.windows[0]

    expect(main.decorations).toBe(false)
    // shadow 缺省即 true：无边框窗口靠它保留 Win11 圆角与投影，不要显式关掉
    expect(main.shadow ?? true).toBe(true)
  })

  it('窗口键所需权限在主窗口能力清单里', () => {
    const caps = readJson<{ permissions: string[] }>('src-tauri/capabilities/default.json')

    for (const permission of [
      'core:window:allow-start-dragging',
      'core:window:allow-minimize',
      'core:window:allow-toggle-maximize',
      'core:window:allow-is-maximized',
      'core:window:allow-close',
    ]) {
      expect(caps.permissions).toContain(permission)
    }
  })

  it('窗口键挂在 App 根并 Teleport 到 body：任何路由都留得下关窗口的入口', () => {
    const app = read('src/App.vue')
    const controls = read('src/components/WindowControls/index.vue')

    // 不进壳层的错误页（403/404/500）也走 App 根，键不能只挂在壳层里
    expect(app).toMatch(/<Teleport to="body">[\s\S]*<WindowControls\s+v-if="!auxWindow"/)

    // 必须 Teleport 出 #app：reset.scss 的 `#app > * { position: relative }` 是 ID 选择器
    // （特异性 1-0-0），压得过组件 scoped 样式（0-2-0），留在里面 position:fixed 会静默失效
    const reset = read('src/styles/reset.scss')
    expect(reset).toContain('#app {')
    expect(reset).toMatch(/#app\s*\{[\s\S]*?&\s*>\s*\*\s*\{[\s\S]*?position:\s*relative/)

    // 定位与高度由组件自己的 scoped 样式负责，宿主只管挂不挂
    expect(controls).toContain('position: fixed')
    expect(controls).toContain('height: var(--chrome-top-height)')
    expect(app).not.toContain('app-window-controls')
  })

  it('三处顶排都是 Tauri 拖拽区并统一高度', () => {
    for (const file of TOP_ROWS) {
      const source = read(file)

      expect(source, file).toContain('data-tauri-drag-region="deep"')
      expect(source, file).toContain('var(--chrome-top-height)')
    }
  })

  it('压在窗口键下的两处顶排让出分隔线 + 三键宽度', () => {
    // 侧栏工具行在侧栏内、够不到窗口右缘，不需要让位
    for (const file of ['src/views/workbench/index.vue', 'src/views/settings/index.vue']) {
      expect(read(file), file).toContain('var(--window-controls-width)')
    }
    // 让位宽度必须与组件实际占位一致，否则键会压住顶排最右的操作按钮
    const tokens = read('src/styles/tokens.scss')
    const controls = read('src/components/WindowControls/index.vue')
    expect(tokens).toContain('--window-controls-width: calc(var(--window-control-width) * 3 + 26px)')
    // 两根分隔线：每根 1px + 两侧各 6px = 13px，两根 26px，与上面的 token 对得上
    expect(controls).toContain('class="win-divider"')
    expect(tokens).toContain('26px')
  })

  it('项目栏通栏钉在主区顶端，不在内容框里面', () => {
    // 内容框自带 8px 内边距 + 1px 边框：项目栏留在里面会比侧栏工具行低 9px，
    // 顶排就拼不成一条，窗口键也贴不到项目栏右端
    const source = read('src/views/workbench/index.vue')
    const barAt = source.indexOf('class="project-bar"')
    const frameAt = source.indexOf('class="workbench-content-frame"')

    expect(barAt).toBeGreaterThanOrEqual(0)
    expect(frameAt).toBeGreaterThanOrEqual(0)
    expect(barAt, '项目栏必须排在内容框之前，否则它被内容框内边距顶下去 9px').toBeLessThan(frameAt)
  })

  it('没有自绘顶排的路由由壳层补一条可拖拽的兜底条', () => {
    const shell = read('src/layouts/index.vue')

    expect(shell).toContain('routeOwnsTopRow')
    expect(shell).toMatch(/<div\s+v-if="!routeOwnsTopRow"[\s\S]*?data-tauri-drag-region/)
    // 内容整体下移一行，别压在兜底条下面
    expect(shell).toContain('has-chrome-bar')
  })

  it('窗口键三枚都有对象化可访问名，最大化状态跟随窗口尺寸', () => {
    const controls = read('src/components/WindowControls/index.vue')

    for (const key of [
      'omp.windowMinimize',
      'omp.windowMaximize',
      'omp.windowRestore',
      'omp.windowClose',
    ]) {
      expect(controls, key).toContain(key)
    }
    // 只靠点击记录状态，会在任务栏双击 / 拖到另一屏 / Win+↑ 之后与实际窗口对不上
    expect(controls).toContain('watchWindowMaximized')
  })

  it('窗口键词条中英同步', () => {
    const zh = read('src/languages/modules/zh.ts')
    const en = read('src/languages/modules/en.ts')

    for (const key of ['windowMinimize', 'windowMaximize', 'windowRestore', 'windowClose']) {
      expect(zh, key).toContain(`${key}:`)
      expect(en, key).toContain(`${key}:`)
    }
  })

  it('浏览器运行时收回窗口键让位，类在 Web 入口打上', () => {
    // 远程 Web 端（手机/浏览器）没有窗口系统：WindowControls 整组不渲染，
    // 那 158px 让位变成纯空白挤在顶排最右——实测 375px 下项目栏可用宽度只剩 205px，
    // 项目名被压成一个图标，看着就是「样式错位」。
    // 桌面产物在浏览器里预览（pnpm dev）是另一回事：三键照画、按浏览器等价行为接线。
    const tokens = read('src/styles/tokens.scss')
    const entry = read('src/mobile/main.ts')

    expect(tokens).toMatch(/&\.web-runtime\s*\{[\s\S]*?--window-controls-width:\s*0px/)
    // 类必须在 Web 入口打，不能写在桌面 App.vue：Web 产物先渲染鉴权门，
    // App.vue 要等门通过才挂载——写在门外的类对门内每个界面都不生效
    expect(entry).toContain("document.documentElement.classList.add('web-runtime')")
    expect(read('src/App.vue')).not.toContain('web-runtime')

    // 桌面产物只带 CSS 规则、永不挂类（桌面有真窗口键，不能收回让位）
    expect(tokens).toContain('--window-controls-width: calc(var(--window-control-width) * 3 + 26px)')
  })

  it('侧栏收起的项目栏为「展开侧栏」钮让位，且不与钮重叠', () => {
    const shell = read('src/layouts/index.vue')
    const workbench = read('src/views/workbench/index.vue')

    // 那枚钮 absolute left:6px 宽 28px（右缘 34px）：项目栏若仍按设计基线的
    // 12px 排内容，项目选择器 x=12..30 正好压在钮上，点不到（实测 375px）
    expect(shell).toMatch(
      /\.sidebar-collapsed \.workbench-main :deep\(\.project-bar\)\s*\{[\s\S]*?padding-left:\s*calc\(var\(--chrome-top-height\)/,
    )
    // 基础态仍是设计基线（收起态那条覆盖只在壳层类上生效，宽屏侧栏展开时不该留 54px 空白）
    expect(workbench).toMatch(/\.project-bar\s*\{[\s\S]*?padding:\s*0 var\(--window-controls-width\) 0 \$space-3/)
  })
})
