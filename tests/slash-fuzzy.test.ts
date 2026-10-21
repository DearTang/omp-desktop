import { ref } from 'vue'
import { describe, expect, it } from 'vitest'
import type { OmpSlashCommand } from '@/api/omp/types'
import { useSlashCommands } from '@/views/workbench/components/use-slash-commands'
import {
  rankSlashCommands,
  splitByRanges,
  tokenizeQuery,
  type SlashCommandHit,
} from '@/utils/slash-fuzzy'

function command(name: string, source = 'skill', aliases: string[] = [], description = ''): OmpSlashCommand {
  return { name, aliases, description: description || `${name} description`, hint: '', subcommands: [], source }
}

/** 便捷断言：返回命中命令名序列 */
function names(commands: OmpSlashCommand[], query: string): string[] {
  return rankSlashCommands(commands, query).map((item) => item.name)
}

describe('斜杠命令模糊匹配', () => {
  it('查询按分隔符切词元，连续字母数字与中文整段保留', () => {
    expect(tokenizeQuery('skill:build-incremental')).toEqual(['skill', 'build', 'incremental'])
    // `.` 也是分隔符：WCAG_2.2 切成 wcag + 2 + 2，命中时要求三者都在
    expect(tokenizeQuery('  WCAG_2.2 ')).toEqual(['wcag', '2', '2'])
    expect(tokenizeQuery('无障碍')).toEqual(['无障碍'])
    expect(tokenizeQuery('  ')).toEqual([])
  })

  it('前缀命中仍然排第一：不能被技能的模糊命中挤掉', () => {
    const list = [
      command('skill:compute-metrics', 'skill'),
      command('compact', 'builtin'),
      command('skill:compact-things', 'skill'),
    ]
    // 三条都能命中 comp，段首的 compact 必须第一
    expect(names(list, 'comp')[0]).toBe('compact')
  })

  it('子序列命中：不必从名字开头顺着敲', () => {
    const list = [
      command('skill:agent-eval', 'skill'),
      command('skill:build-incremental-workflow', 'skill'),
      command('skill:codebase-onboarding', 'skill'),
    ]
    // 原来只有前缀匹配，这一行只能命中 agent-eval
    expect(names(list, 'skill:bil')).toEqual(['skill:build-incremental-workflow'])
  })

  it('缩写式命中：分隔符后的首字母连写', () => {
    const list = [
      command('skill:accessibility', 'skill'),
      command('skill:build-incremental-workflow', 'skill'),
    ]
    expect(names(list, 'skill:iw')).toEqual(['skill:build-incremental-workflow'])
  })

  it('段内子串与段首同级可用', () => {
    const list = [command('skill:ai-regression-testing', 'skill')]
    expect(names(list, 'regression')).toEqual(['skill:ai-regression-testing'])
    expect(names(list, 'skill:aireg')).toEqual(['skill:ai-regression-testing'])
  })

  it('单字符只认段首与分隔符后：敲 o 不该命中一切含 o 的名字', () => {
    const list = [command('compact', 'builtin'), command('model', 'builtin')]
    // compact 的 o 落在段中（c 之后），不认
    expect(names(list, 'o')).toEqual([])
    expect(names(list, 'c')).toEqual(['compact'])
    // 分隔符之后也算边界，照样命中
    expect(names([command('skill:build', 'skill'), command('skill:code', 'skill')], 'b')).toEqual(['skill:build'])
  })

  it('多个词元必须全部命中（AND），缺一不可', () => {
    const list = [
      command('skill:accessibility', 'skill', [], 'inclusive digital products using WCAG 2.2'),
      command('skill:agent-eval', 'skill'),
    ]
    expect(names(list, 'skill accessibility')).toEqual(['skill:accessibility'])
    expect(names(list, 'skill nonexistentterm')).toEqual([])
  })

  it('描述可作为兜底信号，但排在名称命中之后', () => {
    const list = [
      command('skill:aaa-skill', 'skill', [], 'inclusive digital products using WCAG 2.2 Level AA'),
      command('skill:wcag-helper', 'skill'),
    ]
    // 名称里就有 wcag 的必须排在只有描述命中的前面
    expect(names(list, 'wcag')[0]).toBe('skill:wcag-helper')
    expect(names(list, 'wcag')).toContain('skill:aaa-skill')
  })

  it('别名参与匹配，但权重低于名称', () => {
    const list = [
      command('models', 'builtin', ['model']),
      command('skill:model-x', 'skill'),
    ]
    expect(names(list, 'model')[0]).toBe('models')
  })

  it('同分时按 omp 上报顺序，不打乱既有来源顺序约定', () => {
    const list = [command('skill:alpha-one', 'skill'), command('skill:alpha-two', 'skill')]
    expect(names(list, 'alpha')).toEqual(['skill:alpha-one', 'skill:alpha-two'])
  })

  it('空查询不过滤也不重排（来源分组顺序交给 sortBySource）', () => {
    const list = [command('skill:beta', 'skill'), command('compact', 'builtin')]
    expect(names(list, '')).toEqual(['skill:beta', 'compact'])
  })

  it('无命中即被过滤掉', () => {
    const list = [command('compact', 'builtin'), command('skill:accessibility', 'skill')]
    expect(names(list, 'zzzznotexist')).toEqual([])
  })
})

describe('命中区间与菜单高亮切片', () => {
  const NAME = 'skill:build-incremental-workflow'

  it('高亮区间能原样拼回命令名，并标出命中的字符', () => {
    const [hit] = rankSlashCommands([command(NAME)], 'skill:bil') as SlashCommandHit[]
    const segments = splitByRanges(NAME, hit.nameRanges)

    expect(segments.map((segment) => segment.text).join('')).toBe(NAME)
    // skill（段首）+ buil（子序列，跳过了 u），其余字符不高亮
    expect(segments.filter((segment) => segment.hit).map((segment) => segment.text).join('')).toBe('skillbuil')
    expect(segments.filter((segment) => !segment.hit).map((segment) => segment.text).join('')).toBe(':d-incremental-workflow')
  })

  it('只有描述命中时名称不高亮，退化成整段一个非命中片段', () => {
    const [hit] = rankSlashCommands([command('skill:aaa', 'skill', [], 'uses WCAG')], 'wcag') as SlashCommandHit[]
    expect(hit.nameRanges).toEqual([])
    expect(splitByRanges('skill:aaa', hit.nameRanges)).toEqual([{ text: 'skill:aaa', hit: false }])
  })

  it('没有区间信息时同样退化成整段不高亮（裸命令数组也能渲染）', () => {
    expect(splitByRanges('compact', undefined)).toEqual([{ text: 'compact', hit: false }])
  })

  it('相邻区间合并，不切出碎段', () => {
    // 'abc' 与紧挨着的 '-' 归并成一段
    const segments = splitByRanges('abc-def', [
      [0, 3],
      [3, 4],
    ])
    expect(segments).toEqual([
      { text: 'abc-', hit: true },
      { text: 'def', hit: false },
    ])
  })
})

describe('useSlashCommands 接入模糊匹配', () => {
  it('草稿 /skill:bil 能模糊命中技能，不再要求背名字开头', () => {
    const list = [
      command('skill:agent-eval', 'skill'),
      command('skill:build-incremental-workflow', 'skill'),
      command('skill:codebase-onboarding', 'skill'),
    ]
    const draft = ref('/skill:bil')
    const { matches, matchCount } = useSlashCommands(draft, ref(list))

    expect(matches.value.map((item) => item.name)).toEqual(['skill:build-incremental-workflow'])
    expect(matchCount.value).toBe(1)
    // 命中项带上高亮区间供菜单渲染
    expect(matches.value[0]?.nameRanges?.length).toBe(2)
  })

  it('空 token 仍是「全部 + 按来源顺序」，/skill 只留技能', () => {
    const list = [command('skill:beta', 'skill'), command('compact', 'builtin'), command('skill:alpha', 'skill')]
    const draft = ref('/')
    const { matches } = useSlashCommands(draft, ref(list))

    expect(matches.value.map((item) => item.name)).toEqual(['compact', 'skill:beta', 'skill:alpha'])
    // 刚输入 / 时不参与打分，也就没有命中区间可高亮
    expect(matches.value.every((item) => !item.nameRanges?.length)).toBe(true)

    // compact / model 里没有 skill 这个词元，被滤掉是正确行为
    draft.value = '/skill'
    expect(matches.value.map((item) => item.name)).toEqual(['skill:beta', 'skill:alpha'])
  })

  it('接受补全仍回填「/命令 + 空格」，模糊命中不影响回填目标', () => {
    const list = [command('skill:build-incremental-workflow', 'skill')]
    const draft = ref('/skill:bil')
    const { accept, visible } = useSlashCommands(draft, ref(list))

    expect(visible.value).toBe(true)
    accept(0)
    expect(draft.value).toBe('/skill:build-incremental-workflow ')
  })
})
