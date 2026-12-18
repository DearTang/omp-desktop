/**
 * 子智能体可视化：消息流每问小结行的运行数角标 + 右侧运行详情面板 + 六态展示状态机。
 * 覆盖：运行中才显示角标并计数、详情面板的状态/时长/任务说明/类型与后台标记/输出渲染、
 * runStateOf 的 interrupted/cancelled 推导、typed 子代理提取、summarizeTools 的 idle 上下文。
 *
 * v1.28.0：角标从输入栏挪到 MessageRow 的每问小结行（子智能体是这一轮的事，
 * 画在输入栏里既不知道是哪一轮，位置也和「这轮跑完了没」毫无关系）。
 * 因而这里的渲染断言挂在 MessageRow 上，输入栏只断言「不再有这个角标」。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineComponent, h } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import AgentDetailPanel from '@/views/workbench/components/AgentDetailPanel.vue'
import ComposerBar from '@/views/workbench/components/ComposerBar.vue'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import { computeTurnSummaries } from '@/services/omp/turn-stats'
import { formatIntlDate } from '@/utils/intl'
import {
  agentLabel,
  runStateOf,
  subagentTypeOf,
  summarizeTools,
  type AgentRun,
} from '@/views/workbench/components/task-hud'
import type { ToolCallView } from '@/services/omp/transcript'

setupMyUII18n(i18n)

/** el-input 轻量替身（避开 autosize 在 happy-dom 下的重构噪音，与 omp-composer 测试一致） */
const ElInputStub = defineComponent({
  name: 'ElInput',
  inheritAttrs: true,
  props: { modelValue: { type: String, default: '' }, type: { type: String, default: 'text' } },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    return () =>
      h('textarea', {
        value: props.modelValue,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})

function tool(overrides: Record<string, unknown>) {
  return { id: 'a1', name: 'task', argsText: '{"agent":"explore","prompt":"查令牌"}', output: '', status: 'success', ...overrides }
}

function makeSession(tools: unknown[], subagents?: unknown[], statusOverride?: Record<string, unknown>) {
  return {
    tabId: 'tab-1',
    state: {
      // 默认流式中：running 的工具调用不会被降级为「已中断」
      status: { streaming: true, exited: false, model: '', thinkingLevel: '', fastMode: false, ...statusOverride },
      models: [],
      commands: [],
      messages: [{ id: 'm1', role: 'assistant', text: '', thinking: '', tools, streaming: false }],
      // 不传时保持 undefined：老会话 / 精简状态没有这份快照，计算属性必须容错
      subagents,
    },
    setModel: async () => undefined,
    setThinkingLevel: async () => undefined,
    setFastMode: async () => undefined,
    prompt: async () => undefined,
    abort: async () => undefined,
  }
}

function mountComposer(
  tools: unknown[],
  subagents?: unknown[],
  statusOverride?: Record<string, unknown>,
) {
  return mount(ComposerBar, {
    props: { session: makeSession(tools, subagents, statusOverride) as never },
    global: {
      plugins: [i18n, ElementPlus, createPinia()],
      stubs: { ElInput: ElInputStub },
    },
  })
}

function agent(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: 'a1',
    label: 'explore',
    status: 'running',
    state: 'running',
    prompt: '查令牌引用',
    output: '',
    background: false,
    ...overrides,
  }
}

function mountDetail(value: AgentRun) {
  return mount(AgentDetailPanel, {
    props: { agent: value, session: null },
    global: { plugins: [i18n, ElementPlus] },
  })
}

/**
 * 挂一条消息行（只带小结）。
 *
 * 角标已从消息行搬进输入栏：这里保留本函数是因为「每问小结」仍是消息行的职责，
 * 运行计数的新家在 ComposerBar（见下方「输入栏运行计数」describe）。
 */
function mountRow(agents: Array<{ id: string; label: string }> | null) {
  const now = Date.now()
  const messages = [
    { id: 'q1', role: 'user' as const, text: '跑一下', thinking: '', tools: [], streaming: false, timestamp: now - 30_000, usage: 0 },
    { id: 'a1', role: 'assistant' as const, text: '好', thinking: '', tools: [], streaming: false, timestamp: now, usage: 0 },
  ]
  const [summary] = computeTurnSummaries(messages, now, { live: true })
  return mount(MessageRow, {
    props: {
      message: messages[1] as never,
      summary: summary ?? null,
      busy: true,
      pendingPlanId: null,
      runningAgents: agents,
    },
    global: { plugins: [i18n, ElementPlus, createPinia()] },
  })
}

describe('消息流：每问小结的后台任务胶囊', () => {
  it('有后台任务仍在运行时展示数量胶囊，没有时不渲染', () => {
    const now = Date.now()
    const messages = [
      { id: 'q1', role: 'user' as const, text: '跑测试', thinking: '', tools: [], streaming: false, timestamp: now - 30_000, usage: 0 },
      {
        id: 'a1',
        role: 'assistant' as const,
        text: '好',
        thinking: '',
        streaming: false,
        timestamp: now,
        usage: 0,
        tools: [
          { id: 't1', name: 'bash', argsText: '', output: '', status: 'success' as const, backgroundJob: { jobId: 'pnpm-exec-1' } },
          { id: 't2', name: 'eval', argsText: '', output: '', status: 'success' as const, backgroundJob: { jobId: 'eval-js-2' } },
        ],
      },
    ]
    const [summary] = computeTurnSummaries(messages as never, now, { live: true })
    const wrapper = mount(MessageRow, {
      props: { message: messages[1] as never, summary: summary ?? null, busy: false, pendingPlanId: null },
      global: { plugins: [i18n, ElementPlus, createPinia()] },
    })
    const chip = wrapper.find('.turn-chip-background')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toMatch(/2/)

    const plain = mountRow([{ id: 'a1', label: 'scout' }])
    expect(plain.find('.turn-chip-background').exists()).toBe(false)
  })
})

describe('消息流：运行中的智能体角标', () => {
  it('消息行不再渲染子智能体角标（计数已搬进输入栏）', () => {
    const wrapper = mountRow([
      { id: 'a1', label: 'explore' },
      { id: 'a2', label: 'review' },
    ])
    expect(wrapper.find('.agent-chip').exists()).toBe(false)
    // 小结本身仍在（Tokens / 耗时两枚胶囊）
    expect(wrapper.find('.turn-summary').exists()).toBe(true)
  })

  it('输入栏与状态条都不再有子智能体角标类名', () => {
    const composer = mountComposer([
      tool({ id: 'a1', status: 'running', startedAt: Date.now() - 60_000 }),
      tool({ id: 'a2', status: 'running', startedAt: Date.now() - 5_000 }),
    ])
    expect(composer.find('.agent-badge').exists()).toBe(false)

    const paneSource = readFileSync(
      resolve(process.cwd(), 'src/views/workbench/components/TranscriptPane.vue'),
      'utf8',
    )
    expect(paneSource).not.toContain('status-tool-btn')
  })
})

describe('输入栏：运行计数芯片（图标 + 数字）', () => {
  it('运行中的子智能体与终端各出一枚，只展示数字不写文字', () => {
    const wrapper = mountComposer(
      [
        tool({ id: 'a1', status: 'running', startedAt: Date.now() - 60_000 }),
        // 终端调用（bash）才会计入终端芯片：tool() 默认 name 是 task
        tool({ id: 'c1', name: 'bash', argsText: '{"command":"pnpm test"}', status: 'running', startedAt: Date.now() - 3_000 }),
      ],
      [{ id: 'bg1', index: 0, agent: 'scout', status: 'running', lastUpdate: 0 }],
    )
    const chips = wrapper.findAll('.live-count')
    expect(chips).toHaveLength(2)
    expect(wrapper.find('.live-count-num').text()).toMatch(/^\d+$/)
    // 两枚芯片的图标分别是 Robot 与 Terminal
    expect(wrapper.html()).toContain('live-count-icon')
  })

  it('回合未在跑时不渲染计数（数字随 liveTurn 隐现）', () => {
    const wrapper = mountComposer([], [], { streaming: false, exited: true })
    expect(wrapper.findAll('.live-count')).toHaveLength(0)
  })

  it('subagents 快照缺失时不崩（老会话 / 精简状态）', () => {
    const wrapper = mountComposer(
      [tool({ id: 'a1', status: 'running', startedAt: Date.now() - 1000 })],
      undefined,
    )
    expect(wrapper.find('.composer-bar').exists()).toBe(true)
  })
})

describe('子智能体运行详情面板', () => {
  it('运行中：展示名称、状态、已运行时长、任务说明与输出', () => {
    const wrapper = mountDetail(
      agent({ startedAt: Date.now() - 95_000, output: '第一条进展\n第二条进展' }),
    )
    const text = wrapper.text()
    expect(text).toContain('explore')
    expect(text).toContain('运行中')
    expect(text).toContain('已运行')
    expect(text).toContain('1分35秒')
    expect(text).toContain('查令牌引用')
    expect(text).toContain('第一条进展')
    // 运行中输出未知：不显示「暂无输出」占位
    expect(text).not.toContain('暂无输出')
  })

  it('已结束：改用「耗时」并显示 durationMs', () => {
    const wrapper = mountDetail(agent({ status: 'success', state: 'success', durationMs: 125_000 }))
    expect(wrapper.text()).toContain('耗时')
    expect(wrapper.text()).toContain('2分5秒')
    expect(wrapper.text()).not.toContain('已运行')
  })

  it('失败状态与空输出占位', () => {
    const wrapper = mountDetail(agent({ status: 'error', state: 'failed', output: '' }))
    expect(wrapper.text()).toContain('失败')
    expect(wrapper.text()).toContain('暂无输出')
  })

  it('取消/中断与 completed 区分展示；类型与后台标记可见', () => {
    const cancelled = mountDetail(agent({ status: 'error', state: 'cancelled' }))
    expect(cancelled.text()).toContain('已取消')

    const interrupted = mountDetail(agent({ status: 'running', state: 'interrupted' }))
    expect(interrupted.text()).toContain('已中断')

    const typed = mountDetail(agent({ type: 'Explore', background: true }))
    expect(typed.text()).toContain('Explore')
    expect(typed.text()).toContain('后台')
  })

  it('运行中：当前活动与子智能体自身输出尾窗（后台派发没有父工具输出）', () => {
    // 现场：批量/后台派发的 task 工具派发即返回，父工具卡 output 恒为空。
    // 用户看到的「看不到详细输出信息」就是指这个——只在 output 上取内容永远是一片空白。
    const wrapper = mountDetail(
      agent({
        startedAt: Date.now() - 12_000,
        output: '',
        progress: {
          lastIntent: '定位座位图组件',
          currentTool: 'grep',
          currentToolArgs: '{pattern:"seat"}',
          recentOutput: ['先读到的一行', '后写入的一行'],
        },
      }),
    )
    const text = wrapper.text()
    expect(text).toContain('定位座位图组件')
    expect(text).toContain('先读到的一行')
    expect(text).toContain('后写入的一行')
    // 尾窗标题与「运行输出」区分：这里只有最近几行
    expect(text).toContain('实时输出')
    expect(text).not.toContain('暂无输出')
  })

  it('无意图说明时活动行退回「工具名 + 参数摘要」；终态不显示活动', () => {
    const fromTool = mountDetail(
      agent({
        progress: { currentTool: 'read', currentToolArgs: '{path:"a.ts"}', recentOutput: [] },
      }),
    )
    expect(fromTool.text()).toContain('read')
    expect(fromTool.text()).toContain('{path:"a.ts"}')

    const done = mountDetail(
      agent({
        state: 'success',
        status: 'success',
        durationMs: 1000,
        progress: { currentTool: 'read', lastIntent: '旧意图', recentOutput: [] },
      }),
    )
    expect(done.find('.agent-activity').exists()).toBe(false)
  })

  it('终态优先展示 task 工具交回的完整结果（比 8 行尾窗更全）', () => {
    const wrapper = mountDetail(
      agent({
        state: 'success',
        status: 'success',
        durationMs: 2000,
        output: '完整结论：三处引用已核对完毕。',
        progress: { recentOutput: ['尾窗中的一行'] },
      }),
    )
    expect(wrapper.text()).toContain('完整结论：三处引用已核对完毕。')
    expect(wrapper.text()).not.toContain('尾窗中的一行')
    expect(wrapper.text()).not.toContain('实时输出')
  })

  it('点击关闭按钮抛出 close 事件', async () => {
    const wrapper = mountDetail(agent({}))
    // 头部第一个按钮是刷新（仅在能接转录时出现），关闭是最后一个
    await wrapper.findAll('.agent-btn').at(-1)!.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('时间行给出开始 / 结束时刻（此前详情面板完全没有起止时间）', () => {
    const startedAt = new Date('2026-10-19T10:00:00').getTime()
    const endedAt = new Date('2026-10-19T10:00:42').getTime()
    const wrapper = mountDetail(
      agent({ status: 'success', state: 'success', startedAt, endedAt, durationMs: 42_000 }),
    )
    const cells = wrapper.findAll('.agent-time dd')
    expect(cells).toHaveLength(3)
    expect(cells[0]!.text()).toBe(formatIntlDate(startedAt, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }))
    expect(cells[1]!.text()).toBe(formatIntlDate(endedAt, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }))
    expect(cells[2]!.text()).toContain('42秒')
  })

  it('缺结束证据时只给开始时刻与耗时（不用 0 值冒充结束时间）', () => {
    const wrapper = mountDetail(agent({ startedAt: Date.now() - 5000 }))
    const labels = wrapper.findAll('.agent-time dt').map((node) => node.text())
    expect(labels).toEqual(['开始'])
  })

  it('子会话转录：有会话与快照 id 时展示会话记录并渲染消息，不是空壳', async () => {
    const messages = [
      { id: 'm1', role: 'user', text: '查一下令牌校验', thinking: '', tools: [], images: [], streaming: false },
      { id: 'm2', role: 'assistant', text: '**令牌**在 auth.ts', thinking: '', tools: [], images: [], streaming: false },
    ]
    const session = {
      subagentMessages: vi.fn().mockResolvedValue({
        sessionFile: 'sub.jsonl',
        fromByte: 0,
        nextByte: 128,
        reset: false,
        messages,
      }),
    }
    const wrapper = mount(AgentDetailPanel, {
      props: {
        agent: agent({ subagentId: 'LocalFeatureProbe', sessionFile: 'sub.jsonl' }),
        session: session as never,
      },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()

    expect(session.subagentMessages).toHaveBeenCalledWith(
      expect.objectContaining({ subagentId: 'LocalFeatureProbe', sessionFile: 'sub.jsonl', fromByte: 0 }),
    )
    const text = wrapper.text()
    expect(text).toContain('会话记录')
    expect(text).toContain('查一下令牌校验')
    expect(text).toContain('令牌')
    // 真转录取代了「实时尾窗 / 暂无输出」那一套
    expect(text).not.toContain('实时输出')
    expect(text).not.toContain('暂无输出')
  })

  it('子会话转录：无快照 id（历史恢复）降级回尾窗，不发 RPC', async () => {
    const session = { subagentMessages: vi.fn() }
    const wrapper = mount(AgentDetailPanel, {
      props: {
        agent: agent({ progress: { recentOutput: ['尾窗一行'] } }),
        session: session as never,
      },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()
    expect(session.subagentMessages).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('尾窗一行')
  })

  it('子会话转录：引擎报错时显示错误文案，不空着也不崩', async () => {
    const session = {
      subagentMessages: vi.fn().mockRejectedValue(new Error('旧版 omp 不支持该命令')),
    }
    const wrapper = mount(AgentDetailPanel, {
      props: { agent: agent({ subagentId: 'p1' }), session: session as never },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('旧版 omp 不支持该命令')
  })
})

describe('六态展示状态（runStateOf）', () => {
  it('running：流式中为 running，会话空闲则视为 interrupted', () => {
    expect(runStateOf({ status: 'running', output: '' }, false)).toBe('running')
    expect(runStateOf({ status: 'running', output: '' }, true)).toBe('interrupted')
  })

  it('error：按输出文本细分 cancelled / failed（中英文中止痕迹均可识别）', () => {
    expect(runStateOf({ status: 'error', output: 'Request aborted by user' }, false)).toBe('cancelled')
    expect(runStateOf({ status: 'error', output: '用户中断了本次操作' }, false)).toBe('cancelled')
    expect(runStateOf({ status: 'error', output: 'TypeError: cannot read properties of undefined' }, false)).toBe('failed')
  })

  it('success / unknown 原样映射，不受 idle 影响', () => {
    expect(runStateOf({ status: 'success', output: '' }, true)).toBe('success')
    expect(runStateOf({ status: 'unknown', output: '' }, false)).toBe('unknown')
    expect(runStateOf({ status: 'unknown', output: '' }, true)).toBe('unknown')
  })
})

describe('typed 子代理（subagentTypeOf）', () => {
  it('subagent_type 优先，超长类型截断', () => {
    expect(subagentTypeOf('{"subagent_type":"Explore","prompt":"x"}')).toBe('Explore')
    expect(subagentTypeOf('{"type":"judge"}')).toBe('judge')
    expect(subagentTypeOf(`{"agent":"${'a'.repeat(40)}"}`)).toBe(`${'a'.repeat(24)}…`)
  })

  it('非 JSON 或无类型字段时返回 undefined', () => {
    expect(subagentTypeOf('不是 JSON')).toBeUndefined()
    expect(subagentTypeOf('{"prompt":"x"}')).toBeUndefined()
  })
})

describe('summarizeTools 的 idle 上下文与投影字段', () => {
  it('agents 标注 state/type/background；空闲时 running 降级为 interrupted', () => {
    const tools = [
      {
        id: 'a1',
        name: 'task',
        argsText: '{"subagent_type":"Explore","description":"搜引用","prompt":"全库搜索","run_in_background":true}',
        output: '',
        status: 'running',
        startedAt: 1,
      },
      { id: 'a2', name: 'bash', argsText: '{"command":"npm test"}', output: '', status: 'success', durationMs: 500 },
      { id: 'a3', name: 'read', argsText: '{}', output: '', status: 'success' },
    ] as ToolCallView[]

    const busy = summarizeTools(tools)
    expect(busy.agents).toHaveLength(1)
    expect(busy.agents[0]?.state).toBe('running')
    expect(busy.agents[0]?.type).toBe('Explore')
    expect(busy.agents[0]?.background).toBe(true)
    expect(busy.agents[0]?.label).toBe('搜引用')
    expect(busy.terminal.total).toBe(1)
    expect(busy.terminal.runs[0]?.state).toBe('success')

    const idle = summarizeTools(tools, { idle: true })
    expect(idle.agents[0]?.state).toBe('interrupted')
    expect(idle.terminal.runs[0]?.state).toBe('success')
  })

  it('agentLabel 对 ZCode 风格参数（subagent_type+description+prompt）取 description 做标签', () => {
    expect(agentLabel('{"subagent_type":"Explore","description":"搜引用","prompt":"全库搜索"}')).toBe('搜引用')
  })
})

/**
 * 批量 task 调用（omp 的 `{context, tasks:[…]}` 形态）展开成每个子智能体一条。
 *
 * 实锤来源：会话 01a13e52 的一次 task 调用派发了 ZhipuQuotaScout 与
 * MinimaxProviderScout 两只 scout，面板此前只出一条（label 还退化成整段参数 JSON）。
 * omp 的批量 schema 里没有 run_in_background——批量派发天生脱离父回合，
 * 所以每条都必须带后台标，否则后台完成通知永远不触发。
 */
describe('批量 task 调用（tasks[]）逐只展开', () => {
  const batchArgs = JSON.stringify({
    i: '摸清智谱额度重置实现',
    context: '# Goal 在 F:/projects/ompDesktop 中……',
    tasks: [
      { task: '摸清智谱现有实现', solutionSpace: '只读调查', name: 'ZhipuQuotaScout', agent: 'scout' },
      { task: '摸清 MiniMax 接口', solutionSpace: '可抓包', name: 'MinimaxProviderScout', agent: 'scout' },
    ],
  })

  it('一次调用派发两只子智能体 → 面板出两条，标签/类型/任务说明各取自身字段', () => {
    const summary = summarizeTools([
      { id: 'call-1', name: 'task', argsText: batchArgs, output: '', status: 'running', startedAt: 5 },
    ] as ToolCallView[])

    expect(summary.agents).toHaveLength(2)
    expect(summary.agents.map((item) => item.label)).toEqual(['ZhipuQuotaScout', 'MinimaxProviderScout'])
    expect(summary.agents.every((item) => item.type === 'scout')).toBe(true)
    expect(summary.agents[0]?.prompt).toBe('摸清智谱现有实现')
    expect(summary.agents[1]?.prompt).toBe('摸清 MiniMax 接口')
  })

  it('每条 id 唯一（批量内不同派生），批量天生后台', () => {
    const summary = summarizeTools([
      { id: 'call-1', name: 'task', argsText: batchArgs, output: '', status: 'running', startedAt: 5 },
    ] as ToolCallView[])

    const ids = summary.agents.map((item) => item.id)
    expect(new Set(ids).size).toBe(2)
    expect(summary.agents.every((item) => item.background)).toBe(true)
    // 时长沿用父调用：批量派发只在 spawn 时返回，起止时刻属于整批
    expect(summary.agents.every((item) => item.startedAt === 5)).toBe(true)
  })

  it('tasks 缺失或非数组时退回单条（旧形态不受影响）', () => {
    const legacy = summarizeTools([
      { id: 'call-2', name: 'task', argsText: '{"agent":"explore","prompt":"查令牌"}', output: '', status: 'success' },
    ] as ToolCallView[])
    expect(legacy.agents).toHaveLength(1)
    expect(legacy.agents[0]?.label).toBe('explore')
    expect(legacy.agents[0]?.background).toBe(false)

    const rejected = summarizeTools([
      { id: 'call-3', name: 'task', argsText: '{"i":"漏了 tasks"}', output: '', status: 'error' },
    ] as ToolCallView[])
    expect(rejected.agents).toHaveLength(1)
    expect(rejected.agents[0]?.state).toBe('failed')
  })

  it('批量元素的 run_in_background:false 不抹掉天生后台（omp 批量 schema 无此字段，显式 false 视为未指定）', () => {
    const withFalse = summarizeTools([
      {
        id: 'call-4',
        name: 'task',
        argsText: JSON.stringify({ tasks: [{ task: 'a', name: 'A', agent: 'scout', run_in_background: false }] }),
        output: '',
        status: 'running',
      },
    ] as ToolCallView[])
    expect(withFalse.agents[0]?.background).toBe(true)
  })

  // 回归现场（会话 01a14259）：批量派发的 task 工具**派发即返回 success**，
  // 面板据此显示「耗时 <1s」，而子智能体其实还在后台跑。真状态只在 subagent 快照里。
  it('子智能体快照覆盖工具终态：还在跑的显示 running 而非「已完成 <1s」', () => {
    const batchTool = {
      id: 'call-5',
      name: 'task',
      argsText: JSON.stringify({
        tasks: [
          { task: 'a', name: 'A', agent: 'scout' },
          { task: 'b', name: 'B', agent: 'scout' },
        ],
      }),
      output: '',
      status: 'success',
      durationMs: 300,
    } as ToolCallView
    const snapshot = [
      { id: 'sub-a', index: 0, agent: 'scout', status: 'running', lastUpdate: Date.now() },
      { id: 'sub-b', index: 1, agent: 'scout', status: 'completed', lastUpdate: Date.now() },
    ] as never

    const summary = summarizeTools([batchTool], { subagents: snapshot })

    // 第一只还在跑 → running；第二只已完成 → success（不是工具那个派发即返回的 success 的同义词）
    expect(summary.agents[0]?.state).toBe('running')
    expect(summary.agents[1]?.state).toBe('success')
    // 还在跑的那只不显示耗时：<1s 是「派发耗时」不是「运行耗时」
    expect(summary.agents[0]?.durationMs).toBeUndefined()
  })

  it('快照 progress 带进 AgentRun（详情面板的实时活动与输出尾窗靠它）', () => {
    const batchTool = {
      id: 'call-9',
      name: 'task',
      argsText: JSON.stringify({ tasks: [{ task: 'a', name: 'A', agent: 'scout' }] }),
      // 派发即返回：父工具卡没有任何 tool_execution_update，output 恒为空
      output: '',
      status: 'success',
    } as ToolCallView
    const summary = summarizeTools([batchTool], {
      subagents: [
        {
          id: 'sub-a',
          index: 0,
          agent: 'scout',
          status: 'running',
          lastUpdate: Date.now(),
          parentToolCallId: 'call-9',
          progress: {
            currentTool: 'grep',
            currentToolArgs: '{pattern:"x"}',
            lastIntent: '定位宽度来源',
            recentOutput: ['先一行', '后一行'],
          },
        },
      ] as never,
    })

    expect(summary.agents[0]?.progress).toEqual({
      currentTool: 'grep',
      currentToolArgs: '{pattern:"x"}',
      lastIntent: '定位宽度来源',
      recentOutput: ['先一行', '后一行'],
    })
    // 快照没命中的条目不带 progress（前台派发的权威来源仍是工具卡片自己的 output）
    const noSnapshot = summarizeTools([batchTool], { subagents: [] })
    expect(noSnapshot.agents[0]?.progress).toBeUndefined()
  })

  it('快照时间投影：开始/结束/耗时同源自洽，运行中不给结束时刻', () => {
    const batchTool = {
      id: 'call-7',
      name: 'task',
      argsText: JSON.stringify({ tasks: [{ task: 'a', name: 'A', agent: 'scout' }] }),
      output: '',
      status: 'success',
      durationMs: 120,
      startedAt: 1_000,
      endedAt: 2_000,
    } as ToolCallView

    const done = summarizeTools([batchTool], {
      subagents: [
        {
          id: 'sub-a',
          index: 0,
          agent: 'scout',
          status: 'completed',
          lastUpdate: 91_000,
          parentToolCallId: 'call-7',
          sessionFile: 'sub-a.jsonl',
          progress: { recentOutput: [], durationMs: 90_000 },
        },
      ] as never,
    })
    // 结束 = 快照终态时刻；开始 = 结束 - 引擎墙钟（三者自洽，不会出现开始晚于结束）
    expect(done.agents[0]).toMatchObject({
      startedAt: 1_000,
      endedAt: 91_000,
      durationMs: 90_000,
      sessionFile: 'sub-a.jsonl',
    })

    const running = summarizeTools([batchTool], {
      subagents: [
        {
          id: 'sub-a',
          index: 0,
          agent: 'scout',
          status: 'running',
          lastUpdate: 40_000,
          parentToolCallId: 'call-7',
          progress: { recentOutput: [], durationMs: 39_000 },
        },
      ] as never,
    })
    // 运行中的 lastUpdate 只是「最后一次进展」，不能当结束时刻
    expect(running.agents[0]?.endedAt).toBeUndefined()
    expect(running.agents[0]?.durationMs).toBe(39_000)
    // 没有结束时刻就不反推开始：退回工具自己的派发时刻
    expect(running.agents[0]?.startedAt).toBe(1_000)
  })

  it('快照缺失时落回工具终态，不凭空变 unknown', () => {
    const batchTool = {
      id: 'call-6',
      name: 'task',
      argsText: JSON.stringify({ tasks: [{ task: 'a', name: 'A', agent: 'scout' }] }),
      output: '',
      status: 'success',
    } as ToolCallView
    const summary = summarizeTools([batchTool], { subagents: [] })
    expect(summary.agents[0]?.state).toBe('success')
  })

  it('快照的 failed/aborted 映射到失败/取消（不是一律 success）', () => {
    const batchTool = {
      id: 'call-7',
      name: 'task',
      argsText: JSON.stringify({
        tasks: [
          { task: 'a', name: 'A', agent: 'scout' },
          { task: 'b', name: 'B', agent: 'scout' },
        ],
      }),
      output: '',
      status: 'success',
    } as ToolCallView
    const summary = summarizeTools([batchTool], {
      subagents: [
        { id: 's0', index: 0, agent: 'scout', status: 'failed', lastUpdate: Date.now() },
        { id: 's1', index: 1, agent: 'scout', status: 'aborted', lastUpdate: Date.now() },
      ] as never,
    })
    expect(summary.agents[0]?.state).toBe('failed')
    expect(summary.agents[1]?.state).toBe('cancelled')
  })

  it('输入栏子智能体计数取快照（批量派发时不恒为 0）', async () => {
    const batchTool = {
      id: 'call-8',
      name: 'task',
      argsText: JSON.stringify({ tasks: [{ task: 'a', name: 'A', agent: 'scout' }] }),
      output: '',
      status: 'success',
    }
    const wrapper = mountComposer([batchTool], [
      { id: 'sub-x', index: 0, agent: 'scout', status: 'running', lastUpdate: Date.now() },
    ])
    expect(wrapper.findAll('.live-count')).toHaveLength(1)
    wrapper.unmount()
  })

  /**
   * 回归（2026-10-17 会话 01a14541）：面板「0/5」而输入栏「16」。
   *
   * 快照是整棵会话树的：本轮 5 只直属子智能体各自又派了孙代理（parentToolCallId
   * 指向**父代理自己会话里**的工具调用），这些孙代理不在本轮的 task 工具切片里，
   * 面板不列，输入栏却照单全收。计数口径必须与面板同集合：直属（被工具条目命中）
   * + 无父关联的后台作业，孙代理归它父代理那一层。
   */
  it('孙代理不进输入栏计数（与任务面板同集合）', async () => {
    const batchTool = {
      id: 'call-parent',
      name: 'task',
      argsText: JSON.stringify({
        tasks: [
          { task: 'a', name: 'A', agent: 'scout' },
          { task: 'b', name: 'B', agent: 'scout' },
        ],
      }),
      output: '',
      status: 'success',
    }
    const subagents = [
      { id: 'sub-a', index: 0, agent: 'scout', status: 'running', lastUpdate: Date.now(), parentToolCallId: 'call-parent' },
      { id: 'sub-b', index: 1, agent: 'scout', status: 'running', lastUpdate: Date.now(), parentToolCallId: 'call-parent' },
      // 孙代理：父工具调用属于子会话，本轮切片里不存在
      { id: 'grand-1', index: 0, agent: 'scout', status: 'running', lastUpdate: Date.now(), parentToolCallId: 'call-inside-sub' },
      { id: 'grand-2', index: 1, agent: 'scout', status: 'running', lastUpdate: Date.now(), parentToolCallId: 'call-inside-sub' },
      // 无父关联的后台作业（eval / IRC 起）：脱离回合独立跑，仍要计数
      { id: 'bg_7', index: 0, agent: 'task', status: 'running', lastUpdate: Date.now() },
    ]
    const wrapper = mountComposer([batchTool], subagents)
    // 2 只直属 + 1 只后台作业；两只孙代理不算
    expect(wrapper.find('.live-count-num').text()).toBe('3')
    wrapper.unmount()
  })
})
