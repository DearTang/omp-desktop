/**
 * 桌面端的远程命令代理执行器（只在主窗口运行，main.ts 挂载）。
 *
 * 与 `src/mobile/cmd-bridge.ts` 对称。Rust 强制校验手机端的 `__cmd__` 帧后，
 * 才 emit 到 `remote://cmd-request`（附 `viewOnly` 与 `remoteAuthorized`），这里负责：
 *
 * 1. `cmd_request` —— 仅执行 Rust 已授权的帧，结果经 `remote_cmd_send` 打回手机。
 *    执行放渲染层而不是 Rust：200+ 个命令一个都不用在 Rust 侧写路由，
 *    且天然复用 webview 的既有权限面。
 * 2. `event_subscribe` —— 订阅 Rust 已过滤的通道，收到事件推下去。
 *    `omp-frame` 不在白名单里：会话帧 Rust 已走 data 通道逐帧转发。
 */
import { invokeCommand, listenChannel } from '@/api/omp/bridge'
import { i18n } from '@/languages'
import { mirrorRemoteSession } from './remote-mirror'
import { claimSessionStart, finishSessionStart, isSessionFileLive } from './session-registry'
import { logInfo, logWarn } from '@/services/logger'

/** Rust 侧 CMD_REQUEST_EVENT。 */
const CMD_REQUEST_EVENT = 'remote://cmd-request'

interface CmdRequestFrame {
  t: 'cmd_request' | 'event_subscribe' | 'cmd_handshake'
  reqId?: string
  cmd?: string
  args?: Record<string, unknown>
  channels?: string[]
  /** Rust 覆盖后的房间档位快照。 */
  viewOnly?: boolean
  /** Rust 覆盖后的真实房间档位，与 viewOnly 同值。 */
  remoteViewOnly?: boolean
  /** 仅 Rust 授权的命令帧才会带 true。 */
  remoteAuthorized?: boolean
  /** Rust 的命令定档，渲染层只用于幂等与审计。 */
  remoteLevel?: 'read' | 'write'
  /** Rust 转发时附的手机身份（relay 在 hello_ok 里分配，同值复用）。 */
  phoneId?: string
  /** 手机端的幂等键：同一次操作的重发之间稳定。 */
  idemKey?: string
}

/**
 * 桌面端支持的能力标识。
 *
 * 远程端据此决定启用哪些界面——比比对应用版本号更准：版本号可能相同
 * 但协议已变（开发版、灰度版），能力集才是实际可用性的依据。
 */
const DESKTOP_CAPABILITIES = ['cmd-proxy', 'settings-panel', 'pick-directory', 'omp-blob', 'cmd-async']

/**
 * 长命令表：立即回执 + 完成后经事件推送。
 *
 * 这些命令要跑几十秒到几分钟（走 LLM / 走网络探测）。同步等待有两个后果：
 * 1. 手机切后台被系统杀掉 socket，`failAllPendingCmd` 让界面按失败收尾，
 *    而桌面端还在跑——用户重试就是第二次真实执行（烧额度 / 重复动作）；
 * 2. `REQUEST_TIMEOUT`（60s）到了先报个假超时，结果其实很快就到。
 *
 * 做法：先回 `{pending:true}` 让手机知道「意图已受理」，跑完后把结果经
 * `event_push` 推到 `remote://cmd:<reqId>` 通道。
 */
const LONG_CMDS: Record<string, true> = {
  'omp_commit_generate': true,
  'test_provider_connection': true,
  'proxy_test_connection': true,
  'evolution_scan': true,
  'evolution_auto_scan': true,
  'plugin_check_updates': true,
  'quota_refresh_all': true,
  'npm_descriptions_translate': true,
}

/** 幂等键 → 在途执行。同键并发请求挂到这里，避免双执行。 */
const inFlight = new Map<string, Promise<unknown>>()

/** 结果推送通道名。手机端按 reqId 订阅这一个通道。 */
function resultChannel(reqId: string): string {
  return `remote://cmd:${reqId}`
}

/**
 * 长命令：先回执，跑完推送结果。
 *
 * 三个关键点：
 * 1. **立即回 `{pending:true}`**：手机端据此把界面切成「等待中」而不是
 *    转圈等一个可能永不到来的响应（socket 被杀时同步等待只会超时报错）；
 * 2. **同幂等键复用 in-flight Promise**：断线重发挂到同一个执行上，
 *    结果同时推给两个 reqId——不第二次烧额度；
 * 3. **收据照记**：TTL 内的第三次请求直接回放缓存结果。
 *
 * 推送走 `event_push`：那套通道已通（remote-host 本来就在用它转发事件），
 * 不需要新帧类型。通道名带 reqId，手机端只为「我正在等的这一次」订阅，
 * 不会收到别人的结果。
 */
async function handleLongCmd(
  frame: CmdRequestFrame,
  reqId: string,
  cmd: string,
  key: string,
): Promise<void> {
  void pushToPhone({ t: 'cmd_response', reqId, ok: true, result: { pending: true } })

  let running = inFlight.get(key)
  if (!running) {
    // 收据先于 in-flight 摘除落盘：两者之间哪怕只隔一个微任务，
    // 「刚跑完的那一刻」也会同时满足 in-flight 为空、收据未写——
    // 此刻到达的重复请求会重新真实执行一次（烧额度 / 重复副作用）。
    // 所以收据写在这个 then 里，in-flight 的摘除挂在它之后的 finally 上。
    running = invokeCommand(cmd, frame.args ?? {}).then(
      (result) => {
        if (key) rememberReceipt(key, { ok: true, result: result ?? null })
        return result
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        if (key) rememberReceipt(key, { ok: false, error: message })
        throw error
      },
    )
    inFlight.set(key, running)
    // 无论成败都要摘：否则失败的 key 会永久占位，后续重试全部挂到一个
    // 已 reject 的 Promise 上（虽然能拿到错误，但永远起不了新执行）。
    //
    // 这里必须显式吞掉派生链的 rejection：`running.finally()` 产生的是**一条
    // 新 Promise**，它不因 `await running` 被接管而有主——失败时它自己成为
    // unhandledRejection（Node 里会打警告，浏览器里进全局错误上报）。
    // 摘表本身不关心成败，所以 catch 后什么都不做即可。
    void running
      .finally(() => {
        if (inFlight.get(key) === running) inFlight.delete(key)
      })
      .catch(() => {})
  }

  try {
    const result = await running
    logInfo('remote', '远程长命令已完成', { reqId, cmd })
    await pushToPhone({
      t: 'event_push',
      channel: resultChannel(reqId),
      payload: { ok: true, result: result ?? null },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logInfo('remote', '远程长命令执行失败', { reqId, cmd, error: message })
    await pushToPhone({
      t: 'event_push',
      channel: resultChannel(reqId),
      payload: { ok: false, error: message },
    })
  }
}

/** channel → 退订函数。订阅集合由手机的 event_subscribe 全量对齐。 */
const subscriptions = new Map<string, () => void>()

/**
 * 幂等收据：reqId → 已执行结果。
 *
 * 为什么需要：`reqId` 只在本轮连接内唯一，而断线重连后调用方会**重发同一条
 * 命令**（store.ts 的 onState 里 `failAllPendingCmd` 之后，界面按失败收尾、
 * 用户或自动逻辑再点一次）。桌面端收到的是两次无关联的 `cmd_request`，
 * `git_commit` 就会提交两次、`agent_start` 就会起两个 omp 进程。
 *
 * t3 的做法是「调用者命名空间 + 幂等键」（docs/internals/remote.md）：同一侧
 * 所有调用者共享对端单会话，键离开前先用命名空间哈希。这里取轻量版——
 * reqId 本身已是调用方生成的唯一串，加命名空间只是防止多台设备撞键。
 * 命中收据直接回放，不再执行。
 *
 * TTL 取 5 分钟：比最长的重试窗口（60s 超时 + 用户手动重试）富余，
 * 又不至于让表无限增长。条目在写入时定时自清。
 */
const RECEIPT_TTL_MS = 5 * 60 * 1000
const receipts = new Map<string, { ok: boolean; result?: unknown; error?: string; timer: number }>()

/**
 * 收据键 = 手机身份 + 幂等键。
 *
 * `reqId` 不能当键：它由手机端每次调用现生成，断线重发后是**新的**
 * reqId——桌面端看来就是两条无关请求。真正标识「同一次用户操作」的是
 * 手机端随帧发来的 `idemKey`（见 cmd-bridge 的 requestRemote）。
 *
 * 手机身份分桶：两台手机的参数可能完全相同（同一个按钮、同一份配置），
 * 退化键会撞车。有 phoneId 时按设备隔离；旧 relay 不带时退化成单桶。
 */
function receiptKey(phoneId: string | undefined, idemKey: string): string {
  return `${phoneId ?? ''}\u0000${idemKey}`
}

/** 记一条收据。重复键覆盖（后到者胜：可能是重试拿到了新结果）。 */
function rememberReceipt(key: string, outcome: { ok: boolean; result?: unknown; error?: string }): void {
  const previous = receipts.get(key)
  if (previous) window.clearTimeout(previous.timer)
  const timer = window.setTimeout(() => {
    receipts.delete(key)
  }, RECEIPT_TTL_MS)
  receipts.set(key, { ...outcome, timer })
}

/** 取收据；命中即回放，未命中返回 null。 */
function recallReceipt(key: string): { ok: boolean; result?: unknown; error?: string } | null {
  const hit = receipts.get(key)
  if (!hit) return null
  return { ok: hit.ok, result: hit.result, error: hit.error }
}

async function pushToPhone(payload: Record<string, unknown>): Promise<void> {
  try {
    await invokeCommand('remote_cmd_send', { payload: JSON.stringify(payload) })
  } catch {
    // 最常见原因：远程已断开（send 在 Rust 侧丢弃/报错）。手机端按超时收尾，
    // 这里不该把转发失败变成桌面端的可见错误。
  }
}

function syncEventSubscriptions(channels: string[]): void {
  // Rust 已在入站边界过滤；这里不再重复判定，避免两套策略再漂移。
  const wanted = [...new Set(channels.filter((channel) => typeof channel === 'string'))]
  for (const channel of wanted) {
    if (subscriptions.has(channel)) continue
    let unbind = () => {}
    subscriptions.set(channel, () => unbind())
    void listenChannel(channel, (payload) => {
      void pushToPhone({ t: 'event_push', channel, payload })
    }).then((off) => {
      // 注册完成前该通道已被退订：立即拆掉，避免留下幽灵监听
      if (!subscriptions.has(channel)) off()
      else unbind = off
    })
  }
  for (const [channel, off] of [...subscriptions]) {
    if (!wanted.includes(channel)) {
      subscriptions.delete(channel)
      off()
    }
  }
}

async function handleCmdRequest(frame: CmdRequestFrame): Promise<void> {
  if (frame.t === 'cmd_handshake') {
    // 握手应答：版本 + 能力集。远程端据此判定「对面太旧」并给出升级指引。
    void pushToPhone({
      t: 'cmd_hello',
      hello: { version: __APP_VERSION__, capabilities: DESKTOP_CAPABILITIES },
    })
    return
  }
  if (frame.t === 'event_subscribe') {
    syncEventSubscriptions(frame.channels ?? [])
    return
  }
  // 执行授权只认 Rust 覆盖后的标记；手机伪造或旧实现漏标记都不执行。
  if (frame.remoteAuthorized !== true) {
    logWarn('remote', '拒绝未由 Rust 授权的远程命令', { reqId: frame.reqId, cmd: frame.cmd })
    return
  }
  const reqId = frame.reqId ?? ''
  const cmd = frame.cmd ?? ''
  if (!reqId || !cmd) return

  const verdict = { ok: true as const, level: frame.remoteLevel ?? 'write' as const }
  // 幂等：同一次操作已执行过就直接回放，不再跑第二次。
  // read 档默认不建键——纯查询重放会读到旧值。但**长命令是例外**：
  // 它跑几十秒且不可逆地消耗额度，重复发起就是重复付费，宁可回放缓存。
  // 于是长命令的键与档位解耦，只要在 LONG_CMDS 里就建。
  const long = LONG_CMDS[cmd] === true
  const key = verdict.level === 'read' && !long ? '' : receiptKey(frame.phoneId, frame.idemKey ?? reqId)
  if (key) {
    const replayed = recallReceipt(key)
    if (replayed) {
      logInfo('remote', '远程命令幂等回放', { reqId, cmd, idemKey: frame.idemKey })
      void pushToPhone({ t: 'cmd_response', reqId, ...replayed })
      return
    }
  }
  try {
    if (long) {
      await handleLongCmd(frame, reqId, cmd, key)
      return
    }
    // 经 relay 发起的会话永远是本机会话；远程开发连接只能由桌面本地建立。
    if (cmd === 'agent_start' && (frame.args?.remoteHostId != null || frame.args?.remoteWorkspace != null)) {
      void pushToPhone({ t: 'cmd_response', reqId, ok: false, error: '远程开发会话只能在桌面端发起' })
      return
    }
    let result: unknown
    if (cmd === 'agent_start') {
      const rawArgs = (frame.args ?? {}) as Record<string, unknown>
      const args: Record<string, unknown> = { ...rawArgs, disableAppControl: true }
      const tabId = typeof args.tabId === 'string' ? args.tabId.trim() : ''
      const cwd = typeof args.cwd === 'string' ? args.cwd : ''
      const resume = typeof args.resume === 'string' ? args.resume.trim() : ''
      const claim = tabId && cwd && resume ? claimSessionStart(cwd, resume, tabId) : null
      if (claim && !claim.owned) {
        const session = await claim.ready
        if (!session) {
          throw new Error('会话启动失败，请重试')
        }
        result = { tabId: session.tabId, resumed: true }
      } else {
        // 没有启动声明可复用（桌面原生会话、页面刷新后的远程端）而会话文件正被桌面的
        // 进程占着：再 resume 会 fork 出副本。远程网页的 createSession 已有同一道拦截，
        // 这里兜住还没刷新到新网页的客户端。
        if (resume && isSessionFileLive(resume)) {
          if (claim?.owned) finishSessionStart(tabId)
          throw new Error(i18n.global.t('omp.sessionAlreadyRunning'))
        }
        let session = null
        try {
          result = await invokeCommand(cmd, args)
        } catch (error) {
          if (claim?.owned) finishSessionStart(tabId)
          throw error
        }
        if (tabId) {
          try {
            session = await mirrorRemoteSession({ tabId, cwd, ...(resume ? { resume } : {}) })
          } catch (error) {
            // 进程已启动：桌面镜像失败不能向手机谎报启动失败。
            logWarn('remote', '镜像会话建立失败', { tabId, message: String(error) })
          }
        }
        if (!session && claim?.owned) {
          // 进程已启动但桌面镜像失败（含同步上限）：释放占位，不影响手机继续使用。
          finishSessionStart(tabId)
        }
      }
    } else {
      result = await invokeCommand(cmd, frame.args ?? {})
    }
    if (key) rememberReceipt(key, { ok: true, result: result ?? null })
    void pushToPhone({ t: 'cmd_response', reqId, ok: true, result: result ?? null })
    logInfo('remote', '远程命令已执行', { reqId, cmd, level: verdict.level })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (key) rememberReceipt(key, { ok: false, error: message })
    void pushToPhone({ t: 'cmd_response', reqId, ok: false, error: message })
    // 失败的也要记：重试拿到同一个错误时直接回放，不再跑一遍。
    // 副作用不可知的命令（git_commit）尤其需要——失败可能已部分生效。
    logInfo('remote', '远程命令执行失败', { reqId, cmd, level: verdict.level, error: message })
  }
}

let started = false

/** 挂载一次（幂等）。桌面 main.ts 的非辅助窗口分支调用。 */
export function startRemoteCmdHost(): void {
  if (started) return
  started = true
  void listenChannel(CMD_REQUEST_EVENT, (payload) => {
    const frame = payload as unknown as CmdRequestFrame
    if (!frame || typeof frame.t !== 'string') return
    void handleCmdRequest(frame)
  })
}
