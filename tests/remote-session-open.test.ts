import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { startRemoteSessionRequests } from '@/services/omp/remote-session'
import { OmpSession } from '@/services/omp/rpc-client'
import { disposeAllSessions, getSession, registerSession } from '@/services/omp/session-registry'
import type { SessionMeta } from '@/api/omp/types'

const remote = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  off: vi.fn(),
  router: undefined as unknown as Router,
}))

const commands = vi.hoisted(() => ({
  startAgent: vi.fn(async () => undefined),
  stopAgent: vi.fn(async () => undefined),
  listSessions: vi.fn(async (): Promise<SessionMeta[]> => []),
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => false,
  getTauriWindowLabel: () => 'main',
  listenChannel: vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
    remote.handlers.set(channel, handler)
    return remote.off
  }),
}))
vi.mock('@/api/omp/commands', () => commands)
vi.mock('@/routers', () => ({
  get default() {
    return remote.router
  },
}))
vi.mock('@/components/MyUI', () => ({
  confirmDialog: vi.fn(async () => true),
  notify: vi.fn(),
  toast: vi.fn(),
}))
vi.mock('@/services/logger', () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}))

function liveSession(sessionId: string, tabId: string, cwd: string): OmpSession {
  const session = new OmpSession(tabId)
  session.state.status.sessionId = sessionId
  session.state.status.streaming = true
  session.cwd = cwd
  return session
}

function emitRemoteRequest(payload: Record<string, unknown>): void {
  const handler = remote.handlers.get('remote://session-request')
  expect(handler, 'remote session 订阅应已建立').toBeTypeOf('function')
  handler!(payload)
}

let router: Router

beforeEach(async () => {
  vi.clearAllMocks()
  remote.handlers.clear()
  commands.listSessions.mockResolvedValue([])
  setActivePinia(createPinia())
  router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/workbench', component: { render: () => null } }],
  })
  await router.push('/workbench?task=new')
  await router.isReady()
  remote.router = router
})

afterEach(() => {
  disposeAllSessions()
})

describe('手机端打开会话', () => {
  it('live 请求直接按 sessionId 路由，复用原 tabId 且不读历史索引', async () => {
    const stop = await startRemoteSessionRequests()
    const session = liveSession('live-session', 'live-tab', 'F:/live-project')
    registerSession(session)

    emitRemoteRequest({ t: 'session_open', sessionId: 'live-session' })
    await flushPromises()

    expect(commands.listSessions).not.toHaveBeenCalled()
    expect(commands.startAgent).not.toHaveBeenCalled()
    expect(router.currentRoute.value).toMatchObject({
      path: '/workbench',
      query: { task: 'live-session', cwd: 'F:/live-project' },
    })
    expect(getSession('live-tab')).toBe(session)
    stop()
    expect(remote.off).toHaveBeenCalledTimes(1)
  })

  it('历史请求读取会话索引并把 cwd 带入恢复路由', async () => {
    const stop = await startRemoteSessionRequests()
    commands.listSessions.mockResolvedValue([
      { id: 'history-session', title: '历史', cwd: 'F:/history-project' } as SessionMeta,
    ])

    emitRemoteRequest({ t: 'session_open', sessionId: 'history-session' })
    await flushPromises()

    expect(commands.listSessions).toHaveBeenCalledTimes(1)
    expect(commands.listSessions).toHaveBeenCalledWith(300, false)
    expect(commands.startAgent).not.toHaveBeenCalled()
    expect(router.currentRoute.value).toMatchObject({
      path: '/workbench',
      query: { task: 'history-session', cwd: 'F:/history-project' },
    })
    stop()
  })
})
