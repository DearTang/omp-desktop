/**
 * 「打开会话后定位到某条提问」的暂存位。
 *
 * 为什么不用路由参数一路带过去：搜索结果按会话文件 id 跳转，而 omp 的 `--resume`
 * 必然 fork 出新文件 id，`adoptSessionFileId` 会把路由 query 改写成
 * `{ task: <新id>, cwd }`——`msg` 在那一步就丢了。暂存按 tabId 存：fork 前后
 * tabId 不变，绕开路由改写。
 *
 * 定位键是「时刻 + 正文片段」两个：实测 fork 后 27 条可比对的提问里 21 条时间戳
 * 原样保留、6 条被改写（22%），只靠时间戳会漏；正文由索引提供（已剥模式指令），
 * 两个键任一命中即可。
 */
import { reactive } from 'vue'

export interface PendingJump {
  /** 提问时刻（ms）：索引与会话文件同源 */
  timestamp: number
  /** 提问正文前段（索引已剥注入、折叠空白），时间戳被改写时用它兜底 */
  text: string
}

/** 会话还没起来时的意图：键 = 会话文件 id（= 路由 query.task） */
const byTask = reactive(new Map<string, PendingJump>())
/** 会话已就绪后的意图：键 = tabId */
const byTab = reactive(new Map<string, PendingJump>())

/** 搜索结果点击时调用：此时还没有 tabId，只能按会话 id 记 */
export function setPendingJumpForTask(taskId: string, jump: PendingJump): void {
  if (!taskId || !Number.isFinite(jump.timestamp) || jump.timestamp <= 0) return
  byTask.set(taskId, jump)
}

/** 会话就绪后把意图从「会话 id」搬到「tabId」（幂等，没有意图时什么都不做） */
export function claimPendingJump(taskId: string, tabId: string): void {
  const value = byTask.get(taskId)
  if (value === undefined) return
  byTask.delete(taskId)
  byTab.set(tabId, value)
}

/** 该会话待定位的意图（未设置 = null） */
export function pendingJumpOf(tabId: string | undefined): PendingJump | null {
  if (!tabId) return null
  return byTab.get(tabId) ?? null
}

/** 取走（一次性）：消费方拿到就删，避免切回来又跳一次 */
export function takePendingJump(tabId: string): PendingJump | null {
  const value = byTab.get(tabId)
  if (value === undefined) return null
  byTab.delete(tabId)
  return value
}
