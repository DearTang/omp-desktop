import { describe, expect, it } from 'vitest'
import { analyzeWorkflowDefinition, defaultWorkflowParameters, interpolateWorkflowText } from '@/services/omp/workflow-definition'
import type { WorkflowDefinition, WorkflowStepDefinition } from '@/api/omp/types'

function definition(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: 'Review',
    steps: [
      { id: 'inspect', kind: 'agent', prompt: 'Inspect {{focus}}' },
      { id: 'security', kind: 'agent', prompt: 'Review security', dependsOn: ['inspect'] },
      { id: 'summary', kind: 'report', dependsOn: ['inspect', 'security'] },
    ],
    parameters: { focus: { type: 'string', default: 'src' } },
    ...overrides,
  }
}

describe('workflow definition analysis', () => {
  it('计算拓扑顺序和最大并行度', () => {
    const analysis = analyzeWorkflowDefinition(definition())
    expect(analysis.valid).toBe(true)
    expect(analysis.topologicalOrder).toEqual(['inspect', 'security', 'summary'])
    expect(analysis.maxParallelism).toBe(1)
  })

  it('拒绝重复 id、缺失依赖和依赖环', () => {
    const analysis = analyzeWorkflowDefinition(
      definition({
        steps: [
          { id: 'a', kind: 'agent', prompt: 'A', dependsOn: ['missing'] },
          { id: 'a', kind: 'agent', prompt: 'duplicate' },
          { id: 'b', kind: 'agent', prompt: 'B', dependsOn: ['c'] },
          { id: 'c', kind: 'agent', prompt: 'C', dependsOn: ['b'] },
        ],
      }),
    )
    expect(analysis.valid).toBe(false)
    expect(analysis.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining(['duplicate_id', 'missing_dependency', 'cycle']),
    )
  })

  it('校验 typed output 和 agent/artifact 必填字段', () => {
    const analysis = analyzeWorkflowDefinition(
      definition({
        steps: [
          { id: 'a', kind: 'agent', outputSchema: { type: 'object', required: ['summary'] } },
          { id: 'artifact', kind: 'artifact', dependsOn: ['a'] },
        ],
      }),
    )
    expect(analysis.diagnostics.map((item) => item.code)).toEqual(
      expect.arrayContaining(['missing_prompt', 'missing_artifact_name', 'invalid_schema']),
    )
  })

  it('maxRepairs 未设置时放行 Rust 落盘往返产生的 null，越界值仍报错', () => {
    // save/list 走 Rust 的 WorkflowStep（Option 字段没有 skip_serializing_if），没设置的 maxRepairs 回到前端是 null
    const roundTripped = definition({
      steps: [{ id: 'a', kind: 'agent', prompt: 'A', maxRepairs: null } as unknown as WorkflowStepDefinition],
    })
    expect(analyzeWorkflowDefinition(roundTripped).valid).toBe(true)

    const outOfRange = definition({ steps: [{ id: 'a', kind: 'agent', prompt: 'A', maxRepairs: 3 }] })
    expect(analyzeWorkflowDefinition(outOfRange).diagnostics.map((item) => item.code)).toEqual(['invalid_repair_budget'])
  })
})

describe('workflow parameter helpers', () => {
  it('渲染参数并序列化非字符串值', () => {
    expect(interpolateWorkflowText('{{path}} / {{count}}', { path: 'src', count: 2 })).toBe('src / 2')
    expect(interpolateWorkflowText('{{missing}}', {})).toBe('{{missing}}')
  })

  it('默认值优先，布尔空值显式回退 false', () => {
    expect(defaultWorkflowParameters({ a: { type: 'string', default: 'x' }, b: { type: 'boolean' } })).toEqual({ a: 'x', b: false })
  })
})
