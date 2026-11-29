import { describe, expect, it } from 'vitest'

import { compileWorkflowToScript } from '@/services/omp/workflow-compile'
import type { WorkflowDefinition } from '@/api/omp/types'

function definition(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: 'demo',
    description: 'demo workflow',
    parameters: { topic: { type: 'string', default: 'auth' } },
    steps: [
      { id: 'scan', kind: 'agent', prompt: 'Scan {{topic}} for issues' },
      { id: 'left', kind: 'agent', prompt: 'Left branch', dependsOn: ['scan'] },
      { id: 'right', kind: 'agent', prompt: 'Right branch', dependsOn: ['scan'] },
      { id: 'join', kind: 'join', dependsOn: ['left', 'right'] },
      { id: 'save', kind: 'artifact', artifactName: 'report', artifactType: 'markdown', dependsOn: ['join'] },
    ],
    ...overrides,
  }
}

describe('DAG → 动态工作流脚本编译', () => {
  it('同层并行、跨层顺序 await，并把依赖变成变量引用', () => {
    const { script } = compileWorkflowToScript(definition())
    expect(script).toContain('export const meta')
    // scan 是第一层单步：直接 await
    expect(script).toMatch(/const s0_scan = await agent\(/)
    // left/right 同层：parallel 包一层
    expect(script).toContain('] = await parallel([')
    // join 引用两个分支变量
    expect(script).toMatch(/"left": s1_left, "right": s2_right/)
  })

  it('参数插值编译成运行时取 args，而不是编译期写死', () => {
    const { script } = compileWorkflowToScript(definition())
    expect(script).toContain('String(args?.["topic"] ?? "")')
    expect(script).not.toContain('{{topic}}')
  })

  it('每层显式声明 phase，运行摘要的当前阶段才会推进', () => {
    const { script } = compileWorkflowToScript(definition())
    expect(script).toContain('phase("scan");')
    expect(script).toContain('phase("left");')
    expect(script).toMatch(/"phases":\[\{"title":"scan"\},\{"title":"left"\},\{"title":"join"\},\{"title":"save"\}\]/)
  })

  it('artifact 落进返回值，脚本内不写文件', () => {
    const { script } = compileWorkflowToScript(definition())
    expect(script).toContain('artifacts.push(s4_save)')
    expect(script).toContain('name: "report"')
    expect(script).not.toMatch(/writeFile|node:fs/)
  })

  it('不合法定义在编译期抛错（环 / 缺 prompt）', () => {
    expect(() =>
      compileWorkflowToScript(
        definition({
          steps: [
            { id: 'a', kind: 'agent', prompt: 'A', dependsOn: ['b'] },
            { id: 'b', kind: 'agent', prompt: 'B', dependsOn: ['a'] },
          ],
        }),
      ),
    ).toThrow(/不合法/)

    expect(() =>
      compileWorkflowToScript(definition({ steps: [{ id: 'a', kind: 'agent', prompt: '  ' }] })),
    ).toThrow(/不合法/)
  })
})
