/**
 * 非当前会话的待提交队列补出队。
 *
 * 队列出队原先只挂在 ComposerBar 的 watcher 上（streaming / awaitingResponse /
 * items.length 变化）。切到别的会话后，旧会话的队列存档进 store.buckets，那个会话
 * 的回合结束时没有任何东西再取出它——用户必须切回去（ensureScope 换回 items，
 * 长度变化唤醒 watcher）才会继续。这里按 1s 轮询补上这一环：
 *
 * - 只处理**非当前 scope**：当前 scope 由输入卡负责，那里还有编辑对话框、合并
 *   对话框与直发在途的互斥，全局服务看不见这些 UI 状态。
 * - 判定条件与 ComposerBar.drainQueue 同款（streaming / awaitingResponse / exited），
 *   保证「切走」与「停在会话上」的行为一致，而不是另立一套忙碌口径。
 * - 不复用 store 的 `draining` 锁：那把锁保护的是「同一个会话别重复出队」，而这里
 *   处理的是别的会话；占了它反而会把当前输入卡的正常出队挡掉（watcher 只在状态
 *   变化时重试，被挡一次就可能一直卡着）。同会话的并发由 prompt 自身置位的
 *   awaitingResponse 拦住。
 */
import { logError, logInfo } from '@/services/logger'
import { toOmpImages, useOmpQueueStore } from '@/stores/modules/omp-queue'
import { getTaskSession } from './session-registry'

const INTERVAL_MS = 1000
/** 发送失败后的重试退避：永久失败（会话不 ready / 命令被拒）不能每秒重刷日志与重发 */
const RETRY_BACKOFF_MS = 10_000

let timer: ReturnType<typeof setInterval> | null = null
/** 上一拍还在等 RPC 时跳过新一拍（interval 不保证上一次已结束） */
let inFlight = false
/** taskId → 下次可重试时刻 */
const retryAfter = new Map<string, number>()

/** 单次评估（导出便于测试直接驱动，不必等待定时器） */
export async function evaluateQueueAutoDrainOnce(): Promise<void> {
  if (inFlight) return
  inFlight = true
  try {
    const queue = useOmpQueueStore()
    for (const taskId of Object.keys(queue.buckets)) {
      // 当前输入卡自己负责它的队列（含编辑/合并/直发互斥）
      if (taskId === queue.scope) continue
      if ((retryAfter.get(taskId) ?? 0) > Date.now()) continue
      if (!queue.buckets[taskId]?.length) continue

      const session = getTaskSession(taskId)
      // 远程镜像会话的自动行为归发起端；桌面再发一次就是双发
      if (!session || session.isDisposed || session.mirrored) continue
      const status = session.state.status
      if (status.streaming || status.awaitingResponse || status.exited || status.exitCode !== null) continue

      const item = queue.takeInScope(taskId)
      if (!item) continue
      try {
        await session.prompt(item.text, 'followUp', toOmpImages(item.images))
        item.modeCommit?.()
        retryAfter.delete(taskId)
        logInfo('queue', '后台队列已出队', { taskId, remaining: queue.buckets[taskId]?.length ?? 0 })
      } catch (error) {
        queue.restoreInScope(taskId, item)
        retryAfter.set(taskId, Date.now() + RETRY_BACKOFF_MS)
        logError('queue', '后台队列消息发送失败', {
          operation: 'auto_drain',
          taskId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  } finally {
    inFlight = false
  }
}

export function startQueueAutoDrain(): void {
  if (timer !== null) return
  timer = setInterval(() => void evaluateQueueAutoDrainOnce(), INTERVAL_MS)
}

export function stopQueueAutoDrain(): void {
  if (timer === null) return
  clearInterval(timer)
  timer = null
}

/** 仅供测试：停表、复位在途标记并清空退避记录 */
export function resetQueueAutoDrainForTest(): void {
  stopQueueAutoDrain()
  inFlight = false
  retryAfter.clear()
}
