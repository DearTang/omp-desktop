/**
 * 会话用量账本的**跨会话隔离**。
 *
 * 1. 前端：`refreshUsage` 在 `await` 之后无条件写回，切会话时在飞的旧请求晚到，
 *    就把上一个会话的 token / 用时贴到新会话状态条上。这里让会话 A 的请求晚于
 *    会话 B 返回，断言状态条只显示 B 的数字。
 *
 *    切会话在组件里的表现就是 `props.session.state.status.sessionFile` 变值
 *    （`TranscriptPane` 是同一个实例随 `activeSession` 换 props，index.vue 只挂
 *    一份），所以用例直接改这个字段触发 watcher——比 setProps 更贴近被监视的
 *    那个表达式，也不受测试工具 props 代理的影响。
 *
 * 2. Rust：账本是整份 JSON 的读-改-写，`LEDGER_LOCK` 串行化（见 sessions.rs）。
 *    并发覆盖无法在进程内稳定复现，这里做源码契约断言：`session_usage_impl`
 *    必须先取锁再 `read_ledger`，否则该修复被删掉也没人发现。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { reactive, ref, nextTick } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import type { SessionUsage } from '@/api/omp/commands'
import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { createTranscriptState } from '@/services/omp/transcript'

const { sessionUsageMock } = vi.hoisted(() => ({ sessionUsageMock: vi.fn() }))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, sessionUsage: sessionUsageMock }
})

setupMyUII18n(i18n)

function fakeUsage(totalTokens: number): SessionUsage {
  return {
    bytes_scanned: 1,
    file_size: 1,
    modified: 0,
    turns: 1,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    total_tokens: totalTokens,
    elapsed_ms: 0,
    updated_at: 0,
    by_model: [],
  }
}

function makeSession(file: string) {
  const state = reactive(createTranscriptState())
  state.status.sessionFile = file
  state.status.sessionName = file
  // 让 token 芯片渲染出来（未就绪时整枚隐藏，断言会落空）
  state.status.sessionStatsReady = true
  return {
    state,
    historyProgress: ref({ loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' }),
    loadFullHistory: async () => undefined,
    refreshState: async () => undefined,
    refreshSessionStats: async () => undefined,
    renameSession: async () => undefined,
  }
}

function mountPane(session: ReturnType<typeof makeSession>) {
  return mount(TranscriptPane, {
    props: { session: session as never },
    global: { plugins: [ElementPlus, i18n] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  document.body.innerHTML = ''
  sessionUsageMock.mockReset()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('会话用量不跨会话串读数', () => {
  it('上一个会话迟到的读数不能覆盖当前会话', async () => {
    let finishA!: (value: SessionUsage) => void
    sessionUsageMock
      .mockImplementationOnce(() => new Promise<SessionUsage>((resolve) => (finishA = resolve)))
      .mockResolvedValueOnce(fakeUsage(2_000))

    const session = makeSession('A.jsonl')
    const wrapper = mountPane(session)
    await nextTick()
    // 第一个请求（A）还挂着
    expect(sessionUsageMock).toHaveBeenCalledTimes(1)

    // 切到会话 B：watcher 立刻发第二个请求并清空旧读数
    session.state.status.sessionFile = 'B.jsonl'
    await flushPromises()
    expect(sessionUsageMock).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.status-session').text()).toContain('2K')

    // 关键时序：A 的响应在 B 之后才回来 —— 必须被丢弃
    finishA(fakeUsage(999_000))
    await flushPromises()
    await nextTick()
    const text = wrapper.find('.status-session').text()
    expect(text, '会话 A 的迟到读数必须被丢弃').toContain('2K')
    expect(text).not.toContain('999K')

    wrapper.unmount()
  })

  it('切会话的第一帧就清掉旧读数，不残留上一个会话的数字', async () => {
    sessionUsageMock
      .mockResolvedValueOnce(fakeUsage(5_000))
      // B 的读数永远不回来：旧读数若没被清掉就会一直挂着
      .mockImplementationOnce(() => new Promise<SessionUsage>(() => undefined))

    const session = makeSession('A.jsonl')
    const wrapper = mountPane(session)
    await flushPromises()
    expect(wrapper.find('.status-session').text()).toContain('5K')

    session.state.status.sessionFile = 'B.jsonl'
    await nextTick()
    const text = wrapper.find('.status-session').text()
    expect(text, 'B 的读数没回来之前不能显示 A 的数').not.toContain('5K')

    wrapper.unmount()
  })
})

describe('账本读-改-写加锁（Rust 侧源码契约）', () => {
  const source = readFileSync('src-tauri/src/sessions.rs', 'utf8')
  const lockUtil = readFileSync('src-tauri/src/lock_util.rs', 'utf8')

  it('锁覆盖「重读账本 → 合并 → 写回」整段', () => {
    const body = source.slice(source.indexOf('fn session_usage_impl'))
    // 取锁统一走中毒容忍的 `crate::lock_util::lock`，所以锚点是 `lock(&LEDGER_LOCK)`
    // 而不是 `LEDGER_LOCK.lock()`：后者会被一次等价的写法统一机械打破，而契约没变。
    const lockAt = body.indexOf('lock(&LEDGER_LOCK)')
    expect(lockAt, '账本并发覆盖的修复被删掉了：缺少 LEDGER_LOCK 加锁').toBeGreaterThan(-1)
    // 锁之前允许读账本（扫描要拿起点快照、且扫描本身刻意在锁外做磁盘 IO），
    // 但**锁之后**必须重读一次再写：用扫描前那份陈旧快照合并会抹掉别会话的条目。
    const rereadAt = body.indexOf('read_ledger()', lockAt)
    const writeAt = body.indexOf('write_ledger(', lockAt)
    expect(rereadAt, '锁内必须重读账本，不能拿锁外快照直接写回').toBeGreaterThan(lockAt)
    expect(writeAt, '锁内必须写回账本').toBeGreaterThan(rereadAt)
  })

  it('锁中毒不 panic（一次 panic 不能让用量统计永久失效）', () => {
    const body = source.slice(source.indexOf('fn session_usage_impl'))
    // 拆成两处断言：账本必须走统一的取锁入口（不退化成裸 unwrap），
    // 而该入口本身必须做中毒恢复。任一处退化都会红。
    const lockAt = body.indexOf('lock(&LEDGER_LOCK)')
    expect(lockAt, '账本取锁必须走中毒容忍的 lock()').toBeGreaterThan(-1)
    expect(body.slice(lockAt, lockAt + 40), '账本取锁不得退回裸 unwrap').not.toContain('.unwrap()')
    expect(lockUtil, 'lock_util::lock 必须恢复中毒的锁').toContain('into_inner()')
  })
})
