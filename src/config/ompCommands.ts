/**
 * 斜杠命令兜底清单与来源元数据。
 *
 * 兜底清单：欢迎态还没有会话（拿不到 omp 的 `available_commands_update`）时用它撑起 `/` 补全；
 * 会话建立后一律以 omp 上报的真实清单为准（含技能 / 扩展 / MCP 提示词 / 项目 Markdown 命令，
 * 实测约 120+ 条：builtin ≈ 41、skill ≈ 80+）。
 *
 * 名称与描述沿用 omp 原始英文（与 omp 自己上报的描述同源），name 不带前导 `/`。
 * 只放跨版本稳定的核心命令：写操作与交互式 TUI 专属命令不放（桌面端无法响应其交互）。
 */
import type { OmpSlashCommand } from '@/api/omp/types'

/** 斜杠命令来源（对齐 omp AvailableSlashCommandSource） */
export type OmpCommandSource = 'builtin' | 'skill' | 'extension' | 'custom' | 'mcp_prompt' | 'file'

/** 菜单分组与排序顺序：内置 → 技能 → MCP 提示词 → 扩展 → 自定义 → 项目文件 */
export const COMMAND_SOURCE_ORDER: OmpCommandSource[] = [
  'builtin',
  'skill',
  'mcp_prompt',
  'extension',
  'custom',
  'file',
]

/** 来源 → i18n 标签键（分组表头） */
export const COMMAND_SOURCE_LABEL_KEYS: Record<OmpCommandSource, string> = {
  builtin: 'omp.commandSourceBuiltin',
  skill: 'omp.commandSourceSkill',
  mcp_prompt: 'omp.commandSourceMcp',
  extension: 'omp.commandSourceExtension',
  custom: 'omp.commandSourceCustom',
  file: 'omp.commandSourceFile',
}

/** 来源排序权重（未知来源排最后，保持相对顺序稳定） */
export function commandSourceRank(source: string): number {
  const index = COMMAND_SOURCE_ORDER.indexOf(source as OmpCommandSource)
  return index < 0 ? COMMAND_SOURCE_ORDER.length : index
}

/** 已知来源判定（用于分组表头；未知来源不显示标签） */
export function isKnownCommandSource(source: string): source is OmpCommandSource {
  return COMMAND_SOURCE_ORDER.includes(source as OmpCommandSource)
}

/** omp 内置命令（含常用管理命令；技能与扩展命令由 omp 上报，不在此列） */
export const BUILTIN_SLASH_COMMANDS: OmpSlashCommand[] = [
  { name: 'model', aliases: ['models'], description: 'Show current model selection', hint: '', subcommands: [], source: 'builtin' },
  { name: 'switch', aliases: [], description: 'Switch model for this session only', hint: '', subcommands: [], source: 'builtin' },
  { name: 'fast', aliases: [], description: 'Toggle priority serving for the current model family', hint: '<on|off|status>', subcommands: [], source: 'builtin' },
  { name: 'session', aliases: [], description: 'Show or configure the current session', hint: '<info|delete|pin>', subcommands: [], source: 'builtin' },
  { name: 'usage', aliases: [], description: 'Show token usage statistics', hint: '', subcommands: [], source: 'builtin' },
  { name: 'context', aliases: [], description: 'Show context window usage', hint: '', subcommands: [], source: 'builtin' },
  { name: 'compact', aliases: [], description: 'Compact the conversation', hint: '[remote|snapcompact|handoff|spotlight|shake|smolscan|soft] [focus]', subcommands: [], source: 'builtin' },
  { name: 'shake', aliases: [], description: 'Shake heavy content out of the conversation context', hint: '[elide|images|thinking]', subcommands: [], source: 'builtin' },
  { name: 'handoff', aliases: [], description: 'Compact with a handoff summary, or export a model-free continuation brief with --local', hint: '[--local | focus instructions]', subcommands: [], source: 'builtin' },
  { name: 'fresh', aliases: [], description: 'Reset provider stream state without changing the local transcript', hint: '', subcommands: [], source: 'builtin' },
  { name: 'retry', aliases: [], description: 'Retry the last failed agent turn', hint: '', subcommands: [], source: 'builtin' },
  { name: 'todo', aliases: [], description: 'Show phased todo list', hint: '', subcommands: [], source: 'builtin' },
  { name: 'tools', aliases: [], description: 'List tools available to this session', hint: '', subcommands: [], source: 'builtin' },
  { name: 'agents', aliases: [], description: 'List subagents', hint: '', subcommands: [], source: 'builtin' },
  { name: 'memory', aliases: [], description: 'Inspect agent memory', hint: '<view|stats|clear>', subcommands: [], source: 'builtin' },
  { name: 'mcp', aliases: [], description: 'Manage MCP servers', hint: '<subcommand>', subcommands: [], source: 'builtin' },
  { name: 'plugins', aliases: ['plugin'], description: 'Manage plugins', hint: '', subcommands: [], source: 'builtin' },
  { name: 'marketplace', aliases: [], description: 'Manage plugins from marketplaces', hint: '', subcommands: [], source: 'builtin' },
  { name: 'reload', aliases: ['refresh'], description: 'Reload prompts, skills, task agents, commands and plugins', hint: '<keep|tree>', subcommands: [], source: 'builtin' },
  { name: 'skillful', aliases: [], description: 'Toggle skill listing', hint: '', subcommands: [], source: 'builtin' },
  { name: 'extended-context', aliases: [], description: 'Toggle extended context', hint: '', subcommands: [], source: 'builtin' },
  { name: 'advisor', aliases: [], description: 'Toggle advisor', hint: '', subcommands: [], source: 'builtin' },
  { name: 'prewalk', aliases: [], description: 'Arm or restart prewalk', hint: '', subcommands: [], source: 'builtin' },
  { name: 'computer', aliases: [], description: 'Toggle computer use', hint: '', subcommands: [], source: 'builtin' },
  { name: 'browser', aliases: [], description: 'Toggle browser eval-prelude headless vs visible mode', hint: '', subcommands: [], source: 'builtin' },
  { name: 'security', aliases: [], description: 'Plan, run, inspect, import, and compare OMP-native security scans', hint: '', subcommands: [], source: 'builtin' },
  { name: 'jobs', aliases: [], description: 'Show background jobs', hint: '', subcommands: [], source: 'builtin' },
  { name: 'stats', aliases: [], description: 'Launch the local stats dashboard', hint: '', subcommands: [], source: 'builtin' },
  { name: 'trace', aliases: [], description: "Open this session's trace in the stats dashboard", hint: '', subcommands: [], source: 'builtin' },
  { name: 'changelog', aliases: [], description: 'Show changelog', hint: '', subcommands: [], source: 'builtin' },
  { name: 'rename', aliases: [], description: 'Rename the current session (omit title to generate)', hint: '[title]', subcommands: [], source: 'builtin' },
  { name: 'pin', aliases: [], description: 'Pin or unpin a session at the top of the resume list', hint: '', subcommands: [], source: 'builtin' },
  { name: 'move', aliases: [], description: 'Move the current session to a different directory', hint: '<dir>', subcommands: [], source: 'builtin' },
  { name: 'wt', aliases: ['worktree'], description: 'Move this session into a new worktree, changes included', hint: '', subcommands: [], source: 'builtin' },
  { name: 'dirs', aliases: [], description: "List this session's workspace directories", hint: '', subcommands: [], source: 'builtin' },
  { name: 'add-dir', aliases: [], description: 'Add a workspace directory to this session', hint: '<dir>', subcommands: [], source: 'builtin' },
  { name: 'remove-dir', aliases: [], description: 'Remove a workspace directory from this session', hint: '<dir>', subcommands: [], source: 'builtin' },
  { name: 'ssh', aliases: [], description: 'Manage SSH connections', hint: '', subcommands: [], source: 'builtin' },
  { name: 'export', aliases: [], description: 'Export session to HTML file', hint: '', subcommands: [], source: 'builtin' },
  { name: 'dump', aliases: [], description: 'Return full transcript as plain text', hint: '', subcommands: [], source: 'builtin' },
  { name: 'share', aliases: [], description: 'Share session via an encrypted link', hint: '', subcommands: [], source: 'builtin' },
  // 19.0 起 omp 上报的新内置命令（19.0 实测 get_available_commands）。欢迎态兜底用；
  // 会话建立后一律以 omp 上报为准，这里漏项只影响「还没开会话时的 / 补全」。
  { name: 'force', aliases: [], description: 'Force the pending action (bypass confirmations)', hint: '', subcommands: [], source: 'builtin' },
  { name: 'purge', aliases: [], description: 'Purge stored caches or history', hint: '', subcommands: [], source: 'builtin' },
  { name: 'autoresearch', aliases: [], description: 'Run autoresearch mode', hint: '', subcommands: [], source: 'builtin' },
  { name: 'review', aliases: [], description: 'Review code changes or a pull request', hint: '[<repo>] [#N | !N] [focus]', subcommands: [], source: 'builtin' },
  { name: 'annotate', aliases: [], description: 'Annotate a file with review comments', hint: '<file>', subcommands: [], source: 'builtin' },
  { name: 'init', aliases: [], description: 'Generate an AGENTS.md for this project', hint: '', subcommands: [], source: 'builtin' },
  // 19.8 起 omp 上报的新内置命令（RPC 模式 hostFeature goal/loop 恒开）。同样只用于欢迎态兜底。
  { name: 'goal', aliases: [], description: 'Toggle goal mode (persistent autonomous objective for this session)', hint: '[objective]', subcommands: [], source: 'builtin' },
  { name: 'guided-goal', aliases: [], description: 'Have the agent interview you in chat, then set up goal mode', hint: '[rough objective]', subcommands: [], source: 'builtin' },
  { name: 'loop', aliases: [], description: 'Toggle loop mode: re-send the next prompt after every yield, bounded by a count, duration or --while/--until command', hint: "[count|duration] [--while|--until '<cmd>'] [prompt]", subcommands: [], source: 'builtin' },
  { name: 'plan', aliases: [], description: 'Toggle plan mode (agent plans before executing)', hint: '[on|off|prompt]', subcommands: [], source: 'builtin' },
]
