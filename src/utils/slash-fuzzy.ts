/**
 * 斜杠命令模糊匹配。
 *
 * 原来只有前缀匹配（`name.startsWith(token)`），技能名是 kebab-case 的长串，
 * 想找 `build-incremental-workflow` 必须从 `buil` 一路顺着敲，等于要背名字。
 * 这里改成「词元 + 子序列」打分：查询按分隔符切词元，逐个词元在名称/别名/描述里
 * 找最优落点，取分最高的结果决定排名，全都不命中才过滤掉。
 *
 * 三条约束：
 * - 纯前缀命中必须仍然排第一（`/compact` 不能被某个技能的模糊命中挤掉），
 *   所以分档而不是加权求和；分数相同时按 omp 上报顺序，和 sortBySource 同一口径。
 * - 单字符词元只认段首与分隔符后：否则敲 `b` 会命中所有名字里带 b 的命令。
 * - 菜单只渲染命令名数组，命中区间挂在命令上（可选字段），不改调用方的 props 形状。
 */
import type { OmpSlashCommand } from '@/api/omp/types'

/** 命中区间 [start, end)，相对被匹配的文本 */
export type MatchRange = readonly [start: number, end: number]

/**
 * 命中项。`nameRanges` 取可选字段：菜单的 props 仍可传裸 `OmpSlashCommand[]`
 * （现存调用方与测试都是这么传的），高亮缺席时退化成整段不高亮。
 */
export interface SlashCommandHit extends OmpSlashCommand {
  /** 名称上的命中区间；命中来自别名/描述时为空 */
  nameRanges?: MatchRange[]
}

/* ── 分档：同一档内再按位置与紧凑度微调 ── */
const TIER_EXACT = 1000
const TIER_PREFIX = 900
const TIER_BOUNDARY = 850
const TIER_SUBSTRING = 800
const TIER_SUBSEQUENCE = 600
/** 起始位置惩罚上限：同样命中，起得越靠后分越低 */
const POSITION_PENALTY_MAX = 40
/** 子序列紧凑度加成上限：跳得越少分越高 */
const COMPACTNESS_BONUS_MAX = 60
/** 字段权重：名称 > 别名 > 描述 */
const ALIAS_WEIGHT = 0.95
const DESCRIPTION_WEIGHT = 0.55
/** 名称越长越不「精确」，同分时短名在前 */
const NAME_LENGTH_PENALTY = 0.5

/** 视为词边界的前一个字符（词首与分隔符之后） */
const BOUNDARY_CHARS = new Set([' ', '-', '_', ':', '.', '/', ',', '\\', '@', '+', '#'])

/** 查询切词元：`- _ : . /` 等分隔符断词，中文与连续字母数字整段保留 */
export function tokenizeQuery(query: string): string[] {
  return query
    .split(/[\s\-_:./,|\\@+#]+/)
    .filter(Boolean)
    .map((term) => term.toLowerCase())
}

function isBoundary(text: string, index: number): boolean {
  return index === 0 || BOUNDARY_CHARS.has(text[index - 1] ?? '')
}

interface TermMatch {
  score: number
  range: MatchRange
}

/** 连续出现的所有落点里取最优：先看是否在边界上，再看是否靠前 */
function bestContiguous(term: string, haystack: string): TermMatch | null {
  let best: TermMatch | null = null
  for (let from = 0; ; ) {
    const at = haystack.indexOf(term, from)
    if (at < 0) break
    from = at + 1
    // 单字符只认边界，否则 `b` 命中一切含 b 的名字
    if (term.length === 1 && !isBoundary(haystack, at)) continue
    const tier =
      at === 0 ? TIER_PREFIX : isBoundary(haystack, at) ? TIER_BOUNDARY : TIER_SUBSTRING
    const score = tier - (at / haystack.length) * POSITION_PENALTY_MAX
    if (!best || score > best.score) best = { score, range: [at, at + term.length] }
  }
  return best
}

/** 首次贪心子序列落点（连续落点已被 bestContiguous 处理，这里只兜跳着匹配） */
function firstSubsequence(term: string, haystack: string): MatchRange | null {
  let at = haystack.indexOf(term[0])
  if (at < 0) return null
  const start = at
  for (let index = 1; index < term.length; index += 1) {
    at = haystack.indexOf(term[index], at + 1)
    if (at < 0) return null
  }
  return [start, at + 1]
}

/** 单个词元在一段文本里的最优落点；不命中返回 null */
function matchTerm(term: string, text: string): TermMatch | null {
  const haystack = text.toLowerCase()
  if (!term || !haystack) return null
  if (haystack === term) return { score: TIER_EXACT, range: [0, haystack.length] }

  const contiguous = bestContiguous(term, haystack)
  if (contiguous) return contiguous

  // 单字符没有连续落点就是没有——不允许退化成子序列
  if (term.length === 1) return null

  const scattered = firstSubsequence(term, haystack)
  if (!scattered) return null
  const [start, end] = scattered
  const compactness = (term.length / (end - start)) * COMPACTNESS_BONUS_MAX
  const position = (start / haystack.length) * POSITION_PENALTY_MAX
  return { score: TIER_SUBSEQUENCE + compactness - position, range: scattered }
}

interface Scored {
  hit: SlashCommandHit
  score: number
  index: number
}

/**
 * 单条命令打分：每个词元各自在名称/别名/描述里取最优字段，全部命中才算命中。
 * 返回 null = 过滤掉。
 */
function scoreCommand(command: OmpSlashCommand, terms: string[], index: number): Scored | null {
  const nameRanges: MatchRange[] = []
  let total = 0

  for (const term of terms) {
    let best: { score: number; range: MatchRange | null } | null = null

    const onName = matchTerm(term, command.name)
    if (onName) best = { score: onName.score, range: onName.range }
    for (const alias of command.aliases) {
      const onAlias = matchTerm(term, alias)
      if (onAlias && (!best || onAlias.score * ALIAS_WEIGHT > best.score)) {
        best = { score: onAlias.score * ALIAS_WEIGHT, range: null }
      }
    }
    const onDescription = matchTerm(term, command.description)
    if (onDescription && (!best || onDescription.score * DESCRIPTION_WEIGHT > best.score)) {
      best = { score: onDescription.score * DESCRIPTION_WEIGHT, range: null }
    }

    if (!best) return null
    total += best.score
    if (best.range) nameRanges.push(best.range)
  }

  total -= command.name.length * NAME_LENGTH_PENALTY
  return { hit: { ...command, nameRanges: mergeRanges(nameRanges) }, score: total, index }
}

/** 合并重叠/相邻区间，避免高亮切出碎段（内部用可写元组，MatchRange 是只读的） */
function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  if (ranges.length < 2) return ranges
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  const out: Array<[number, number]> = [[sorted[0][0], sorted[0][1]]]
  for (const [start, end] of sorted.slice(1)) {
    const last = out[out.length - 1]
    if (start <= last[1]) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

/**
 * 按模糊匹配排序命令列表（分高在前）。查询为空时不做任何过滤也不重排，
 * 由调用方沿用 sortBySource 的来源分组顺序。
 */
export function rankSlashCommands(commands: OmpSlashCommand[], query: string): SlashCommandHit[] {
  const terms = tokenizeQuery(query)
  if (terms.length === 0) return commands.map((command) => ({ ...command, nameRanges: [] }))

  const scored: Scored[] = []
  commands.forEach((command, index) => {
    const entry = scoreCommand(command, terms, index)
    if (entry) scored.push(entry)
  })
  // 同分时按 omp 上报顺序，与 sortBySource「同来源保持上报顺序」同一口径
  scored.sort((left, right) => right.score - left.score || left.index - right.index)
  return scored.map((entry) => entry.hit)
}

/** 把文本按命中区间切片，菜单据此高亮「为什么这条会出现在结果里」 */
export function splitByRanges(
  text: string,
  ranges: MatchRange[] | undefined,
): Array<{ text: string; hit: boolean }> {
  // 内部再合一次：调用方拿到的区间未必已经归并，相邻两段渲染出来会多一道缝
  const merged = mergeRanges(ranges ?? [])
  if (merged.length === 0) return [{ text, hit: false }]
  const out: Array<{ text: string; hit: boolean }> = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) out.push({ text: text.slice(cursor, start), hit: false })
    out.push({ text: text.slice(start, end), hit: true })
    cursor = end
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), hit: false })
  return out
}
