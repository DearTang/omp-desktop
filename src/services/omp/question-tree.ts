/**
 * 历史问题 × 会话树 的合并视图模型。
 *
 * 两个功能的数据源本来是割裂的：
 * - 历史问题取自消息流（`state.messages`），即时、只能看当前路径、点行跳转；
 * - 会话树取自 RPC `get_tree`，跨分支、有分支元信息、点按钮 `branch`。
 *
 * 合并成一份清单的关键是**两套 id 对不上**：树节点用 omp 会话条目 id，
 * 消息流用 `hist-N` / 实时合成的 id（实测 v18 分页消息根本没有 id）。
 * 所以要把「当前路径上的树节点」与「消息流里的用户消息」按顺序配对，
 * 配上的行才能跳转；配不上的行宁可不跳转，也不误跳到别的问题上。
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
 *
 * 导出供树形视图复用（同一个配对结果服务两种视图，避免两份实现漂移）。
 */
export function matchActiveNodes(
  activeNodes: SessionTreeNodeView[],
  userMessages: ChatMessage[],
  normalize: (raw: string) => string,
): Map<string, string> {
  const matched = new Map<string, string>()
  let cursor = 0
  for (const node of activeNodes) {
    const target = normalize(node.text)
    if (!target) continue
    let hit = -1
    if (cursor < userMessages.length && normalize(userMessages[cursor].text) === target) {
      hit = cursor
    } else {
      const end = Math.min(userMessages.length, cursor + MATCH_WINDOW)
      for (let index = cursor; index < end; index += 1) {
        if (normalize(userMessages[index].text) === target) {
          hit = index
          break
        }
      }
    }
    if (hit < 0) continue
    matched.set(node.id, userMessages[hit].id)
    cursor = hit + 1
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

/**
 * 树形视图的「可跳转节点 id」集合。
 *
 * 复用与清单视图同一套配对（`matchActiveNodes`）：树节点 id → 消息流 id 配上的
 * 才进集合，其余节点不显示跳转按钮——宁可不跳，也不误跳到别的问题上。
 * assistant 节点不在配对范围内（`buildQuestionRows` 只配对 user 节点，配对算法
 * 依赖「问题文本」这一身份），所以它们天然没有跳转按钮。
 */
export function jumpableTreeNodeIds(
  tree: SessionTreeView | null,
  messages: ChatMessage[],
  normalize: (raw: string) => string = defaultNormalize,
): Set<string> {
  if (!tree) return new Set()
  const userMessages = messages.filter((message) => message.role === 'user' && normalize(message.text))
  if (!userMessages.length) return new Set()
  const matched = matchActiveNodes(
    tree.allNodes.filter((node) => node.role === 'user' && node.active),
    userMessages,
    normalize,
  )
  return new Set(matched.keys())
}
