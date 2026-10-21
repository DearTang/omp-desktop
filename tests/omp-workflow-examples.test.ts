import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { analyzeWorkflowDefinition } from '@/services/omp/workflow-definition'
import { graphToSteps, stepsToGraph } from '@/services/omp/workflow-graph'
import type { WorkflowDefinition, WorkflowStepDefinition } from '@/api/omp/types'

/**
 * 仓库自带的演示工作流。落盘的这份 JSON 会被 Rust 侧 definition_from_path 直接读，
 * 校验不过的话用户在「工作流中心」看到的就是一条红色读错——所以在 CI 里先校验一遍。
 */
const definition = JSON.parse(
  readFileSync(resolve(process.cwd(), '.omp/workflows/code-review-demo.json'), 'utf8'),
) as WorkflowDefinition

describe('演示工作流 code-review-demo', () => {
  it('静态校验通过，且并行度与拓扑顺序符合预期', () => {
    const analysis = analyzeWorkflowDefinition(definition)
    expect(analysis.diagnostics).toEqual([])
    expect(analysis.valid).toBe(true)
    // collect 之后三个 reviewer 并行（并发上限 4，实际 3），再依次 merge → summary → report-md
    expect(analysis.maxParallelism).toBe(3)
    expect(analysis.topologicalOrder).toEqual([
      'collect',
      'review-correctness',
      'review-security',
      'review-style',
      'merge',
      'summary',
      'report-md',
    ])
  })

  it('四种节点各出现至少一次，且 agent 提示词引用的参数与上游步骤都存在', () => {
    // Rust 侧插值语法：{{param.<参数名>}} / {{steps.<步骤 id>}}（workflow.rs interpolate_prompt）
    const kinds: Record<WorkflowStepDefinition['kind'], number> = {
      agent: 0,
      report: 0,
      artifact: 0,
      join: 0,
    }
    const byId = new Map<string, WorkflowStepDefinition>(definition.steps.map((step) => [step.id, step]))
    for (const step of definition.steps) {
      kinds[step.kind] += 1
      for (const token of step.prompt?.match(/\{\{[^}]+\}\}/g) ?? []) {
        const key = token.slice(2, -2)
        if (key.startsWith('param.')) expect(Object.keys(definition.parameters ?? {})).toContain(key.slice(6))
        else if (key.startsWith('steps.')) expect(byId.has(key.slice(6)), `${step.id} 引用了不存在的步骤 ${key}`).toBe(true)
        else expect(key, `${step.id} 的占位符写法不对：${token}`).toBe('')
      }
    }
    for (const [kind, count] of Object.entries(kinds)) expect(count, `${kind} 节点缺失`).toBeGreaterThan(0)
  })

  it('进图形编辑器再存回定义不丢字段（画布往返只重建 dependsOn）', () => {
    const { nodes, edges } = stepsToGraph(definition.steps)
    expect(graphToSteps(nodes, edges)).toEqual(definition.steps)
  })
})