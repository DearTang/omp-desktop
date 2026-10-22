import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultColor, darkColor } from '@/components/ECharts/config'
import { USAGE_PALETTE } from '@/utils/usage'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')
const readOptional = (file: string) => {
  const path = resolve(ROOT, file)
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

const tokens = read('src/styles/tokens.scss')
const variables = read('src/styles/_variables.scss')
const elementTheme = read('src/styles/element-theme.scss')
const utilities = read('src/styles/utilities.scss')
const chartConfig = read('src/components/ECharts/config/index.ts')
const usageSource = read('src/utils/usage.ts')
const chartAdapterSource = readOptional('src/styles/chart-palette.ts')

type Rgb = readonly [number, number, number]

function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from + start.length)
  expect(from, `missing section start: ${start}`).toBeGreaterThanOrEqual(0)
  expect(to, `missing section end: ${end}`).toBeGreaterThan(from)
  return source.slice(from, to)
}

function token(source: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`${escaped}\\s*:\\s*([^;]+);`))
  expect(match, `missing token: ${name}`).not.toBeNull()
  return match![1].trim()
}

function parseOklch(value: string): Rgb {
  const normalized = value.replace(/var\(--accent-hue\)/g, '180').trim()
  const match = normalized.match(
    /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.]+%?)?\s*\)$/i,
  )
  expect(match, `expected concrete OKLCH, received: ${value}`).not.toBeNull()
  const lightness = Number.parseFloat(match![1]) / (match![1].endsWith('%') ? 100 : 1)
  const chroma = Number.parseFloat(match![2])
  const hue = Number.parseFloat(match![3])
  const radians = (hue * Math.PI) / 180
  const a = chroma * Math.cos(radians)
  const b = chroma * Math.sin(radians)

  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linearRgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  const clamp = (channel: number) => Math.min(1, Math.max(0, channel))
  return [clamp(linearRgb[0]), clamp(linearRgb[1]), clamp(linearRgb[2])] as const
}

function luminance(rgb: Rgb): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

function contrast(foreground: Rgb, background: Rgb): number {
  const lighter = Math.max(luminance(foreground), luminance(background))
  const darker = Math.min(luminance(foreground), luminance(background))
  return (lighter + 0.05) / (darker + 0.05)
}

const darkTheme = section(tokens, ':root,', 'html.light {')
const lightTheme = section(tokens, 'html.light {', '// 透出模式')

afterEach(() => {
  document.documentElement.removeAttribute('style')
  document.documentElement.className = ''
})

describe('语义文字 token 的静态对比度', () => {
  it.each([
    ['暗色', darkTheme],
    ['浅色', lightTheme],
  ] as const)('%s主题 normal text >= 4.5:1，disabled UI glyph >= 3:1', (_name, theme) => {
    const surface = parseOklch(token(theme, '--bg-surface'))
    const secondary = parseOklch(token(theme, '--text-secondary'))
    const tertiary = parseOklch(token(theme, '--text-tertiary'))
    const disabled = parseOklch(token(theme, '--text-disabled'))

    expect(contrast(secondary, surface)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(tertiary, surface)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(disabled, surface)).toBeGreaterThanOrEqual(3)
  })

  it('暗色文字仍保持 primary > secondary > tertiary > disabled 的层级', () => {
    const surface = parseOklch(token(darkTheme, '--bg-surface'))
    const roles = ['primary', 'secondary', 'tertiary', 'disabled'] as const
    const ratios = roles.map((role) =>
      contrast(parseOklch(token(darkTheme, `--text-${role}`)), surface),
    )

    expect(ratios[0]).toBeGreaterThan(ratios[1])
    expect(ratios[1]).toBeGreaterThan(ratios[2])
    expect(ratios[2]).toBeGreaterThan(ratios[3])
  })

  it('Element Plus placeholder 使用 tertiary，disabled 仅映射真正禁用态', () => {
    expect(elementTheme).toContain('--el-text-color-placeholder: var(--text-tertiary)')
    expect(elementTheme).toContain('--el-text-color-disabled: var(--text-disabled)')
  })
})

describe('Element Plus 表格语义 token', () => {
  const tableTheme = section(elementTheme, '// 表格', '// 菜单')
  const tableTokens = [
    '--table-header-bg',
    '--table-header-text',
    '--table-row-hover-bg',
    '--table-row-selected-bg',
  ] as const

  it.each([
    ['暗色', darkTheme],
    ['浅色', lightTheme],
  ] as const)('%s主题声明完整表格 token，交互态跟随动态 accent hue', (_name, theme) => {
    for (const name of tableTokens) expect(token(theme, name)).toBeTruthy()
    expect(token(theme, '--table-row-hover-bg')).toContain('var(--accent-hue)')
  })

  it('EP 变量和实际表头/hover 背景统一消费语义 token', () => {
    expect(tableTheme).toContain('--el-table-header-bg-color: var(--table-header-bg)')
    expect(tableTheme).toContain('--el-table-header-text-color: var(--table-header-text)')
    expect(tableTheme).toContain('--el-table-row-hover-bg-color: var(--table-row-hover-bg)')
    expect(tableTheme).toContain('--el-table-current-row-bg-color: var(--table-row-selected-bg)')
    expect(tableTheme).toContain('background: var(--table-header-bg) !important')
    expect(tableTheme).toContain('background: var(--table-row-hover-bg) !important')
  })

  it('表格层不再写死暗色表头与 180 色相 hover', () => {
    expect(tableTheme).not.toContain('oklch(0.22 0.016 250 / 0.4)')
    expect(tableTheme).not.toContain('var(--accent-hue) / 0.06')
  })
})

describe('角色 token 与图表色板', () => {
  it('metadata 字号、控件高度、图标尺寸都有单一明确来源', () => {
    // metadata 字号在 2026-10-15 起是「字号阶梯的引用」而非字面量：
    // 整套 --fs-* 要能被「界面字号」滑杆整体缩放，真值由 myui 声明
    // （$fs-* 这边只留 var() 引用与同源 fallback）。
    expect(variables).toMatch(/\$font-size-metadata:\s*var\(--font-size-metadata,/)
    expect(variables).toMatch(/\$control-height-sm:\s*28px;/)
    expect(variables).toMatch(/\$control-height-md:\s*32px;/)
    expect(variables).toMatch(/\$icon-size:\s*16px;/)
    for (const name of [
      '--font-size-metadata',
      '--control-height-sm',
      '--control-height-md',
      '--icon-size',
    ]) {
      expect(tokens).toContain(`${name}:`)
    }
    // metadata 的真值必须落在字号阶梯上（--fs-xs），不能自成一套
    expect(tokens).toMatch(/--font-size-metadata:\s*var\(--fs-xs\)/)
  })

  it('字号旋钮是 myui 的 --fs-scale，应用侧不再重复声明 --fs-*', () => {
    // v1.2.0 起 myui 把七级阶梯令牌化（:root, html.dark 声明
    // calc(<基准px> * var(--fs-scale, 1))）。应用侧若在同名变量上再声明一套，
    // 会因选择器特异性更低（:root 输给 :root, html.dark）在深色模式被压过，
    // 表现为「字号滑杆在深色主题里失效」——这里锁住「只有一份声明」。
    expect(tokens).toMatch(/--fs-scale:\s*1;/)
    // 应用侧不得再声明 --fs-<step> 真值（只允许 var() 引用出现在 _variables.scss）
    for (const step of ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl']) {
      expect(tokens, `--fs-${step}`).not.toMatch(new RegExp(`--fs-${step}:\\s*calc\\(`))
    }
    // 旋钮由 App.vue 写进 html 内联样式（内联优先级高于 myui 的 :root, html.dark）
    const app = read('src/App.vue')
    expect(app).toContain("setProperty('--fs-scale'")
    // SCSS 侧只写引用：字号常量必须以 var() 开头，fallback 与 myui 同源（calc × --fs-scale）
    for (const [name, base] of [
      ['$fs-xs', '12px'],
      ['$fs-sm', '13px'],
      ['$fs-md', '14px'],
    ]) {
      expect(variables, name).toMatch(
        new RegExp(
          `${name.replace('$', '\\$')}:\\s*var\\(--fs-[a-z0-9]+,\\s*calc\\(${base.replace('.', '\\.')} \\* var\\(--fs-scale, 1\\)\\)\\);`,
        ),
      )
    }
    // Element Plus 内部字（按钮/输入框/菜单/下拉项）接到同一阶梯，
    // 否则滑杆只放大应用侧 $fs-*，弹窗与选项仍是 EP 写死的 px
    const theme = read('src/styles/element-theme.scss')
    for (const [epVar, tokenName] of [
      ['--el-font-size-small', '--fs-sm'],
      ['--el-font-size-base', '--fs-md'],
      ['--el-font-size-medium', '--fs-lg'],
      ['--el-font-size-large', '--fs-xl'],
    ]) {
      expect(theme, epVar).toContain(`${epVar}: var(${tokenName})`)
    }
    // 暗色与浅色两个主题块都要写：浅色是独立选择器，漏了就回落 EP 默认值
    const bindings = theme.match(/--el-font-size-base:\s*var\(--fs-md\)/g) ?? []
    expect(bindings.length).toBe(2)
  })

  it('八个 chart token 在暗底与亮底都达到 UI glyph 3:1', () => {
    const darkSurface = parseOklch(token(darkTheme, '--bg-surface'))
    const lightSurface = parseOklch(token(lightTheme, '--bg-surface'))
    for (let index = 1; index <= 8; index += 1) {
      const color = parseOklch(token(tokens, `--chart-${index}`))
      expect(contrast(color, darkSurface), `chart-${index} on dark`).toBeGreaterThanOrEqual(3)
      expect(contrast(color, lightSurface), `chart-${index} on light`).toBeGreaterThanOrEqual(3)
    }
    expect(token(tokens, '--chart-1')).toContain('var(--accent-hue)')
  })
})

describe('ECharts 与用量统计消费语义色板', () => {
  const legacyHex = /#(?:409EFF|67C23A|E6A23C|F56C6C|909399|00d2ff)/i

  it('图表配置和 usage 不再固定旧 Element Plus hex', () => {
    expect(chartConfig).not.toMatch(legacyHex)
    expect(usageSource).not.toMatch(legacyHex)
  })

  it('ECharts 两套入口共享八个 token-backed 颜色', () => {
    expect(defaultColor).toHaveLength(8)
    expect(darkColor).toHaveLength(8)
    expect(defaultColor).toEqual(darkColor)
    expect(defaultColor.every((color) => !legacyHex.test(color))).toBe(true)
  })

  it('usage 色板与 ECharts 长度一致且由 adapter 动态读取', () => {
    expect(USAGE_PALETTE).toHaveLength(8)
    expect(USAGE_PALETTE.every((color) => !legacyHex.test(color))).toBe(true)
    expect(chartAdapterSource).toContain('CHART_PALETTE_TOKENS')
    expect(chartAdapterSource).toContain('getComputedStyle')
    expect(chartAdapterSource).toContain('MutationObserver')
    expect(chartAdapterSource).toContain('createChartPalette')
  })
})

describe('Element Plus 覆盖层特异性契约', () => {
  it('顶层 EP 结构层选择器带 html 前缀（myui v1.5.0 起的库侧契约）', () => {
    // myui v1.5.0 起 element-theme 的结构层统一写成 `html .el-xxx`（0,1,1），
    // 不再依赖样式表加载顺序。应用侧若留裸 `.el-xxx`（0,1,0），库侧会反超，
    // 应用自己的覆盖（表格语义 token、弹窗族玻璃底等）静默失效。
    // 只查顶层（行首无缩进）：嵌套在 html.no-glass 之类父规则里的选择器
    // 特异性由父级提供，不受此契约约束。
    const bare = elementTheme
      .split(/\r?\n/)
      .filter((line) => /^\.el-/.test(line))
      .map((line) => line.trim())
    expect(bare, `裸 .el- 选择器会被库侧反超：\n${bare.join('\n')}`).toEqual([])
  })

  it('不再声明 Element Plus 无人消费的死 --el-* 变量', () => {
    // EP 2.14.5 不读这三个名字，声明了等于什么都没做：
    // notification 读 --el-bg-color-overlay，messagebox 读 --el-bg-color，
    // calendar 无人提及。必须直接落 background/background-color。
    for (const dead of [
      '--el-notification-bg-color',
      '--el-messagebox-bg-color',
      '--el-calendar-bg-color',
    ]) {
      expect(elementTheme, dead).not.toContain(`${dead}:`)
    }
    expect(elementTheme).toContain('background-color: var(--glass-bg-popup)')
  })

  it('EP 2.14 的按钮禁用态只有 bg/border/text 三个变量', () => {
    // EP 的 .el-button 只消费这三个；hover/active 变体在 2.14 不存在，
    // 写那四个等于死声明。
    for (const dead of [
      '--el-button-disabled-hover-bg-color',
      '--el-button-disabled-hover-border-color',
      '--el-button-disabled-active-bg-color',
      '--el-button-disabled-active-border-color',
    ]) {
      expect(elementTheme, dead).not.toContain(`${dead}:`)
    }
  })

  it('tooltip 走 EP 契约变量 --el-popper-bg-color-dark', () => {
    // EP 的 .el-popper.is-dark 读的是这个变量；覆盖 --el-bg-color-overlay
    // 是打空靶（深色主题下 tooltip 会成浅底深字）。
    expect(elementTheme).toContain('--el-popper-bg-color-dark:')
    expect(elementTheme).not.toContain('--el-bg-color-overlay: oklch(0.25 0.01 250 / 0.96)')
  })
})

describe('prefers-reduced-motion 防线', () => {
  const reducedMotion = section(
    utilities,
    '@media (prefers-reduced-motion: reduce)',
    '// ── 窗口隐藏',
  )

  it('停用已知装饰动画，但不再用全局 0.01ms 规则杀死 loading spinner', () => {
    expect(reducedMotion).toContain('animation: none !important')
    for (const selector of ['.fade-in-up', '.fb-dot', '.pb-preview-strip', '.my-status-dot__dot.is-pulse']) {
      expect(reducedMotion).toContain(selector)
    }
    expect(reducedMotion).not.toContain('animation-duration: 0.01ms !important')
  })

  it('保留并放慢可理解的状态 spinner', () => {
    for (const selector of ['.my-spinner', '.my-icon.is-spinning', '.is-busy', '.el-loading-spinner']) {
      expect(reducedMotion).toContain(selector)
    }
    expect(reducedMotion).toContain('animation-iteration-count: infinite !important')
  })
})
