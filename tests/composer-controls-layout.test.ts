/**
 * 输入栏底栏「一行 + 收纳」契约。
 *
 * 用户反馈的是「选项被换行」：会话态与新建任务态的底栏都是 flex-wrap:wrap，
 * 窄窗口下发送/停止按钮被甩到第二行行首（实测 960px 窗口时行高 35px、
 * 按钮单独占一行），输入卡高度还随内容跳。
 *
 * 这里锁四件事：
 * 1. 两个底栏都不许再换行（flex-wrap: nowrap）；
 * 2. 底栏子项默认不收缩（收缩会把「完全访问」挤成竖排四行，实测 65px）；
 * 3. 行放不下时有「更多」入口，且次要控件整组收进去（不是零散隐藏）；
 * 4. 提示词条的溢出折叠不会把「更多」按钮裁掉（那会让人点不到剩余提示词）。
 *
 * 静态扫描而非运行时断言：布局是 CSS 的运行时行为，happy-dom 没有布局引擎，
 * 量不出真实宽度；这里锁的是「不许退回旧写法」这条形状契约。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const composer = read('src/views/workbench/components/ComposerBar.vue')
const workbench = read('src/views/workbench/index.vue')
const quickBar = read('src/views/workbench/components/QuickPromptBar.vue')

describe('输入栏底栏：一行放不下时收进「更多」', () => {
  it('会话态底栏恒为一行', () => {
    expect(composer).toMatch(/\.composer-controls\s*\{[^}]*flex-wrap:\s*nowrap/)
    // 旧写法必须消失：wrap 正是「发送按钮掉到第二行」的成因
    expect(composer).not.toMatch(/\.composer-controls\s*\{[^}]*flex-wrap:\s*wrap/)
  })

  it('新建任务态底栏恒为一行', () => {
    expect(workbench).toMatch(/\.welcome-composer-footer\s*\{[^}]*flex-wrap:\s*nowrap/)
    expect(workbench).not.toMatch(/\.welcome-composer-footer\s*\{[^}]*flex-wrap:\s*wrap/)
  })

  it('底栏子项默认不收缩，截断只发生在收起次要项之后', () => {
    // 收缩会让「完全访问」逐字竖排（实测挤到 65px 时排成四行）
    expect(composer).toMatch(/\.composer-controls\s*\{[^}]*>\s*\*\s*\{[^}]*flex-shrink:\s*0/)
    expect(workbench).toMatch(/\.welcome-composer-footer\s*\{[^}]*>\s*\*\s*\{[^}]*flex-shrink:\s*0/)
    // 模型名截断是「最后一档」：先收次要按钮，才轮到文字
    expect(composer).toMatch(/&\.is-collapsed\s*>\s*\.composer-params\s*\{[^}]*flex-shrink:\s*1/)
    expect(workbench).toMatch(/&\.is-collapsed\s*>\s*\.welcome-params\s*\{[^}]*flex-shrink:\s*1/)
  })

  it('会话态与新建任务态都提供「更多」入口，次要控件整组收进去', () => {
    expect(composer).toContain('<ComposerMore')
    expect(workbench).toContain('<ComposerMore')
    // 次要项是「整组」被 v-if 掉的，不是逐个隐藏
    expect(composer).toMatch(/v-if="!controlsCollapsed[\s\S]{0,200}?ref="secondaryRef"/)
    expect(composer).toMatch(/v-if="!controlsCollapsed[\s\S]{0,200}?ref="tailRef"/)
    expect(workbench).toMatch(/v-if="!welcomeCollapsed"[\s\S]{0,200}?ref="welcomeSecondaryRef"/)
  })

  it('收纳判定按实测自然宽度算，且只用行内实测值', () => {
    // 判定文件必须存在且按自然宽度求和（用 offsetWidth 会量到收缩后的值，
    // 于是「明明放不下却没收起」）
    const composable = read('src/views/workbench/components/use-collapsible-row.ts')
    expect(composable).toContain('naturalWidth')
    expect(composable).toContain('scrollWidth')
    // 判定不写死断点：模型名长短、运行指示出现与否都会改行宽
    expect(composable).not.toMatch(/breakpoint|matchMedia/)
  })

  it('欢迎态提示词条宽度跟随输入卡，「更多」不再被裁掉', () => {
    // 宽度不给死的话，欢迎页是 column flex + align-items:center，
    // 条子按内容收缩，而「放得下几个 chip」又按这条自己的宽度算 ——
    // 自我收缩成一个 chip 的宽度，行尾「更多」被 overflow:hidden 裁掉，点不到。
    expect(workbench).toMatch(/\.welcome-quick-prompts\s*\{[^}]*width:\s*min\(680px,\s*100%\)/)
    // 测量行是绝对定位的，不能参与布局收缩
    expect(quickBar).toMatch(/\.qp-measure\s*\{[^}]*position:\s*absolute/)
  })
})
