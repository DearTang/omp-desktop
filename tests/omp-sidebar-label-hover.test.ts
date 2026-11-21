/**
 * 侧栏「颜色标注」二级色板的一级项 hover 区。
 *
 * EP 把 mouseenter/mouseleave 绑在 button.wb-label-submenu-trigger 上，而
 * button 被中间两层 inline-flex（myui 的 .my-dropdown__item-body、EP 的
 * .el-dropdown）收成文字宽，鼠标必须精确指到「颜色标注」四个字才展开
 * （用户 2026-11-21 反馈「应该鼠标放到对应选项行上就展开才对」）。
 *
 * 这里锁住三件事：button 铺满整行并自带 li 原本的 padding、中间两层铺满、
 * li 的 padding 归零。配套规则在 element-theme.scss（popper 类名被 myui
 * 写死，应用侧加不上去，只能全局写）。
 *
 * 为什么不断言具体 px：jsdom 不布局，getBoundingClientRect 恒为 0，
 * 宽度关系只能由 CSS 契约表达。断言的目的是让下次有人改回
 * 「padding 留在 li、button padding:0」时这条立刻红。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const componentPath = resolve(import.meta.dirname, '../src/layouts/components/SidebarLabelSubmenu.vue')
const themePath = resolve(import.meta.dirname, '../src/styles/element-theme.scss')

function styleOf(path: string): string {
  const source = readFileSync(path, 'utf8')
  const start = source.indexOf('<style scoped lang="scss">')
  return source.slice(start)
}

describe('一级「颜色标注」项的 hover 区铺满整行', () => {
  const style = styleOf(componentPath)

  it('触发器自带 li 原本的 padding 并铺满行宽', () => {
    // padding:0 会让 hover 区只剩 button 的内容盒；width:100% 缺了则撑不满
    expect(style).toContain('padding: 5px 16px')
    expect(style).toMatch(/\.wb-label-submenu-trigger\s*{[^}]*width: 100%/s)
  })

  it('中间两层 inline-flex 铺满（否则 button 被收成文字宽）', () => {
    // .el-dropdown 由 EP 渲染，.my-dropdown__item-body 由 myui 渲染，
    // 两者都是 inline-flex + shrink-to-fit；任一层不铺满 hover 区就缩水
    expect(style).toMatch(/\.wb-label-submenu\s*{[^}]*flex: 1/s)
    const theme = readFileSync(themePath, 'utf8')
    expect(theme).toMatch(
      /\.el-dropdown-menu__item:has\(\.wb-label-submenu\) > \.my-dropdown__item-body\s*{[^}]*flex: 1/s,
    )
  })

  it('li 自身 padding 归零（否则 button 接手后这一行比别人高一截）', () => {
    const theme = readFileSync(themePath, 'utf8')
    expect(theme).toMatch(/\.el-dropdown-menu__item:has\(\.wb-label-submenu\)\s*{\s*padding: 0;/s)
  })
})
