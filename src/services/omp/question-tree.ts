/**
 * 历史问题 × 会话树 的视图模型（树只提供数据，不再有树形渲染）。
 *
 * 两个数据源：
 * - 历史问题取自消息流（`state.messages`），即时、只能看当前路径、点行跳转；
 * - 会话树取自 RPC `get_tree`，跨分支、有分支元信息、点按钮 `branch`。
 *
 * 合并成一份清单的关键是**两套 id 对不上**：树节点用 omp 会话条目 id，
 * 消息流用 `hist-N` / 实时合成的 id（实测 v18 分页消息根本没有 id）。
 * 所以要把「当前路径上的树节点」与「消息流里的用户消息」按顺序配对，
 * 配上的行才能跳转；配不上的行宁可不跳转，也不误跳到别的问题上。
 *
 * 树在这里的角色是**数据源**而不是视图：非当前分支上的问题只有树能给出
 * （消息流里根本没有那些条目），它们的「从这里创建分支 / 另存为新会话」
 * 也依赖树节点 id。
 */
import type { ChatMessage, SessionTreeNodeView, SessionTreeView } from './transcript'

/** 合并面板的一行 */
export interface QuestionRow {
  /** 行 key：优先会话树条目 id（跨分支唯一），退回消息 id */
  key: string
  /** 会话树条目 id（branch 的入参）；树不可用时为 null —— 该行没有分支按钮 */
  nodeId: string | null
  /** 当前路径上的消息 id；不在当前路径（或配对失败）时为 null —— 该行不可跳转 */
  messageId: string | null
  /** 展示文本（已按调用方的 normalize 规整：剥离模式指令、去首尾空白） */
  text: string
  timestamp?: number
  /** 是否在当前活动路径 */
  active: boolean
  /** 该问题处的分叉数（> 1 才有分支标记） */
  branchCount: number
  /** 用户书签标签（omp TUI 的 Shift+L） */
  label?: string
}

/**
 * 顺序错位时的回溯窗口：当前路径与消息流本应严格同序，同序命中是主路径；
 * 少数情况下（消息流按「角色 + 时间戳」去重吞掉一条、或树里有重复提问）
 * 会整体错一位，只在邻近小窗口内找同文，不做全量搜索（避免错配到后面的同名问题）。
 */
const MATCH_WINDOW = 8

/** 默认文本规整：仅去首尾空白与压缩空白（配对用，展示文本由调用方给） */
function defaultNormalize(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

/**
 * 当前路径的树节点 → 消息 id。两侧都是时间正序，顺序推进配对。
 * 配不上的节点不进 Map：那一行就只是「不可跳转」，不会错跳。
 */
function matchActiveNodes(
  activeNodes: SessionTreeNodeView[],
  userMessages: ChatMessage[],
  normalize: (raw: string) => string,
): Map<string, string> {
  const matched = new Map<string, string>()
  const used = new Set<number>()
  // 空白规整（折叠连续空白）：两侧对换行/缩进的细微差异不该让整段失配
  const squash = (raw: string): string => normalize(raw).replace(/\s+/g, ' ').trim()
  const exactTexts = userMessages.map((message) => normalize(message.text))
  const squashedTexts = userMessages.map((message) => squash(message.text))
  let cursor = 0
  for (const node of activeNodes) {
    const targetExact = normalize(node.text)
    if (!targetExact) continue
    const targetSquashed = squash(node.text)
    // 两侧都有有效时间戳时必须一致：重复提问的正文相同，只按顺序配对会把
    // 页面里只剩后一次同名提问的情况错配给前一个节点。
    const timestampCompatible = (index: number): boolean => {
      if (node.timestamp === undefined || node.timestamp <= 0) return true
      const messageTimestamp = userMessages[index].timestamp
      return messageTimestamp === undefined || messageTimestamp <= 0 || messageTimestamp === node.timestamp
    }
    const findFrom = (start: number, end: number, texts: string[]): number => {
      for (let index = start; index < end; index += 1) {
        if (
          !used.has(index) &&
          timestampCompatible(index) &&
          texts[index] === (texts === exactTexts ? targetExact : targetSquashed)
        ) {
          return index
        }
      }
      return -1
    }
    const windowEnd = Math.min(userMessages.length, cursor + MATCH_WINDOW)
    let hit = cursor < userMessages.length &&
      !used.has(cursor) &&
      timestampCompatible(cursor) &&
      exactTexts[cursor] === targetExact
      ? cursor
      : findFrom(cursor, windowEnd, exactTexts)
    if (hit < 0) hit = findFrom(cursor, windowEnd, squashedTexts)
    if (hit < 0 && node.timestamp !== undefined && node.timestamp > 0) {
      // 同会话内树节点与历史消息时间戳同源：只在文本前段仍能对上时按时刻兜底
      // （消息正文可能被字节上限截断）。文本完全不同的条目宁可不配，绝不误跳。
      const head = targetSquashed.slice(0, 12)
      let fallback = -1
      for (let index = 0; index < userMessages.length; index += 1) {
        if (used.has(index) || userMessages[index].timestamp !== node.timestamp) continue
        if (exactTexts[index] === targetExact || squashedTexts[index] === targetSquashed) {
          fallback = index
          break
        }
        const candidate = squashedTexts[index]
        if (head.length >= 12 && candidate.startsWith(head)) {
          fallback = index
          break
        }
        if (candidate.length >= 12 && targetSquashed.startsWith(candidate.slice(0, 12))) {
          fallback = index
          break
        }
      }
      hit = fallback
    }
    if (hit < 0) continue
    matched.set(node.id, userMessages[hit].id)
    used.add(hit)
    cursor = Math.max(cursor, hit + 1)
  }
  return matched
}

/**
 * 消息流 + 会话树 → 一份清单（新→旧，与历史问题面板一致）。
 *
 * `tree` 为 null（未加载 / 加载失败 / 旧版 omp 无 get_tree）时降级为
 * 「仅当前路径、只可跳转」：跳转能力绝不因为树不可用而丢失。
 *
 * @param normalize 文本规整函数（展示与配对共用；通常传剥离模式指令的版本）
 */
export function buildQuestionRows(
  messages: ChatMessage[],
  tree: SessionTreeView | null,
  normalize: (raw: string) => string = defaultNormalize,
): QuestionRow[] {
  const clean = (raw: string): string => normalize(raw)
  const userMessages = messages.filter((message) => message.role === 'user' && clean(message.text))

  // 降级清单：只来自消息流，行不可分支（nodeId 为 null）
  const messageRows = (): QuestionRow[] =>
    userMessages
      .map((message) => ({
        key: message.id,
        nodeId: null,
        messageId: message.id,
        text: clean(message.text),
        timestamp: message.timestamp,
        active: true,
        branchCount: 0,
      }))
      .reverse()

  // 树清单覆盖消息流：跨分支的问题也在列表里（allNodes 已按时间正序）
  const nodes = tree?.allNodes.filter((node) => node.role === 'user' && clean(node.text)) ?? []
  // 树「到位」不等于树「有内容」：get_tree 返空树（条目未就绪 / 全被折叠 / 预览态
  // 的未知命令回 undefined）时若照样采信，清单会被清空成「本会话还没有提问」——
  // 明明消息流里就有提问。这种情况退回消息流，而不是丢掉跳转能力。
  if (!nodes.length) return messageRows()

  const messageIdByNode = matchActiveNodes(
    nodes.filter((node) => node.active),
    userMessages,
    clean,
  )

  return nodes
    .map((node) => ({
      key: node.id,
      nodeId: node.id,
      messageId: messageIdByNode.get(node.id) ?? null,
      text: clean(node.text),
      timestamp: node.timestamp,
      active: node.active,
      branchCount: node.branchCount,
      label: node.label,
    }))
    .reverse()
}
