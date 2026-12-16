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

/** omp 19.5+ 编辑载荷的方言识别（对齐 `@oh-my-pi/pi-utils/edit-input-paths`） */
type EditInputDialect = 'sloppy' | 'historical_sloppy' | 'apply_patch' | 'hashline'

const SLOPPY_START = /^(?:[ \t]*\r?\n)*@@:(?:begin(?=\r?\n|$)|open(?= |\r?\n|$))/
const STARRED_START =
  /^(?:[ \t]*\r?\n)*(?:\*{3}[ \t]+Begin Patch[ \t]*\r?\n(?:[ \t]*\r?\n)*)?\*{3}[ \t]+(Edit|Add|Update|Delete)[ \t]+File:/i
// 对齐 omp tools/hashline-format.ts：文件头必须带 4 位十六进制 #TAG，操作行匹配行号或 REM/MV，
// 防止普通 INI/HTTP 文本（如 `[api]\nPUT /users`）被误判成 hashline 文件编辑。
const HASHLINE_HEADER = /^\[([^\[\]\r\n]+?)#[0-9A-Fa-f]{4}\]$/
const HASHLINE_OP = /^(?:(?:PUT|CUT)\s+\d+|REM$|MV\s+\S)/

function decodeQuotedPath(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'string' && parsed !== '' ? parsed : undefined
    } catch {
      return undefined
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1) || undefined
  }
  return trimmed
}

/**
 * sloppy 载荷的终止行。`@@:end` 只出现在 19.7.0 之前的历史会话里（新版 edit 已拒绝该
 * 标记），`*** End Patch` 是 19.7.0 起允许的收尾行；终止行之后的内容不属于本次编辑，
 * 不能被计成新增行，也不能再从里面提取目标路径。
 */
const SLOPPY_TERMINATORS: Record<string, true> = { '@@:end': true, '*** End Patch': true }

function sloppyOpenPath(line: string): string | undefined {
  if (!line.startsWith('@@:open ')) return undefined
  const raw = line.slice(8).trim()
  return /(?:^|\s)all$/i.test(raw) ? undefined : decodeQuotedPath(raw)
}

function detectEditInputDialect(input: string): EditInputDialect | undefined {
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input
  if (SLOPPY_START.test(text)) return 'sloppy'
  const starred = STARRED_START.exec(text)
  if (starred) return starred[1]!.toLowerCase() === 'edit' ? 'historical_sloppy' : 'apply_patch'
  const lines = text.split('\n')
  const firstNonEmpty = lines.find((line) => line.trim().length > 0)?.replace(/\r$/, '').trimEnd()
  if (firstNonEmpty && HASHLINE_HEADER.test(firstNonEmpty) && lines.some((line) => HASHLINE_OP.test(line.trim()))) {
    return 'hashline'
  }
  return undefined
}

/**
 * 从自由格式编辑载荷（sloppy / historical_sloppy / apply_patch / hashline）提取目标路径。
 * 首个文件头决定方言，避免正文中转义或示例标记被误当成目标路径。
 */
export function extractEditInputPaths(input: string): string[] {
  if (!input) return []
  const text = input.startsWith('\uFEFF') ? input.slice(1) : input
  const dialect = detectEditInputDialect(text)
  if (!dialect) return []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (value: string | undefined): void => {
    if (!value || seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  if (dialect === 'sloppy') {
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      if (Object.hasOwn(SLOPPY_TERMINATORS, line.trimEnd())) break
      if (line.startsWith('@@:open ')) push(sloppyOpenPath(line))
    }
    return out
  }
  if (dialect === 'historical_sloppy') {
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      const match = /^\*{3}[ \t]+Edit[ \t]+File:[ \t]*(.+)$/i.exec(line)
      if (match) push(decodeQuotedPath(match[1]!.trim().replace(/\s+all$/i, '')))
    }
    return out
  }
  if (dialect === 'apply_patch') {
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      const match = /^\*{3}[ \t]+(?:(?:Add|Update|Delete)[ \t]+File:|Move[ \t]+to:)[ \t]*(.+)$/i.exec(line)
      if (match) push(decodeQuotedPath(match[1]!))
    }
    return out
  }
  // hashline: `[path#tag]` 或 `[path]` 后跟 `MV dest`
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trimEnd()
    const header = HASHLINE_HEADER.exec(line)
    if (header) {
      push(decodeQuotedPath(header[1]!))
      continue
    }
    const trimmed = line.trim()
    if (trimmed.startsWith('MV ')) push(decodeQuotedPath(trimmed.slice(3)))
  }
  return out
}

/** 统计 sloppy 载荷中替换 / 插入操作体（@@:rep / @@:repn / @@:before / @@:after）的新增行数。 */
export function countSloppyAddedLines(input: string): number {
  if (!input) return 0
  const text = (input.startsWith('\uFEFF') ? input.slice(1) : input).replace(/\r?\n$/, '')
  if (detectEditInputDialect(text) !== 'sloppy') return 0
  let inAdded = false
  let count = 0
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (Object.hasOwn(SLOPPY_TERMINATORS, line.trimEnd())) break
    if (/^@@:(?:rep|repn|before|after)$/.test(line)) {
      inAdded = true
      continue
    }
    if (line.startsWith('@@:')) {
      inAdded = false
      continue
    }
    if (inAdded) count += 1
  }
  return count
}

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
  // 显式结构化路径优先：避免工具同时传 path 与文本参数时被正文里的标记反客为主。
  const edits = Array.isArray(args.edits) ? args.edits : []
  for (const item of edits) {
    const edit = record(item)
    if (edit) for (const key of EDIT_PATH_KEYS) add(edit[key])
  }
  for (const key of PATH_KEYS) add(args[key])
  if (out.length > 0) return out
  const patch = typeof args.patch === 'string' ? args.patch : typeof args.input === 'string' ? args.input : ''
  if (patch) {
    // omp 19.5 默认编辑模式为 sloppy（edit 工具仅传 input），同时兼容 apply_patch / hashline。
    const extracted = extractEditInputPaths(patch)
    if (extracted.length > 0) {
      for (const file of extracted) add(file)
      return out
    }
    // str_replace_editor 的 instance_id 形态：[Tool: str_replace_editor] 之后的首个参数。
    if (/str_replace_editor/i.test(tool.name)) {
      const instance = /\[Tool: str_replace_editor\]\s*\n\s*([^\n]+)/.exec(patch)
      if (instance) add(instance[1]!.trim())
    }
  }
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
