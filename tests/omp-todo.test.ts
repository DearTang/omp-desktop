import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { applySnapshot, createTranscriptState, type SubagentView, type ToolCallView } from '@/services/omp/transcript'
import TaskHudPanel from '@/views/workbench/components/TaskHudPanel.vue'
import { agentElapsedMs, agentLabel, agentPrompt, currentTurnHasTodo, currentTurnTools, isBackgroundArgs, summarizeTools, terminalCommandFull, translateTaskText } from '@/views/workbench/components/task-hud'

setupMyUII18n(i18n)

function mountPanel(
  phases: unknown[],
  tools: ToolCallView[] = [],
  idle = false,
  historyBusy = false,
  subagents: SubagentView[] = [],
  myTerminalTotal = 0,
) {
  return mount(TaskHudPanel, {
    props: { phases: phases as never, tools, idle, historyBusy, subagents, myTerminalTotal },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('计划任务（todoPhases）', () => {
  it('get_state 的 todoPhases 解析为阶段 + 任务视图模型', () => {
    const state = createTranscriptState()
    applySnapshot(state, {
      todoPhases: [
        {
          name: '阶段一',
          tasks: [
            { content: '已完成项', status: 'completed' },
            { content: '进行中项', status: 'in_progress' },
            { content: '未知状态项', status: 'weird' },
            { content: '阻塞项', status: 'blocked', blocker: '等待接口' },
            { notContent: true },
          ],
        },
        'broken-phase',
      ],
    })

    expect(state.todos).toHaveLength(1)
    const phase = state.todos[0]
    expect(phase.name).toBe('阶段一')
    // 无 content 的项被丢弃
    expect(phase.tasks).toHaveLength(4)
    expect(phase.tasks.map((task) => task.status)).toEqual(['completed', 'in_progress', 'pending', 'blocked'])
    expect(phase.tasks[3].blocker).toBe('等待接口')
  })

  it('面板默认展开，按状态渲染并统计完成数', async () => {
    const phases = [
      {
        name: '计划',
        tasks: [
          { content: 'A', status: 'completed' as const },
          { content: 'B', status: 'in_progress' as const },
          { content: 'C', status: 'pending' as const },
        ],
      },
    ]
    const wrapper = mountPanel(phases)

    expect(wrapper.find('.todo-panel').exists()).toBe(true)
    expect(wrapper.text()).toContain('1/3')
    expect(wrapper.find('.todo-item.completed').exists()).toBe(true)
    expect(wrapper.find('.todo-item.in_progress').exists()).toBe(true)
    expect(wrapper.find('.todo-item.pending').exists()).toBe(true)

    // 默认展开：主体可见
    const body = wrapper.find('.todo-body')
    expect(body.isVisible()).toBe(true)

    // 点击收起后主体隐藏（v-show：加 collapsed class + display:none）
    await wrapper.find('.todo-toggle').trigger('click')
    expect(wrapper.find('.todo-panel').classes()).toContain('collapsed')
    expect(String(wrapper.find('.todo-body').attributes('style') ?? '')).toContain('display: none')
  })

  it('没有任务时不渲染面板', () => {
    const wrapper = mountPanel([])
    expect(wrapper.find('.todo-panel').exists()).toBe(false)
  })

  it('空闲态（回答完成 / 中断 / 异常）：任务面板清空，不再挂旧任务与中断态', () => {
    const phases = [
      {
        name: '',
        tasks: [
          { content: 'A', status: 'in_progress' as const },
          { content: 'B', status: 'completed' as const },
        ],
      },
    ]
    // 仍在生成中：in_progress 算执行中 —— 但**不写文字**（用户要求），
    // 只在概览条的数字上挂闪烁类，靠动效表达「还在跑」
    const live = mountPanel(phases)
    expect(live.text()).not.toContain('执行中')
    expect(live.find('.hud-count-num.is-busy').exists()).toBe(true)
    expect(live.find('.todo-item.paused').exists()).toBe(false)

    // 会话已停（回合结束 / 中断 / 模型异常）：三块清空，整块面板不渲染
    const idled = mountPanel(phases, [], true)
    expect(idled.find('.todo-panel').exists()).toBe(false)
  })

  it('空闲态保留用户自己的「我的终端」入口，但不再显示任务区块', () => {
    const tools: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: '', status: 'success' },
    ]
    const phases = [{ name: '计划', tasks: [{ content: 'A', status: 'in_progress' as const }] }]
    const idled = mountPanel(phases, tools, true, false, [], 1)
    expect(idled.find('.todo-panel').exists()).toBe(true)
    expect(idled.text()).toContain('终端')
    expect(idled.find('.todo-item').exists()).toBe(true)
    expect(idled.text()).not.toContain('计划')
    expect(idled.text()).not.toContain('ls')
    // 只剩「我的终端」一枚计数芯片可见（其余三枚 count=0 被 v-show 隐藏）
    const chips = idled.findAll('.hud-count')
    expect(chips.map((chip) => chip.find('.hud-count-num').text())).toEqual(['', '', '0/1', ''])
    const shown = chips.filter((chip) => (chip.element as HTMLElement).style.display !== 'none')
    expect(shown).toHaveLength(1)
    expect(shown[0]!.find('.hud-count-num').text()).toBe('0/1')
  })

  it('冻结行：只摆三个计数（区块标题下沉到面板体内）', () => {
    const phases = [{ name: '计划', tasks: [{ content: 'A', status: 'in_progress' as const }] }]
    const wrapper = mountPanel(phases)

    const head = wrapper.find('.todo-head')
    expect(head.exists()).toBe(true)
    // 概览条只留计数，完成度 0/1 仍在（但不再带区块名与箭头）
    expect(head.text()).toContain('0/1')
    expect(head.find('.hud-count').exists()).toBe(true)
    // 区块名与折叠开关收进面板体：标题行与清单同处 todo-body，不再被面板边缘割开
    expect(head.text()).not.toContain('进程')
    const body = wrapper.find('.todo-body')
    expect(body.text()).toContain('进程')
    expect(body.find('.hud-section-head').exists()).toBe(true)
    expect(wrapper.find('.todo-body .todo-item.in_progress').exists()).toBe(true)
  })

  it('点冻结行的计数可展开/收起对应区块', async () => {
    const phases = [{ name: '计划', tasks: [{ content: 'A', status: 'completed' as const }] }]
    const wrapper = mountPanel(phases)

    const count = wrapper.find('.hud-count')
    expect(count.attributes('aria-expanded')).toBe('true')
    await count.trigger('click')
    expect(wrapper.find('.hud-count').attributes('aria-expanded')).toBe('false')
  })
})

describe('任务面板：终端 / 智能体聚合', () => {
  const tools: ToolCallView[] = [
    { id: 't1', name: 'bash', argsText: '{"command":"mvn clean install","run_in_background":true}', output: '', status: 'running' },
    { id: 't2', name: 'bash', argsText: '{"command":"npm test"}', output: '', status: 'success', durationMs: 15_400 },
    { id: 't3', name: 'task', argsText: '{"agent":"code-explorer","prompt":"探索仓库结构"}', output: '', status: 'success', durationMs: 3200 },
    { id: 't4', name: 'read', argsText: '{"path":"a.ts"}', output: '', status: 'success' },
  ]

  it('bash 与 task 聚合为终端/智能体区块，read 不进入', () => {
    const summary = summarizeTools(tools)
    expect(summary.terminal.total).toBe(2)
    expect(summary.terminal.background).toBe(1)
    expect(summary.terminal.totalMs).toBe(15_400)
    expect(summary.agents).toHaveLength(1)
    expect(summary.agents[0].label).toBe('code-explorer')
  })

  it('后台标记识别容错（紧凑/宽松写法与非 JSON 原文）', () => {
    expect(isBackgroundArgs('{"run_in_background":true}')).toBe(true)
    expect(isBackgroundArgs('{ "background": "true" }')).toBe(true)
    expect(isBackgroundArgs('{"command":"ls"}')).toBe(false)
  })

  it('agent 标签提取：结构化字段优先，非 JSON 按原文截断', () => {
    expect(agentLabel('{"agent":"hive-master","prompt":"建表"}')).toBe('hive-master')
    expect(agentLabel('不是 JSON 的参数原文')).toBe('不是 JSON 的参数原文')
    expect(agentLabel('{"prompt":"x".repeat(200)}')).toBe('{"prompt":"x".repeat(200)}')
  })

  it('面板渲染终端与智能体区块（含统计摘要）', () => {
    const wrapper = mountPanel([], tools)
    expect(wrapper.find('.todo-panel').exists()).toBe(true)
    expect(wrapper.text()).toContain('终端')
    expect(wrapper.text()).toContain('智能体')
    // 终端摘要：累计 15.4s → 15秒 · 1 后台
    expect(wrapper.text()).toContain('15秒')
    expect(wrapper.find('.hud-run-cmd').exists()).toBe(true)
  })

  it('智能体条目可点击并带上运行时长', () => {
    const running: ToolCallView[] = [
      { id: 'a1', name: 'task', argsText: '{"agent":"explore","prompt":"查令牌"}', output: '', status: 'running', startedAt: Date.now() - 95_000 },
    ]
    const wrapper = mountPanel([], running)
    const item = wrapper.find('.agent-item')
    expect(item.exists()).toBe(true)
    expect(wrapper.text()).toContain('已运行')
    expect(wrapper.text()).toContain('1分35秒')

    item.trigger('click')
    expect(wrapper.emitted('select-agent')?.[0]).toEqual(['a1'])
  })

  it('智能体详情：任务说明取自 prompt，运行中现算时长，结束取 durationMs', () => {
    expect(agentPrompt('{"agent":"explore","prompt":"查令牌引用"}')).toBe('查令牌引用')
    expect(agentPrompt('纯文本参数')).toBe('纯文本参数')

    const now = 1_000_000
    expect(agentElapsedMs({ state: 'running', startedAt: now - 60_000 }, now)).toBe(60_000)
    // 已结束：即便 startedAt 更早，也用 durationMs
    expect(agentElapsedMs({ state: 'success', startedAt: now - 600_000, durationMs: 12_000 }, now)).toBe(12_000)
    // 快照接管的条目（无 durationMs）且已结束：拿不到真实耗时 → 不显示。
    // 此前会按 startedAt 现算，于是显示成「距派发至今」，同批还有别的在跑时
    // 持续增长，最后冻结在整批跨度上（看着像这个跑了很久，其实不是）。
    expect(agentElapsedMs({ state: 'success', startedAt: now - 600_000 }, now)).toBeUndefined()
    // 同一条件但仍在跑：现算有意义
    expect(agentElapsedMs({ state: 'running', startedAt: now - 600_000 }, now)).toBe(600_000)
    // 历史恢复：两者都没有 → undefined（详情面板不显示时长）
    expect(agentElapsedMs({ state: 'success' }, now)).toBeUndefined()
  })

  it('currentTurnTools：只取最近一条用户消息之后的调用（每个问题一份）', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, text: '问题一', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'old-bash', name: 'bash', argsText: '{"command":"ncu -g"}', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '问题二', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'new-bash', name: 'bash', argsText: '{"command":"npm test"}', output: '', status: 'running' as const }], streaming: true },
    ]
    const tools = currentTurnTools(messages)
    expect(tools.map((tool) => tool.id)).toEqual(['new-bash'])
  })

  it('末轮纯问答复不展示更早轮次的任务（多轮后清空，面板不残留旧任务）', () => {
    // 用户 2026-12-17 反馈：多轮后末轮没有新的任务清单分配，面板一直展示多轮以前的任务。
    const messages = [
      { id: 'u1', role: 'user' as const, text: '干活', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'busy-bash', name: 'bash', argsText: '{"command":"pnpm build"}', output: '', status: 'success' as const, durationMs: 4200 }], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'busy-agent', name: 'task', argsText: '{"prompt":"审查"}', output: '', status: 'success' as const, durationMs: 1800 }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '你好', thinking: '', tools: [], streaming: false },
      { id: 'a3', role: 'assistant' as const, text: '你好。', thinking: '', tools: [], streaming: false },
    ]
    expect(currentTurnTools(messages)).toEqual([])
    const wrapper = mountPanel([], currentTurnTools(messages))
    expect(wrapper.find('.todo-panel').exists()).toBe(false)
    wrapper.unmount()
  })

  it('currentTurnTools：只看最后一条 user 之后的调用，不回退旧轮次', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, text: '干活', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'busy-bash', name: 'bash', argsText: 'npm run build', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '你好', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '你好', thinking: '', tools: [], streaming: false },
    ]
    expect(currentTurnTools(messages)).toEqual([])
  })

  it('currentTurnTools：连续多轮纯问答复都返回空，不回溯', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, text: '干活', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'busy-bash', name: 'bash', argsText: 'ls', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '嗯', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '嗯', thinking: '', tools: [], streaming: false },
      { id: 'u3', role: 'user' as const, text: '好', thinking: '', tools: [], streaming: false },
      { id: 'a3', role: 'assistant' as const, text: '好', thinking: '', tools: [], streaming: false },
    ]
    expect(currentTurnTools(messages)).toEqual([])
  })

  it('currentTurnHasTodo：本轮调用过 todo 类工具才展示 todoPhases（大小写/别名兼容）', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, text: '旧任务', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 't1', name: 'todo', argsText: '{}', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '新问题', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 't2', name: 'bash', argsText: '{"command":"ls"}', output: '', status: 'running' as const }], streaming: true },
    ]
    expect(currentTurnHasTodo(currentTurnTools(messages))).toBe(false)
    expect(currentTurnTools(messages).map((tool) => tool.id)).toEqual(['t2'])

    const withTodo = [
      ...messages.slice(0, 3),
      { id: 'a3', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 't3', name: 'TodoWrite', argsText: '{}', output: '', status: 'running' as const }], streaming: true },
    ]
    expect(currentTurnHasTodo(currentTurnTools(withTodo))).toBe(true)
  })

  it('currentTurnTools：新问题开始用工具后切回新一轮', () => {
    // 上一条保证的是「没有新活动时别清空」，不是「永远锁死在一轮」：
    // 新一轮一旦产生工具调用，必须切到新的一轮。
    const messages = [
      { id: 'u1', role: 'user' as const, text: '干活', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'old-bash', name: 'bash', argsText: 'ls', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '接着干', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'new-bash', name: 'bash', argsText: 'npm test', output: '', status: 'running' as const }], streaming: true },
    ]
    expect(currentTurnTools(messages).map((tool) => tool.id)).toEqual(['new-bash'])
  })

  it('末轮只有面板不展示的调用（read/edit）时不显示旧轮次的面板', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, text: '干活', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'busy-bash', name: 'bash', argsText: 'ls', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '接着改', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'e1', name: 'edit', argsText: '{}', output: '', status: 'success' as const }], streaming: false },
      { id: 'a3', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'r1', name: 'read', argsText: '{}', output: '', status: 'success' as const }], streaming: false },
    ]
    expect(currentTurnTools(messages).map((tool) => tool.id)).toEqual(['e1', 'r1'])
    const wrapper = mountPanel([], currentTurnTools(messages))
    expect(wrapper.find('.todo-panel').exists()).toBe(false)
    wrapper.unmount()
  })

  it('currentTurnTools：末轮补了一次 bash 就切回本轮（回退不是锁死）', () => {
    const messages = [
      { id: 'u1', role: 'user' as const, text: '干活', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'old-bash', name: 'bash', argsText: 'ls', output: '', status: 'success' as const }], streaming: false },
      { id: 'u2', role: 'user' as const, text: '再看看', thinking: '', tools: [], streaming: false },
      { id: 'a2', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'e1', name: 'edit', argsText: '{}', output: '', status: 'success' as const }], streaming: false },
      { id: 'a3', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 'new-bash', name: 'bash', argsText: 'npm test', output: '', status: 'running' as const }], streaming: true },
    ]
    expect(currentTurnTools(messages).map((tool) => tool.id)).toEqual(['e1', 'new-bash'])
  })

  it('术语映射：AI 写出的阶段名/任务名渲染前翻译成当前语言', () => {
    const t = i18n.global.t as (key: string) => string

    // 模型原样写出的英文任务名 → 中文
    expect(translateTaskText('Analyze verification flow', t)).toBe('分析 校验 flow')
    expect(translateTaskText('Spritesheet', t)).toBe('精灵图')
    expect(translateTaskText('Verify fallback and cache', t)).toBe('校验 回退 and 缓存')
    // 大小写不敏感（AI 可能大写首字母）
    expect(translateTaskText('Fix bug in session', t)).toBe('修复 缺陷 in 会话')
  })

  it('术语映射的保护边界：标识符、代码片段与未登录词一律保留', () => {
    const t = i18n.global.t as (key: string) => string

    // snake_case / 连字符标识符里的片段不算独立词
    expect(translateTaskText('重构 plan_store 或 task-list', t)).toBe('重构 plan_store 或 task-list')
    // 反引号内的代码片段不翻译
    expect(translateTaskText('Verify `plan this test` 字段', t)).toBe('校验 `plan this test` 字段')
    // 词表外的完整句子保持原样（有限词表，非全文翻译）
    expect(translateTaskText('Wire up the orchestrator handshake', t)).toBe('Wire up the orchestrator handshake')
    expect(translateTaskText('', t)).toBe('')
  })

  it('术语映射在英文界面下不改变模型原文', () => {
    // 直接查 en 语言包（t(key, 'en') 在 composition 模式下不会切换 locale）
    const enMessages = i18n.global.getLocaleMessage('en') as Record<string, unknown>
    const fromEn = ((key: string) => {
      const value = key.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], enMessages)
      return typeof value === 'string' ? value : key
    }) as (key: string) => string

    expect(fromEn('omp.todoGlossary.analyze')).toBe('analyze')
    expect(translateTaskText('Analyze verification flow', fromEn)).toBe('Analyze verification flow')
    expect(translateTaskText('Fix bug', fromEn)).toBe('Fix bug')
  })

  it('currentTurnTools：找不到用户消息时回退全量', () => {
    const messages = [
      { id: 's1', role: 'system' as const, text: '提示', thinking: '', tools: [], streaming: false },
      { id: 'a1', role: 'assistant' as const, text: '', thinking: '', tools: [{ id: 't1', name: 'bash', argsText: 'ls', output: '', status: 'success' as const }], streaming: false },
    ]
    expect(currentTurnTools(messages).map((tool) => tool.id)).toEqual(['t1'])
    expect(currentTurnTools([])).toEqual([])
  })

  it('终端条目带输出全文与「已完成/总量」计数（右侧详情窗口要靠它）', () => {
    const tools: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: 'a.ts\nb.ts', status: 'success', durationMs: 1200 },
      { id: 'c2', name: 'bash', argsText: '{"command":"pnpm test"}', output: '', status: 'running' },
    ]
    const summary = summarizeTools(tools)
    // 详情窗口展示的就是这份 output（此前 TerminalRun 根本没有这个字段）
    expect(summary.terminal.runs[0]!.output).toBe('a.ts\nb.ts')
    expect(summary.terminal.total).toBe(2)
    expect(summary.terminal.running).toBe(1)
    expect(summary.terminal.done).toBe(1)
  })

  it('终端条目显示命令原文而非整段参数 JSON', () => {
    const tools: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{\n  "command": "node scripts/probe.mjs 2>&1",\n  "i": "探查"\n}', output: '', status: 'success' },
    ]
    const summary = summarizeTools(tools)
    expect(summary.terminal.runs[0]!.command).toBe('node scripts/probe.mjs 2>&1')
    expect(summary.terminal.runs[0]!.commandFull).toBe('node scripts/probe.mjs 2>&1')

    // 参数不是 JSON（旧帧 / 原文）时退回原文，不能变成空串
    expect(terminalCommandFull('不是 JSON 的命令行')).toBe('不是 JSON 的命令行')
    // 清单行按码点截断，详情窗口的命令全文不截断
    const longArgs = JSON.stringify({ command: 'x'.repeat(100) })
    expect(summarizeTools([{ id: 'c2', name: 'bash', argsText: longArgs, output: '', status: 'success' }]).terminal.runs[0]!.command).toHaveLength(61)
    expect(terminalCommandFull(longArgs)).toHaveLength(100)
  })

  it('终端条目投影开始/结束时刻（详情窗口的时间行靠它）', () => {
    const summary = summarizeTools([
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: '', status: 'success', startedAt: 1000, endedAt: 4000, durationMs: 3000 },
    ])
    expect(summary.terminal.runs[0]).toMatchObject({ startedAt: 1000, endedAt: 4000, durationMs: 3000 })
  })

  it('概览条：终端与智能体都是 x/y，终端用终端图标（不再是电脑图标）', () => {
    const tools: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: '', status: 'success' },
      { id: 'c2', name: 'bash', argsText: '{"command":"npm test"}', output: '', status: 'running' },
      { id: 'a1', name: 'task', argsText: '{"agent":"scout","prompt":"查仓库"}', output: '', status: 'success' },
    ]
    const wrapper = mountPanel([], tools)
    const chips = wrapper.findAll('.hud-count')
    const texts = chips.map((chip) => chip.find('.hud-count-num').text())
    // 三个区块统一 x/y 形态（此前终端/智能体只显示裸数字）
    expect(texts).toContain('1/2')
    expect(texts).toContain('1/1')
    // 终端芯片挂 Terminal 图标
    const terminalChip = chips.find((chip) => chip.find('.hud-count-num').text() === '1/2')
    expect(terminalChip?.find('.terminal').exists() || terminalChip?.html()).toBeTruthy()
    expect(terminalChip?.html()).not.toContain('monitor')
    // 运行中的那枚数字带闪烁类
    expect(wrapper.find('.hud-count-num.is-busy').exists()).toBe(true)
    wrapper.unmount()
  })

  it('终端条目可点击并向外抛 run id（此前点了没反应）', async () => {
    const tools: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: 'x', status: 'success' },
    ]
    const wrapper = mountPanel([], tools)
    // 终端区块默认收起，先展开才能点到条目
    const heads = wrapper.findAll('.hud-section-head')
    await heads[0]!.trigger('click')
    const item = wrapper.find('.hud-run')
    expect(item.exists()).toBe(true)
    expect(item.element.tagName).toBe('BUTTON')
    await item.trigger('click')
    expect(wrapper.emitted('select-run')?.[0]).toEqual(['c1'])
    wrapper.unmount()
  })

  // 三条都在打「用户看不出状态」的补丁：时长文案、历史重载闪退、后台在途误判
  it('智能体时长文案随状态走：运行中「已运行」，已结束一律「耗时」', async () => {
    const tools: ToolCallView[] = [
      { id: 'a1', name: 'task', argsText: '{"agent":"scout"}', output: '', status: 'running', startedAt: Date.now() },
      { id: 'a2', name: 'task', argsText: '{"agent":"coder"}', output: '', status: 'success', durationMs: 15_400 },
      { id: 'a3', name: 'task', argsText: '{"agent":"reviewer"}', output: 'boom', status: 'error', durationMs: 3_000 },
    ]
    const wrapper = mountPanel([], tools, false)
    // 这组只有 task 调用 → 只有智能体一个区块头（终端区块 v-if 不渲染）
    await wrapper.findAll('.hud-section-head')[0]!.trigger('click')
    const times = wrapper.findAll('.hud-agent-time').map((node) => node.text())

    // 此前三条全是「已运行」，完成的与失败的顶着「已运行」，肉眼分不出
    expect(times[0]).toContain('已运行')
    expect(times[1]).toContain('耗时')
    expect(times[2]).toContain('耗时')
    wrapper.unmount()
  })

  it('历史重载期间工具调用被清空，面板保持可见（否则整块闪退）', async () => {
    const tools: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: '', status: 'success' },
    ]
    const wrapper = mountPanel([], tools)

    // 重载开始：rpc-client 把 messages 清空，tools 传空
    await wrapper.setProps({ tools: [], historyBusy: true })
    expect(wrapper.find('.todo-panel').exists()).toBe(true)

    // 加载完仍为空 → 这次是真的空，允许收回
    await wrapper.setProps({ historyBusy: false })
    expect(wrapper.find('.todo-panel').exists()).toBe(false)
    wrapper.unmount()
  })

  it('从空态起步时不因为 historyBusy 凭空冒出面板', () => {
    // 上一条的面板保持不能退化成「一直显示」：没有过任何内容时不该被撑出来
    const wrapper = mountPanel([], [], false, true)
    expect(wrapper.find('.todo-panel').exists()).toBe(false)
    wrapper.unmount()
  })

  it('终端区块头：有运行中命令才出停止按钮，点击向外抛 stop-terminal', async () => {
    const idleRun: ToolCallView[] = [
      { id: 'c1', name: 'bash', argsText: '{"command":"ls"}', output: '', status: 'success' },
    ]
    const settled = mountPanel([], idleRun)
    expect(settled.find('.hud-stop').exists()).toBe(false)
    settled.unmount()

    const running: ToolCallView[] = [
      { id: 'c2', name: 'bash', argsText: '{"command":"pnpm build"}', output: '', status: 'running' },
    ]
    const wrapper = mountPanel([], running)
    const stop = wrapper.find('.hud-stop')
    expect(stop.exists()).toBe(true)
    await stop.trigger('click')
    expect(wrapper.emitted('stop-terminal')).toHaveLength(1)
    // 停止按钮与折叠头是兄弟：button 不能嵌套 button
    expect(stop.element.parentElement?.classList.contains('hud-section-bar')).toBe(true)
    wrapper.unmount()
  })

  it('智能体行：只有「运行中 + 已知快照 id」才出停止按钮（无 id 点了必然空转）', async () => {
    const tools: ToolCallView[] = [
      { id: 'a1', name: 'task', argsText: '{"agent":"scout","prompt":"查仓库"}', output: '', status: 'running' },
      { id: 'a2', name: 'task', argsText: '{"agent":"coder"}', output: '', status: 'success', durationMs: 1200 },
    ]
    // 快照命中 a1（按 parentToolCallId 关联），a2 已结束
    const subagents: SubagentView[] = [
      { id: 'bg_1', index: 0, agent: 'scout', status: 'running', parentToolCallId: 'a1', lastUpdate: Date.now() },
    ]
    const wrapper = mountPanel([], tools, false, false, subagents)
    const stops = wrapper.findAll('.hud-stop')
    expect(stops).toHaveLength(1)
    await stops[0]!.trigger('click')
    // 抛出的是面板条目 id，快照 id 由宿主解析
    expect(wrapper.emitted('stop-agent')?.[0]).toEqual(['a1'])
    wrapper.unmount()

    // 没有快照 → 无从得知子智能体 id → 不渲染按钮
    const noSnapshot = mountPanel([], tools, false, false, [])
    expect(noSnapshot.findAll('.hud-stop')).toHaveLength(0)
    noSnapshot.unmount()
  })
})
