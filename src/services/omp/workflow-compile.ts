/**
 * DAG 工作流 → 动态工作流脚本（omp-dynamic-workflows）编译器。
 *
 * 合并后的执行引擎只有脚本引擎：图形定义保留为编辑层，运行时编译成一段
 * JavaScript，交给插件的 `manager.startInBackground` 执行。映射规则：
 *
 * - 依赖分层，同层 agent 步骤用 `parallel()` 并发，跨层顺序 await；
 * - `agent` → `agent(prompt, { schema, agentType, model, thinking, phase })`；
 * - `report` / `join` 在脚本内同步聚合（等价于原 Rust 的 aggregate）；
 * - `artifact` 只把内容放进返回值——脚本沙箱没有文件系统，落盘由桌面端负责；
 * - `{{param}}` 变成 `String(args?.param ?? "")`，由调用方在运行时传值。
 */

import type { WorkflowDefinition, WorkflowStepDefinition } from '@/api/omp/types'
import { analyzeWorkflowDefinition } from './workflow-definition'
import { computeStepDepths } from './workflow-graph'

export interface CompiledWorkflowScript {
  script: string
  /** 编译期需要提示给用户的降级项（超并发、schema 修复循环等） */
  warnings: string[]
}

/** 插件 parallel 的硬上限：与 workflow 扩展的 concurrency 上限一致 */
const MAX_LAYER_FANOUT = 16

/** 把步骤 id 变成可读且不冲突的变量名（索引前缀保证唯一） */
function stepVariable(index: number, id: string): string {
  return `s${index}_${id.replace(/[^A-Za-z0-9_]/g, '_')}`
}

/** 模板字符串里只转义会提前终止或插值的字符 */
function escapeTemplate(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
}

/**
 * 把 prompt/content 渲染成 JS 模板字符串：静态片段转义，`{{name}}` 变成
 * 运行时取 `args` 的表达式。参数名受 `[\w.-]+` 限制，可安全内联。
 */
function renderTemplate(text: string): string {
  const segments = text.split(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/)
  const pieces = segments.map((segment, index) => {
    if (index % 2 === 0) return escapeTemplate(segment)
    return `\${String(args?.["${segment}"] ?? "")}`
  })
  return `\`${pieces.join('')}\``
}

function dependencyRefs(
  step: WorkflowStepDefinition,
  variables: Map<string, string>,
): Array<[string, string]> {
  const refs: Array<[string, string]> = []
  for (const dep of step.dependsOn ?? []) {
    const variable = variables.get(dep)
    if (variable) refs.push([dep, variable])
  }
  return refs
}

/** agent 步骤的 options 只带定义里真实存在的字段，避免把 undefined 传给插件 */
function agentOptions(step: WorkflowStepDefinition): Record<string, unknown> {
  const options: Record<string, unknown> = {
    label: step.name?.trim() || step.id,
    phase: step.name?.trim() || step.id,
  }
  if (step.outputSchema) options.schema = step.outputSchema
  if (step.agent?.trim()) options.agentType = step.agent.trim()
  if (step.model?.trim()) options.model = step.model.trim()
  if (step.thinking?.trim()) options.thinking = step.thinking.trim()
  return options
}

function stepExpression(step: WorkflowStepDefinition, variables: Map<string, string>): string {
  const deps = dependencyRefs(step, variables)
  switch (step.kind) {
    case 'agent': {
      const prompt = renderTemplate(step.prompt ?? '')
      return `agent(${prompt}, ${JSON.stringify(agentOptions(step))})`
    }
    case 'report': {
      const entries = deps.map(([id, variable]) => `${JSON.stringify(id)}: ${variable}`).join(', ')
      return `JSON.stringify({ ${entries} }, null, 2)`
    }
    case 'join': {
      const entries = deps.map(([id, variable]) => `${JSON.stringify(id)}: ${variable}`).join(', ')
      return `{ ${entries} }`
    }
    case 'artifact': {
      const fallback = deps.length > 0 ? deps[0][1] : 'null'
      const content = step.content ? renderTemplate(step.content) : fallback
      const name = step.artifactName?.trim() || step.name?.trim() || step.id
      const type = step.artifactType ?? 'markdown'
      return `{ name: ${JSON.stringify(name)}, type: ${JSON.stringify(type)}, content: ${content} }`
    }
    default: {
      const kind: never = step.kind
      throw new Error(`unsupported step kind: ${String(kind)}`)
    }
  }
}

/**
 * 编译 DAG 定义为可执行脚本。定义不合法（环、空步骤、缺 prompt）时直接抛错：
 * 把错误留在编译期，比让脚本在子代理里跑一半再失败便宜。
 */
export function compileWorkflowToScript(definition: WorkflowDefinition): CompiledWorkflowScript {
  const analysis = analyzeWorkflowDefinition(definition)
  if (!analysis.valid) {
    const detail = analysis.diagnostics.map((item) => item.message).join('；')
    throw new Error(`工作流定义不合法：${detail}`)
  }

  const warnings: string[] = []
  const steps = definition.steps
  const depths = computeStepDepths(steps)
  const layers = new Map<number, WorkflowStepDefinition[]>()
  for (const step of steps) {
    const depth = depths.get(step.id) ?? 0
    const bucket = layers.get(depth)
    if (bucket) bucket.push(step)
    else layers.set(depth, [step])
  }

  const variables = new Map<string, string>()
  // 层 = 一个并发批次，也是运行摘要里的「当前阶段」；取层内第一步的名字
  const layerTitle = (depth: number): string => {
    const first = layers.get(depth)?.[0]
    return first?.name?.trim() || first?.id || `phase-${depth + 1}`
  }
  const orderedDepths = [...layers.keys()].sort((a, b) => a - b)
  const lines: string[] = []
  lines.push(
    `export const meta = ${JSON.stringify({
      name: (definition.id ?? definition.name).trim().replace(/\s+/g, '_'),
      description: definition.description?.trim() || definition.name,
      phases: orderedDepths.map((depth) => ({ title: layerTitle(depth) })),
    })};`,
    '',
    'const artifacts = [];',
  )

  for (const depth of orderedDepths) {
    const layer = layers.get(depth) ?? []
    // agent 的 `phase` 选项只决定归组，不推进运行摘要的 currentPhase——
    // 那只有顶层 phase() 会做，所以每层显式声明一次
    lines.push(`phase(${JSON.stringify(layerTitle(depth))});`)
    const agentSteps = layer.filter((step) => step.kind === 'agent')
    const nonAgentSteps = layer.filter((step) => step.kind !== 'agent')

    if (agentSteps.length > MAX_LAYER_FANOUT) {
      warnings.push(
        `第 ${depth + 1} 层有 ${agentSteps.length} 个并发 agent，超过扩展上限 ${MAX_LAYER_FANOUT}，超出的会排队执行。`,
      )
    }

    if (agentSteps.length > 1) {
      lines.push(
        `const [${agentSteps.map((step, index) => stepVariable(steps.indexOf(step), step.id)).join(', ')}] = await parallel([`,
      )
      for (const step of agentSteps) {
        lines.push(`  () => ${stepExpression(step, variables)},`)
      }
      lines.push(']);')
    } else {
      for (const step of agentSteps) {
        lines.push(`const ${stepVariable(steps.indexOf(step), step.id)} = await ${stepExpression(step, variables)};`)
      }
    }

    for (const step of nonAgentSteps) {
      const variable = stepVariable(steps.indexOf(step), step.id)
      lines.push(`const ${variable} = ${stepExpression(step, variables)};`)
      if (step.kind === 'artifact') lines.push(`artifacts.push(${variable});`)
    }

    for (const step of layer) {
      variables.set(step.id, stepVariable(steps.indexOf(step), step.id))
      if (step.kind === 'agent' && (step.maxRepairs ?? 0) > 0) {
        warnings.push(`步骤 ${step.id} 的 maxRepairs 在脚本引擎中没有对应能力，已降级为单次 schema 校验。`)
      }
    }
  }

  const stepEntries = steps
    .map((step) => `${JSON.stringify(step.id)}: ${variables.get(step.id)}`)
    .join(', ')
  lines.push('', `return { steps: { ${stepEntries} }, artifacts };`, '')

  return { script: lines.join('\n'), warnings }
}
