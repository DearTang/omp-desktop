import { afterEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { OmpSession } from '@/services/omp/rpc-client'
import {
  claimSessionStart,
  disposeAllSessions,
  finishSessionStart,
  getSession,
  injectRemoteLiveSessions,
  isSessionFileLive,
  registerSession,
  removeSession,
} from '@/services/omp/session-registry'

afterEach(() => {
  disposeAllSessions()
  setActivePinia(createPinia())
})

describe('历史会话恢复声明', () => {
  it('同目录同 id 的第二个调用等待第一个 runtime，不产生第二份启动权', async () => {
    const first = claimSessionStart('F:/Work/demo', 'session-1', 'tab-a')
    const second = claimSessionStart('f:\\work\\demo\\', 'session-1', 'tab-b')

    expect(first.owned).toBe(true)
    expect(second).toMatchObject({ owned: false, tabId: 'tab-a' })
    let settled = false
    void second.ready.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    const session = new OmpSession('tab-a')
    registerSession(session)
    finishSessionStart('tab-a', session)
    await expect(second.ready).resolves.toBe(session)
  })

  it('不同目录的同名 id 与全新会话互不占用', () => {
    expect(claimSessionStart('F:/a', 'same', 'tab-a').owned).toBe(true)
    expect(claimSessionStart('F:/b', 'same', 'tab-b').owned).toBe(true)
    expect(claimSessionStart('F:/a', 'other', 'tab-c').owned).toBe(true)
  })

  it('启动失败释放占位，重试可以重新获得启动权', async () => {
    const first = claimSessionStart('F:/a', 'session-1', 'tab-a')
    const waiting = claimSessionStart('F:/a', 'session-1', 'tab-b')
    finishSessionStart('tab-a')
    await expect(waiting.ready).resolves.toBeUndefined()

    const retry = claimSessionStart('F:/a', 'session-1', 'tab-c')
    expect(retry.owned).toBe(true)
    expect(first.tabId).toBe('tab-a')
  })

  it('进程仍活着时继续复用同一 runtime', () => {
    const first = claimSessionStart('F:/a', 'session-1', 'tab-a')
    const session = new OmpSession('tab-a')
    registerSession(session)
    finishSessionStart('tab-a', session)

    const reused = claimSessionStart('F:/a', 'session-1', 'tab-b')
    expect(reused.owned).toBe(false)
    expect(reused.tabId).toBe(first.tabId)
    expect(getSession('tab-b')).toBeUndefined()
    expect(session.isDisposed).toBe(false)
  })

  it('removeSession 摘除会话后释放恢复占位，允许重新启动', () => {
    claimSessionStart('F:/a', 'session-rm', 'tab-a')
    const session = new OmpSession('tab-a')
    registerSession(session)
    finishSessionStart('tab-a', session)
    removeSession('tab-a')

    const retry = claimSessionStart('F:/a', 'session-rm', 'tab-b')
    expect(retry.owned).toBe(true)
  })

  it('finishSessionStart 收到已退出会话时按失败释放占位', async () => {
    claimSessionStart('F:/a', 'session-dead', 'tab-a')
    const waiting = claimSessionStart('F:/a', 'session-dead', 'tab-b')
    const session = new OmpSession('tab-a')
    session.state.status.exitCode = 1
    finishSessionStart('tab-a', session)

    await expect(waiting.ready).resolves.toBeUndefined()
    expect(claimSessionStart('F:/a', 'session-dead', 'tab-c').owned).toBe(true)
  })
})

describe('会话文件是否正被进程占用', () => {
  it('桌面正在运行的会话（index 帧下发）不能再 resume，其余文件放行', () => {
    injectRemoteLiveSessions(['sess-desktop'])

    expect(isSessionFileLive('sess-desktop')).toBe(true)
    expect(isSessionFileLive('sess-history')).toBe(false)
    expect(isSessionFileLive('')).toBe(false)
  })

  it('本窗口注册表里的会话以本地为准：活着算占用，退出后放行，不被上一轮 index 快照挡住重试', () => {
    injectRemoteLiveSessions(['sess-mine'])
    const session = new OmpSession('tab-a')
    registerSession(session)
    session.state.status.sessionId = 'sess-mine'
    expect(isSessionFileLive('sess-mine')).toBe(true)

    session.state.status.exitCode = 1
    expect(isSessionFileLive('sess-mine')).toBe(false)
  })
})
