import { describe, expect, it } from 'vitest'
import { graphToSteps, nextNodePosition, nextStepId, stepsToGraph } from '@/services/omp/workflow-graph'
import type { WorkflowStepDefinition } from '@/api/omp/types'

const steps: WorkflowStepDefinition[] = [
  { id: 'inspect', name: 'Inspect', kind: 'agent', prompt: 'Inspect', model: 'glm-4.7', thinking: 'high', maxRepairs: 1, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
  { id: 'tests', kind: 'agent', prompt: 'Run tests', dependsOn: ['inspect'] },
  { id: 'artifact', kind: 'artifact', dependsOn: ['inspect'], content: 'x', artifactName: 'out.md', artifactType: 'markdown' },
  { id: 'join', kind: 'join', dependsOn: ['tests', 'artifact'] },
  { id: 'report', kind: 'report', dependsOn: ['join'], content: 'r' },
]

describe('workflow graph conversion', () => {
  it('steps → graph → steps 全字段无损往返', () => {
    const graph = stepsToGraph(steps)
    const restored = graphToSteps(graph.nodes, graph.edges)
    expect(restored).toEqual(steps)
  })

  it('依赖分层布局：无依赖在最左列，依赖者按深度排右', () => {
    const { nodes } = stepsToGraph(steps)
    const position = new Map(nodes.map((node) => [node.id, node.position.x]))
    expect(position.get('inspect')).toBeLessThan(position.get('tests')!)
    expect(position.get('inspect')).toBeLessThan(position.get('artifact')!)
    expect(position.get('tests')).toBeLessThan(position.get('join')!)
    expect(position.get('artifact')).toBeLessThan(position.get('join')!)
    expect(position.get('join')).toBeLessThan(position.get('report')!)
  })

  it('依赖环不死循环，环上节点回退第 0 层', () => {
    const cyclic: WorkflowStepDefinition[] = [
      { id: 'a', kind: 'agent', prompt: 'a', dependsOn: ['b'] },
      { id: 'b', kind: 'agent', prompt: 'b', dependsOn: ['a'] },
    ]
    const { nodes } = stepsToGraph(cyclic)
    expect(nodes.map((node) => node.id).sort()).toEqual(['a', 'b'])
  })

  it('悬空边与自环边被丢弃：删节点后无需额外清理依赖', () => {
    const { nodes, edges } = stepsToGraph(steps)
    const kept = nodes.filter((node) => node.id !== 'inspect')
    const restored = graphToSteps(kept, edges)
    expect(restored.find((step) => step.id === 'tests')?.dependsOn).toBeUndefined()
    expect(restored.find((step) => step.id === 'artifact')?.dependsOn).toBeUndefined()
    expect(restored.map((step) => step.id)).toEqual(['tests', 'artifact', 'join', 'report'])
  })

  it('dependsOn 完全由边表重建，data 中残留的旧依赖被覆盖', () => {
    const { nodes, edges } = stepsToGraph([{ id: 'a', kind: 'agent', prompt: 'a', dependsOn: ['ghost'] }])
    const restored = graphToSteps(nodes, edges.filter((edge) => edge.source !== 'ghost'))
    expect(restored[0]!.dependsOn).toBeUndefined()
  })

  it('nextStepId 跳过已占用 id', () => {
    expect(nextStepId([{ id: 'step-1', kind: 'agent', prompt: 'x' }])).toBe('step-2')
    expect(nextStepId([{ id: 'step-2', kind: 'agent', prompt: 'x' }])).toBe('step-1')
  })

  it('nextNodePosition 落在现有节点最右列右侧', () => {
    const { nodes } = stepsToGraph(steps)
    const position = nextNodePosition(nodes)
    const maxX = Math.max(...nodes.map((node) => node.position.x))
    expect(position.x).toBeGreaterThan(maxX)
    expect(nextNodePosition([])).toEqual({ x: 40, y: 40 })
  })
})
