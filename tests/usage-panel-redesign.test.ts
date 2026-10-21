import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const PANEL = 'src/views/settings/components/UsagePanel.vue'
const HEATMAP = 'src/views/settings/components/UsageHeatmap.vue'

describe('使用统计面板：日期框与趋势提示', () => {
  it('快捷区间的起止日回填进日期框，不再另起一行文本', () => {
    const panel = read(PANEL)
    // pickerValue 是框内显示的唯一来源：快捷区间也走它
    expect(panel).toContain('const pickerValue = computed<[string, string] | null>')
    expect(panel).toContain(':model-value="pickerValue"')
    // 旧样式类已删除；区间条的 DOM 里不再出现独立的一行区间文本
    expect(panel).not.toContain('class="range-text"')
    const bar = panel.slice(panel.indexOf('<div class="range-bar">'), panel.indexOf('</div>', panel.indexOf('<div class="range-picker">')))
    expect(bar).not.toContain('rangeText')
    expect(bar).toContain('class="range-picker"')
  })

  it('趋势提示按当日总量 + 仅有用量的模型渲染', () => {
    const panel = read(PANEL)
    expect(panel).toContain('formatter: trendTooltip')
    // 零值模型不进提示列表
    expect(panel).toMatch(/\.filter\(\(row\) => row\.value > 0\)/)
    // 标题带上当日合计
    expect(panel).toContain('${escapeHtml(dayLabel(day))} - ${formatTokenCount(total)} tokens')
    // 模型名来自 omp 目录，必须转义后拼 HTML
    expect(panel).toContain('escapeHtml(row.label)')
  })

  it('单日区间画数据点（折线退化成点时不能空图）', () => {
    const panel = read(PANEL)
    expect(panel).toContain('const singleDay = dates.length === 1')
    expect(panel).toContain('boundaryGap: singleDay')
    expect(panel).toContain('showSymbol: singleDay')
  })
})

describe('使用统计面板：Token 构成与项目表', () => {
  it('构成用「左侧总量 / 右侧细项」两栏，不再用占比条', () => {
    const panel = read(PANEL)
    expect(panel).toContain('class="composition-total"')
    expect(panel).toContain('class="composition-list"')
    expect(panel).not.toContain('class="composition-bar"')
    expect(panel).not.toContain('class="composition-seg"')
  })

  it('项目表的 token 列按 K/M/B 收缩，消息数保留千分位', () => {
    const panel = read(PANEL)
    const body = panel.slice(panel.indexOf('<tbody>'), panel.indexOf('</tbody>'))
    expect(body).toContain('formatTokenCount(row.tokens.total)')
    expect(body).toContain('formatTokenCount(row.tokens.input)')
    expect(body).toContain('formatTokenCount(row.tokens.cacheWrite)')
    // 消息数是计数量，仍走千分位
    expect(body).toContain('formatNumber(row.tokens.messages)')
  })

  it('项目名列收窄约三分之一', () => {
    const panel = read(PANEL)
    const at = panel.indexOf('.col-name {')
    const block = panel.slice(at, panel.indexOf('}', at))
    expect(block).toContain('width: 23%')
  })

  it('归档项目在表内标记，说明用量为何仍可见', () => {
    const panel = read(PANEL)
    expect(panel).toContain('function isArchivedProject(key: string): boolean')
    expect(panel).toContain('isProjectArchived')
    expect(panel).toContain('class="project-archived"')
    expect(i18n.global.te('omp.usageProjectArchived', 'zh-CN')).toBe(true)
    expect(i18n.global.te('omp.usageProjectArchived', 'en')).toBe(true)
  })
})

describe('使用统计面板：Token 活动热力图', () => {
  it('只保留每日口径，周/累计模式与其控件已下线', () => {
    const heatmap = read(HEATMAP)
    expect(heatmap).not.toContain('usageHeatWeek')
    expect(heatmap).not.toContain('usageHeatCumulative')
    expect(heatmap).not.toContain('MySegmented')
    expect(heatmap).not.toContain('weekSeries')
    expect(heatmap).not.toContain('cumulativeSeries')
  })

  it('窗口是整年 1 月 1 日 → 12 月 31 日，不是滚动的最近 53 周', () => {
    const heatmap = read(HEATMAP)
    expect(heatmap).toContain("start: `${selectedYear.value}-01-01`")
    expect(heatmap).toContain("end: `${selectedYear.value}-12-31`")
    expect(heatmap).toContain('yearDayKeys(selectedYear.value)')
    expect(heatmap).not.toContain('MAX_WEEKS')
  })

  it('提供年份选择，且年份清单来自纯函数层', () => {
    const heatmap = read(HEATMAP)
    expect(heatmap).toContain('usageYears(props.buckets, props.firstDate, props.lastDate)')
    expect(heatmap).toContain('<MySelect')
    expect(i18n.global.te('omp.usageHeatYear', 'zh-CN')).toBe(true)
    expect(i18n.global.te('omp.usageHeatYear', 'en')).toBe(true)
  })

  it('统计行自渲染：库内「最近连续」按区间末日算，整年窗口下会恒为 0', () => {
    const heatmap = read(HEATMAP)
    expect(heatmap).toContain(':show-stats="false"')
    expect(heatmap).toContain('<template #footer>')
    expect(heatmap).toContain('streaksOf(activeKeys.value)')
  })
})

describe('Element Plus locale 接线', () => {
  it('生产壳层注入 EP locale，日期面板才不会是英文', () => {
    const app = read('src/App.vue')
    expect(app).toContain('elementPlusLocale')
    expect(app).toMatch(/<el-config-provider :locale="elementPlusLocale">/)
    expect(app).toContain('<router-view />')
  })
})
