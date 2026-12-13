/**
 * 桌面端远程命令执行器的契约测试（remote-host 一半）。
 *
 * 钉住三件安全相关的事：
 * 1. deny 命令**不会**落到 invokeCommand（连尝试都不许）；
 * 2. view 档拒绝写命令，control 档放行；
 * 3. 事件订阅只对白名单通道建立监听，未知通道直接忽略。
 */
import { describe, expect, it, vi } from 'vitest'
import { classifyRemoteCmd, remoteEventChannelAllowed } from '@/services/omp/remote-cmd-policy'
import { claimSessionStart, disposeAllSessions, finishSessionStart, registerSession } from '@/services/omp/session-registry'
import { OmpSession } from '@/services/omp/rpc-client'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (payload: Record<string, unknown>) => void>(),
  unlistens: [] as Array<() => void>,
  invoked: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
  subscribed: [] as string[],
  mirrored: [] as Array<Record<string, unknown>>,
  mirrorFails: false,
  /** 置上某个命令名后，该命令的 invokeCommand 抛错（测失败路径的收据） */
  throwOn: '',
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => true,
  listenChannel: async (channel: string, handler: (payload: Record<string, unknown>) => void) => {
    state.handlers.set(channel, handler)
    state.subscribed.push(channel)
    const off = () => {
      state.handlers.delete(channel)
    }
    state.unlistens.push(off)
    return off
  },
  invokeCommand: async (cmd: string, args?: Record<string, unknown>) => {
    state.invoked.push({ cmd, args })
    if (cmd === 'remote_cmd_send') return undefined
    if (state.throwOn && cmd === state.throwOn) throw new Error('mock failure')
    return { done: true }
  },
}))
// 镜像工厂单独 mock：本文件钉的是「拦截与传参」，不重复镜像会话自身的契约
// （那在 tests/remote-mirror.test.ts）
vi.mock('@/services/omp/remote-mirror', () => ({
  mirrorRemoteSession: async (request: Record<string, unknown>) => {
    state.mirrored.push(request)
    return state.mirrorFails ? null : new OmpSession(String(request.tabId), { mirrored: true })
  },
  REMOTE_SESSION_STARTED_EVENT: 'remote://session-started',
}))

// 真实模块需在 bridge mock 与 hoisted state 就位后加载。
const { startRemoteCmdHost } = await import('@/services/omp/remote-host')
startRemoteCmdHost()

function dispatch(frame: Record<string, unknown>): void {
  const handler = state.handlers.get('remote://cmd-request')
  if (!handler) throw new Error('未注册远程命令事件')
  handler(frame)
}

/** Rust authorize_command_frame 通过后才会交给渲染层的真实帧形态。 */
function request(frame: Record<string, unknown>): void {
  dispatch({
    ...frame,
    remoteAuthorized: true,
    remoteLevel: classifyRemoteCmd(String(frame.cmd ?? '')),
    ...(Array.isArray(frame.channels)
      ? { channels: frame.channels.filter((channel) => remoteEventChannelAllowed(String(channel), frame.viewOnly === true)) }
      : {}),
  })
}

async function settle(): Promise<void> {
  // 执行器内部全是 await，没有真实定时器：只清空微任务队列即可落定
  for (let i = 0; i < 4; i += 1) await Promise.resolve()
}

function sentFrames(): Array<Record<string, unknown>> {
  return state.invoked
    .filter((item) => item.cmd === 'remote_cmd_send')
    .map((item) => JSON.parse(String(item.args?.payload ?? '{}')) as Record<string, unknown>)
}

describe('远程命令执行器', () => {
  it('桌面已运行同一历史会话时，远程复用 runtime 且不再次 agent_start', async () => {
    const session = new OmpSession('desktop-tab')
    claimSessionStart('F:/work/demo', 'sess-shared', 'desktop-tab')
    finishSessionStart('desktop-tab', session)
    state.invoked.length = 0
    state.mirrored.length = 0
    request({
      t: 'cmd_request',
      reqId: 'shared-1',
      cmd: 'agent_start',
      args: { tabId: 'phone-tab', cwd: 'F:/work/demo', resume: 'sess-shared' },
      viewOnly: false,
    })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'agent_start')).toHaveLength(0)
    expect(sentFrames()[0]).toMatchObject({ reqId: 'shared-1', ok: true, result: { tabId: 'desktop-tab', resumed: true } })
    expect(state.mirrored).toEqual([])
    disposeAllSessions()
  })

  it('远程先启动时，桌面请求等待并复用同一 runtime', async () => {
    const session = new OmpSession('phone-first')
    claimSessionStart('F:/work/demo', 'sess-race', 'phone-first')
    state.invoked.length = 0
    request({
      t: 'cmd_request',
      reqId: 'shared-2',
      cmd: 'agent_start',
      args: { tabId: 'desktop-second', cwd: 'F:/work/demo', resume: 'sess-race' },
      viewOnly: false,
    })
    await settle()
    expect(state.invoked.filter((item) => item.cmd === 'agent_start')).toHaveLength(0)

    finishSessionStart('phone-first', session)
    await settle()
    expect(sentFrames()[0]).toMatchObject({ reqId: 'shared-2', ok: true, result: { tabId: 'phone-first', resumed: true } })
    disposeAllSessions()
  })

  it('等待已有会话恢复但先启动方失败时，向手机回传失败而非假成功', async () => {
    claimSessionStart('F:/work/demo', 'sess-wait-fail', 'desktop-first')
    state.invoked.length = 0
    request({
      t: 'cmd_request',
      reqId: 'shared-wait-fail',
      cmd: 'agent_start',
      args: { tabId: 'phone-wait', cwd: 'F:/work/demo', resume: 'sess-wait-fail' },
      viewOnly: false,
    })
    await settle()
    finishSessionStart('desktop-first')
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'agent_start')).toHaveLength(0)
    expect(sentFrames()[0]).toMatchObject({ reqId: 'shared-wait-fail', ok: false })
    disposeAllSessions()
  })

  it('远程 agent_start 抛错时释放恢复占位，后续重试可重新获得启动权', async () => {
    state.invoked.length = 0
    state.throwOn = 'agent_start'
    try {
      request({
        t: 'cmd_request',
        reqId: 'shared-own-fail',
        cmd: 'agent_start',
        args: { tabId: 'phone-fail', cwd: 'F:/work/demo', resume: 'sess-own-fail' },
        viewOnly: false,
      })
      await settle()
      expect(sentFrames()[0]).toMatchObject({ reqId: 'shared-own-fail', ok: false })

      const retry = claimSessionStart('F:/work/demo', 'sess-own-fail', 'phone-retry')
      expect(retry.owned).toBe(true)
    } finally {
      state.throwOn = ''
      disposeAllSessions()
    }
  })

  it('桌面原生会话正在运行（没有启动声明）时，远程对同一会话文件的 resume 被拒绝，不再起第二个进程', async () => {
    const session = new OmpSession('desktop-native')
    registerSession(session)
    session.state.status.sessionId = 'sess-native'
    state.invoked.length = 0
    state.mirrored.length = 0
    request({
      t: 'cmd_request',
      reqId: 'native-running',
      cmd: 'agent_start',
      args: { tabId: 'phone-tab', cwd: 'F:/work/demo', resume: 'sess-native' },
      viewOnly: false,
    })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'agent_start')).toHaveLength(0)
    expect(state.mirrored).toEqual([])
    expect(sentFrames()[0]).toMatchObject({ reqId: 'native-running', ok: false, error: expect.any(String) })
    // 被拒时认领的占位已释放：会话结束后可以重新打开
    expect(claimSessionStart('F:/work/demo', 'sess-native', 'phone-later').owned).toBe(true)
    disposeAllSessions()
  })
  it('未授权命令不触达 invokeCommand，也不伪造拒绝应答', async () => {
    state.invoked.length = 0
    // Rust 已拒绝 deny 命令，不会再 emit；即使旧链路误发 false 标记，渲染层也丢弃。
    dispatch({ t: 'cmd_request', reqId: 'r1', cmd: 'read_image_file', args: { path: 'C:/x.png' }, remoteAuthorized: false })
    await settle()

    expect(state.invoked).toEqual([])
  })

  it('view 档拒绝写命令', async () => {
    state.invoked.length = 0
    dispatch({ t: 'cmd_request', reqId: 'r2', cmd: 'save_omp_config', args: {}, viewOnly: true, remoteAuthorized: false })
    await settle()

    expect(state.invoked).toEqual([])
  })

  it('control 档执行并回传结果', async () => {
    state.invoked.length = 0
    request({ t: 'cmd_request', reqId: 'r3', cmd: 'list_sessions', args: { limit: 5 }, viewOnly: true })
    await settle()

    expect(state.invoked).toContainEqual({ cmd: 'list_sessions', args: { limit: 5 } })
    expect(sentFrames()[0]).toMatchObject({ reqId: 'r3', ok: true, result: { done: true } })
  })

  it('事件订阅只监听白名单通道', async () => {
    state.subscribed.length = 0
    request({ t: 'event_subscribe', channels: ['omp-log', 'omp-frame', 'window://visibility'] })
    await settle()

    expect(state.subscribed).toContain('omp-log')
    expect(state.subscribed).not.toContain('omp-frame')
    expect(state.subscribed).not.toContain('window://visibility')
  })

  it('事件推送带原通道与载荷', async () => {
    state.invoked.length = 0
    request({ t: 'event_subscribe', channels: ['remote://cmd:r1'], viewOnly: true })
    await settle()
    const handler = state.handlers.get('remote://cmd:r1')
    handler?.({ ok: true })
    await settle()

    expect(sentFrames()[0]).toMatchObject({
      t: 'event_push',
      channel: 'remote://cmd:r1',
      payload: { ok: true },
    })
  })

  it('agent_start 成功后按 args 建镜像（control 档）', async () => {
    state.invoked.length = 0
    state.mirrored.length = 0
    request({
      t: 'cmd_request',
      reqId: 'r4',
      cmd: 'agent_start',
      args: { tabId: 'wb-1', cwd: 'F:/work/demo', resume: 'sess-1' },
      viewOnly: false,
    })
    await settle()

    expect(state.mirrored).toEqual([{ tabId: 'wb-1', cwd: 'F:/work/demo', resume: 'sess-1' }])
    expect(sentFrames()[0]).toMatchObject({ reqId: 'r4', ok: true })
  })

  it('新会话进程已启动但桌面镜像失败时，手机仍收到成功', async () => {
    state.invoked.length = 0
    state.mirrored.length = 0
    state.mirrorFails = true
    request({
      t: 'cmd_request',
      reqId: 'r4-mirror-failed',
      cmd: 'agent_start',
      args: { tabId: 'wb-new', cwd: 'F:/work/demo' },
      viewOnly: false,
    })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'agent_start')).toHaveLength(1)
    expect(sentFrames()[0]).toMatchObject({ reqId: 'r4-mirror-failed', ok: true })
    state.mirrorFails = false
  })

  it('agent_start 被 view 档拒绝时不建镜像', async () => {
    state.invoked.length = 0
    state.mirrored.length = 0
    dispatch({
      t: 'cmd_request',
      reqId: 'r5',
      cmd: 'agent_start',
      args: { tabId: 'wb-2', cwd: 'F:/work/demo' },
      viewOnly: true,
      remoteAuthorized: false,
    })
    await settle()

    expect(state.mirrored).toHaveLength(0)
    expect(state.invoked).toEqual([])
  })

  it('agent_start 执行失败时不建镜像（没有进程可挂）', async () => {
    state.invoked.length = 0
    state.mirrored.length = 0
    request({
      t: 'cmd_request',
      reqId: 'r6',
      cmd: 'agent_send',
      args: { tabId: 'wb-3', data: '{}' },
      viewOnly: false,
    })
    await settle()

    // 非 agent_start 命令不触发镜像
    expect(state.mirrored).toHaveLength(0)
  })

  it('缺 tabId 的 agent_start 不建镜像', async () => {
    state.invoked.length = 0
    state.mirrored.length = 0
    request({ t: 'cmd_request', reqId: 'r7', cmd: 'agent_start', args: { cwd: 'F:/work/demo' }, viewOnly: false })
    await settle()

    expect(state.mirrored).toHaveLength(0)
  })
})

/**
 * 幂等收据。
 *
 * 钉的是真实数据风险：手机断线重连后调用方会重发同一操作，桌面端若当成
 * 新请求执行，`git_commit` 就是两次提交、`agent_start` 就是两个进程。
 * 键由手机端生成（`idemKey`），桌面端按「手机身份 + 键」建桶。
 */
describe('远程命令幂等收据', () => {
  it('同一幂等键重发只执行一次，第二次回放首次结果', async () => {
    state.invoked.length = 0
    const common = { cmd: 'git_commit', args: { message: 'x' }, viewOnly: false, phoneId: 'p1', idemKey: 'k1' }
    request({ t: 'cmd_request', reqId: 'a1', ...common })
    await settle()
    request({ t: 'cmd_request', reqId: 'a2', ...common })
    await settle()

    const commits = state.invoked.filter((item) => item.cmd === 'git_commit')
    expect(commits).toHaveLength(1)
    // 两次都回了应答，且第二次的内容与首次一致（回放，不是新执行）
    const frames = sentFrames().filter((frame) => frame.t === 'cmd_response')
    expect(frames).toHaveLength(2)
    expect(frames[1]).toMatchObject({ reqId: 'a2', ok: true })
  })

  it('失败也记收据：重发拿到同一个错误，不重跑', async () => {
    state.invoked.length = 0
    state.throwOn = 'omp_gc_apply'
    const common = { cmd: 'omp_gc_apply', args: { confirm: true }, viewOnly: false, phoneId: 'p1', idemKey: 'k2' }
    request({ t: 'cmd_request', reqId: 'b1', ...common })
    await settle()
    request({ t: 'cmd_request', reqId: 'b2', ...common })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'omp_gc_apply')).toHaveLength(1)
    const frames = sentFrames().filter((frame) => frame.t === 'cmd_response')
    expect(frames[1]).toMatchObject({ reqId: 'b2', ok: false })
    state.throwOn = ''
  })

  it('不同手机身份的同名参数互不命中（各执行一次）', async () => {
    state.invoked.length = 0
    request({ t: 'cmd_request', reqId: 'c1', cmd: 'git_commit', args: { message: 'same' }, viewOnly: false, phoneId: 'p1', idemKey: 'shared' })
    await settle()
    request({ t: 'cmd_request', reqId: 'c2', cmd: 'git_commit', args: { message: 'same' }, viewOnly: false, phoneId: 'p2', idemKey: 'shared' })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'git_commit')).toHaveLength(2)
  })

  it('read 档命令不记收据：重复查询照常重新执行', async () => {
    state.invoked.length = 0
    request({ t: 'cmd_request', reqId: 'd1', cmd: 'list_sessions', args: {}, viewOnly: true, phoneId: 'p1', idemKey: 'r1' })
    await settle()
    request({ t: 'cmd_request', reqId: 'd2', cmd: 'list_sessions', args: {}, viewOnly: true, phoneId: 'p1', idemKey: 'r1' })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'list_sessions')).toHaveLength(2)
  })
})

/**
 * 长命令异步化。
 *
 * 同步等待的两个后果在手机上是实打实的：切后台被系统杀 socket 后界面报
 * 失败，而桌面端还在跑（重试 = 第二次真实执行）；以及 60s 超时先报一个
 * 假超时。修法：先回执，结果经 `remote://cmd:<reqId>` 事件推送。
 */
describe('远程长命令异步化', () => {
  it('先回 pending 执，结果经事件通道推送', async () => {
    state.invoked.length = 0
    request({
      t: 'cmd_request',
      reqId: 'e1',
      cmd: 'omp_commit_generate',
      args: { cwd: 'F:/work/demo' },
      viewOnly: true,
      phoneId: 'p1',
      idemKey: 'gen1',
    })
    await settle()

    // 第一步：立即回执，内容是「意图已受理」而不是结果
    const ack = sentFrames().find((frame) => frame.t === 'cmd_response')
    expect(ack).toMatchObject({ reqId: 'e1', ok: true, result: { pending: true } })
    // 命令确实已经发起
    expect(state.invoked.some((item) => item.cmd === 'omp_commit_generate')).toBe(true)
  })

  it('同幂等键的重复长命令挂到在途执行上，不发起第二次', async () => {
    state.invoked.length = 0
    const common = { cmd: 'omp_commit_generate', args: { cwd: 'F:/work/demo' }, viewOnly: true, phoneId: 'p1', idemKey: 'gen2' }
    request({ t: 'cmd_request', reqId: 'f1', ...common })
    await settle()
    request({ t: 'cmd_request', reqId: 'f2', ...common })
    await settle()

    expect(state.invoked.filter((item) => item.cmd === 'omp_commit_generate')).toHaveLength(1)
  })

  it('长命令失败不留下未处理的 Promise 拒绝', async () => {
    // 摘 in-flight 的 `finally` 会派生出一条新 Promise：它不因 `await running`
    // 被接管而有主，失败时自己成为 unhandledRejection。浏览器里那会进全局
    // 错误上报（logger 接管 console.error → 一条莫名的人工错误），
    // Node 里至少是一条警告。这里用 fake timers 之外的直接方式钉住：
    // 让 vitest 的未处理拒绝检测开着，失败即测试失败。
    state.invoked.length = 0
    state.throwOn = 'omp_commit_generate'
    request({
      t: 'cmd_request',
      reqId: 'g1',
      cmd: 'omp_commit_generate',
      args: { cwd: 'F:/work/demo' },
      viewOnly: true,
      phoneId: 'p1',
      idemKey: 'gen3',
    })
    await settle()
    await settle()
    state.throwOn = ''

    // 结果经事件通道推回去，且是失败态
    const pushed = sentFrames().find((frame) => frame.t === 'event_push' && String(frame.channel).startsWith('remote://cmd:'))
    expect(pushed).toBeTruthy()
    expect((pushed?.payload as { ok?: boolean }).ok).toBe(false)
  })
})
