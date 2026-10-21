/**
 * WorkflowDefinition ↔ Vue Flow 图模型的双向转换 + 依赖分层自动布局。
 *
 * 图形编辑器的数据层：节点 id = step.id，节点 data = step 定义副本；
 * 边 = dependsOn 展开（source=被依赖步，target=依赖步）。
 * 重建时 dependsOn 完全由边表推导，data 里残留的旧 dependsOn 被覆盖丢弃。
 */
import type { GraphEdge, GraphNode } from '@vue-flow/core'
import type { WorkflowStepDefinition } from '@/api/omp/types'

/** 分层布局常量：列间距（依赖方向）/ 行间距 / 起始偏移 */
export const LAYER_GAP = 340
export const ROW_GAP = 130
export const LAYOUT_ORIGIN = 40

/** 最长路分层：无依赖第 0 层，否则 max(依赖层)+1；环上节点回退第 0 层（校验会另行报 cycle）。
 * ponytail: 深度递归对 ≤ 百级步骤足够；环节点挤第 0 列，等用户修完环再重排。
 */
export function computeStepDepths(steps: WorkflowStepDefinition[]): Map<string, number> {
  const byId = new Map(steps.map((step) => [step.id, step]))
  const depths = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const cached = depths.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    let depth = 0
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep)) depth = Math.max(depth, depthOf(dep) + 1)
    }
    visiting.delete(id)
    depths.set(id, depth)
    return depth
  }
  for (const step of steps) depthOf(step.id)
  return depths
}

/** 步骤数组 → 节点（含分层布局坐标）+ 边。step 全字段进 node.data，转换无损。 */
export function stepsToGraph(steps: WorkflowStepDefinition[]): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const depths = computeStepDepths(steps)
  const layerIndex = new Map<number, number>()
  const nodes = steps.map((step) => {
    const depth = depths.get(step.id) ?? 0
    const index = layerIndex.get(depth) ?? 0
    layerIndex.set(depth, index + 1)
    return {
      id: step.id,
      type: 'workflow',
      position: { x: LAYOUT_ORIGIN + depth * LAYER_GAP, y: LAYOUT_ORIGIN + index * ROW_GAP },
      data: { ...step },
    } satisfies GraphNode
  })
  const edges = steps.flatMap((step) =>
    (step.dependsOn ?? [])
      .filter((dep) => dep !== step.id)
      .map((dep) => ({ id: `${dep}=>${step.id}`, source: dep, target: step.id }) satisfies GraphEdge),
  )
  return { nodes, edges }
}

/** 节点 + 边 → 步骤数组。dependsOn 只由边表重建（按节点顺序稳定排序），
 * 自环边、悬空边（指向已删节点）被丢弃——删除节点时不需要额外的依赖清理逻辑。 */
export function graphToSteps(nodes: GraphNode[], edges: GraphEdge[]): WorkflowStepDefinition[] {
  const ids = new Set(nodes.map((node) => node.id))
  return nodes.map((node) => {
    const { dependsOn: _stale, ...rest } = node.data as WorkflowStepDefinition
    const deps = edges
      .filter((edge) => edge.target === node.id && edge.source !== node.id && ids.has(edge.source))
      .map((edge) => edge.source)
    return { ...rest, id: node.id, ...(deps.length ? { dependsOn: deps } : {}) } as WorkflowStepDefinition
  })
}

/** 生成不冲突的步骤 id：step-1、step-2… */
export function nextStepId(steps: WorkflowStepDefinition[], base = 'step'): string {
  const ids = new Set(steps.map((step) => step.id))
  let index = 1
  while (ids.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

/** 新节点落点：所有节点最右一列的右侧、首行（layout 参数化便于测试） */
export function nextNodePosition(nodes: GraphNode[]): { x: number; y: number } {
  if (!nodes.length) return { x: LAYOUT_ORIGIN, y: LAYOUT_ORIGIN }
  const maxX = Math.max(...nodes.map((node) => node.position.x))
  return { x: maxX + LAYER_GAP, y: LAYOUT_ORIGIN }
}
