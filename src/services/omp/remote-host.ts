/**
 * 桌面端的远程命令代理执行器（只在主窗口运行，main.ts 挂载）。
 *
 * 与 `src/mobile/cmd-bridge.ts` 对称。Rust 把手机端的 `__cmd__` 帧整帧
 * emit 到 `remote://cmd-request`（附 `viewOnly` 档位快照），这里负责：
 *
 * 1. `cmd_request` —— 白名单校验（`remote-cmd-policy.ts` 三档）后本地
 *    `invokeCommand` 执行，结果经 `remote_cmd_send` 打回手机。执行放渲染层
 *    而不是 Rust，与 session_open 系列同款：200+ 个命令一个都不用在
 *    Rust 侧写路由，且天然复用 webview 的既有权限面。
 * 2. `event_subscribe` —— 对手机端订阅的通道 `listenChannel`，收到事件
 *    推下去。`omp-frame` 不在白名单里：会话帧 Rust 已走 data 通道逐帧
 *    转发，事件再推一遍等于同一帧传两次。
 */
import { invokeCommand, listenChannel } from '@/api/omp/bridge'
import { remoteCmdAllowed, remoteEventChannelAllowed } from './remote-cmd-policy'
import { mirrorRemoteSession } from './remote-mirror'
import { logWarn } from '@/services/logger'

/** Rust 侧 CMD_REQUEST_EVENT。 */
const CMD_REQUEST_EVENT = 'remote://cmd-request'

interface CmdRequestFrame {
  t: 'cmd_request' | 'event_subscribe' | 'cmd_handshake'
  reqId?: string
  cmd?: string
  args?: Record<string, unknown>
  channels?: string[]
  /** Rust 转发时附的房间档位快照。 */
  viewOnly?: boolean
}

/**
 * 桌面端支持的能力标识。
 *
 * 远程端据此决定启用哪些界面——比比对应用版本号更准：版本号可能相同
 * 但协议已变（开发版、灰度版），能力集才是实际可用性的依据。
 */
const DESKTOP_CAPABILITIES = ['cmd-proxy', 'settings-panel', 'pick-directory', 'omp-blob']

/** channel → 退订函数。订阅集合由手机的 event_subscribe 全量对齐。 */
const subscriptions = new Map<string, () => void>()

async function pushToPhone(payload: Record<string, unknown>): Promise<void> {
  try {
    await invokeCommand('remote_cmd_send', { payload: JSON.stringify(payload) })
  } catch {
    // 最常见原因：远程已断开（send 在 Rust 侧丢弃/报错）。手机端按超时收尾，
    // 这里不该把转发失败变成桌面端的可见错误。
  }
}

function syncEventSubscriptions(channels: string[]): void {
  const wanted = channels.filter(remoteEventChannelAllowed)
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
  const reqId = frame.reqId ?? ''
  const cmd = frame.cmd ?? ''
  if (!reqId || !cmd) return
  const verdict = remoteCmdAllowed(cmd, frame.viewOnly === true)
  if (!verdict.ok) {
    void pushToPhone({ t: 'cmd_response', reqId, ok: false, error: verdict.reason })
    return
  }
  try {
    const result = await invokeCommand(cmd, frame.args ?? {})
    void pushToPhone({ t: 'cmd_response', reqId, ok: true, result: result ?? null })
    // 手机/浏览器端起的会话：桌面补一个镜像（同 tabId 旁观，不 spawn）。
    // 放在成功之后：失败时手机端自己会走重试/提示，桌面不该挂一个没有进程的壳。
    // view 档（只读房间）本就在上面的白名单被拒，走不到这里。
    if (cmd === 'agent_start') {
      const args = frame.args ?? {}
      const tabId = typeof args.tabId === 'string' ? args.tabId.trim() : ''
      const cwd = typeof args.cwd === 'string' ? args.cwd : ''
      const resume = typeof args.resume === 'string' ? args.resume : ''
      if (tabId) {
        void mirrorRemoteSession({ tabId, cwd, ...(resume ? { resume } : {}) }).catch((error: unknown) => {
          logWarn('remote', '镜像会话建立失败', { tabId, message: String(error) })
        })
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    void pushToPhone({ t: 'cmd_response', reqId, ok: false, error: message })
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
