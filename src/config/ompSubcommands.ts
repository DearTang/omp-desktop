/**
 * 斜杠命令的二级子命令清单（如 /mcp add / /mcp list）。
 *
 * 数据来源：omp 官方 help 输出整理成静态清单，随 omp 升级同步维护
 * （更新时对照 `omp help <command>` 输出增删子命令与参数签名）；
 * 展示时直接读本清单，不再让 omp 把整段 help 打进会话，省 token 且更直观。
 *
 * 用法说明文案不放这里：按 i18n 约定放语言包（usageKey 指向 omp.* 键，中文展示用法）。
 * 参数签名（args）保留 omp 原始英文 —— 它是要照抄输入的语法，翻译反而会误导。
 */

/** 单条子命令：name 用于补全回填，args 为参数签名（英文原样），usageKey 指向 i18n 用法说明 */
export interface OmpSubcommandItem {
  name: string
  args: string
  usageKey: string
}

/** 一个支持二级提示的父命令 */
export interface OmpSubcommandGroup {
  /** 父命令名（不带 /），与 BUILTIN_SLASH_COMMANDS 的 name 对应 */
  command: string
  /** 面板顶部的命令简介 i18n 键 */
  aboutKey: string
  subcommands: OmpSubcommandItem[]
}

/** 清单版本：对应整理时参考的 omp 版本，升级 omp 后如子命令有变需同步更新 */
export const OMP_SUBCOMMAND_CATALOG_VERSION = '19.8'

/** 父命令名（小写）→ 子命令清单 */
export const OMP_SUBCOMMAND_GROUPS: Record<string, OmpSubcommandGroup> = {
  mcp: {
    command: 'mcp',
    aboutKey: 'omp.mcpAbout',
    subcommands: [
      { name: 'add', args: '[name] [--scope project|user] [--url <url> --transport http|sse] [--token <token>] [-- <command...>]', usageKey: 'omp.mcpUsageAdd' },
      { name: 'list', args: '', usageKey: 'omp.mcpUsageList' },
      { name: 'remove', args: '<name> [--scope project|user]', usageKey: 'omp.mcpUsageRemove' },
      { name: 'test', args: '<name>', usageKey: 'omp.mcpUsageTest' },
      { name: 'reauth', args: '<name>', usageKey: 'omp.mcpUsageReauth' },
      { name: 'unauth', args: '<name>', usageKey: 'omp.mcpUsageUnauth' },
      { name: 'enable', args: '<name>', usageKey: 'omp.mcpUsageEnable' },
      { name: 'disable', args: '<name>', usageKey: 'omp.mcpUsageDisable' },
      { name: 'smithery-search', args: '<keyword> [--scope project|user] [--limit <1-100>] [--semantic]', usageKey: 'omp.mcpUsageSmitherySearch' },
      { name: 'smithery-login', args: '', usageKey: 'omp.mcpUsageSmitheryLogin' },
      { name: 'smithery-logout', args: '', usageKey: 'omp.mcpUsageSmitheryLogout' },
      { name: 'reconnect', args: '<name>', usageKey: 'omp.mcpUsageReconnect' },
      { name: 'reload', args: '', usageKey: 'omp.mcpUsageReload' },
      { name: 'resources', args: '', usageKey: 'omp.mcpUsageResources' },
      { name: 'prompts', args: '', usageKey: 'omp.mcpUsagePrompts' },
      { name: 'notifications', args: '', usageKey: 'omp.mcpUsageNotifications' },
      { name: 'help', args: '', usageKey: 'omp.mcpUsageHelp' },
    ],
  },
  memory: {
    command: 'memory',
    aboutKey: 'omp.memoryAbout',
    subcommands: [
      { name: 'view', args: '', usageKey: 'omp.memoryUsageView' },
      { name: 'stats', args: '', usageKey: 'omp.memoryUsageStats' },
      { name: 'clear', args: '', usageKey: 'omp.memoryUsageClear' },
    ],
  },
  session: {
    command: 'session',
    aboutKey: 'omp.sessionAbout',
    subcommands: [
      { name: 'info', args: '', usageKey: 'omp.sessionUsageInfo' },
      { name: 'delete', args: '', usageKey: 'omp.sessionUsageDelete' },
      { name: 'pin', args: '', usageKey: 'omp.sessionUsagePin' },
    ],
  },
  fast: {
    command: 'fast',
    aboutKey: 'omp.fastAbout',
    subcommands: [
      { name: 'on', args: '', usageKey: 'omp.fastUsageOn' },
      { name: 'off', args: '', usageKey: 'omp.fastUsageOff' },
      { name: 'status', args: '', usageKey: 'omp.fastUsageStatus' },
    ],
  },
  compact: {
    command: 'compact',
    aboutKey: 'omp.compactAbout',
    subcommands: [
      { name: 'remote', args: '[focus]', usageKey: 'omp.compactUsageRemote' },
      { name: 'snapcompact', args: '', usageKey: 'omp.compactUsageSnapcompact' },
      { name: 'handoff', args: '[focus]', usageKey: 'omp.compactUsageHandoff' },
      { name: 'spotlight', args: '[focus]', usageKey: 'omp.compactUsageSpotlight' },
      { name: 'shake', args: '', usageKey: 'omp.compactUsageShake' },
      { name: 'smolscan', args: '[focus]', usageKey: 'omp.compactUsageSmolscan' },
      { name: 'soft', args: '[focus]', usageKey: 'omp.compactUsageSoft' },
    ],
  },
  shake: {
    command: 'shake',
    aboutKey: 'omp.shakeAbout',
    subcommands: [
      { name: 'elide', args: '', usageKey: 'omp.shakeUsageElide' },
      { name: 'images', args: '', usageKey: 'omp.shakeUsageImages' },
      { name: 'thinking', args: '', usageKey: 'omp.shakeUsageThinking' },
    ],
  },
  goal: {
    command: 'goal',
    aboutKey: 'omp.goalAbout',
    subcommands: [
      { name: 'set', args: '<objective>', usageKey: 'omp.goalUsageSet' },
      { name: 'show', args: '', usageKey: 'omp.goalUsageShow' },
      { name: 'pause', args: '', usageKey: 'omp.goalUsagePause' },
      { name: 'resume', args: '', usageKey: 'omp.goalUsageResume' },
      { name: 'drop', args: '', usageKey: 'omp.goalUsageDrop' },
      { name: 'budget', args: '<N|off>', usageKey: 'omp.goalUsageBudget' },
    ],
  },
  loop: {
    command: 'loop',
    aboutKey: 'omp.loopAbout',
    subcommands: [
      { name: 'off', args: '', usageKey: 'omp.loopUsageOff' },
      { name: '--until', args: "'<cmd>'", usageKey: 'omp.loopUsageUntil' },
      { name: '--while', args: "'<cmd>'", usageKey: 'omp.loopUsageWhile' },
    ],
  },
  plan: {
    command: 'plan',
    aboutKey: 'omp.planAbout',
    subcommands: [
      { name: 'on', args: '', usageKey: 'omp.planUsageOn' },
      { name: 'off', args: '', usageKey: 'omp.planUsageOff' },
    ],
  },
}

/** 父命令是否有二级提示（一级菜单里给「空格查看子命令」标记用） */
export function hasSubcommands(commandName: string): boolean {
  return commandName.toLowerCase() in OMP_SUBCOMMAND_GROUPS
}
