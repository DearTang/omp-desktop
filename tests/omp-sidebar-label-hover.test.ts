/**
 * 侧栏「颜色标注」二级色板的一级项 hover 区。
 *
 * mouseenter/mouseleave 落在 button.wb-label-submenu-trigger 所在的触发器上，而
 * button 上头有两层 shrink-to-fit 的包装（myui 的 .my-dropdown__item-body、
 * Reka 渲染的 .my-dropdown__trigger），不铺满的话鼠标必须精确指到「颜色标注」
 * 四个字才展开（用户 2026-11-21 反馈「应该鼠标放到对应选项行上就展开才对」）。
 *
 * 这里锁住三件事：button 铺满整行并自带菜单行原本的 padding、两层包装铺满、
 * 菜单行的 padding 归零。三层规则全在 element-theme.scss：内层触发器是
 * MyDropdown 渲染的，带不上本组件的 scope 标记，写在组件 scoped 块里匹配不到
 * （v1.47.5 迁移时那条 `.wb-label-submenu { flex: 1 }` 就是这样静默失效的，
 * 实测触发器只占 104px / 行宽 138px，而这条测试当时是绿的）。
 *
 * 为什么不断言具体 px：jsdom 不布局，getBoundingClientRect 恒为 0，
 * 宽度关系只能由 CSS 契约表达。断言的目的是让下次有人把包装层的铺满规则
 * 删掉或挪回组件 scoped 块时这条立刻红。
 * 「钩子类确实落在触发器上」这个前提由 omp-sidebar-labels.test.ts 在 DOM 上守。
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

  it('触发器自带菜单行原本的 padding 并铺满行宽', () => {
    // padding:0 会让 hover 区只剩 button 的内容盒；width:100% 缺了则撑不满
    expect(style).toContain('padding: 5px 16px')
    expect(style).toMatch(/\.wb-label-submenu-trigger\s*{[^}]*width: 100%/s)
  })

  it('button 上头两层包装铺满（否则 button 被收成文字宽）', () => {
    // .my-dropdown__item-body 与 .my-dropdown__trigger 都由 myui 渲染，
    // 都是 shrink-to-fit；任一层不铺满 hover 区就缩水。
    // 两条都必须在全局样式里：触发器带不上 SidebarLabelSubmenu 的 scope 标记。
    const theme = readFileSync(themePath, 'utf8')
    expect(theme).toMatch(
      /\.el-dropdown-menu__item:has\(\.wb-label-submenu\) > \.my-dropdown__item-body\s*{[^}]*flex: 1/s,
    )
    expect(theme).toMatch(
      /\.my-dropdown__item:has\(\.wb-label-submenu\) \.my-dropdown__trigger\s*{[^}]*flex: 1/s,
    )
    // 组件 scoped 块里不许再写：写了也匹配不到，只会造成「规则在、测试绿、界面没生效」
    expect(style).not.toMatch(/\.wb-label-submenu\s*{[^}]*flex: 1/s)
  })

  it('菜单行自身 padding 归零（否则 button 接手后这一行比别人高一截）', () => {
    const theme = readFileSync(themePath, 'utf8')
    expect(theme).toMatch(/\.el-dropdown-menu__item:has\(\.wb-label-submenu\)\s*{\s*padding: 0;/s)
  })
})
