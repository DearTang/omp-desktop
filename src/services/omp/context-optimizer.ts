/**
 * 上下文提示词优化：对一个上下文文件（AGENTS.md / RULES.md / …）生成逐条意见，
 * 用户逐条确认后再整份重生成。
 *
 * 两段输出（两次一次性 omp 会话，均 `--no-session` 不落盘）：
 * 1. 意见：把文件按段落拆开，逐段给出「建议改成什么 + 为什么」；
 * 2. 重写：只把已确认的段落交给模型，未确认段落要求逐字保留。
 *
 * 读侧把关全在此模块：模型输出不可信，`applyAdvice` 的段落合并必须由
 * `mergeConfirmed` 做逐字校验——模型顺手改未确认段落是最常见的失败形态。
 */
import { i18n } from '@/languages'
import { OmpSession } from './rpc-client'
import type { ChatMessage } from './transcript'

const POLL_INTERVAL_MS = 200
const OPTIMIZE_TIMEOUT_MS = 120_000
/** review 单次最多送多少段落给模型：意见输出随段落数线性膨胀，超过这个量开始稀释 */
const MAX_SECTIONS = 40

export interface ContextAdvice {
  /** 段落在其所在文件中的序号（0 起） */
  index: number
  /** 原文（逐字，用于定位与校验） */
  original: string
  /** 建议改成的文本 */
  suggestion: string
  /** 为什么改 */
  rationale: string
}

/** 用户对一条意见的处置 */
export interface AdviceDecision {
  index: number
  /** 被确认的段落正文（确认时取当时的 suggestion，可能被用户改写） */
  suggestion: string
  accepted: boolean
  /** 驳回时填写的修改意见：作为下一轮重生成的输入 */
  feedback?: string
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

/**
 * 把文件拆成「段落块」：以空行分隔，且标题行与其后的正文属于同一块。
 * 拆块而不是按行，是因为标题脱离正文后模型无从判断上下文。
 *
 * **不做任何截断**：rewriteContext 的本地拼接与 verifyUnconfirmed 都以这里的
 * 输出为全量依据——截断会让长文件 41 段以后的内容在写盘时被静默丢掉。
 * 长度限制只加在 reviewContext 的模型输入侧。
 */
export function splitSections(content: string): string[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const sections: string[] = []
  let current: string[] = []
  const flush = (): void => {
    const text = current.join('\n').trim()
    if (text) sections.push(text)
    current = []
  }
  for (const line of lines) {
    if (!line.trim()) {
      flush()
      continue
    }
    current.push(line)
  }
  flush()
  return sections
}

/** 剥掉模型爱加的代码围栏并取出第一个 JSON 数组 */
function parseJsonArray(text: string): unknown[] | null {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  const body = fenced ? fenced[1] : trimmed
  const start = body.indexOf('[')
  const end = body.lastIndexOf(']')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(body.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function localeIsZh(): boolean {
  return String(i18n.global.locale.value).startsWith('zh')
}

function adviceInstruction(sections: string[]): string {
  const payload = sections.map((text, index) => ({ index, text }))
  const zh = localeIsZh()
  return zh
    ? [
        '你在审查一份给编码 agent 的常驻上下文提示词（AGENTS.md 一类的指令文件）。',
        '逐段给出改进意见：更具体、可执行、去掉空话与重复；不改变原意，不新增没依据的要求。',
        '只输出 JSON 数组，不要解释文字或代码围栏。',
        '每条形如 {"index":<输入里的序号>,"suggestion":"改写后的段落全文","rationale":"为什么改"}',
        '规则：suggestion 必须是完整段落（含原有标题行）；没有改进空间的段落不要输出；每条 index 必须存在于输入。',
        '---',
        '段落：',
        JSON.stringify(payload, null, 1),
      ].join('\n')
    : [
        'You are reviewing standing context instructions for a coding agent (AGENTS.md-style files).',
        'For each paragraph, propose an improvement: more concrete and actionable, dropping vague filler and duplication. Preserve meaning; do not invent requirements.',
        'Output a JSON array only — no prose, no fences.',
        'Each item: {"index":<from the input>,"suggestion":"the full rewritten paragraph","rationale":"why"}',
        'Rules: suggestion is a complete paragraph (keep its heading line); omit paragraphs with no improvement; every index must exist in the input.',
        '---',
        'Paragraphs:',
        JSON.stringify(payload, null, 1),
      ].join('\n')
}

function rewriteInstruction(
  sections: string[],
  accepted: Array<{ index: number; suggestion: string }>,
): string {
  const payload = sections.map((text, index) => {
    const hit = accepted.find((item) => item.index === index)
    return hit
      ? { index, text, replaceWith: hit.suggestion }
      : { index, text, replaceWith: null }
  })
  const zh = localeIsZh()
  return zh
    ? [
        '把下面这份上下文提示词整份重新输出。',
        'replaceWith 非 null 的段落用它替换；replaceWith 为 null 的段落必须逐字保留原文，一个字都不能改。',
        '保留原有的段落顺序、空行与小节标题；只输出文件正文，不要代码围栏、不要解释。',
        '---',
        JSON.stringify(payload, null, 1),
      ].join('\n')
    : [
        'Rewrite the whole context instruction file below.',
        'Paragraphs with a non-null replaceWith use it; paragraphs with null replaceWith must be kept verbatim — not a single character changed.',
        'Keep the original paragraph order, blank lines, and headings. Output the file body only: no fences, no prose.',
        '---',
        JSON.stringify(payload, null, 1),
      ].join('\n')
}

/** 起一次性会话并把指令跑完，返回最后一条 assistant 文本 */
async function runOnce(instruction: string, cwd: string | undefined): Promise<string> {
  const session = new OmpSession(`ctx-opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const deadline = Date.now() + OPTIMIZE_TIMEOUT_MS
  try {
    await session.start({
      cwd: cwd?.trim() || '.',
      thinking: 'minimal',
      cliFlags: ['--no-session', '--no-title'],
    })
    await session.prompt(instruction)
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
    if (!completed) throw new Error(i18n.global.t('omp.contextOptimizeTimeout'))
    return lastAssistantOf(session)?.text ?? ''
  } finally {
    session.dispose()
  }
}

/**
 * 生成逐条优化意见。返回空数组表示「这份文件没有可改进之处」。
 * 模型给不出任何合格的段落时返回空数组，而不是抛错——文件本来就可能已经很好。
 */
export async function reviewContext(
  content: string,
  options: { cwd?: string; feedback?: Record<number, string> } = {},
): Promise<ContextAdvice[]> {
  const sections = splitSections(content)
  if (!sections.length) return []
  // 只审前 N 段：意见输出随段落数线性膨胀，超过这个量模型开始稀释。
  // 明确告诉模型范围，别让它对看不见的段落编意见
  // 挂接行不进模型视野：见 splitImportLine 注释
  const { body } = splitImportLine(sections)
  // body 序号 -> 原文序号：模型只看到 body，回吐的序号要翻译回原文
  const indexToOriginal = bodyIndexToOriginal(sections)
  const base = adviceInstruction(body.slice(0, MAX_SECTIONS))
  // 驳回意见：只对上一轮被驳回的段落追加要求，不重跑整份
  const feedbackLines = Object.entries(options.feedback ?? {})
    .map(([index, note]) => `段落 ${index} 的上轮意见被驳回，用户要求：${note}`)
    .join('\n')
  const instruction = feedbackLines
    ? `${base}\n\n${localeIsZh() ? '补充要求：' : 'Additional requirements:'}\n${feedbackLines}`
    : base

  const answer = await runOnce(instruction, options.cwd)
  const parsed = parseJsonArray(answer)
  if (!parsed) throw new Error(i18n.global.t('omp.contextOptimizeInvalid'))

  const out: ContextAdvice[] = []
  for (const raw of parsed) {
    const item = raw as Partial<ContextAdvice>
    const index = typeof item.index === 'number' ? item.index : -1
    // 序号按送进模型的 body 解释，回吐时要映射回原文序号，
    // 否则用户确认的就是另一段
    if (index < 0 || index >= body.length) continue
    if (typeof item.suggestion !== 'string' || !item.suggestion.trim()) continue
    const originalIndex = indexToOriginal.get(index) ?? index
    out.push({
      index: originalIndex,
      original: sections[originalIndex],
      suggestion: item.suggestion.trim(),
      rationale: typeof item.rationale === 'string' ? item.rationale.trim() : '',
    })
  }
  return out
}

/**
 * `@AGENTS.evolved.md` / `@.omp/AGENTS.evolved.md` 挂接行：自进化专属文件靠它进入上下文，
 * 但它对模型只是「一行没信息量的 @路径」，而提示词又要求「去掉空话与重复」——
 * 不豁免的话模型会删它、改它或并进段落，届时全部自进化规则静默失效。
 */
/** 是否是挂接行（整行 trim 后精确相等，与 Rust 侧同口径） */
export function isImportLine(section: string): boolean {
  const trimmed = section.trim()
  return trimmed === '@AGENTS.evolved.md' || trimmed === '@.omp/AGENTS.evolved.md'
}

/**
 * 把挂接行从段落列表里摘出来，返回「可交给模型的段落 + 挂接行原值」。
 * 空串表示没有挂接行（此时优化的是别种上下文文件，或 AGENTS.md 还没挂接）。
 */
export function splitImportLine(sections: string[]): { body: string[]; importLine: string } {
  let importLine = ''
  const body = sections.filter((section) => {
    if (importLine || !isImportLine(section)) return true
    importLine = section
    return false
  })
  return { body, importLine }
}

/** body 序号 -> 原文序号：模型只看到 body，确认项要翻译回原文定位 */
export function bodyIndexToOriginal(sections: string[]): Map<number, number> {
  const { body } = splitImportLine(sections)
  const map = new Map<number, number>()
  sections.forEach((section, index) => {
    if (isImportLine(section)) return
    const at = body.indexOf(section)
    if (at >= 0) map.set(at, index)
  })
  return map
}

/** 段落级一致性：未确认段落在新正文里必须原样存在 */
export function verifyUnconfirmed(
  sections: string[],
  accepted: Array<{ index: number; suggestion: string }>,
  next: string,
): string | null {
  // 必须整段精确比对，不能用 `includes`：未确认段 `## B` 是 `## B changed` 的子串，
  // 子串判定会把「模型改写了一个字」当成没改动。
  const produced = splitSections(next)
  for (let index = 0; index < sections.length; index += 1) {
    if (accepted.some((item) => item.index === index)) continue
    if (!produced.includes(sections[index])) {
      return `模型改动了未确认的段落（第 ${index + 1} 段）`
    }
  }
  return null
}

/**
 * 应用已确认的意见：只替换确认段落，其余逐字保留。
 *
 * 先让模型整份重写，再用 `verifyUnconfirmed` 校验；不通过就退回本地拼接——
 * 本地拼接 100% 保真，只是可能不如模型重写得通顺。宁可保守也不写坏用户文件。
 */
export async function rewriteContext(
  content: string,
  decisions: AdviceDecision[],
  options: { cwd?: string } = {},
): Promise<{ content: string; usedModel: boolean }> {
  const sections = splitSections(content)
  // 挂接行不参与改写：模型既看不到它，也无从确认它，写回时按原样拼回
  const { body, importLine } = splitImportLine(sections)
  // 原文序号 -> body 序号；只保留落在 body 内的确认项（模型按 body 序号解释）
  const originalToBody = new Map<number, number>()
  for (const [bodyIndex, originalIndex] of bodyIndexToOriginal(sections)) {
    originalToBody.set(originalIndex, bodyIndex)
  }
  const accepted = decisions
    .filter((item) => item.accepted && item.suggestion.trim())
    .map((item) => ({ index: item.index, suggestion: item.suggestion.trim() }))
    .flatMap((item) => {
      const mapped = originalToBody.get(item.index)
      return typeof mapped === 'number'
        ? [{ index: mapped, suggestion: item.suggestion }]
        : []
    })

  if (!accepted.length) return { content, usedModel: false }

  const localMerge = (): string => {
    const parts = body.map((text, index) => {
      const hit = accepted.find((item) => item.index === index)
      return hit ? hit.suggestion : text
    })
    const merged = `${parts.join('\n\n')}\n`
    return importLine ? `${merged.trimEnd()}\n\n${importLine}\n` : merged
  }

  if (!body.length) return { content: localMerge(), usedModel: false }

  try {
    const answer = await runOnce(rewriteInstruction(body, accepted), options.cwd)
    const modelBody = answer.trim().replace(/^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/, '$1').trim()
    if (modelBody && verifyUnconfirmed(body, accepted, modelBody) === null) {
      const merged = `${modelBody.trimEnd()}\n`
      return {
        content: importLine ? `${merged.trimEnd()}\n\n${importLine}\n` : merged,
        usedModel: true,
      }
    }
  } catch {
    // 模型失败不该阻塞用户：退回本地拼接
  }
  return { content: localMerge(), usedModel: false }
}
