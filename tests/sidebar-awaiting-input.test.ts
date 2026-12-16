/**
 * 侧栏「待确认」标记：会话卡在等用户应答的 UI 请求上时必须显式可辨。
 *
 * 起因：这类会话从外面看和普通空闲会话一模一样——没有帧、没有红点，
 * 用户既不知道它在等人点，也可能就把它晾在那儿。现场里正是这种会话
 * 从 23:20 挂到次日 08:17 没人发现（同时把空闲回收一起拖死）。
 *
 * 走真实注册表（bindTaskSession + registerSession）而不是 mock 模块内部调用：
 * isTaskAwaitingInput 依赖模块私有的 getTaskSession，mock 导出绕不过去，
 * 那样测出来的是假绿。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from '@/components/MyUI'
import {
  bindTaskSession,
  disposeAllSessions,
  isTaskAwaitingInput,
  markPlanViewed,
  markSessionPlansViewed,
  registerSession,
  removeSession,
  STALE_BUSY_MS,
  UI_REQUEST_LIVENESS_MS,
} from '@/services/omp/session-registry'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { OmpUiRequest } from '@/api/omp/types'

setupMyUII18n(i18n)

const TAB = 'tab-await'

function makeRequest(requestedAt: number | undefined): OmpUiRequest {
  return { id: 'r1', kind: 'confirm', title: 't', message: 'm', options: [], requestedAt } as OmpUiRequest
}

/** 造一个在册会话：isTaskAwaitingInput 走的是 tabId 绑定，不依赖 pinia */
function register(
  uiRequests: OmpUiRequest[],
  streaming = false,
  opts: { messages?: unknown[]; exited?: boolean; retrying?: boolean; retryStartedAt?: number } = {},
): void {
  const session = {
    tabId: TAB,
    isDisposed: false,
    dispose: () => {},
    onRuntimeRelease: undefined,
    state: {
      status: {
        streaming,
        awaitingResponse: false,
        retrying: opts.retrying ?? false,
        retryStartedAt: opts.retryStartedAt ?? 0,
        exitCode: opts.exited ? 1 : null,
        exited: opts.exited ?? false,
        queuedMessageCount: 0,
      },
      messages: opts.messages ?? [],
      subagents: [],
      uiRequests,
      lastFrameAt: Date.now(),
    },
  } as unknown as OmpSession
  bindTaskSession('task-1', TAB)
  registerSession(session)
}

/** 计划待确认：助手消息正文带「## 实施计划」标题 */
function planMessage(id: string, streaming = false) {
  return {
    id,
    role: 'assistant',
    text: '分析完毕。\n\n## 实施计划\n\n1. 改 A',
    thinking: '',
    tools: [],
    streaming,
  }
}

const userMessage = { id: 'q1', role: 'user', text: '帮我做点事', thinking: '', tools: [], streaming: false }

beforeEach(() => {
  disposeAllSessions()
})

describe('isTaskAwaitingInput', () => {
  it('有待应答的 UI 请求时为真', () => {
    register([makeRequest(Date.now())])
    expect(isTaskAwaitingInput('task-1')).toBe(true)
  })

  it('没有待应答请求时为假', () => {
    register([])
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('进程不在册时为假，不报错', () => {
    expect(isTaskAwaitingInput('missing')).toBe(false)
  })

  it('过期的 UI 请求不再标记（与 isSessionBusy 同一上界）', () => {
    register([makeRequest(Date.now() - UI_REQUEST_LIVENESS_MS - 1000)])
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('拿不到时刻的请求按「刚到」处理，宁可多标也不漏', () => {
    register([makeRequest(undefined)])
    expect(isTaskAwaitingInput('task-1')).toBe(true)
  })

  it('正在流式输出但无待应答请求时不标记——这属于「在干活」不是「等你」', () => {
    register([], true)
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })
})

/**
 * 智能计划待确认：会话停在「按计划执行 / 调整计划」卡片上等用户点一下，
 * 从侧栏看却和普通空闲会话一模一样——现场里用户就是这样漏掉了确认。
 * 判定与消息流的计划卡片同源（turn-stats 的 findPendingPlanId）。
 */
describe('isTaskAwaitingInput 认智能计划待确认', () => {
  it('回合已停、末尾挂着计划消息 → 标记为待确认', () => {
    register([], false, { messages: [userMessage, planMessage('p1')] })
    expect(isTaskAwaitingInput('task-1')).toBe(true)
  })

  it('计划之后又发了消息（已确认 / 已调整）→ 不再标记', () => {
    register([], false, { messages: [userMessage, planMessage('p1'), { ...userMessage, id: 'q2' }] })
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('模型还在写计划（流式中）→ 不标记：此刻按钮本就禁用，标了是催错人', () => {
    register([], true, { messages: [userMessage, planMessage('p1', true)] })
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('进程已退出 → 不标记：死会话上永远等不到确认', () => {
    register([], false, { messages: [userMessage, planMessage('p1')], exited: true })
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('普通回答（无计划标题）不标记', () => {
    register([], false, { messages: [userMessage, { ...planMessage('a1'), text: '做完了。' }] })
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('计划以失败收尾（半截消息）→ 不标记', () => {
    register([], false, {
      messages: [userMessage, { ...planMessage('p1'), stopReason: 'error' }],
    })
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('失败后重试续写成功（新消息不含标题）→ 按轮末成功消息标记', () => {
    register([], false, {
      messages: [
        userMessage,
        { ...planMessage('m-fail'), stopReason: 'error' },
        { ...planMessage('m-ok'), text: '续写正文', stopReason: 'stop' },
      ],
    })
    expect(isTaskAwaitingInput('task-1')).toBe(true)
    // 记账也挂在新锚点上，而不是失败半截消息
    expect(markSessionPlansViewed('task-1')).toBe(true)
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('自动重试退避/在途期间 → 不标记', () => {
    register([], false, { messages: [userMessage, planMessage('p1')], retrying: true, retryStartedAt: Date.now() })
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })
})

describe('SidebarSessionRow 的待确认呈现', () => {
  async function mountRow(props: Record<string, unknown>) {
    const mod = await import('@/layouts/components/SidebarSessionRow.vue')
    return mount(mod.default, {
      props: {
        task: { id: 't1', title: '会话', cwd: 'F:\\demo', modified: Date.now() },
        active: false,
        pinned: false,
        alive: true,
        runState: 'stopped',
        runTitle: '',
        timeText: '刚刚',
        menuItems: [],
        registerMenu: () => {},
        onMenuVisible: () => {},
        ...props,
      },
      global: { plugins: [i18n] },
    })
  }

  it('待确认时渲染指针图标并给行加 is-awaiting 类', async () => {
    const wrapper = await mountRow({ awaitingInput: true })
    expect(wrapper.find('.wb-task').classes()).toContain('is-awaiting')
    expect(wrapper.find('.wb-task-await').exists()).toBe(true)
  })

  it('计划待确认的会话：从注册表判定到行上出现标记（侧栏真实接线）', async () => {
    // 端到端锁住用户看到的结论：注册表里这个会话停在等确认 → 行上必须有标记。
    // 只测 isTaskAwaitingInput 或只测组件 props 都锁不住「接线断了」这种回归。
    register([], false, { messages: [userMessage, planMessage('p1')] })
    const wrapper = await mountRow({ awaitingInput: isTaskAwaitingInput('task-1') })
    expect(wrapper.find('.wb-task-await').exists()).toBe(true)
    expect(wrapper.find('.wb-task').classes()).toContain('is-awaiting')
  })

  it('普通会话不渲染任何待确认标记', async () => {
    const wrapper = await mountRow({ awaitingInput: false })
    expect(wrapper.find('.wb-task').classes()).not.toContain('is-awaiting')
    expect(wrapper.find('.wb-task-await').exists()).toBe(false)
  })

  it('未传 awaitingInput 时按「无」处理（缺省不误报）', async () => {
    const wrapper = await mountRow({})
    expect(wrapper.find('.wb-task-await').exists()).toBe(false)
  })

  it('回收后不再标记', () => {
    register([makeRequest(Date.now())])
    expect(isTaskAwaitingInput('task-1')).toBe(true)
    removeSession(TAB)
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('工具上界必须长于 Bash 的 300s 墙钟，否则长工具会被误当成卡死', () => {
    expect(STALE_BUSY_MS).toBeGreaterThan(300_000)
  })
})

describe('侧栏「待确认」标记的已查看抑制', () => {
  it('计划待确认时先标记，记下已查看后不再标记', () => {
    register([], false, { messages: [planMessage('p1')] })
    expect(isTaskAwaitingInput('task-1')).toBe(true)

    // 打开会话 → 记账
    expect(markSessionPlansViewed('task-1')).toBe(true)
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('看过第一条计划不影响之后新产出的计划（按 message id 记账）', () => {
    register([], false, { messages: [planMessage('p1')] })
    markSessionPlansViewed('task-1')
    expect(isTaskAwaitingInput('task-1')).toBe(false)

    // 同一会话又产出一条新计划：应重新提醒
    register([], false, { messages: [planMessage('p1'), planMessage('p2')] })
    expect(isTaskAwaitingInput('task-1')).toBe(true)

    markSessionPlansViewed('task-1')
    expect(isTaskAwaitingInput('task-1')).toBe(false)
  })

  it('没有待确认计划时记账是 no-op（返回 false）', () => {
    register([], false, { messages: [userMessage] })
    expect(markSessionPlansViewed('task-1')).toBe(false)
  })

  it('UI 请求类待确认不受「已查看」影响（那条要靠真应答）', () => {
    register([makeRequest(Date.now())])
    markPlanViewed('task-1', 'p1')
    expect(isTaskAwaitingInput('task-1')).toBe(true)
  })
})
