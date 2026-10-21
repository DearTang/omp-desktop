/**
 * 订阅登录的临时承载会话：没有活跃会话时也能完成 Provider OAuth 登录。
 *
 * omp 的 login 流程必须挂在一个 RPC 会话上（open_url / input 走该会话的
 * extension_ui_request 帧），用户不该为了登录先去工作台开一个任务——
 * 这里起一个「不进注册表」的隐藏会话来承载：
 * - 经 setUiCarrierPreferred 成为 uiCarrierSession → App 级 UiRequestDialog 应答它的帧；
 * - 不进注册表：空闲回收器（useAutoCompact）、侧栏、全量模型刷新都看不到它，
 *   生命周期完全由本模块与登录面板协同管理；
 * - 已有真实会话可用时直接复用，不起临时进程；
 * - 面板离开 / 真实会话接管承载 / 登录流程收尾后回收进程，不留常驻 omp。
 */
import { OmpSession } from './rpc-client'
import { setUiCarrierPreferred, uiCarrierSession } from './session-registry'

let temp: OmpSession | null = null
/** 正在启动的实例单独保留，弹窗强制关闭时可立即 dispose，不必等 start 返回。 */
let startingSession: OmpSession | null = null
/** 并发 ensure 共享同一次启动；面板离开/真实会话接管会让在途启动失效 */
let startPromise: Promise<OmpSession> | null = null
let startGeneration = 0
let carrierSequence = 0

/** 登录流程进行中（面板 await loginProvider 期间）：承载会话禁止回收 */
let busy = false

/** 面板进入登录/退出登录流程时切换忙标记 */
export function setLoginCarrierBusy(on: boolean): void {
  busy = on
}

function isAlive(session: OmpSession | null): session is OmpSession {
  return !!session && !session.isDisposed && session.state.status.exitCode === null
}

function clearDeadTemp(): void {
  if (!temp || isAlive(temp)) return
  temp = null
}

function invalidatePendingStart(): void {
  if (!startPromise) return
  startGeneration += 1
  startPromise = null
}

function cancelledStartError(): Error {
  const error = new Error('login carrier start cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * 取登录承载会话：已有存活承载（真实任务会话或本模块的临时会话）直接复用；
 * 没有则起一个临时 omp 会话（不传 model：登录不经过模型，且可躲开持久化
 * 默认模型失效导致的启动即退）。
 */
export async function ensureLoginCarrier(): Promise<OmpSession> {
  clearDeadTemp()
  const existing = uiCarrierSession.value
  if (isAlive(existing)) return existing
  if (isAlive(temp)) {
    setUiCarrierPreferred(temp)
    return temp
  }
  if (startPromise) return await startPromise

  const generation = startGeneration
  const promise = (async (): Promise<OmpSession> => {
    carrierSequence += 1
    const session = new OmpSession(`login-carrier-${Date.now()}-${carrierSequence}`)
    startingSession = session
    try {
      await session.start({
        cwd: '.',
        thinking: 'minimal',
        // 一次性承载会话同样不落盘：理由同 session-namer 的 --no-session 注释
        cliFlags: ['--no-session', '--no-title'],
        // 代理不再由前端拼：Rust 侧按自己的配置解析（含 SOCKS5 本地桥），
        // 前端传空即「用全局代理设置」
      })
      // 面板在 start 期间离开/被真实会话接管：迟到的进程不能重新挂回承载位。
      if (generation !== startGeneration) {
        session.dispose()
        throw cancelledStartError()
      }
      temp = session
      setUiCarrierPreferred(session)
      return session
    } catch (error) {
      if (!session.isDisposed) session.dispose()
      throw error
    } finally {
      if (startingSession === session) startingSession = null
    }
  })()
  startPromise = promise
  try {
    return await promise
  } finally {
    if (startPromise === promise) startPromise = null
  }
}

/**
 * 回收已让位的临时会话（真实会话接管承载后面板仍在 keep-alive 里存活的场景）。
 * 临时会话仍是当前承载时不动作——用户还停在登录面板上，不能把脚下的会话抽走。
 */
export function releaseLoginCarrier(): void {
  clearDeadTemp()
  invalidatePendingStart()
  const session = temp
  if (!session || busy || uiCarrierSession.value === session) return
  temp = null
  session.dispose()
}

/** 面板离开时回收临时承载；force=true 用于真正卸载，立即中止在途登录。 */
export function teardownLoginCarrier(force = false): void {
  invalidatePendingStart()
  if (force && startingSession) {
    startingSession.dispose()
    startingSession = null
    busy = false
  }
  const session = temp
  if (!session || (busy && !force)) return
  temp = null
  if (uiCarrierSession.value === session) setUiCarrierPreferred(null)
  session.dispose()
}
