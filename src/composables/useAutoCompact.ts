/**
 * 会话空闲回收：定时扫描全部在册会话，只做两件事——
 * ① 越界兜底（硬限制）：上下文 token 超过当前模型的上下文窗口（例如切到窗口更小的模型）时，
 *    不看开关、不等空闲，立即压缩——不压缩该会话已无法继续；
 * ② 会话超时自动退出：空闲超过设定时长即释放进程（记录保留，侧栏状态同步更新）。
 *
 * 两者都走 OmpSession.compact RPC（①）或 killSessionByTabId（②），并带结果提示。
 *
 * 为什么不是钟表定时：上下文增长与时间无关、与任务强度有关；时间在这里只作
 * 「保护条件」（确保没有正在进行的回合），触发永远是占用阈值本身。
 *
 * 压缩阈值已全部移交 omp 引擎（`compaction.modelThresholds`，见
 * `@/composables/useCompactThresholds` 与「设置 → 模型管理 → 压缩阈值」）：
 * 桌面端历史上那套「空闲自动压缩 / 占用阈值」是独立的第二套阈值系统，与引擎
 * 各判各的、还会互相打架（本地阈值高于引擎触发点时本地那份形同虚设），现已删除。
 * 引擎侧能力更全：可按模型分档、支持 token 绝对值、空闲压缩由
 * `compaction.idleEnabled` 控制（同样在引擎侧，无需桌面端轮询）。
 */
import { i18n } from '@/languages'
import { toast } from '@/components/MyUI'
import { allSessions, enforceLiveLimit, isSessionBusy, isTabKeepAlive, killSessionByTabId } from '@/services/omp/session-registry'
import { compactSession, sessionContextOverflow } from '@/services/omp/context-guard'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

/** 评估间隔：上下文增长是分钟级过程，30s 足够灵敏 */
const CHECK_INTERVAL_MS = 30_000
/** 同一会话两次兜底压缩的最小间隔：压缩后 token 下降本就不会再触发，此为兜底（remote 压缩落账慢） */
const COMPACT_COOLDOWN_MS = 10 * 60_000

/** tabId → 上次兜底压缩时刻 */
const lastFiredAt = new Map<string, number>()
/** tabId → 上一拍忙碌状态（忙→闲边沿 = 一个回合刚结束） */
const previousBusy = new Map<string, boolean>()

let timer: ReturnType<typeof setInterval> | null = null

/**
 * 会话超时自动退出的生效时长（分钟）：下限 1 分钟。
 *
 * 早年这里有个「自动压缩启用时必须大于空闲压缩发起时间」的下限——那是在给桌面端
 * 自己的压缩定时器让路。压缩已移交引擎，约束随之消失，只保留 1 分钟的常识下限。
 */
export function effectiveSessionIdleExitMinutes(
  settings: Pick<ReturnType<typeof useOmpSettingsStore>, 'sessionIdleExitMinutes' | 'sessionIdleExitEnabled'>,
): number {
  return Math.max(1, Math.round(settings.sessionIdleExitMinutes))
}

/** 单次评估（导出便于单元测试直接驱动，不必等待定时器） */
export function evaluateAutoCompactOnce(): void {
  const settings = useOmpSettingsStore()
  const queue = useOmpQueueStore()

  const now = Date.now()
  // 先剪掉已不在册的会话：lastFiredAt / previousBusy 只在失败分支与测试复位里 delete，
  // 而被 killSessionByTabId / unbindTaskSession 释放的会话已从注册表移除，
  // 下面的循环再也遇不到它的键——不剪就是进程生命周期内的无界增长。
  if (lastFiredAt.size > 0 || previousBusy.size > 0) {
    const live = new Set(allSessions().map((session) => session.tabId))
    for (const tabId of lastFiredAt.keys()) {
      if (!live.has(tabId)) lastFiredAt.delete(tabId)
    }
    for (const tabId of previousBusy.keys()) {
      if (!live.has(tabId)) previousBusy.delete(tabId)
    }
  }
  for (const session of allSessions()) {
    // 远程镜像会话的一切自动行为归发起端（手机/浏览器端挂着同一套引擎）：
    // 越界兜底压缩由它做，桌面再压一次是双发 compact。远程开发会话只跳过
    // 压缩，空闲退出仍要执行——它们没有常驻服务，不能永远占着服务器进程。
    if (session.mirrored) continue
    if (session.isDisposed) continue
    const status = session.state.status
    if (status.exited || status.exitCode !== null) continue
    // 「正在忙」用注册表的统一口径：streaming / awaitingResponse / 待应答 UI 请求 /
    // 有工具在跑 / 有子智能体在跑 / omp 侧有排队消息。后几种状态期间可能长时间没有
    // 帧流入，lastFrameAt 停在旧值上——只判 streaming 会把「回合刚开始还没出帧」
    // 「正卡在对话框上」「子智能体还在后台跑」统统当成闲置，到点把在执行的进程杀掉。
    // 忙碌期间也跳过下面的越界压缩：omp 在忙时本就拒绝 compact（本项目实测），
    // 30s 后的下一轮评估会重试，不会饿死。
    // 忙碌状态逐拍记账：忙→闲的边沿 = 一个回合刚结束。
    const busyNow = isSessionBusy(session)
    previousBusy.set(session.tabId, busyNow)
    if (busyNow) continue

    // ① 越界兜底（硬限制）：切换到窗口更小的模型后，上下文可能直接超出新窗口，
    //   这时不看开关、也不等空闲 —— 不压缩这个会话已经无法继续对话。
    //   压缩阈值虽已移交引擎，但引擎此时也救不回来（触发点按新窗口算、仍高于当前占用），
    //   所以这份兜底保留。
    if (!session.remoteHostId && sessionContextOverflow(session)) {
      // 越界分支原本在冷却判定之前直接 continue，等于完全不受 COMPACT_COOLDOWN_MS
      // 约束：压缩没能把占用降下来时（模型窗口本就装不下这次的内容），
      // 每 30 秒就会重下一次 compact RPC。首次仍立即下发，之后按冷却退避。
      const firedAt = lastFiredAt.get(session.tabId) ?? 0
      if (now - firedAt >= COMPACT_COOLDOWN_MS) {
        lastFiredAt.set(session.tabId, now)
        void compactSession(session, { reason: 'overflow' }).then((ok) => {
          // 下发失败解除冷却，下个评估周期可重试
          if (!ok) lastFiredAt.delete(session.tabId)
        })
      }
      continue
    }

    // 本地有排队消息 = 用户正在连续作业，退出不插手
    if (queue.items.length > 0) continue
    // 空闲判定基准：距离最近一次 omp 活动（回合输出/工具调用；启动时刻起算）
    if (session.state.lastFrameAt <= 0) continue

    // ② 会话超时自动退出：空闲超过设定时长即释放进程（记录保留，侧栏状态同步更新）。
    // 保活会话豁免：用户显式要求「别自动回收我」，所以不看这条超时。
    // 越界兜底压缩（①）照旧作用于保活会话——压缩不是杀进程，不压它反而没法继续用。
    if (settings.sessionIdleExitEnabled && !isTabKeepAlive(session.tabId)) {
      const exitMinutes = effectiveSessionIdleExitMinutes(settings)
      if (now - session.state.lastFrameAt >= exitMinutes * 60_000) {
        const name = status.sessionName || session.tabId
        killSessionByTabId(session.tabId)
        toast(i18n.global.t('omp.sessionIdleReleased', { name, minutes: exitMinutes }))
        continue
      }
    }
  }

  // live 上限的收敛：注册表在「候选全都忙」时会暂时放过（宁可超限也不腰斩
  // 正在跑的回合），所以每拍扫完再收一次——此刻已经有会话闲下来可以被回收。
  // 没超限时它什么都不做。
  enforceLiveLimit()
}

/** 工作台挂载时启动评估循环（单例；会话的启停由注册表与 disposed 判定自然覆盖） */
export function startAutoCompact(): void {
  if (timer !== null) return
  timer = setInterval(evaluateAutoCompactOnce, CHECK_INTERVAL_MS)
}

/**
 * 停掉评估循环。工作台离开时调用——原来只有 start 没有 stop，
 * 定时器只能活到进程退出，反复进出工作台会一直空转。
 */
export function stopAutoCompact(): void {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
}

/** 仅供测试：复位单例状态 */
export function resetAutoCompactForTest(): void {
  stopAutoCompact()
  lastFiredAt.clear()
  previousBusy.clear()
}
