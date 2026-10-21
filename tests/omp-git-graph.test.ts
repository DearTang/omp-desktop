import { describe, expect, it } from 'vitest'
import { layoutGitLanes } from '@/services/omp/git-graph'
import type { GitLogEntry } from '@/api/omp/types'

function commit(hash: string, parents: string[] = [], refs: string[] = []): GitLogEntry {
  return {
    hash,
    short: hash.slice(0, 7),
    author: 'tester',
    authorEmail: 't@e.com',
    timestamp: 1_790_493_573,
    committer: 'tester',
    committerTimestamp: 1_790_493_573,
    subject: `commit ${hash}`,
    body: '',
    refs,
    parents,
  }
}

describe('layoutGitLanes', () => {
  it('线性历史全部落在同一条轨道', () => {
    const { nodes, laneCount } = layoutGitLanes([
      commit('c', ['b'], ['main']),
      commit('b', ['a']),
      commit('a', []),
    ])
    expect(laneCount).toBe(1)
    expect(nodes.map((node) => node.lane)).toEqual([0, 0, 0])
    // 没有任何分叉，合流列表恒空
    expect(nodes.flatMap((node) => node.mergeLanes)).toEqual([])
    expect(nodes.every((node) => !node.isMerge)).toBe(true)
  })

  it('分叉时新开轨道，并记下从哪条轨道分出', () => {
    // c 同时是 a 和 b 的子，两条线各自走
    const commits = [commit('a', []), commit('b', ['a']), commit('c', ['a', 'b'], ['feature'])]
    const { nodes, laneCount } = layoutGitLanes(commits)
    expect(laneCount).toBeGreaterThanOrEqual(2)

    // 末行是合并：至少两条轨道汇到同一行
    const mergeNode = nodes[nodes.length - 1]!
    expect(mergeNode.isMerge).toBe(true)
    expect(mergeNode.mergeLanes.length).toBeGreaterThanOrEqual(1)

    // 有父提交的行，轨道必须继续往下画到父提交，否则连线会断在半空
    const present = new Set(commits.map((item) => item.hash))
    for (const node of nodes) {
      if (node.commit.parents.some((parent) => present.has(parent))) {
        expect(node.lanesAfter).toContain(node.lane)
      }
    }
    // 根提交上下都没有线，只有一个圆点
    const root = nodes[0]!
    expect(root.commit.parents).toEqual([])
    expect(root.lanesBefore).toEqual([])
    expect(root.lanesAfter).toEqual([])
  })

  it('有引用时标记为 ref 节点', () => {
    const { nodes } = layoutGitLanes([commit('a', [], ['main', 'v1.0'])])
    expect(nodes[0]!.isRef).toBe(true)
  })

  it('空输入不炸，轨道数兜底为 1', () => {
    const { nodes, laneCount } = layoutGitLanes([])
    expect(nodes).toEqual([])
    expect(laneCount).toBe(1)
  })

  it('父提交在分页窗口外时不会死循环，仍能铺开', () => {
    // 首条的父提交不在列表里：没有轨道指向它，必须新开而不是卡住
    const { nodes } = layoutGitLanes([commit('a', ['missing']), commit('b', ['a'])])
    expect(nodes).toHaveLength(2)
    expect(nodes[1]!.lane).toBe(nodes[0]!.lane)
  })

  it('轨道用满后会继续开新轨道而不是复用别人的', () => {
    const commits = [
      commit('root', []),
      commit('x', ['root']),
      commit('y', ['root']),
      commit('z', ['root']),
      commit('w', ['root']),
    ]
    const { nodes, laneCount } = layoutGitLanes(commits)
    // 四个兄弟提交各占一条轨道
    expect(laneCount).toBeGreaterThanOrEqual(4)
    const lanes = new Set(nodes.slice(1).map((node) => node.lane))
    expect(lanes.size).toBeGreaterThanOrEqual(3)
  })
})
