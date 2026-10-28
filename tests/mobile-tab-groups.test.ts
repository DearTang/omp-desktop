/**
 * 手机首页的分组 / 排序 / 相对时间。
 *
 * 这些是纯函数，出错时界面只会「顺序看着不对」——没有报错、没有空态，
 * 只能靠断言钉住。重点覆盖两件容易被写法坑掉的事：
 * 1. 同一工作区的 Windows 路径写法不同（盘符大小写、斜杠方向、尾分隔符）
 *    必须归到同一组，否则电脑上同一个项目会裂成两张卡；
 * 2. 缺时间戳（旧版桌面端）不能排到最前面，也不能把已有时间戳的挤掉。
 */
import {
  groupTabs,
  groupTabsByTag,
  normalizeCwd,
  relativeTime,
  selfCheck,
  shortPath,
  sortTabs,
  UNTAGGED_TAG,
  type TabLike,
} from '@/mobile/utils/group'

const tab = (over: Partial<TabLike>): TabLike => ({
  id: 't',
  title: 'T',
  cwd: 'F:/work/omp',
  status: 'idle',
  ...over,
})

describe('路径规范化', () => {
  it('盘符路径整串转小写：Windows 上大小写不敏感，同一目录不能裂成两组', () => {
    expect(normalizeCwd('F:\\Work\\omp\\')).toBe('f:/work/omp')
    expect(normalizeCwd('f:/Work/omp')).toBe('f:/work/omp')
  })

  it('非盘符路径只统一分隔符（POSIX 的 /srv 不该被当成盘符）', () => {
    expect(normalizeCwd('/srv\\app/')).toBe('/srv/app')
  })

  it('短标签取末两段并去掉孤立盘符', () => {
    expect(shortPath('F:/work/omp')).toBe('work / omp')
    expect(shortPath('F:/omp')).toBe('omp')
    expect(shortPath('')).toBe('')
  })
})

describe('排序', () => {
  it('按更新时间降序', () => {
    const sorted = sortTabs(
      [tab({ id: 'a', updatedAt: 1000 }), tab({ id: 'b', updatedAt: 3000 }), tab({ id: 'c', updatedAt: 2000 })],
      'updated',
    )
    expect(sorted.map((item) => item.id)).toEqual(['b', 'c', 'a'])
  })

  it('更新时间缺失时退回创建时间', () => {
    const sorted = sortTabs([tab({ id: 'a', createdAt: 5000 }), tab({ id: 'b', updatedAt: 1000 })], 'updated')
    expect(sorted.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('两者都缺的沉底且保持原有相对顺序', () => {
    const sorted = sortTabs(
      [tab({ id: 'x' }), tab({ id: 'y', updatedAt: 10 }), tab({ id: 'z' })],
      'updated',
    )
    expect(sorted.map((item) => item.id)).toEqual(['y', 'x', 'z'])
  })

  it('按创建时间排序时不看更新时间', () => {
    const sorted = sortTabs(
      [tab({ id: 'a', createdAt: 100, updatedAt: 9000 }), tab({ id: 'b', createdAt: 200, updatedAt: 1 })],
      'created',
    )
    expect(sorted.map((item) => item.id)).toEqual(['b', 'a'])
  })
})

describe('分组', () => {
  it('同一工作区不同写法合并成一组，组内按更新时间排', () => {
    const groups = groupTabs(
      [
        tab({ id: 'a', cwd: 'F:\\work\\omp\\', updatedAt: 1000 }),
        tab({ id: 'b', cwd: 'f:/work/omp', updatedAt: 3000 }),
        tab({ id: 'c', cwd: 'F:/work/site', updatedAt: 2000 }),
      ],
      'workspace',
      'updated',
    )
    expect(groups).toHaveLength(2)
    expect(groups[0]!.label).toBe('work / omp')
    expect(groups[0]!.tabs.map((item) => item.id)).toEqual(['b', 'a'])
    expect(groups[1]!.tabs.map((item) => item.id)).toEqual(['c'])
  })

  it('时间线模式只有一组且不带标题', () => {
    const groups = groupTabs([tab({ id: 'a', updatedAt: 1 }), tab({ id: 'b', cwd: 'F:/other', updatedAt: 2 })], 'timeline', 'updated')
    expect(groups).toHaveLength(1)
    expect(groups[0]!.key).toBe('')
    expect(groups[0]!.tabs.map((item) => item.id)).toEqual(['b', 'a'])
  })

  it('空列表不产出空组（否则页面上会多一条孤零零的分组头）', () => {
    expect(groupTabs([], 'workspace', 'updated')).toEqual([])
    expect(groupTabs([], 'timeline', 'updated')).toEqual([])
  })
})

describe('按标签分组（两级）', () => {
  it('标签做顶层、项目做第二层；多标签项目在多个组下出现', () => {
    const tabs = [
      tab({ id: 'a', cwd: 'F:/work/omp', tags: ['工作', '紧急'], updatedAt: 3 }),
      tab({ id: 'b', cwd: 'F:/work/site', tags: ['工作'], updatedAt: 2 }),
      tab({ id: 'c', cwd: 'F:/other', updatedAt: 1 }),
    ]
    const groups = groupTabsByTag(tabs, 'updated')
    expect(groups.map((group) => group.key)).toEqual(['工作', '紧急', UNTAGGED_TAG])
    // 工作组下两个项目，组内最新活动降序（omp 更新）
    expect(groups[0]!.projects.map((project) => project.label)).toEqual(['work / omp', 'work / site'])
    // 紧急组只有 omp 一个项目；该项目在两个组下都有会话
    expect(groups[1]!.projects[0]!.tabs.map((item) => item.id)).toEqual(['a'])
  })

  it('未标签组固定沉底，标签组按组内最新活动降序', () => {
    const tabs = [
      tab({ id: 'old', cwd: 'F:/a', tags: ['旧'], updatedAt: 1 }),
      tab({ id: 'new', cwd: 'F:/b', tags: ['新'], updatedAt: 9 }),
      tab({ id: 'mid', cwd: 'F:/c', updatedAt: 5 }),
    ]
    const groups = groupTabsByTag(tabs, 'updated')
    expect(groups.map((group) => group.key)).toEqual(['新', '旧', UNTAGGED_TAG])
  })
})

describe('相对时间', () => {
  it('无效时间戳返回空串（旧版桌面端没有这个字段）', () => {
    expect(relativeTime(0)).toBe('')
    expect(relativeTime(undefined)).toBe('')
  })

  it('分钟 / 小时 / 天三档', () => {
    const now = 1_700_000_000_000
    expect(relativeTime(now - 30_000, now)).toBe('刚刚')
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3 小时前')
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe('2 天前')
  })

  it('桌面端时钟比手机快时不显示负数', () => {
    const now = 1_700_000_000_000
    expect(relativeTime(now + 120_000, now)).toBe('刚刚')
  })
})

describe('自检', () => {
  it('内置自检通过', () => {
    expect(() => selfCheck()).not.toThrow()
  })
})
