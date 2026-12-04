export type RuntimeCapabilityKey = 'browser' | 'computer' | 'web' | 'memory' | 'workflow'
export type RuntimeCapabilityStatus = 'tool' | 'command' | 'unavailable'

export interface RuntimeCapabilityView {
  key: RuntimeCapabilityKey
  labelKey: string
  status: RuntimeCapabilityStatus
  command: string
  action?: string
}

interface RuntimeToolLike {
  name: string
  description?: string
  parameters?: unknown
}

interface RuntimeCommandLike {
  name: string
  description?: string
  source?: string
}

const RULES: Array<{
  key: RuntimeCapabilityKey
  labelKey: string
  tool: RegExp
  commands: string[]
  command: string
  action?: string
}> = [
  { key: 'browser', labelKey: 'omp.capRuntimeBrowser', tool: /browser/i, commands: ['browser'], command: '/browser', action: '/browser' },
  { key: 'computer', labelKey: 'omp.capRuntimeComputer', tool: /computer/i, commands: ['computer'], command: '/computer', action: '/computer' },
  { key: 'web', labelKey: 'omp.capRuntimeWeb', tool: /(web_search|fetch|http|url)/i, commands: [], command: '/tools', action: '/tools' },
  { key: 'memory', labelKey: 'omp.capRuntimeMemory', tool: /(memory_|recall|reflect|retain)/i, commands: ['memory'], command: '/memory view', action: '/memory view' },
  { key: 'workflow', labelKey: 'omp.capRuntimeWorkflow', tool: /(workflow|eval)/i, commands: ['workflows'], command: '/workflows', action: '/workflows' },
]

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^skill:/i, '').toLowerCase()
}

/** 从 omp 当前会话上报的工具与命令派生能力状态；MCP 工具不算内建能力。 */
export function deriveRuntimeCapabilities(
  tools: readonly RuntimeToolLike[],
  commands: readonly RuntimeCommandLike[],
): RuntimeCapabilityView[] {
  const toolNames = tools
    .map((tool) => tool.name.trim())
    .filter((name) => name && !name.toLowerCase().startsWith('mcp__'))
  const commandNames = new Set(commands.map((command) => normalizeCommandName(command.name)))

  return RULES.map((rule) => {
    const hasTool = toolNames.some((name) => rule.tool.test(name))
    const hasCommand = rule.commands.some((name) => commandNames.has(name))
    return {
      key: rule.key,
      labelKey: rule.labelKey,
      status: hasTool ? 'tool' : hasCommand ? 'command' : 'unavailable',
      command: rule.command,
      action: rule.action,
    }
  })
}
