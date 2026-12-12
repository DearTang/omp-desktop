/**
 * 演化蒸馏：把「重复失败的命令」证据蒸馏成候选规则文本。
 *
 * 生命周期与 `prompt-optimizer.ts` 同构（一次性 omp RPC 会话，`--no-session`
 * 不落盘 → 不会被 `evolution_scan` 采集回来污染自身）。区别：
 * - 输入是结构化候选证据，不是原始文本；
 * - 输出必须是 JSON 数组，逐条读侧校验后才交给 Rust 落库。
 *
 * 设计依据 `docs/agent-evolution.md` §5。
 */
import { i18n } from '@/languages'
import { listContextFiles } from '@/api/omp/commands'
import { OmpSession } from './rpc-client'
import type { ChatMessage } from './transcript'
import type { EvolutionCandidate, EvolutionSuggestion, OmpContextFile } from '@/api/omp/types'

const POLL_INTERVAL_MS = 200
const DISTILL_TIMEOUT_MS = 120_000
/** 一次最多送多少条候选：证据越多输出越长，超过这个量模型会开始稀释 */
const MAX_CANDIDATES = 12
/** 语义去重时带给模型的已有规则上限：控成本，防止超大文件撑爆提示词 */
const MAX_EXISTING_RULES = 60
const MAX_EXISTING_CHARS = 4000

// 候选与建议的类型统一从 `@/api/omp/types` 取（与 Rust 侧字段一一对应），
// 此处只声明本模块的入参契约。
export interface DistillOptions {
  cwd?: string
  model?: string
  /** 已有规则行（仅用于语义去重）；省略时自动读取用户/项目 AGENTS(.evolved).md */
  existingRules?: string[]
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function lastAssistantOf(session: OmpSession): ChatMessage | undefined {
  for (let index = session.state.messages.length - 1; index >= 0; index -= 1) {
    const message = session.state.messages[index]
    if (message.role === 'assistant') return message
  }
  return undefined
}

/** 剥掉模型爱加的代码围栏：契约要求纯 JSON，但围栏是最常见的偏差 */
export function unwrapJson(text: string): string {
  const trimmed = text.trim()
  const fence = /^```(?:json)?\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  return (fence ? fence[1] : trimmed).trim()
}

/** 找出第一个完整 JSON 数组：模型常在前后加解释文字 */
export function extractJsonArray(text: string): unknown | null {
  const start = text.indexOf('[')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** 从上下文文件正文里提取精简的规则条目（去重、限条数与总字符，用于蒸馏语义去重） */
export function extractRuleLines(contents: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  let totalChars = 0
  for (const content of contents) {
    for (const raw of content.split(/\r?\n/)) {
      const trimmed = raw.trim()
      if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ')) continue
      const rule = trimmed.slice(2).trim()
      if (!rule) continue
      const key = rule.toLowerCase()
      if (seen.has(key)) continue
      if (out.length >= MAX_EXISTING_RULES || totalChars + rule.length > MAX_EXISTING_CHARS) {
        return out
      }
      seen.add(key)
      out.push(`- ${rule}`)
      totalChars += rule.length
    }
  }
  return out
}

function contextRulePriority(entry: { kind: string; scope: string }): number {
  if (entry.kind === 'evolved' && entry.scope === 'user') return 0
  if (entry.kind === 'evolved' && entry.scope === 'project') return 1
  if (entry.kind === 'agents' && entry.scope === 'user') return 2
  return 3
}

/**
 * 按优先级从上下文文件列表提取已有规则：
 * `evolved`（用户级 → 项目级）永远排在手写 `agents` 之前，避免项目说明的长文档列表吃满截断配额把自进化规则挤掉。
 */
export function extractRulesFromContextFiles(
  entries: ReadonlyArray<Pick<OmpContextFile, 'kind' | 'scope' | 'exists' | 'readable' | 'content'>>,
): string[] {
  const ordered = entries
    .filter(
      (entry) =>
        entry.exists && entry.readable && (entry.kind === 'evolved' || entry.kind === 'agents'),
    )
    .slice()
    .sort((a, b) => contextRulePriority(a) - contextRulePriority(b))
  return extractRuleLines(ordered.map((entry) => entry.content))
}

async function loadExistingRules(cwd?: string): Promise<string[]> {
  try {
    const entries = await listContextFiles(cwd)
    return extractRulesFromContextFiles(entries)
  } catch {
    // 读取失败绝不阻断蒸馏：降级为仅靠后端精确去重
    return []
  }
}

export function buildInstruction(
  candidates: EvolutionCandidate[],
  existingRules: string[] = [],
): string {
  const payload = candidates.map((item) => ({
    fp: item.fp,
    category: item.issueCategory || 'session_habit',
    occurrences: item.occurrences,
    sessions: item.sessions,
    days: item.days,
    repoCount: item.cwds?.length ?? 0,
    samples: item.samples.slice(0, 2).map((sample) => ({
      cmd: sample.cmd,
      err: sample.err,
      ...(sample.recoveryCmd ? { recoveryCmd: sample.recoveryCmd } : {}),
    })),
  }))
  const { instructions, scopeRule, anchorRule, dedupeHeader } = distillationPrompt()
  const parts = [instructions, scopeRule, anchorRule]
  if (existingRules.length > 0) {
    parts.push('---', dedupeHeader, existingRules.join('\n'))
  }
  parts.push('---', '候选证据（JSON）：', JSON.stringify(payload, null, 1))
  return parts.join('\n\n')
}

type DistillPromptText = {
  instructions: string
  scopeRule: string
  anchorRule: string
  dedupeHeader: string
}

/** 输出契约随界面语言：规则正文用目标语言写更符合用户阅读的 AGENTS.md */
function distillationPrompt(): DistillPromptText {
  const locale = i18n.global.locale.value as string
  const zh = locale.startsWith('zh')
  return zh
    ? {
        instructions:
          '你在把「反复出现的工具失败」整理成给编码 agent 的常驻规则。\n只输出 JSON 数组，不要任何解释文字或代码围栏；若所有候选都已被已有规则覆盖或不值得固化，输出空数组 []。',
        scopeRule:
          '每条形如 {"fp":"<候选里存在的指纹>","scope":"user|project","anchor":"## 小节标题","text":"一行规则","rationale":"依据"}\n' +
          '规则：text 不超过 200 字符、不超过 2 行；必须含具体命令或明确禁令，不得使用「注意/尽量/建议/考虑/最好」这类空话；样本含 recoveryCmd 时优先采纳其中已验证成功的替代写法；只能新增一行，禁止整体重写或改写已有规则；每条必须引用输入里存在的 fp。',
        anchorRule:
          'scope：跨项目恒真的环境事实（或 repoCount > 1）用 user；仅与单一仓库相关的用 project。\n' +
          'anchor：填已存在的二级标题（如 "## Shell 与命令执行"）；文件里没有合适小节就填空串。',
        dedupeHeader:
          '已有规则（仅用于语义去重）：如果某条候选对应的问题已被下列任意规则覆盖，直接跳过不要再生成同义或换壳规则；禁止改写或删除已有规则。',
      }
    : {
        instructions:
          'Turn repeated tool failures into standing rules for a coding agent.\nOutput a JSON array only — no prose, no code fences; output [] if every candidate is already covered or not worth saving.',
        scopeRule:
          'Each item: {"fp":"<from the candidates>","scope":"user|project","anchor":"## Heading","text":"one-line rule","rationale":"why"}\n' +
          'Rules: text ≤200 chars and ≤2 lines; must name a concrete command or an explicit prohibition; never use vague hedges; when recoveryCmd is present, prefer that verified recovery command as the replacement; add one line only and never rewrite existing rules; every fp must exist in the input.',
        anchorRule:
          'scope: "user" for facts true across projects (or when repoCount > 1), "project" for single-repo rules.\n' +
          'anchor: an existing "## " heading, or an empty string when none fits.',
        dedupeHeader:
          'Existing rules (semantic deduplication only): skip any candidate already covered by the rules below instead of paraphrasing it; never modify or delete existing rules.',
      }
}

/** 把模型输出的任意结构收敛到白名单字段。导出以便单测直接覆盖读侧把关。
 *
 * `fp` **一律取候选**、不采信模型输出：调用方已按 fp 找到 candidate，
 * 模型再编一个别的指纹只会让 Rust 侧「指纹必须在候选集内」永远失败。
 * 证据只取当前候选最多 3 条，不采信模型编造的样本。
 */
export function toSuggestion(
  raw: unknown,
  candidate: EvolutionCandidate,
): EvolutionSuggestion | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<EvolutionSuggestion>
  if (typeof item.text !== 'string' || !item.text.trim()) return null
  const fp = candidate.fp
  const scope = item.scope === 'project' ? 'project' : 'user'
  // 目标文件由后端定死为自进化专属文件，这里同步成实际落点，
  // 免得草稿卡片显示 AGENTS.md 而真正的写入目标是 AGENTS.evolved.md
  const kind = 'evolved'
  const anchor = typeof item.anchor === 'string' ? item.anchor.trim() : ''
  return {
    // 同一指纹可能同时产出「用户级」与「项目级」两条，
    // id 必须带上作用域，否则后者会被前者的去重挡掉
    id: `evo-${scope}-${kind}-${fp.replace(/[^\w-]/g, '-')}`,
    fp,
    scope,
    kind,
    anchor,
    text: item.text.trim(),
    rationale: typeof item.rationale === 'string' ? item.rationale.trim() : '',
    status: 'proposed',
    createdAt: 0,
    appliedAt: 0,
    targetPath: '',
    lineNo: 0,
    evidence: candidate.samples.slice(0, 3),
    appliedAppBuild: '',
    appliedOmpVersion: '',
  }
}

/**
 * 蒸馏候选证据为规则草案。返回空数组表示「没有值得固化的」（模型自己说不行，
 * 或输出不可解析）——调用方据此提示用户，不做任何写盘。
 */
export async function distillCandidates(
  candidates: EvolutionCandidate[],
  options: DistillOptions = {},
): Promise<EvolutionSuggestion[]> {
  const input = candidates.slice(0, MAX_CANDIDATES)
  if (!input.length) return []

  const existingRules = options.existingRules ?? (await loadExistingRules(options.cwd))
  const session = new OmpSession(`evo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const deadline = Date.now() + DISTILL_TIMEOUT_MS
  try {
    await session.start({
      cwd: options.cwd?.trim() || '.',
      model: options.model || undefined,
      thinking: 'minimal',
      cliFlags: ['--no-session', '--no-title'],
    })
    await session.prompt(buildInstruction(input, existingRules))

    let sawStreaming = false
    let completed = false
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS)
      const last = lastAssistantOf(session)
      if (session.state.status.streaming) {
        sawStreaming = true
        continue
      }
      if (sawStreaming || (last && !last.streaming && last.text.trim())) {
        completed = true
        break
      }
      if (session.state.status.exited) break
    }
    if (!completed) throw new Error(i18n.global.t('omp.evolutionDistillTimeout'))

    const parsed = extractJsonArray(unwrapJson(lastAssistantOf(session)?.text ?? ''))
    if (!Array.isArray(parsed)) throw new Error(i18n.global.t('omp.evolutionDistillInvalid'))
    const byFp = new Map(input.map((item) => [item.fp, item]))
    const out: EvolutionSuggestion[] = []
    for (const raw of parsed) {
      const fp = (raw as Partial<EvolutionSuggestion>)?.fp
      const candidate = typeof fp === 'string' ? byFp.get(fp) : undefined
      if (!candidate) continue // 防幻觉：fp 不在输入里就丢
      const suggestion = toSuggestion(raw, candidate)
      if (suggestion) out.push(suggestion)
    }
    return out
  } finally {
    session.dispose()
  }
}
