/**
 * 设置页布局原语的共享契约。
 *
 * 背景：`settings-block / block-title / field-row / field-label / field-control /
 * field-hint / slider-control` 原先 scoped 在 `views/settings/index.vue` 里，只对**该组件
 * 自己模板中**的元素生效；子面板（AutoRetryPanel / RemoteControlPanel /
 * ContextFilesPanel …）内部用的同名 class 带的是子组件自己的 scope id，一条规则都匹配不上。
 * 表现是同一设置页里各面板长得不一样：标题退回浏览器默认 h3，字段竖着堆、控件不对齐。
 *
 * 这些类已搬进 `styles/settings-layout.scss`（全局）。本组用例守住两件事：
 *   1. 布局原语只在该文件里定义一次，不再散落回 scoped 块；
 *   2. 固定宽度只作用于 `.field-row > .field-label` —— 纵向表单与 ModelsPanel 的
 *      网格容器复用同名类，无差别设 width 会把那两个面板撑歪。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const GLOBAL_FILE = 'src/styles/settings-layout.scss'
const SETTINGS_INDEX = 'src/views/settings/index.vue'
const SETTINGS_SEARCH = 'src/services/omp/settings-search.ts'
const MAIN = 'src/main.ts'

const PRIMITIVES = [
  'settings-block',
  'block-title',
  'block-hint',
  'field-row',
  'field-control',
  'field-hint',
] as const

function read(file: string): string {
  return readFileSync(resolve(ROOT, file), 'utf8')
}

describe('设置页布局原语（全局共享）', () => {
  it('顶部分区搜索接入过滤 helper，并提供无匹配空态', () => {
    const source = read(SETTINGS_INDEX)
    expect(source).toContain('v-model="sectionKeyword"')
    expect(source).toContain('filterSettingsGroups(groups, sectionKeyword.value)')
    expect(source).toContain('sectionKeyword.trim() && !sectionGroups.length')
    expect(read(SETTINGS_SEARCH)).toContain('filterSettingsGroups')
  })

  it('全局样式表已被入口引入', () => {
    // main.ts 里的写法是 `@/styles/xxx`（去掉 src/ 前缀的别名）
    const alias = `@/${GLOBAL_FILE.replace(/^src\//, '')}`
    expect(read(MAIN)).toContain(alias)
  })

  it('每个原语都在全局样式表里定义', () => {
    const css = read(GLOBAL_FILE)
    for (const name of PRIMITIVES) {
      expect(css, `缺少 .${name} 的定义`).toContain(`.${name}`)
    }
    expect(css).toContain('.slider-control')
  })

  it('父组件的 scoped 块里不再重复定义这些原语（避免两份规则各说各话）', () => {
    const source = read(SETTINGS_INDEX)
    const styleBlock = source.slice(source.lastIndexOf('<style'))
    for (const name of PRIMITIVES) {
      expect(
        styleBlock,
        `.${name} 仍在 settings/index.vue 的 scoped 块里，应只保留在全局表`,
      ).not.toMatch(new RegExp(`^\\.${name}\\s*\\{`, 'm'))
    }
    expect(styleBlock).not.toMatch(/^\.slider-control\s*\{/m)
  })

  it('固定宽度只作用于 .field-row 内的标签，纵向表单与模型面板不被波及', () => {
    const css = read(GLOBAL_FILE)
    // 120px 固定列必须挂在 .field-row 之下，而不是裸 .field-label
    expect(css).toContain('.field-row > .field-label')
    const fixedWidthRule = /\.field-row\s*>\s*\.field-label\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(fixedWidthRule, '固定宽度规则应写在 .field-row > .field-label 上').toContain('120px')

    // 裸 .field-label 不得再带 width / padding-top。
    // 锚定行首：`.field-row > .field-label` 里的那段不能被误当成裸规则。
    const bareRule = /^\.field-label\s*\{[^}]*\}/m.exec(css)?.[0] ?? ''
    expect(bareRule).not.toContain('width:')
    expect(bareRule).not.toContain('padding-top')
  })

  it('复用同名类的面板各自仍有局部覆盖（局部优先于全局）', () => {
    // ModelsPanel：grid 容器 + 局部 .field-label（只覆盖字号配色）
    const models = read('src/views/settings/components/ModelsPanel.vue')
    expect(models).toMatch(/^\.field-label\s*\{/m)
    // TerminalPanel：纵向 .field-item 容器 + 局部 .field-label
    const terminal = read('src/views/settings/components/TerminalPanel.vue')
    expect(terminal).toMatch(/^\.field-label\s*\{/m)
    expect(terminal).toMatch(/^\.field-item\s*\{/m)
  })
})