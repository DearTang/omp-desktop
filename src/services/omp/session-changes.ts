/** 当前会话执行过的文件修改；与 Git 工作区状态相互独立。 */
import { isFileChangeTool, type ChatMessage, type ToolCallView } from './transcript'

export interface SessionFileChange {
  /** 相对所属根目录的路径；根目录见 root。 */
  path: string
  root: string
  kind: 'added' | 'modified'
  source: string
  count: number
  firstAt: number
  lastAt: number
  status: ToolCallView['status']
  toolCallId: string
}

export interface SessionChanges {
  changes: SessionFileChange[]
  /** 工具参数无法定位的修改调用数；不把 bash 命令猜成文件。 */
  unmatched: number
}

interface MutableChange extends SessionFileChange {}

type Root = { path: string }

const PATH_KEYS = ['path', 'file_path', 'filePath', 'filename', 'file']
const EDIT_PATH_KEYS = ['path', 'file_path', 'filePath']

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function normalizedRoot(root: string): string {
  return root.replaceAll('\\', '/').replace(/\/+$/, '')
}

/** 只接收明确授权的根目录；URL、glob、目录与越界路径不进入清单。 */
export function sessionFileTarget(raw: unknown, roots: readonly Root[]): { root: string; path: string } | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().replaceAll('\\', '/')
  if (!value || /[\\/]$/.test(raw.trim()) || value.includes('://') || value.startsWith('//') || value.startsWith('~/')) return null
  if (/[*?\[\]]/.test(value)) return null
  const absolute = /^(?:[A-Za-z]:\/|\/)/.test(value)
  const candidates = absolute ? roots : roots.slice(0, 1)
  const path = absolute ? value.replace(/\/+$/, '') : value.replace(/^\.\//, '').replace(/\/+$/, '')
  if (!path || path === '.') return null
  for (const root of candidates) {
    const home = normalizedRoot(root.path)
    if (!home) continue
    let relative: string
    if (absolute) {
      if (!path.toLowerCase().startsWith(`${home.toLowerCase()}/`)) continue
      relative = path.slice(home.length + 1)
    } else {
      if (path.startsWith('/')) return null
      relative = path
    }
    const parts = relative.split('/')
    if (parts.some((part) => !part || part === '.' || part === '..')) return null
    // Dockerfile 等文件可以没有扩展名；目录与文件的存在性由预览读取最终判定。
    return { root: home, path: parts.join('/') }
  }
  return null
}

function targetsOf(tool: ToolCallView, roots: readonly Root[]): Array<{ root: string; path: string }> {
  let args: Record<string, unknown> | null = null
  try {
    args = record(JSON.parse(tool.argsText))
  } catch {
    return []
  }
  if (!args || !isFileChangeTool(tool.name)) return []
  const out: Array<{ root: string; path: string }> = []
  const add = (value: unknown): void => {
    const target = sessionFileTarget(value, roots)
    if (target) out.push(target)
  }
  const patch = typeof args.patch === 'string' ? args.patch : typeof args.input === 'string' ? args.input : ''
  if (/apply_patch|str_replace_editor/i.test(tool.name) && patch) {
    // OpenAI apply_patch 的多文件形态：每个 Update/Add/Delete File 段独立计数。
    const sections = patch.split(/^(?=\*\*\* (?:Update|Add|Delete) File: )/m)
    if (sections.length > 1) {
      for (const section of sections) {
        const match = /^\*\*\* (Update|Add|Delete) File: (.+)$/m.exec(section)
        if (match) add(match[2]!.trim())
      }
      return out
    }
    // str_replace_editor 的 instance_id 形态：[Tool: str_replace_editor] 之后的首个参数。
    const instance = /\[Tool: str_replace_editor\]\s*\n\s*([^\n]+)/.exec(patch)
    if (instance) add(instance[1]!.trim())
  }
  const edits = Array.isArray(args.edits) ? args.edits : []
  for (const item of edits) {
    const edit = record(item)
    if (edit) for (const key of EDIT_PATH_KEYS) add(edit[key])
  }
  for (const key of PATH_KEYS) add(args[key])
  return out
}

function keyOf(change: { root: string; path: string }): string {
  return `${change.root}\0${change.path}`.toLowerCase()
}

/**
 * 从消息与实时工具卡提取清单。重复消息按 toolCallId + 终态去重，历史重载不累加次数。
 * shortcut: 只认结构化文件编辑工具，bash/终端里的间接写入不推断；需要时由 Git 差异补充。
 */
export function collectToolChanges(tools: readonly ToolCallView[], roots: readonly Root[], source = 'main'): SessionChanges {
  const changes = new Map<string, MutableChange>()
  let unmatched = 0
  for (const tool of tools) {
    if (tool.status === 'running' || !isFileChangeTool(tool.name)) continue
    const targets = targetsOf(tool, roots)
    if (!targets.length) {
      unmatched += 1
      continue
    }
    const at = tool.endedAt ?? tool.lastActivityAt ?? 0
    const unique = new Map(targets.map((target) => [keyOf(target), target]))
    for (const target of unique.values()) {
      const key = keyOf(target)
      const previous = changes.get(key)
      if (previous) {
        const latest = at >= previous.lastAt
        previous.count += 1
        previous.lastAt = Math.max(previous.lastAt, at)
        if (latest || !previous.toolCallId) {
          previous.status = tool.status
          previous.toolCallId = tool.id
        }
      } else {
        changes.set(key, {
          ...target,
          kind: tool.name.toLowerCase().includes('write') ? 'added' : 'modified',
          source,
          count: 1,
          firstAt: at,
          lastAt: at,
          status: tool.status,
          toolCallId: tool.id,
        })
      }
    }
  }
  return {
    changes: [...changes.values()].sort((a, b) => b.lastAt - a.lastAt || a.path.localeCompare(b.path)),
    unmatched,
  }
}

/** 从消息提取清单；调用方也可直接使用 collectToolChanges 处理转录账本。 */
export function collectSessionChanges(messages: readonly ChatMessage[], roots: readonly Root[]): SessionChanges {
  const changes = new Map<string, MutableChange>()
  let unmatched = 0
  for (const message of messages) {
    const result = collectToolChanges(message.tools, roots)
    unmatched += result.unmatched
    for (const item of result.changes) {
      const key = keyOf(item)
      const previous = changes.get(key)
      if (!previous) {
        changes.set(key, item)
        continue
      }
      previous.count += item.count
      previous.firstAt = Math.min(previous.firstAt, item.firstAt)
      const latest = item.lastAt >= previous.lastAt
      previous.lastAt = Math.max(previous.lastAt, item.lastAt)
      if (latest) {
        previous.status = item.status
        previous.toolCallId = item.toolCallId
      }
    }
  }
  return {
    changes: [...changes.values()].sort((a, b) => b.lastAt - a.lastAt || a.path.localeCompare(b.path)),
    unmatched,
  }
}

/** 子智能体的修改并入父会话清单；同路径同来源合并，不重复计数。 */
export function mergeSubagentChanges(main: SessionChanges, subagent: SessionChanges, label: string): SessionChanges {
  const changes = main.changes.map((change) => ({ ...change }))
  const index = new Map(changes.map((change, position) => [keyOf(change), position]))
  for (const item of subagent.changes) {
    const key = keyOf(item)
    const position = index.get(key)
    const source = `subagent:${label}`
    if (position === undefined) {
      index.set(key, changes.length)
      changes.push({ ...item, source })
    } else {
      const previous = changes[position]!
      previous.count += item.count
      previous.firstAt = Math.min(previous.firstAt, item.firstAt)
      const latest = item.lastAt >= previous.lastAt
      previous.lastAt = Math.max(previous.lastAt, item.lastAt)
      if (latest) previous.status = item.status
    }
  }
  return { changes, unmatched: main.unmatched + subagent.unmatched }
}
