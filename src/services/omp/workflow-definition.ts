import type {
  WorkflowDefinition,
  WorkflowOutputSchema,
  WorkflowParameterDefinition,
  WorkflowStepDefinition,
} from '@/api/omp/types'

export interface WorkflowDiagnostic {
  code:
    | 'empty_name'
    | 'empty_steps'
    | 'invalid_id'
    | 'duplicate_id'
    | 'missing_dependency'
    | 'self_dependency'
    | 'cycle'
    | 'missing_prompt'
    | 'invalid_kind'
    | 'invalid_schema'
    | 'invalid_repair_budget'
    | 'missing_artifact_name'
  message: string
  stepId?: string
  dependency?: string
}

export interface WorkflowAnalysis {
  valid: boolean
  diagnostics: WorkflowDiagnostic[]
  topologicalOrder: string[]
  maxParallelism: number
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const STEP_KINDS = new Set<WorkflowStepDefinition['kind']>(['agent', 'report', 'artifact', 'join'])
const SCHEMA_TYPES = new Set<WorkflowOutputSchema['type']>([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
])

function diagnostic(
  code: WorkflowDiagnostic['code'],
  message: string,
  step?: WorkflowStepDefinition,
  dependency?: string,
): WorkflowDiagnostic {
  return { code, message, ...(step ? { stepId: step.id } : {}), ...(dependency ? { dependency } : {}) }
}

function validateSchema(schema: WorkflowOutputSchema | undefined, step: WorkflowStepDefinition): WorkflowDiagnostic | null {
  if (!schema) return null
  if (!SCHEMA_TYPES.has(schema.type)) return diagnostic('invalid_schema', `步骤「${step.name || step.id}」的 outputSchema.type 无效`, step)
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false) {
      return diagnostic('invalid_schema', `步骤「${step.name || step.id}」的 object schema 必须显式设置 additionalProperties=false`, step)
    }
    const properties = schema.properties ?? {}
    for (const required of schema.required ?? []) {
      if (!properties[required]) {
        return diagnostic('invalid_schema', `步骤「${step.name || step.id}」的 required 字段 ${required} 未定义`, step, required)
      }
    }
    for (const child of Object.values(properties)) {
      const childError = validateSchema(child, step)
      if (childError) return childError
    }
  }
  if (schema.type === 'array' && !schema.items) {
    return diagnostic('invalid_schema', `步骤「${step.name || step.id}」的 array schema 缺少 items`, step)
  }
  return null
}

export function analyzeWorkflowDefinition(definition: WorkflowDefinition): WorkflowAnalysis {
  const diagnostics: WorkflowDiagnostic[] = []
  if (!definition.name.trim()) diagnostics.push(diagnostic('empty_name', '工作流名称不能为空'))
  if (!definition.steps.length) diagnostics.push(diagnostic('empty_steps', '工作流至少需要一个步骤'))

  const byId = new Map<string, WorkflowStepDefinition>()
  for (const step of definition.steps) {
    if (!ID_PATTERN.test(step.id)) diagnostics.push(diagnostic('invalid_id', `步骤 ID「${step.id}」不稳定`, step))
    if (byId.has(step.id)) diagnostics.push(diagnostic('duplicate_id', `步骤 ID「${step.id}」重复`, step))
    byId.set(step.id, step)
    if (!STEP_KINDS.has(step.kind)) diagnostics.push(diagnostic('invalid_kind', `步骤「${step.name || step.id}」类型无效`, step))
    if (step.kind === 'agent' && !step.prompt?.trim()) {
      diagnostics.push(diagnostic('missing_prompt', `Agent 步骤「${step.name || step.id}」缺少提示词`, step))
    }
    if (step.kind === 'artifact' && !step.artifactName?.trim()) {
      diagnostics.push(diagnostic('missing_artifact_name', `产物步骤「${step.name || step.id}」缺少产物名称`, step))
    }
    // Rust 落盘往返后未设置的 Option 字段是 null 而非 undefined，两种「没设置」都要放行
    if (step.maxRepairs != null && (!Number.isInteger(step.maxRepairs) || step.maxRepairs < 0 || step.maxRepairs > 2)) {
      diagnostics.push(diagnostic('invalid_repair_budget', `步骤「${step.name || step.id}」的 maxRepairs 必须在 0~2 之间`, step))
    }
    const schemaError = validateSchema(step.outputSchema, step)
    if (schemaError) diagnostics.push(schemaError)
  }

  for (const step of definition.steps) {
    for (const dependency of step.dependsOn ?? []) {
      if (dependency === step.id) diagnostics.push(diagnostic('self_dependency', `步骤「${step.id}」不能依赖自己`, step, dependency))
      else if (!byId.has(dependency)) {
        diagnostics.push(diagnostic('missing_dependency', `步骤「${step.id}」依赖不存在的步骤 ${dependency}`, step, dependency))
      }
    }
  }

  const indegree = new Map(definition.steps.map((step) => [step.id, 0]))
  const outgoing = new Map<string, string[]>()
  for (const step of definition.steps) {
    for (const dependency of step.dependsOn ?? []) {
      if (!byId.has(dependency) || dependency === step.id) continue
      indegree.set(step.id, (indegree.get(step.id) ?? 0) + 1)
      outgoing.set(dependency, [...(outgoing.get(dependency) ?? []), step.id])
    }
  }
  const queue = definition.steps.filter((step) => (indegree.get(step.id) ?? 0) === 0).map((step) => step.id)
  const topologicalOrder: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    topologicalOrder.push(id)
    for (const next of outgoing.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 1) - 1
      indegree.set(next, remaining)
      if (remaining === 0) queue.push(next)
    }
  }
  if (topologicalOrder.length !== definition.steps.length) {
    const cyclic = definition.steps.filter((step) => !topologicalOrder.includes(step.id)).map((step) => step.id)
    for (const step of definition.steps) {
      if (cyclic.includes(step.id)) diagnostics.push(diagnostic('cycle', `步骤「${step.id}」位于依赖环中`, step))
    }
  }

  const depth = new Map<string, number>()
  for (const id of topologicalOrder) {
    const dependencies = byId.get(id)?.dependsOn ?? []
    depth.set(id, dependencies.length ? Math.max(...dependencies.map((dependency) => (depth.get(dependency) ?? 0) + 1)) : 1)
  }
  const widthByDepth = new Map<number, number>()
  for (const value of depth.values()) widthByDepth.set(value, (widthByDepth.get(value) ?? 0) + 1)
  return {
    valid: diagnostics.length === 0,
    diagnostics,
    topologicalOrder,
    maxParallelism: Math.max(0, ...widthByDepth.values()),
  }
}

export function interpolateWorkflowText(text: string, values: Record<string, unknown>): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, key: string) => {
    const value = values[key]
    if (value === undefined) return match
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
}

export function defaultWorkflowParameters(
  parameters: Record<string, WorkflowParameterDefinition> | undefined,
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const [name, parameter] of Object.entries(parameters ?? {})) {
    values[name] = parameter.default ?? (parameter.type === 'boolean' ? false : '')
  }
  return values
}
