/**
 * 设置项落位：会话信息栏 / 悬浮球 / 桌宠归到「外观」分区。
 *
 * 背景：这三项原先挂在「基础」分区，但它们都是「界面长什么样」的事——
 * 信息栏是消息流的版面，悬浮球与桌宠是桌面上的装饰件。用户提的需求是
 * 「都属于外观的一部分，放到外观里去」。
 *
 * 这里锁两件事：
 * 1. 三项落在 appearance 分区，且不再出现在 basic 分区（同一功能只有一处入口）；
 * 2. 外观分区不再出现语言下拉——应用语言在「基础」已有独立分区（带标题与
 *    说明），两处并存就是「同一类信息两种呈现位置」。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const settings = readFileSync(resolve(process.cwd(), 'src/views/settings/index.vue'), 'utf8')

/**
 * 取某个分区模板块的内容。
 *
 * 不能按「到下一个 </template> 为止」截取——分区内还有嵌套的 <template>，
 * 会在嵌套处提前截断。按开闭配对计数，取到配平为止。
 */
function blockOf(key: string): string {
  const markers = [
    `<template v-if="activeKey == '${key}'">`,
    `<template v-if="activeKey === '${key}'">`,
  ]
  const at = markers.reduce((best, marker) => {
    const pos = settings.indexOf(marker)
    return pos === -1 ? best : best === -1 ? pos : Math.min(best, pos)
  }, -1)
  if (at === -1) return ''
  let depth = 0
  for (let pos = at; pos < settings.length; ) {
    const open = settings.indexOf('<template', pos)
    const close = settings.indexOf('</template>', pos)
    if (close === -1) return ''
    if (open !== -1 && open < close) {
      depth += 1
      pos = open + '<template'.length
      continue
    }
    depth -= 1
    pos = close + '</template>'.length
    if (depth === 0) return settings.slice(at, pos)
  }
  return ''
}

describe('设置项落位 · 外观分区', () => {
  it('会话信息栏、悬浮球、桌宠都在外观分区', () => {
    const appearance = blockOf('appearance')
    expect(appearance).toContain('settings.sessionInfoBarExpanded')
    expect(appearance).toContain('settings.floatBallEnabled')
    expect(appearance).toContain('settings.desktopPetEnabled')
  })

  it('侧栏「今日用量」开关在外观分区，绑的是与页脚开关同一个状态', () => {
    expect(blockOf('appearance')).toContain('settings.usageWidgetOpen')
    expect(blockOf('basic')).not.toContain('settings.usageWidgetOpen')
  })

  it('基础分区不再有这三项（同一功能只有一处入口）', () => {
    const basic = blockOf('basic')
    expect(basic).not.toContain('settings.sessionInfoBarExpanded')
    expect(basic).not.toContain('settings.floatBallEnabled')
    expect(basic).not.toContain('settings.desktopPetEnabled')
  })

  it('应用语言只在基础分区出现，外观分区不留重复项', () => {
    expect(blockOf('basic')).toContain("t('omp.settingsLanguageTitle')")
    expect(blockOf('appearance')).not.toContain("t('nav.language')")
  })
})
