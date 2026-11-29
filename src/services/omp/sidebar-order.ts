/**
 * 侧栏排序的纯逻辑（组件与单测共用）。
 *
 * 三种视图：
 * - **按项目**：项目分组，组顺序 = 用户拖出来的顺序（持久化），没排过的项目
 *   保持原有相对顺序追加在后面——这样新增项目不会打乱用户排好的位置；
 * - **按时间**：打平所有项目的会话，按最近执行时间从新到旧（项目名跟在标题后展示）；
 * - **按标签**：标签做顶层、项目做第二层；两层各有独立持久化顺序（见 buildTagGroups）。
 */

export interface OrderableGroup<T> {
  cwd: string
  tasks: T[]
}

/**
 * 按持久化顺序重排项目分组；顺序表里已失效的项目（已归档 / 被删）直接跳过。
 *
 * 顺序表里没提到的项目 = 顺序表建立之后新出现的项目（新建项目、外部同步来的项目）：
 * - `unlisted: 'first'`（项目列表用）：保持传入的相对顺序排在**最前面**，
 *   新项目第一眼就在顶部，不会被塞到长列表末尾；
 * - `unlisted: 'last'`（标签顶层等非项目列表）：按原相对顺序追加到末尾，
 *   避免新标签打乱既有名称序。
 *
 * 分组对象原样返回（保留 project / type 等调用方附加的字段），只调整顺序。
 */
export function orderProjects<T extends { cwd: string }>(
  groups: T[],
  order: string[],
  unlisted: 'first' | 'last' = 'last',
): T[] {
  if (!order.length) return groups
  const byPath = new Map(groups.map((group) => [group.cwd, group]))
  const ordered: T[] = []
  for (const cwd of order) {
    const group = byPath.get(cwd)
    if (!group) continue
    ordered.push(group)
    byPath.delete(cwd)
  }
  const rest = [...byPath.values()]
  return unlisted === 'first' ? [...rest, ...ordered] : [...ordered, ...rest]
}

/**
 * 拖动重排后把「可见项目的新顺序」合并回完整顺序（不在当前视图里的项目留在原位）。
 *
 * 为什么需要：拖动只发生在渲染出来的分组之间，而持久化的是完整顺序；
 * 直接覆盖会把当前不可见的项目（会话全被归档、临时被过滤掉）位置丢掉。
 *
 * 契约：`visibleOrder` 是拖动列表给出的**全部可见项**的新顺序（不是子集）。
 * 算法即「按老顺序逐个填槽」——可见槽位依次取新顺序，不可见槽位原样保留；
 * 新出现（老顺序表里没有）的项目按拖出的位置落到对应槽位，不会重复出现。
 *
 * @param all 完整顺序（含当前不可见项）
 * @param visibleOrder 可见项拖动后的新顺序
 */
export function mergeProjectOrder(all: string[], visibleOrder: string[]): string[] {
  const visible = new Set(visibleOrder)
  const queue = [...visibleOrder]
  const merged = all.map((cwd) => {
    if (!visible.has(cwd)) return cwd
    // 槽位用完（调用方给了不完整的顺序）时保留原值，避免凭空丢项
    return queue.shift() ?? cwd
  })
  // 新出现的项目没有对应槽位，按拖出的相对顺序追加到末尾
  return [...merged, ...queue]
}

/**
 * 把顺序表里还没有的可见项目补到表头（新项目置顶只发生一次）。
 *
 * 不补的话顺序表永远只含「上次拖动那一刻」的项目：之后出现的项目每次渲染都从
 * unlisted 分支插到顶部，段内顺序还跟着会话 mtime 变——表现就是顺序自己会变。
 * 补进表后位置固定，只有再次拖动才变。
 *
 * 不在 `visibleOrder` 里的既有项目保留原位（暂时被过滤 / 归档，回来时位置不变）。
 * 返回 `null` = 无需更新（顺序表已覆盖全部可见项目）。
 */
export function adoptNewProjects(order: string[], visibleOrder: string[]): string[] | null {
  if (!order.length) return visibleOrder.length ? [...visibleOrder] : null
  const known = new Set(order)
  const fresh = visibleOrder.filter((cwd) => !known.has(cwd))
  return fresh.length ? [...fresh, ...order] : null
}

/**
 * 补入「已登记但磁盘上还没有会话」的项目分组。
 *
 * 侧栏分组原先只来自扫盘结果（`groupedTasks`）：在工作台新建的项目没有会话文件，
 * 侧栏因此完全不出现——用户会认为「新增项目没生效」。这里把项目元数据里
 * 未归档的路径补成空分组，由渲染层区分「新项目」与「会话全部归档」两种空态。
 *
 * 已归档的项目不补（归档就是收起）；`groupedTasks` 已有的路径保持原对象，
 * 只在末尾追加，顺序交给 `orderProjects`。
 */
export function mergeRegisteredProjects<T extends { cwd: string; tasks: unknown[] }>(
  groups: T[],
  registeredPaths: string[],
  isArchived: (cwd: string) => boolean,
  makeEmpty: (cwd: string) => T,
): T[] {
  const known = new Set(groups.map((group) => group.cwd))
  const extra: T[] = []
  for (const cwd of registeredPaths) {
    if (known.has(cwd) || isArchived(cwd)) continue
    known.add(cwd)
    extra.push(makeEmpty(cwd))
  }
  return extra.length ? [...groups, ...extra] : groups
}

/**
 * 时间线：打平所有项目的会话，按最近执行时间从新到旧。
 * 平局（同一秒的会话）保持传入顺序，结果稳定。
 */
export function flattenByTime<T extends { modified: number }>(
  groups: Array<OrderableGroup<T>>,
): Array<{ cwd: string; task: T }> {
  return groups
    .flatMap((group) => group.tasks.map((task) => ({ cwd: group.cwd, task })))
    .sort((a, b) => b.task.modified - a.task.modified)
}

/** 未打标签项目的分组键（哨兵：持久化顺序表用它记账，真实标签名不会与之冲突） */
export const UNTAGGED_KEY = '__untagged__'

export interface TagGroup<T extends { cwd: string }> {
  /** 标签名（未标签组为 UNTAGGED_KEY，展示层负责换文案） */
  tag: string
  /** 该标签下的项目分组（元素自带 tags 字段时参与归类） */
  projects: T[]
}

/**
 * 按标签归组：标签做顶层、项目做第二层；一个项目有多个标签会在多个组下重复出现。
 *
 * 顺序两级独立：
 * - 顶层：tagOrder 有记录按记录排（未提及的标签按名称序追加末尾），否则整体按名称排
 *   （localeCompare）；未标签组默认沉底，但拖动过就服从 tagOrder 里的位置；
 * - 组内：默认保持传入顺序（调用方已按项目视图的顺序排好），tagProjectOrder[tag]
 *   有记录则按记录重排（同一项目在不同标签下的顺序独立记忆），记录之后新加入该标签的
 *   项目置顶（与项目视图「新建项目排第一」一致）。
 */
export function buildTagGroups<T extends { cwd: string; tags?: string[] }>(
  groups: T[],
  tagOrder: string[],
  tagProjectOrder: Record<string, string[]>,
): TagGroup<T>[] {
  const byTag = new Map<string, T[]>()
  for (const group of groups) {
    const tags = group.tags?.length ? group.tags : [UNTAGGED_KEY]
    for (const tag of tags) {
      const bucket = byTag.get(tag)
      if (bucket) bucket.push(group)
      else byTag.set(tag, [group])
    }
  }
  // 默认序：名称排（未标签组不参与名称序，固定追加在末尾）
  const named = [...byTag.keys()].filter((tag) => tag !== UNTAGGED_KEY).sort((a, b) => a.localeCompare(b))
  if (byTag.has(UNTAGGED_KEY)) named.push(UNTAGGED_KEY)
  const defaultGroups = named.map((tag) => ({ cwd: tag, projects: byTag.get(tag)! }))
  const ordered = tagOrder.length ? orderProjects(defaultGroups, tagOrder) : defaultGroups
  return ordered.map((entry) => ({
    tag: entry.cwd,
    projects: orderProjects(entry.projects, tagProjectOrder[entry.cwd] ?? [], 'first'),
  }))
}
