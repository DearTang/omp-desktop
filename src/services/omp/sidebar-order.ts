/**
 * 侧栏排序的纯逻辑（组件与单测共用）。
 *
 * 两种视图：
 * - **按项目**：项目分组，组顺序 = 用户拖出来的顺序（持久化），没排过的项目
 *   保持原有相对顺序追加在后面——这样新增项目不会打乱用户排好的位置；
 * - **按时间**：打平所有项目的会话，按最近执行时间从新到旧（项目名跟在标题后展示）。
 */

export interface OrderableGroup<T> {
  cwd: string
  tasks: T[]
}

/**
 * 按持久化顺序重排项目分组；顺序表里没提到的项目按原相对顺序追加到末尾，
 * 顺序表里已失效的项目（已归档 / 被删）直接跳过。
 *
 * 分组对象原样返回（保留 project / type 等调用方附加的字段），只调整顺序。
 */
export function orderProjects<T extends { cwd: string }>(groups: T[], order: string[]): T[] {
  if (!order.length) return groups
  const byPath = new Map(groups.map((group) => [group.cwd, group]))
  const ordered: T[] = []
  for (const cwd of order) {
    const group = byPath.get(cwd)
    if (!group) continue
    ordered.push(group)
    byPath.delete(cwd)
  }
  return [...ordered, ...byPath.values()]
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
