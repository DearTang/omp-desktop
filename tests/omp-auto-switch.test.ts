/**
 * 自动切换引擎：手动执行（runRuleNow）与自动触发共用同一条 applyRule 链路。
 *
 * 重点守护「手动执行」这条新增路径：
 * - 跳过规则种类（定时不到点、配额没耗尽也能跑）；
 * - 对当前所有可用会话逐个匹配源模型并 setModel；
 * - 无论切没切到都留日志（手动执行要能回答「点了为什么没动静」）。
 * 会话对象为轻量 fake（注册表在册 + setModel 计数），设置用真实 Pinia store。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/components/MyUI', () => ({ toast: vi.fn() }))
// 侧栏列表是 applyRule 的候选集之一。测试环境不是 Tauri runtime，
// bridge 会落到 mock 层并返回 mock 数据（条数随 mock 变动），
// 那会让「只关心 live 会话」的用例断言到一个与本用例无关的 candidates。
// 这里显式接管：本文件造什么数据，候选集就是什么。
vi.mock('@/api/omp/commands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/omp/commands')>()),
  listSessions: vi.fn(async () => []),
}))

import { toast } from '@/components/MyUI'
import { runRuleNow } from '@/services/omp/auto-switch'
import { createTranscriptState } from '@/services/omp/transcript'
import { disposeAllSessions, registerSession } from '@/services/omp/session-registry'
import { useOmpAutoswitchStore, type AutoSwitchRule } from '@/stores/modules/omp-autoswitch'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import type { OmpSession } from '@/services/omp/rpc-client'

/** 轻量会话替身：带当前模型、存活标志与 setModel 调用记录 */
function fakeSession(tabId: string, model: string, options: { exitCode?: number | null } = {}) {
  const state = createTranscriptState()
  state.status.model = model
  state.status.exitCode = options.exitCode ?? null
  let disposed = false
  const session = {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    onRuntimeRelease: undefined as ((reason: string) => void) | undefined,
    dispose: vi.fn(() => {
      disposed = true
      session.onRuntimeRelease?.('disposed')
    }),
    setModel: vi.fn(async () => undefined),
  }
  return session as unknown as OmpSession & { setModel: ReturnType<typeof vi.fn> }
}

function rule(overrides: Partial<AutoSwitchRule> = {}): AutoSwitchRule {
  return {
    id: 'as-test',
    name: '测试规则',
    kind: 'schedule',
    enabled: true,
    time: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    fromSelector: '',
    toSelector: 'target/model-b',
    switchPrimary: false,
    ...overrides,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  // 侧栏列表是 applyRule 的候选集之一；Pinia 按测试文件共享状态实例，
  // 不显式清空会让「未运行会话」用例造的 task 渗进只关心 live 会话的旧用例。
  useOmpTasksStore().tasks = []
})

afterEach(() => {
  disposeAllSessions()
})

describe('手动执行规则（runRuleNow）', () => {
  it('不看触发条件：定时规则没到点也照跑', async () => {
    const session = fakeSession('t1', 'src/model-a')
    registerSession(session)

    // 规则是 schedule；当前时间与 time 无关，手动执行必须仍然生效
    const result = await runRuleNow(rule())

    expect(session.setModel).toHaveBeenCalledWith('target/model-b')
    expect(result.switched).toBe(1)
    expect(result.candidates).toBe(1)
  })

  it('对全部可用会话生效，跳过已退出与已释放的', async () => {
    const alive = fakeSession('t-alive', 'src/model-a')
    const exited = fakeSession('t-exited', 'src/model-a', { exitCode: 0 })
    registerSession(alive)
    registerSession(exited)

    const result = await runRuleNow(rule())

    expect(alive.setModel).toHaveBeenCalledTimes(1)
    expect(exited.setModel).not.toHaveBeenCalled()
    // 已退出的会话不算候选，否则手动执行的计数会把死会话算进去
    expect(result.candidates).toBe(1)
  })

  it('源模型为空 = 任意会话都切；指定源模型时只切匹配的', async () => {
    const a = fakeSession('t-a', 'src/model-a')
    const b = fakeSession('t-b', 'other/model-c')
    registerSession(a)
    registerSession(b)

    const anyResult = await runRuleNow(rule())
    expect(anyResult.switched).toBe(2)

    // 换成指定源模型：只有 a 匹配
    a.setModel.mockClear()
    b.setModel.mockClear()
    const filtered = await runRuleNow(rule({ fromSelector: 'src/model-a' }))
    expect(a.setModel).toHaveBeenCalledTimes(1)
    expect(b.setModel).not.toHaveBeenCalled()
    expect(filtered.switched).toBe(1)
    // 非匹配会话连「匹配数」都不算
    expect(filtered.matched).toBe(1)
  })

  it('源模型宽松匹配：裸 id 与 provider/id 互相兼容', async () => {
    const session = fakeSession('t-bare', 'model-a')
    registerSession(session)

    const result = await runRuleNow(rule({ fromSelector: 'src/model-a' }))

    expect(session.setModel).toHaveBeenCalledWith('target/model-b')
    expect(result.switched).toBe(1)
  })

  it('已是目标模型的会话不重复切换，但计入匹配数', async () => {
    const session = fakeSession('t-same', 'target/model-b')
    registerSession(session)

    const result = await runRuleNow(rule())

    expect(session.setModel).not.toHaveBeenCalled()
    expect(result.matched).toBe(1)
    expect(result.switched).toBe(0)
  })

  it('单个会话切换失败不影响其余会话，失败数如实统计', async () => {
    const bad = fakeSession('t-bad', 'src/model-a')
    const good = fakeSession('t-good', 'src/model-a')
    bad.setModel.mockRejectedValue(new Error('会话忙'))
    registerSession(bad)
    registerSession(good)

    const result = await runRuleNow(rule())

    expect(good.setModel).toHaveBeenCalledTimes(1)
    expect(result.switched).toBe(1)
    expect(result.failed).toBe(1)
  })

  it('手动执行必定留日志（0 会话也留），触发方式记为 manual', async () => {
    const autoswitch = useOmpAutoswitchStore()
    const session = fakeSession('t1', 'target/model-b')
    registerSession(session)

    // 一个会话都没切（已是目标模型），日志仍要有：这正是「点了为什么没动静」的答案
    await runRuleNow(rule({ name: '空跑规则' }))

    expect(autoswitch.logs).toHaveLength(1)
    expect(autoswitch.logs[0].trigger).toBe('manual')
    expect(autoswitch.logs[0].sessions).toBe(0)
    expect(autoswitch.logs[0].rule).toBe('空跑规则')
  })

  it('无可用会话时日志里的 from 回落为「任意模型」而不是空串', async () => {
    const autoswitch = useOmpAutoswitchStore()

    await runRuleNow(rule())

    expect(autoswitch.logs).toHaveLength(1)
    expect(autoswitch.logs[0].from).toBe('任意模型')
  })

  it('手动执行不弹引擎级 toast（结果由面板按统计细说）', async () => {
    const session = fakeSession('t1', 'src/model-a')
    registerSession(session)

    await runRuleNow(rule())

    expect(toast).not.toHaveBeenCalled()
  })

  it('switchPrimary 勾选时同步改默认模型', async () => {
    const settings = useOmpSettingsStore()
    registerSession(fakeSession('t1', 'src/model-a'))

    const result = await runRuleNow(rule({ switchPrimary: true }))

    expect(result.primaryChanged).toBe(true)
    expect(settings.activeSelector).toBe('target/model-b')
  })

  it('默认模型本就是目标时不算变更（primaryChanged 为 false）', async () => {
    const settings = useOmpSettingsStore()
    settings.setActiveSelector('target/model-b')

    const result = await runRuleNow(rule({ switchPrimary: true }))

    expect(result.primaryChanged).toBe(false)
  })

  it('目标供应商被禁用：不切换、不登记，手动执行仍留日志并带上原因', async () => {
    const settings = useOmpSettingsStore()
    settings.disabledProviders = ['target']
    const session = fakeSession('t1', 'src/model-a')
    registerSession(session)

    const result = await runRuleNow(rule())

    expect(session.setModel).not.toHaveBeenCalled()
    expect(result.switched).toBe(0)
    expect(result.pending).toBe(0)
    expect(result.skipped).toBe('provider-disabled')
    const logs = useOmpAutoswitchStore().logs
    expect(logs).toHaveLength(1)
    expect(logs[0].trigger).toBe('manual')
  })
})

/**
 * 未运行会话（只有 jsonl、没有 omp 进程）：
 * set_model 发不出去，改为登记 pendingModels，等打开会话时由 --model 注入生效。
 */
describe('未运行会话的待切换登记', () => {
  /** 往侧栏列表塞一条未运行会话；model 为 jsonl 里最后一条 model_change 读出来的值 */
  function seedTask(id: string, model: string) {
    const tasks = useOmpTasksStore()
    tasks.tasks = [
      ...tasks.tasks,
      { id, title: id, cwd: 'F:/demo', file: `${id}.jsonl`, timestamp: '2026-10-01T00-00-00Z', modified: 1, model },
    ]
    // 列表已就位，避免 applyRule 走 loadTasks 去打真实桥接
    tasks.loadedAt = Date.now()
  }

  it('未运行会话不发 setModel，只登记待切换', async () => {
    const autoswitch = useOmpAutoswitchStore()
    seedTask('hist-1', 'src/model-a')

    const result = await runRuleNow(rule())

    expect(result.switched).toBe(0)
    expect(result.pending).toBe(1)
    expect(autoswitch.pendingModels['hist-1']).toBe('target/model-b')
  })

  it('未运行会话同样受源模型过滤约束', async () => {
    const autoswitch = useOmpAutoswitchStore()
    seedTask('hist-match', 'src/model-a')
    seedTask('hist-other', 'other/model-c')

    const result = await runRuleNow(rule({ fromSelector: 'src/model-a' }))

    expect(autoswitch.pendingModels['hist-match']).toBe('target/model-b')
    expect(autoswitch.pendingModels['hist-other']).toBeUndefined()
    expect(result.pending).toBe(1)
  })

  it('模型未知（会话文件无 model_change）时按任意模型放行', async () => {
    const autoswitch = useOmpAutoswitchStore()
    seedTask('hist-unknown', '')

    const result = await runRuleNow(rule({ fromSelector: 'src/model-a' }))

    expect(autoswitch.pendingModels['hist-unknown']).toBe('target/model-b')
    expect(result.pending).toBe(1)
  })

  it('已是目标模型的未运行会话不登记', async () => {
    const autoswitch = useOmpAutoswitchStore()
    seedTask('hist-same', 'target/model-b')

    const result = await runRuleNow(rule())

    expect(result.pending).toBe(0)
    expect(autoswitch.pendingModels['hist-same']).toBeUndefined()
  })

  it('运行中的会话不被待切换重复登记', async () => {
    const autoswitch = useOmpAutoswitchStore()
    // tabId 与侧栏 id 同源时代表同一个会话，只能即时切一次
    const session = fakeSession('live-1', 'src/model-a')
    registerSession(session)
    seedTask('live-1', 'src/model-a')

    const result = await runRuleNow(rule())

    expect(session.setModel).toHaveBeenCalledTimes(1)
    expect(result.switched).toBe(1)
    expect(result.pending).toBe(0)
    expect(autoswitch.pendingModels['live-1']).toBeUndefined()
  })

  it('待切换登记会累加，不覆盖既有条目', async () => {
    const autoswitch = useOmpAutoswitchStore()
    autoswitch.setPendingModels({ earlier: 'target/model-b' })
    seedTask('later', 'src/model-a')

    await runRuleNow(rule())

    expect(autoswitch.pendingModels.earlier).toBe('target/model-b')
    expect(autoswitch.pendingModels.later).toBe('target/model-b')
  })

  it('takePendingModel 读取即消费，重试路径仍可复用', async () => {
    const autoswitch = useOmpAutoswitchStore()
    autoswitch.setPendingModels({ 'hist-1': 'target/model-b' })

    expect(autoswitch.takePendingModel('hist-1')).toBe('target/model-b')
    expect(autoswitch.pendingModels['hist-1']).toBeUndefined()
    expect(autoswitch.takePendingModel('hist-1')).toBe('')
  })

  it('待切换也计入日志的会话数（否则静默无痕）', async () => {
    const autoswitch = useOmpAutoswitchStore()
    seedTask('hist-1', 'src/model-a')

    await runRuleNow(rule())

    expect(autoswitch.logs[0].sessions).toBe(1)
  })
})
