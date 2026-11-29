/**
 * 侧栏排序纯逻辑：项目顺序（含拖拽合并）、时间线打平。
 */
import { describe, expect, it } from 'vitest'
import { adoptNewProjects, flattenByTime, mergeProjectOrder, mergeRegisteredProjects, orderProjects } from '@/services/omp/sidebar-order'

interface Group {
  cwd: string
  tasks: Array<{ id: string; modified: number }>
}

function group(cwd: string, tasks: Array<{ id: string; modified: number }> = []): Group {
  return { cwd, tasks }
}

describe('项目顺序', () => {
  it('按持久化顺序重排，未提及的项目默认追加在末尾（保持原相对顺序）', () => {
    const groups = [group('a'), group('b'), group('c'), group('d')]
    expect(orderProjects(groups, ['c', 'a']).map((item) => item.cwd)).toEqual(['c', 'a', 'b', 'd'])
  })

  it('项目列表传 first：顺序表里没有的新项目置顶，且保持各自相对顺序', () => {
    const groups = [group('new2'), group('a'), group('new1'), group('c')]
    // new2 / new1 是新建项目（顺序表建立之后才出现），按传入顺序排在最前
    expect(orderProjects(groups, ['c', 'a'], 'first').map((item) => item.cwd)).toEqual([
      'new2',
      'new1',
      'c',
      'a',
    ])
  })

  it('顺序表里的失效键（已归档 / 已删除）直接跳过', () => {
    const groups = [group('a'), group('b')]
    expect(orderProjects(groups, ['gone', 'b', 'a']).map((item) => item.cwd)).toEqual(['b', 'a'])
  })

  it('顺序为空时原样返回（不复制、不重排）', () => {
    const groups = [group('a'), group('b')]
    expect(orderProjects(groups, [])).toBe(groups)
    expect(orderProjects(groups, [], 'first')).toBe(groups)
  })
})

describe('新增项目写入顺序表快照', () => {
  it('空表时直接固化当前可见顺序', () => {
    expect(adoptNewProjects([], ['a', 'b'])).toEqual(['a', 'b'])
  })

  it('新项目补到表头，既有顺序原样保留', () => {
    expect(adoptNewProjects(['a', 'b'], ['new2', 'a', 'new1', 'b'])).toEqual(['new2', 'new1', 'a', 'b'])
  })

  it('顺序表已覆盖全部可见项目时不动（返回 null，不触发写盘）', () => {
    expect(adoptNewProjects(['a', 'b'], ['b', 'a'])).toBeNull()
  })

  it('暂时不可见的老项目留在原位（过滤 / 归档回来时位置不变）', () => {
    expect(adoptNewProjects(['a', 'hidden', 'b'], ['b', 'a'])).toBeNull()
    expect(adoptNewProjects(['a', 'hidden', 'b'], ['new', 'b'])).toEqual(['new', 'a', 'hidden', 'b'])
  })

  it('空表且没有可见项目时不产生空快照', () => {
    expect(adoptNewProjects([], [])).toBeNull()
  })

  it('补表后再次渲染顺序固定：传入顺序（会话 mtime）再变也不插队', () => {
    const order = adoptNewProjects(['a', 'b'], ['n2', 'a', 'n1', 'b'])!
    // 第二次渲染时扫描顺序完全颠倒（模拟会话活跃时间变化）
    const rerendered = orderProjects([group('b'), group('n1'), group('a'), group('n2')], order, 'first')
    expect(rerendered.map((item) => item.cwd)).toEqual(['n2', 'n1', 'a', 'b'])
  })
})

describe('拖拽后合并完整顺序', () => {
  it('可见项目按新顺序落位，不在视图里的项目留在原位', () => {
    // 完整顺序 a b c d e，其中 b / d 不在当前视图（如无会话 / 已折叠）
    expect(mergeProjectOrder(['a', 'b', 'c', 'd', 'e'], ['c', 'a'])).toEqual(['c', 'b', 'a', 'd', 'e'])
  })

  it('全部可见时等价于直接覆盖', () => {
    expect(mergeProjectOrder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['c', 'a', 'b'])
  })

  it('老顺序表里没有的可见项：按拖出的顺序接在已占槽位之后', () => {
    // 空顺序表 → 直接用可见顺序
    expect(mergeProjectOrder([], ['a', 'b'])).toEqual(['a', 'b'])
    // x 不在当前视图（无槽位可占），新项目接在其后
    expect(mergeProjectOrder(['x'], ['a', 'b'])).toEqual(['x', 'a', 'b'])
  })

  it('拖动新项目到可见位置时，落到老顺序的第一个可见槽位（尊重拖出的位置）', () => {
    // y 可见、x 不可见：y 的槽位被新项目 a 顶上，剩下的 y 追加到末尾
    expect(mergeProjectOrder(['x', 'y'], ['a', 'y'])).toEqual(['x', 'a', 'y'])
  })
})

describe('已登记项目补入侧栏', () => {
  const makeEmpty = (cwd: string): Group => ({ cwd, tasks: [] })

  it('扫盘没有、但已登记且未归档的项目补成空分组', () => {
    const merged = mergeRegisteredProjects([group('a', [{ id: 'x', modified: 1 }])], ['a', 'b'], () => false, makeEmpty)
    expect(merged.map((item) => item.cwd)).toEqual(['a', 'b'])
    expect(merged[1].tasks).toEqual([])
  })

  it('已归档的项目不补、已有的分组保持原对象', () => {
    const existing = group('a', [{ id: 'x', modified: 1 }])
    const merged = mergeRegisteredProjects([existing], ['a', 'archived'], (cwd) => cwd === 'archived', makeEmpty)
    expect(merged).toBeInstanceOf(Array)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toBe(existing)
  })

  it('没有要补的项目时原样返回（不复制数组）', () => {
    const groups = [group('a')]
    expect(mergeRegisteredProjects(groups, ['a'], () => false, makeEmpty)).toBe(groups)
  })
})

describe('时间线打平', () => {
  it('跨项目按最近执行时间从新到旧', () => {
    const groups = [
      group('p1', [
        { id: 'a', modified: 100 },
        { id: 'c', modified: 300 },
      ]),
      group('p2', [{ id: 'b', modified: 200 }]),
    ]
    expect(flattenByTime(groups).map((entry) => [entry.task.id, entry.cwd])).toEqual([
      ['c', 'p1'],
      ['b', 'p2'],
      ['a', 'p1'],
    ])
  })

  it('空分组不产生条目', () => {
    expect(flattenByTime([group('p1'), group('p2', [{ id: 'a', modified: 1 }])])).toHaveLength(1)
  })
})
