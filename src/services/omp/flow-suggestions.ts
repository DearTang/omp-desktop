/**
 * 流程沉淀候选：从「重复做过的事」里找值得固化的任务。
 *
 * 只做确定性统计，不做语义聚类：
 * - 重复提问：归一化后的提问指纹跨天出现 ≥3 次；
 * - 重复工作流：同名工作流手动运行 ≥3 次。
 * 候选只进面板列表，不弹窗、不自动写盘。
 */

export interface PromptSuggestionInput {
  text: string
  timestamp: number
  sessionId: string
}

export interface PromptSuggestion {
  /** 去重键（前缀 prompt:） */
  fingerprint: string
  /** 最近一次原文（截断） */
  sample: string
  count: number
  days: number
  sessions: number
  lastAt: number
}

export interface WorkflowRunInput {
  workflowName: string
  updatedAt?: string
}

export interface WorkflowSuggestion {
  fingerprint: string
  name: string
  count: number
  lastAt: number
}

const QUOTE_PATTERN = /"[^"]*"|'[^']*'/g
const PATH_PATTERN = /(?:[A-Za-z]:)?[\\/][^\s"'`]+/g
const NUMBER_PATTERN = /\d+/g
const PUNCT_PATTERN = /[^\p{L}\p{N}\s]/gu

/** 提问归一化：引号内容、路径、数字、标点全部抹掉，只留「问题骨架」 */
export function normalizePromptForFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(QUOTE_PATTERN, ' ')
    .replace(PATH_PATTERN, ' ')
    .replace(NUMBER_PATTERN, ' ')
    .replace(PUNCT_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 提问指纹：骨架前 60 个字符。
 * 截断是刻意的——后半段通常是本次的具体要求（文件名、参数），
 * 并进指纹反而会把「同一个模板」拆成很多条。
 */
export function promptFingerprint(text: string): string {
  const normalized = normalizePromptForFingerprint(text)
  return Array.from(normalized).slice(0, 60).join('')
}

function localDay(timestamp: number): string {
  const date = new Date(timestamp)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

export function buildPromptSuggestions(
  entries: PromptSuggestionInput[],
  options: { minCount?: number; minDays?: number; minChars?: number } = {},
): PromptSuggestion[] {
  const minCount = options.minCount ?? 3
  const minDays = options.minDays ?? 2
  const minChars = options.minChars ?? 6

  const groups = new Map<string, PromptSuggestionInput[]>()
  for (const entry of entries) {
    const fingerprint = promptFingerprint(entry.text)
    if (Array.from(fingerprint.replace(/\s/g, '')).length < minChars) continue
    const list = groups.get(fingerprint)
    if (list) list.push(entry)
    else groups.set(fingerprint, [entry])
  }

  const suggestions: PromptSuggestion[] = []
  for (const [fingerprint, list] of groups) {
    if (list.length < minCount) continue
    const days = new Set(list.map((entry) => localDay(entry.timestamp))).size
    if (days < minDays) continue
    const latest = list.reduce((acc, entry) => (entry.timestamp > acc.timestamp ? entry : acc), list[0])
    suggestions.push({
      fingerprint: `prompt:${fingerprint}`,
      sample: latest.text.slice(0, 120),
      count: list.length,
      days,
      sessions: new Set(list.map((entry) => entry.sessionId)).size,
      lastAt: latest.timestamp,
    })
  }

  return suggestions.sort((a, b) => b.count - a.count).slice(0, 20)
}

export function buildWorkflowSuggestions(runs: WorkflowRunInput[], minRuns = 3): WorkflowSuggestion[] {
  const groups = new Map<string, { count: number; lastAt: number }>()
  for (const run of runs) {
    const name = run.workflowName?.trim()
    if (!name) continue
    const at = run.updatedAt ? Date.parse(run.updatedAt) || 0 : 0
    const current = groups.get(name) ?? { count: 0, lastAt: 0 }
    current.count += 1
    current.lastAt = Math.max(current.lastAt, at)
    groups.set(name, current)
  }

  return [...groups.entries()]
    .filter(([, value]) => value.count >= minRuns)
    .map(([name, value]) => ({
      fingerprint: `workflow:${name}`,
      name,
      count: value.count,
      lastAt: value.lastAt,
    }))
    .sort((a, b) => b.count - a.count)
}
