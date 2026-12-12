/**
 * 设置页「上下文文件 / 提示词管理」重设（2026-10-30）的结构契约。
 *
 * 背景：这两个分区原先各混着两块内容——上下文文件 + 自进化建议、提示词管理 + 人格库，
 * 一页里两条完全不同的列表，用户滚到底才能看完第二块。重设把它们拆成四个分区，
 * 并去掉重复标题与大段说明。
 *
 * 这里锁三件事：
 * 1. 四个分区各自只渲染自己的面板（不再同页混排）；
 * 2. 页标题由设置页页头给，子面板不再自己重复一遍标题；
 * 3. 提示词列表默认单行折叠（点开展开编辑器）——重设前是「每条一行 + 行内多行
 *    文本框」，13 条要滚 3000+ px。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const settings = read('src/views/settings/index.vue')
const prompts = read('src/views/settings/components/PromptsPanel.vue')
const context = read('src/views/settings/components/ContextFilesPanel.vue')
const evolution = read('src/views/settings/components/EvolutionPanel.vue')
const personas = read('src/views/settings/components/PersonasPanel.vue')

describe('设置分区拆分', () => {
  it('自进化建议与人格库各自成为独立分区', () => {
    // 分区键进 sectionKeys，否则 ?section= 直达与左栏都点不进去
    expect(settings).toMatch(/const sectionKeys = \[[^\]]*'evolution'[^\]]*'personas'[^\]]*\]/)
    // 标签复用面板内已有词条，不新造一份
    expect(settings).toMatch(/\{ key: 'evolution', label: t\('omp\.evolutionTitle'\)/)
    expect(settings).toMatch(/\{ key: 'personas', label: t\('omp\.personaPanelTitle'\)/)
  })

  it('四个面板各挂在自己的 activeKey 上，不再同页混排', () => {
    expect(settings).toMatch(/<ContextFilesPanel v-else-if="activeKey === 'context'" \/>/)
    expect(settings).toMatch(/<EvolutionPanel\b[\s\S]*?v-if="activeKey === 'evolution'"/)
    expect(settings).toMatch(/<PromptsPanel \/>/)
    expect(settings).toMatch(/<PersonasPanel v-if="activeKey === 'personas'" \/>/)
    // 旧的混排写法：自进化挂在 context 下、人格与提示词同页。
    // 按块取出来断言，别用「200 字符内不出现」这种会被注释/空行打飞的松匹配
    const blockOf = (key: string) => {
      const at = settings.indexOf(`<template v-if="activeKey === '${key}'">`)
      return at === -1 ? '' : settings.slice(at, settings.indexOf('</template>', at))
    }
    expect(settings).not.toMatch(/<EvolutionPanel v-if="activeKey === 'context'" \/>/)
    expect(blockOf('prompts')).toContain('<PromptsPanel />')
    expect(blockOf('prompts')).not.toContain('PersonasPanel')
  })

  it('子面板不再重复页标题（页头已经有一个）', () => {
    expect(evolution).not.toMatch(/<h3 class="block-title">\{\{ t\('omp\.evolutionTitle'\) \}\}<\/h3>/)
    expect(personas).not.toMatch(/<h3 class="panel-title">\{\{ t\('omp\.personaPanelTitle'\) \}\}<\/h3>/)
    // 提示词面板 toolbar 里的标题也去掉了（toolbar-title）
    expect(prompts).not.toMatch(/toolbar-title/)
  })

  it('人格库文案不再指回旧位置（现在是独立分区）', () => {
    expect(personas).not.toMatch(/panel-head-main/)
    expect(prompts).not.toMatch(/toolbar-meta/)
  })
})

describe('提示词列表：单行折叠 + 展开编辑', () => {
  it('默认不渲染编辑器，只有摘要行', () => {
    // 展开区由 expanded 集合控制：行内三件套（名称输入 / 正文输入 / 删除）都在 row-detail 里
    expect(prompts).toMatch(/<div v-if="expanded\.has\(row\.key\)" class="row-detail">/)
    expect(prompts).toMatch(/const expanded = ref<Set<string>>\(new Set\(\)\)/)
    // 重设前的行内栅格（5 列 + 行内 textarea）已不存在
    expect(prompts).not.toMatch(/grid-template-columns: auto 150px 88px/)
    expect(prompts).not.toMatch(/class="edit-prompt"/)
  })

  it('摘要行给首行预览，且跳过单独的 enter（那是自动发送标记不是内容）', () => {
    expect(prompts).toMatch(/function previewOf\(prompt: string\): string/)
    expect(prompts).toMatch(/line\.toLowerCase\(\) !== 'enter'/)
  })

  it('行内写入仍走 store：自定义改条目本身，内置走覆盖层', () => {
    expect(prompts).toMatch(/if \(row\.entry\) row\.entry\.label = label/)
    expect(prompts).toMatch(/else store\.updateBuiltin\(row\.id, \{ label \}\)/)
    expect(prompts).toMatch(/if \(row\.entry\) row\.entry\.prompt = prompt/)
    expect(prompts).toMatch(/else store\.updateBuiltin\(row\.id, \{ prompt \}\)/)
  })

  it('自动回车语法：面板只留一行短句，完整说明与示例在新增弹窗里', () => {
    expect(prompts).toMatch(/promptAutoSendShort/)
    expect(prompts).toMatch(/<code class="add-example">\{\{ t\('omp\.promptAutoSendExample'\) \}\}<\/code>/)
    // 重设前那块占半屏的语法说明框（prompt-syntax）已删除
    expect(prompts).not.toMatch(/class="prompt-syntax"/)
  })
})

describe('上下文文件：一行说明 + 项目选择移到右侧', () => {
  it('说明压成一行，项目选择不再占索引栏', () => {
    expect(context).toMatch(/<p class="context-note">/)
    expect(context).not.toMatch(/class="effect-note"/)
    expect(context).not.toMatch(/class="rail-project"/)
    expect(context).toMatch(/class="main-project-select"/)
    // 项目选择是全局控件：切到用户级槽位时也照样显示（否则那时改不了项目）
    const selectAt = context.indexOf('class="main-project-select"')
    expect(selectAt).toBeGreaterThan(-1)
    expect(context.slice(selectAt - 400, selectAt)).not.toMatch(/v-if="selected\.scope === 'project'"/)
  })

  it('编辑器与操作行仍在（保存/优化入口没被裁掉）', () => {
    expect(context).toMatch(/class="context-editor"/)
    expect(context).toMatch(/t\('common\.save'\)/)
    expect(context).toMatch(/t\('omp\.contextOptimizeOpen'\)/)
  })
})
