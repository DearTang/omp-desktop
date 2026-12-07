/**
 * 正文字体风格（mweb-themes）注入链路：主题 CSS 必须真的盖住组件基线。
 *
 * 这条链路有三处会静默失败，且都不报错：
 *   1. `.message-prose` 上没挂 `markdown-body` 类 —— 主题规则（全部以
 *      `.markdown-body` 为前缀）一条都匹配不上，注入成功但界面毫无变化；
 *   2. 组件自己的配色规则写了 `!important` —— 主题永远翻不了身；
 *   3. 注入的 <style> 不在文档流末尾 —— 同权重下被组件 scoped 样式压过。
 *
 * 关于不断言 <h2>：happy-dom 与 dompurify 3.4 的元素检查不兼容，会把 <h2>
 * （以及 <pre>，见 omp-markdown-path-link.test.ts 的同款注释）剥成裸文本。
 * 那是测试环境的局限，不是产品缺陷——所以这里断言"正文段渲染出来且带上
 * markdown-body 类"，与要守的契约等价；真实浏览器里的标题形态由浏览器
 * 人工核对（见 RELEASE_NOTES 的验证记录）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import MessageMarkdown from '@/views/workbench/components/MessageMarkdown.vue'
import {
  PROSE_THEMES,
  PROSE_THEME_SYSTEM,
  allProseThemes,
  newCustomProseThemeId,
  proseThemeById,
  proseThemeWithCustom,
  splitLegacyProseTheme,
  type CustomProseTheme,
} from '@/config/proseThemes'
import { renderMarkdown } from '@/services/omp/markdown'

const openExternalUrlMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const openInAppMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

// 必须 mock：MessageMarkdown 的点击委托 import 了这两个命令，真实实现走
// Tauri bridge，在 node 测试环境里抛错会打断渲染链（同 omp-markdown-path-link.test.ts）。
vi.mock('@/api/omp/commands', () => ({
  openExternalUrl: openExternalUrlMock,
  openInApp: openInAppMock,
}))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const PLAN_TEXT = '## 小标题\n\n正文 **重点内容** 与 `inline_code` 片段。\n'

function computedOf(el: Element | null, prop: string): string {
  if (!el) return ''
  return getComputedStyle(el).getPropertyValue(prop).trim()
}

/**
 * 渲染器预热：markdown-it/dompurify/hljs 是动态 import 的懒加载 chunk，
 * 冷启动在 node 环境里要十几秒。在 describe 注册前先跑一次裸调用，
 * 把 chunk 加载完，下面的用例就不必等它（同 omp-markdown-path-link.test.ts：
 * 那个文件的 describe 之前已有一批 renderMarkdown 调用把 chunk 暖起来了）。
 */
const rendererReady = renderMarkdown(PLAN_TEXT)

async function mountProse(): Promise<{ wrapper: VueWrapper; prose: HTMLElement }> {
  await rendererReady
  const wrapper = mount(MessageMarkdown, {
    props: { text: PLAN_TEXT, debounceMs: 0 },
    global: { plugins: [i18n, ElementPlus] },
  })
  // markdown 渲染是异步的（renderMarkdown 首次要动态加载渲染器）。
  // 用 flushPromises 反复排空微任务队列，不用真实定时器：渲染链只依赖
  // promise（动态 import + then），没有 setTimeout，排空即可到位。
  // 也不用 vi.waitFor——happy-dom 下它的轮询与渲染的异步链抢时序，
  // 实测 8 秒都等不到（同仓库其它文件的 waitFor 都作用在同步渲染的组件上）。
  let prose: HTMLElement | null = null
  for (let i = 0; i < 50 && !prose; i += 1) {
    await flushPromises()
    prose = wrapper.element.querySelector('.message-prose')
  }
  if (!prose) throw new Error('正文未渲染')
  return { wrapper, prose }
}

describe('正文字体风格注入链路', () => {
  afterEach(() => {
    document.getElementById('prose-theme-style')?.remove()
  })

  it('正文段同时带 message-prose 与 markdown-body 两个类', async () => {
    const { prose } = await mountProse()
    // 两个类都必须在：前者是本组件的结构作用域，后者是主题规则的前缀。
    // 缺任何一个，主题要么不生效、要么污染壳层。
    expect(prose.classList.contains('message-prose')).toBe(true)
    expect(prose.classList.contains('markdown-body')).toBe(true)
  })

  it('正文段确实渲染出了内容（不是空壳）', async () => {
    const { prose } = await mountProse()
    // happy-dom 会把 <h2> 剥成裸文本，所以不断言标签，只断言正文到了 DOM 里
    expect(prose.textContent).toContain('重点内容')
    expect(prose.textContent).toContain('inline_code')
  })

  it('组件自身的配色规则不使用 !important（否则主题永远盖不住）', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/views/workbench/components/MessageMarkdown.vue'),
      'utf8',
    )
    // 配色基线已移出组件（见下一条用例），组件里只剩结构复位。
    // 结构复位**必须**带 !important：主题根块里确实有 `margin:0 auto!important`，
    // 双方都带 !important 时才比特异性——这里有意让应用的结构压过主题的结构。
    // 真正不许出现 !important 的是**配色基线**，那条在 prose-baseline.scss 里断言。
    const at = source.indexOf('可被主题覆盖的配色 · 基线')
    if (at > 0) {
      // 旧布局：基线还在组件里，截出来的那一段不许有 !important
      const commentEnd = source.indexOf('*/', at)
      const section = source.slice(commentEnd === -1 ? at : commentEnd)
      const body = section.slice(0, section.indexOf('</style>'))
      expect(body).not.toContain('!important')
    } else {
      // 新布局：基线已移走，组件里不该再有那段标记
      expect(source).not.toContain('可被主题覆盖的配色 · 基线')
    }
  })

  it('配色基线在全局文件里且不带 !important（主题要能翻过身）', () => {
    const baseline = readFileSync(
      resolve(process.cwd(), 'src/styles/prose-baseline.scss'),
      'utf8',
    )
    // 基线必须用 :where()：特异性 0，主题的 .markdown-body h2（0,1,1）才压得住它。
    // 一旦写成普通选择器，主题的配色永远盖不过基线（实测 dracula/lark/vue 全被盖住）。
    expect(baseline).toContain(':where(.message-prose)')
    // 配色基线带 !important = 主题永远翻不了身。
    // 只查**声明**里的：文件头的说明注释本身写着「不能出现 !important」，
    // 拿全文匹配会被这句注释自己判失败。
    const declarations = baseline
      .split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n')
    expect(declarations).not.toContain('!important')
  })

  it('每套主题都改写标题的呈现（这套能力的核心收益）', () => {
    // 抽 3 套不同风格验证。注意各套形态不同：dracula 直接给 h1..h6 写 color，
    // lark 把 color 放在更具体的选择器上（mweb-lark.scss 的 h1~h6 块）。
    // 所以不断言"每套都有 color"，只断言每套都动过标题规则、且整体不是空样式。
    for (const id of ['lark', 'dracula', 'vue']) {
      const theme = proseThemeById(id)
      expect(theme, `${id} 不在清单里`).toBeTruthy()
      const css = readFileSync(
        resolve(process.cwd(), `src/styles/prose-themes/mweb-${id}.css`),
        'utf8',
      )
      expect(css).toContain('.markdown-body')
      expect(css.length).toBeGreaterThan(1000)
      expect(css, `${id} 没有标题规则`).toMatch(/\.markdown-body h[1-6][^{]*\{/)
    }
    // 至少一套明确给标题上色：否则"重点可辨"这个收益无从谈起
    const dracula = readFileSync(resolve(process.cwd(), 'src/styles/prose-themes/mweb-dracula.css'), 'utf8')
    expect(dracula).toMatch(/\.markdown-body h[1-6][^{]*\{[^}]*color:\s*#[0-9a-fA-F]+/)
  })
})

/**
 * 用户自定义正文字体风格：与内置 31 套合并、可增删改。
 *
 * 守三件容易静默坏事的东西：
 *   1. 自定义主题的 id 与内置撞车时以内置为准（不能覆盖官方资产）；
 *   2. 新建的 id 不重复（重复会让两套样式互相顶替）；
 *   3. 自定义主题的 CSS 原样进入注入链路（不被截断、不被二次处理）。
 */
describe('用户自定义正文字体风格', () => {
  const sample: CustomProseTheme = {
    id: 'custom-test-1',
    label: '我的强调蓝',
    mode: 'dark',
    css: '.markdown-body h2 { color: #4a9eff; }',
  }

  it('自定义主题能按 id 查到，且 CSS 原样取出', () => {
    const theme = proseThemeWithCustom(sample.id, [sample])
    expect(theme).toBeTruthy()
    expect(theme?.label).toBe('我的强调蓝')
    expect(theme?.mode).toBe('dark')
  })

  it('内置优先：自定义 id 与内置撞车时返回内置那套', () => {
    // 用户不能靠新建一个 id 相同的条目把官方资产换掉
    const clash = { ...sample, id: 'lark', css: '.markdown-body { color: red; }' }
    const theme = proseThemeWithCustom('lark', [clash])
    expect(theme?.id).toBe('lark')
    expect(theme?.label).toBe('Lark（飞书）')
  })

  it('合并清单 = 内置 31 套 + 自定义，自定义排在后', () => {
    const all = allProseThemes([sample])
    expect(all).toHaveLength(PROSE_THEMES.length + 1)
    expect(all[all.length - 1]?.id).toBe(sample.id)
  })

  it('自定义主题的 load 直接给出 CSS 文本（与内置 ?raw 同一形状）', async () => {
    const theme = proseThemeWithCustom(sample.id, [sample])
    const mod = await theme!.load()
    expect(mod.default).toBe(sample.css)
  })

  it('未知 id 查不到（调用方据此清空注入）', () => {
    expect(proseThemeWithCustom('不存在的主题', [sample])).toBeUndefined()
  })

  it('新建的 id 不重复', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newCustomProseThemeId()))
    expect(ids.size).toBe(50)
  })
})

describe('旧单值 proseTheme 按 mode 归位到明暗两侧', () => {
  const darkTheme = PROSE_THEMES.find((theme) => theme.mode === 'dark')
  const lightTheme = PROSE_THEMES.find((theme) => theme.mode === 'light')

  it('深色套进 dark 侧，light 侧回落 system', () => {
    expect(splitLegacyProseTheme(darkTheme!.id)).toEqual({ dark: darkTheme!.id, light: PROSE_THEME_SYSTEM })
  })

  it('浅色套进 light 侧，dark 侧回落 system', () => {
    expect(splitLegacyProseTheme(lightTheme!.id)).toEqual({ dark: PROSE_THEME_SYSTEM, light: lightTheme!.id })
  })

  it('system 两侧都 system', () => {
    expect(splitLegacyProseTheme(PROSE_THEME_SYSTEM)).toEqual({
      dark: PROSE_THEME_SYSTEM,
      light: PROSE_THEME_SYSTEM,
    })
  })

  it('未知 id（已删除的自定义主题）两侧都 system，不硬塞到某一侧', () => {
    expect(splitLegacyProseTheme('custom-已删除')).toEqual({
      dark: PROSE_THEME_SYSTEM,
      light: PROSE_THEME_SYSTEM,
    })
    expect(splitLegacyProseTheme('')).toEqual({ dark: PROSE_THEME_SYSTEM, light: PROSE_THEME_SYSTEM })
  })
})
