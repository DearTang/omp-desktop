import type { GitLogEntry } from '@/api/omp/types'

/**
 * 提交泳道布局：把按 `--topo-order` 排好序的提交列表铺成「每条分支一条轨道」。
 *
 * 做法是经典的 lanes 数组扫描：`lanes[i]` 记第 i 条轨道当前指向哪个提交，
 * 遇到本提交时把指向它的轨道接上，多出来的叫「汇入」，没有就新开一条。
 * 新轨道记下是从上一行分出来的（topo-order 保证同批提交相邻，这个假设成立），
 * 渲染时补一段横向连接线。
 *
 * 纯函数：布局规则和画布无关，交给 vitest 直接断言，不必起 DOM。
 */
export interface GitLaneNode {
  commit: GitLogEntry
  /** 本提交落在第几条轨道 */
  lane: number
  /** 本行之前占用的轨道：画上半段竖线 */
  lanesBefore: number[]
  /** 本行之后仍占用的轨道：画下半段竖线 */
  lanesAfter: number[]
  /** 汇入本提交轨道的其他轨道（合并） */
  mergeLanes: number[]
  /** 本提交新开轨道时，是从哪条轨道分出来的 */
  branchFrom: number | null
  isMerge: boolean
  /** 是否带分支/标签引用 */
  isRef: boolean
}

export interface GitLaneLayout {
  nodes: GitLaneNode[]
  /** 出现过的最大轨道数，渲染时据此定容器宽度 */
  laneCount: number
}

export function layoutGitLanes(commits: GitLogEntry[]): GitLaneLayout {
  const lanes: (string | null)[] = []
  const nodes: GitLaneNode[] = []
  // 分页时父提交可能不在本窗口内。给窗口外的父提交留轨道会画出一条永远收不回去的
  // 竖线，所以只认真正会出现在列表里的 hash。
  const present = new Set(commits.map((commit) => commit.hash))

  /** 占用一条空轨道并指向 head，返回轨道下标 */
  const claim = (head: string | null): number => {
    const free = lanes.indexOf(null)
    if (free === -1) {
      lanes.push(head)
      return lanes.length - 1
    }
    lanes[free] = head
    return free
  }

  commits.forEach((commit, index) => {
    const lanesBefore: number[] = []
    lanes.forEach((head, lane) => {
      if (head !== null) lanesBefore.push(lane)
    })

    // 指向本提交的轨道：它之前的孩子铺行时已经把轨道指向这里了
    const pointing: number[] = []
    lanes.forEach((head, lane) => {
      if (head === commit.hash) pointing.push(lane)
    })

    let lane: number
    let branchFrom: number | null = null
    const mergeLanes: number[] = []

    if (pointing.length > 0) {
      lane = pointing[0] as number
      // 其余同样指向本提交的轨道在这里并成一条
      for (const other of pointing.slice(1)) {
        lanes[other] = null
        mergeLanes.push(other)
      }
    } else {
      // 没有轨道接上来：这是窗口顶端或新分叉出来的一条线
      lane = claim(null)
      if (index > 0) branchFrom = nodes[index - 1]?.lane ?? null
    }

    // 本轨道继续指向第一父提交（显示顺序是从新到旧，父提交排在下面）
    const [firstParent, ...extraParents] = commit.parents
    lanes[lane] = firstParent && present.has(firstParent) ? firstParent : null

    // 额外父提交各占一条轨道，从本行一路连到它自己出现在下面为止
    for (const parent of extraParents) {
      if (!present.has(parent)) continue
      mergeLanes.push(claim(parent))
    }

    const lanesAfter: number[] = []
    lanes.forEach((head, other) => {
      if (head !== null) lanesAfter.push(other)
    })

    nodes.push({
      commit,
      lane,
      lanesBefore,
      lanesAfter,
      mergeLanes,
      branchFrom,
      isMerge: commit.parents.length > 1,
      isRef: commit.refs.length > 0,
    })
  })

  return { nodes, laneCount: Math.max(1, lanes.length) }
}
