/**
 * 桌面操作提示：把 omp 会话里内置技能 `pc` 的调用转成右上角提示。
 *
 * 拦截点在 rpc-client 的工具开始帧；会话标题由 workbench 创建/重命名会话时登记。
 * 只提示有副作用的动作：apps / tree / screenshot 是只读，弹了只会刷屏。
 * 主窗口可见时走应用内右上角 notify；不可见时才用桌面右上角独立小窗。
 */
import { invokeCommand } from '@/api/omp/bridge'
import { notify } from '@/components/MyUI'
import { isMainWindowForeground } from '@/composables/useWindowVisible'

export interface DesktopActivityNotice {
  session: string
  action: string
  target: string
}

const PC_MARKER = 'omp_dt_agent_s_desktop/scripts/pc'
const BASH_TOOLS: Record<string, true> = {
  bash: true,
  shell: true,
  terminal: true,
  sh: true,
  zsh: true,
  powershell: true,
  cmd: true,
  run_command: true,
  execute_command: true,
  exec: true,
}
/** 同一会话连续动作的合并窗口：pc 每条命令本身要 2-5 秒，1.5 秒足够。 */
const THROTTLE_MS = 1_500

const sessionTitles = new Map<string, string>()
const lastSent = new Map<string, number>()
/** 每个会话最近一次 open/focus 的目标：click/type/key 的提示靠它说明操作哪个应用。 */
const lastTargets = new Map<string, string>()

export function setDesktopActivitySession(tabId: string, title: string): void {
  if (!tabId) return
  const trimmed = title.trim()
  if (trimmed) sessionTitles.set(tabId, trimmed)
  else sessionTitles.delete(tabId)
}

/** 会话标题（提醒卡片与操作提示共用同一份登记；未登记时返回空串） */
export function desktopActivitySessionTitle(tabId: string): string {
  return sessionTitles.get(tabId) ?? ''
}

export function forgetDesktopActivitySession(tabId: string): void {
  sessionTitles.delete(tabId)
  lastSent.delete(tabId)
  lastTargets.delete(tabId)
}

/**
 * 拆命令行参数：按空白切分并剥掉首尾引号。
 *
 * 不做完整的 shell 解析——pc 的常见形态是「脚本路径被引号包住，后面跟参数」，
 * 路径后的第一个 token 常带一个落单的引号；完整解析只为一个提示文案不值得。
 */
function tokenize(text: string): string[] {
  return text
    .split(/\s+/)
    .map((token) => token.replace(/^["']+|["',]+$/g, ''))
    .filter(Boolean)
}

export interface ParsedDesktopActivity {
  /** 原始动作名：open / focus / click / type / key */
  verb: string
  action: string
  target: string
}

const ACTION_LABELS: Record<string, string> = {
  open: '打开',
  focus: '聚焦窗口',
  click: '点击',
  type: '输入',
  key: '按键',
}

/**
 * 从 bash 命令行解析桌面动作；只读命令与无关命令返回 null。
 * `pc click 42` 的目标是 ref 而不是元素名，元素描述要等工具结果，这里不阻塞提示。
 */
export function parseDesktopActivity(command: string): ParsedDesktopActivity | null {
  const marker = command.indexOf(PC_MARKER)
  if (marker < 0) return null
  const tokens = tokenize(command.slice(marker + PC_MARKER.length))
  const verb = (tokens[0] ?? '').toLowerCase()
  const label = ACTION_LABELS[verb]
  if (!label) return null
  const rest = tokens.slice(1)
  if (verb === 'type') {
    const text = rest.slice(1).filter((value) => value !== '--enter').join(' ')
    return { verb, action: label, target: truncate(text, 40) }
  }
  return { verb, action: label, target: truncate(rest.join(' '), 60) }
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text.trim())
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

/** 节流判定抽成纯函数，单测直接调。 */
export function shouldThrottle(now: number, lastAt: number | undefined): boolean {
  return lastAt !== undefined && now - lastAt < THROTTLE_MS
}

function commandOf(frame: Record<string, unknown>): string {
  const args = frame.args ?? frame.arguments
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args) as Record<string, unknown>
      if (typeof parsed.command === 'string') return parsed.command
    } catch {
      // 非 JSON 的参数原文只可能是命令串本身
    }
    return args.includes(PC_MARKER) ? args : ''
  }
  if (args && typeof args === 'object') {
    const record = args as Record<string, unknown>
    for (const key of ['command', 'cmd', 'script']) {
      if (typeof record[key] === 'string') return record[key] as string
    }
  }
  return ''
}

/** rpc-client 在 tool_execution_start 帧里调：命中 pc 动作就推一条提示。 */
export function reportDesktopToolStart(
  tabId: string,
  toolName: string,
  frame: Record<string, unknown>,
): void {
  if (!BASH_TOOLS[toolName.toLowerCase()]) return
  const parsed = parseDesktopActivity(commandOf(frame))
  if (!parsed) return
  // open/focus 更新「当前应用」；其余动作借用它补全提示，回答「在操作哪个应用」
  if ((parsed.verb === 'open' || parsed.verb === 'focus') && parsed.target) {
    lastTargets.set(tabId, parsed.target)
  }
  let target = parsed.target
  if (parsed.verb === 'click' || parsed.verb === 'type' || parsed.verb === 'key') {
    const app = lastTargets.get(tabId)
    if (app) target = target ? `${target} · ${app}` : app
  }
  const now = Date.now()
  if (shouldThrottle(now, lastSent.get(tabId))) return
  lastSent.set(tabId, now)
  const session = sessionTitles.get(tabId) || '当前会话'
  // 主窗口可见 → 应用内右上角（与提醒卡片同一角落）；不可见才用桌面独立窗
  if (isMainWindowForeground()) {
    notify({
      title: session,
      message: `${parsed.action} · ${target}`.trim(),
      type: 'info',
      duration: 3_500,
      position: 'top-right',
    })
    return
  }
  void invokeCommand('desktop_activity_show', {
    session,
    action: parsed.action,
    target,
  }).catch(() => undefined)
}
