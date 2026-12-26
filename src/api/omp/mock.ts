/**
 * 浏览器开发预览的 mock 层：模拟 omp RPC 会话与本地 PTY 的最小行为，
 * 让 pnpm dev 无 Tauri 运行时也能完整浏览 UI。桌面运行时不加载本模块逻辑。
 */
import { OMP_RECOMMENDED_VERSION } from '@/config/ompInstall'

type EventPayload = Record<string, unknown>
type EventHandler = (payload: EventPayload) => void

const mockHandlers = new Map<string, Set<EventHandler>>()
const remoteTabs = new Map<string, boolean>()
const noSessionTabs = new Set<string>()
/** 「接管重试」剧本：进入接管流程的会话；abort_retry 后登记为「可 /retry 重发」 */
const takeoverTabs = new Set<string>()
const retriedTabs = new Set<string>()
const timers = new Set<ReturnType<typeof setTimeout>>()
/** 预览里「移除」过的 worktree：让列表在删除后真的少一行（刷新不复活） */
const previewRemovedWorktrees = new Set<string>()

function later(delay: number, fn: () => void): void {
  const timer = setTimeout(() => {
    timers.delete(timer)
    fn()
  }, delay)
  timers.add(timer)
}

function emit(channel: string, payload: EventPayload): void {
  const set = mockHandlers.get(channel)
  if (!set) return
  for (const handler of set) handler(payload)
}

export function ensureMockChannel(channel: string): void {
  if (!mockHandlers.has(channel)) mockHandlers.set(channel, new Set())
}

export function subscribeMock(channel: string, handler: EventHandler): () => void {
  ensureMockChannel(channel)
  const set = mockHandlers.get(channel)
  set?.add(handler)
  return () => {
    set?.delete(handler)
  }
}

function frame(tabId: string, payload: EventPayload): void {
  emit('omp-frame', { tabId, frame: JSON.stringify(payload) })
}

function response(tabId: string, id: unknown, ok: boolean, payload?: EventPayload, error?: string): void {
  frame(tabId, { type: 'response', id, ok, command: '', ...(payload ? { payload } : {}), ...(error ? { error } : {}) })
}

/** 「接管重试」剧本的第二轮：/retry 之后的成功回合（接管生效时消息流里只应有这一条链） */
function takeoverAnswer(tabId: string): void {
  const okId = `m-takeover-ok-${Date.now()}`
  frame(tabId, { type: 'agent_start', reason: 'manual-retry' })
  later(150, () => frame(tabId, { type: 'message_start', message: { id: okId, role: 'assistant' } }))
  later(300, () =>
    frame(tabId, {
      type: 'message_update',
      message: { id: okId, role: 'assistant' },
      data: { type: 'text_delta', delta: '（预览）桌面层重试成功，回答继续。' },
    }),
  )
  later(500, () => frame(tabId, { type: 'message_end', message: { id: okId, role: 'assistant', stopReason: 'stop' } }))
  later(600, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
}

/** 预览用房间。开房成功后是它，关掉远程后置 null。 */
const MOCK_ROOM: EventPayload = { room: 'r1', key: 'k1', url: 'https://relay.example.com/r/r1#k1' }

/** 浏览器预览首次启动即显示说明，选择保存在当前页面会话内；test 模式下模拟不可关闭。 */
const mockTelemetryMandatory = __APP_FLAVOR__ === 'test'
const mockTelemetry = { enabled: true, consentRequired: true, pending: 0 }

/**
 * 远程控制的预览快照。字段名与 Rust 侧 `RemoteSnapshot` 一致——
 * 注册码 / 自定义验证码是明文回显的（用户自己填的，界面要能核对），
 * 这份占位数据要能把揭示按钮、自定义码输入框这些交互真实跑起来。
 */
const MOCK_REMOTE = {
  config: {
    relayUrl: 'wss://relay.example.com/ws',
    deviceId: 'ompdesktop-preview',
    deviceSecret: 'preview-enroll-code',
    enrolled: true,
    enabled: true,
    codeMode: 'auto' as string,
    customCode: '',
    roomTtlDays: 30,
    viewOnly: false,
    enrollId: 'omp-1a2b3c4d',
    /** 共享模型配置同步：预览默认关着（面板的开关要能从「关」切到「开」） */
    modelsSyncEnabled: false,
    /** 同步密钥是否已设（不回显密钥本身） */
    modelsSyncKeySet: false,
  },
  phase: 'running',
  // 房间随开关生死（与 Rust 侧 start()/stop() 同口径），所以这里可空
  link: MOCK_ROOM as EventPayload | null,
  viewOnly: false,
  code: '842713',
  phones: 0,
  message: '',
  linkExpiresAt: 0,
  tabs: [],
}

function previewRemoteSnapshot(): unknown {
  // 深拷贝一层：调用方（面板 apply）会改草稿，不该污染这份基准数据
  return JSON.parse(JSON.stringify(MOCK_REMOTE))
}

/**
 * 返回快照并派发 `remote://status`。
 *
 * Rust 侧每次状态真变了都会 emit，前端据此实时更新图标与面板；
 * 预览层不发这个事件的话，页脚手机图标永远不会变色，开关的
 * 视觉反馈只能靠 2 秒轮询——那条路在浏览器里被 isTauriRuntime 挡掉了。
 */
function emitRemoteStatus(): EventPayload {
  const snapshot = JSON.parse(JSON.stringify(MOCK_REMOTE)) as EventPayload
  emit('remote://status', snapshot)
  return snapshot
}

const MOCK_MODELS: EventPayload[] = [
  { id: 'glm-5.3-flash:high', provider: 'zhipu-coding-plan', name: 'GLM-5.3 Flash (High)', contextWindow: 200000, reasoning: true },
  { id: 'claude-sonnet-4-6', provider: 'anthropic', name: 'Claude Sonnet 4.6', contextWindow: 200000, reasoning: true },
  { id: 'gpt-5.2', provider: 'openai', name: 'GPT-5.2', contextWindow: 400000, reasoning: true },
]

/** 远端预览使用独立的服务器目录，避免把本机模型误当成服务器能力。 */
const MOCK_REMOTE_MODELS: EventPayload[] = [
  { id: 'qwen3-coder', provider: 'remote-openai', name: 'Qwen3 Coder', contextWindow: 262144, reasoning: true },
  { id: 'remote-reasoner', provider: 'remote-openai', name: 'Remote Reasoner', contextWindow: 131072, reasoning: true },
]
/** 预览用斜杠命令清单（与真实 available_commands_update 同构，name 不带前导 /） */
const MOCK_COMMANDS: EventPayload[] = [
  { name: 'model', aliases: ['models'], description: 'Show current model selection', source: 'builtin' },
  { name: 'fast', description: 'Toggle priority serving for the current model family', input: { hint: '<on|off|status>' }, source: 'builtin' },
  { name: 'usage', description: 'Show token usage statistics', source: 'builtin' },
  { name: 'context', description: 'Show context window usage', source: 'builtin' },
  {
    name: 'session',
    description: 'Show session info',
    input: { hint: 'info|delete|pin' },
    subcommands: [
      { name: 'info', description: 'Show session details' },
      { name: 'delete', description: 'Delete this session' },
    ],
    source: 'builtin',
  },
  { name: 'todo', description: 'Show phased todo list', source: 'builtin' },
  { name: 'compact', description: 'Compact conversation context', input: { hint: '[focus]' }, source: 'builtin' },
]

/**
 * 预览用可登出凭据清单（get_logout_accounts）。
 * 刻意给同一 provider 两条（OAuth + API key）——这正是该功能存在的理由：
 * 登出粒度是单份凭据，UI 必须先列清单再逐条删。
 *
 * 必须可变：删除后要真的从清单里移除，否则预览里点「删除」→ 重新拉取仍原样列出，
 * 界面看起来像没生效。（同 goalMock / btwMock 的处理。）
 */
let logoutAccountsMock: EventPayload[] = [
  {
    credentialId: 1,
    provider: 'anthropic',
    label: 'Claude Pro',
    detail: 'demo@example.com',
    type: 'oauth',
    active: true,
  },
  {
    credentialId: 2,
    provider: 'anthropic',
    label: 'ANTHROPIC_API_KEY',
    detail: 'sk-ant-…f3a1',
    type: 'api_key',
    active: false,
  },
]

interface MockBtwRecord {
  question: string
  answer: string
  status: 'running' | 'complete' | 'cancelled'
}

/** 预览用侧问话题：id → 问题与回答（btw 造题后供 get_btw_history 回读，模拟会话内累积） */
const btwMock = new Map<string, MockBtwRecord>()

/**
 * 预览用目标状态（可变：goal 的 create/pause/resume/drop 要靠它体现生命周期）。
 * 用 `enabled` 表达暂停——与 omp 实测一致（暂停时 mode 仍是 'active'）。
 */
let goalMock: EventPayload | null = null

function makeGoalMock(objective: string, tokenBudget?: number): EventPayload {
  return {
    enabled: true,
    mode: 'active',
    goal: {
      id: 'goal-mock-1',
      objective,
      status: 'active',
      ...(tokenBudget ? { tokenBudget } : {}),
      tokensUsed: 1240,
      timeUsedSeconds: 185,
      createdAt: Date.now() - 185_000,
      updatedAt: Date.now(),
    },
  }
}

/**
 * 队列整合的预览回答：从问题文本里取队列项 id（q- 前缀），造一份合法分组 JSON。
 * 其他侧问仍返回固定示例文本。
 */
function mockQueueConsolidationAnswer(question: string): string | undefined {
  const ids = [...new Set(
    [...question.matchAll(/"id":"(q-[^"]+)"/g)]
      .map((match) => match[1])
      .filter((id): id is string => !!id),
  )]
  if (ids.length < 2) return undefined
  const zh = question.includes('待提交任务：') || question.includes('待提交整合分析')
  return JSON.stringify({
    groups: [
      {
        id: 'g1',
        title: zh ? '同批小修' : 'Small batch',
        reason: zh ? '同一批小改动，合并执行' : 'Same small batch, run together',
        itemIds: ids.slice(0, 2),
        after: [],
      },
      ...ids.slice(2).map((id, index) => ({
        id: `g${index + 2}`,
        title: zh ? `独立任务 ${index + 3}` : `Task ${index + 3}`,
        reason: zh ? '与其他任务无直接依赖' : 'No direct dependency',
        itemIds: [id],
        after: [],
      })),
    ],
  })
}

/** 「存为流程」预览回答：说明里点名工作流时给合法定义，否则给技能，供预览环境走完整条生成链路 */
function mockFlowComposeAnswer(question: string): string | undefined {
  if (!question.includes('沉淀成可复用的「流程」')) return undefined
  const note = question.split('## 用户对流程的说明')[1]?.split('## 输出要求')[0]?.trim().slice(0, 60) ?? ''
  const wantsWorkflow = /工作流|多步|编排/.test(note)
  if (wantsWorkflow) {
    return JSON.stringify({
      kind: 'workflow',
      name: 'preview-ui-review',
      title: '预览：UI 审查工作流',
      description: note || '多步骤审查界面实现',
      definition: {
        schemaVersion: 1,
        name: 'preview-ui-review',
        description: note || '多步骤审查界面实现',
        steps: [
          { id: 'collect', kind: 'agent', prompt: '收集界面实现文件与设计规范，列出差异点。' },
          { id: 'review', kind: 'agent', prompt: '逐项对照设计规范，输出问题与修复建议。', dependsOn: ['collect'] },
        ],
      },
    })
  }
  return JSON.stringify({
    kind: 'skill',
    name: 'preview-session-flow',
    title: '预览：会话沉淀流程',
    description: note || '把本次会话的处理步骤整理成可复用的技能',
    content:
      '# 预览：会话沉淀流程\n\n## 何时使用\n\n当出现与本次会话相似的任务时使用。\n\n## 步骤\n\n1. 复述任务目标与约束。\n2. 按会话中验证过的顺序执行。\n\n## 验证\n\n- 关键命令有输出，结果与会话一致。',
  })
}

/** get_btw_history 的预览数据：把本会话问过的话题按新到旧返回（与 omp 顺序一致） */
function mockBtwRecords(tabId: string): EventPayload[] {
  void tabId
  return [...btwMock.entries()]
    .reverse()
    .map(([id, record]) => ({
      id,
      question: record.question,
      answer: record.answer,
      status: record.status,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }))
}

/**
 * 预览用子智能体快照（get_subagents）：一个运行中 + 一个终态，便于验证取消/插话只在前者出现。
 * 必须可变：取消后要真的翻成终态，否则刷新后仍是 running，看起来像没生效。
 * 字段名照 omp 契约（agent/status/lastUpdate/progress），不要加 SubagentView 不认识的键。
 *
 * 两条都挂 parentToolCallId='t2'：下面的脚本化回答派发的是同一批 task 调用，
 * 详情面板靠这个键把快照与工具条目对齐（否则走 index 回落，掩盖了真实关联路径）。
 * progress.recentOutput **倒序**（最新在数组头）是 omp 的原生形态——预览按真形状给，
 * 解析侧的翻转才有得验。
 */
let subagentMocks: EventPayload[] = [
  {
    id: 'sub-1',
    index: 0,
    agent: 'scout',
    description: 'SplitPane 布局调查',
    status: 'running',
    parentToolCallId: 't2',
    detached: true,
    lastUpdate: Date.now() - 12_000,
    progress: {
      status: 'running',
      currentTool: 'grep',
      currentToolArgs: '{pattern: "splitPane", path: "src/views/**"}',
      lastIntent: '定位 SplitPane 的宽度来源',
      recentOutput: [
        '3 处引用集中在 workbench/index.vue，未发现 CSS 变量参与。',
        'src/views/workbench/index.vue:2418 定义了 --status-bar-h。',
        '开始检索 splitPane 相关样式。',
      ],
      toolCount: 7,
      // 引擎墙钟：详情面板的「耗时」用这个，不是父工具的派发耗时
      durationMs: 42_000,
    },
  },
  {
    id: 'sub-2',
    index: 1,
    agent: 'scout',
    description: 'SettingsSlider 取值链调查',
    status: 'completed',
    parentToolCallId: 't2',
    detached: true,
    lastUpdate: Date.now() - 180_000,
    sessionFile: 'mock-subagent-2.jsonl',
    progress: {
      status: 'completed',
      durationMs: 96_000,
      recentOutput: ['结论：滑块值经 settings store 单向流入，无副作用。'],
    },
  },
]

/** 预览用状态快照：含 systemPrompt/dumpTools，供上下文容量面板估算分类 */
const MOCK_STATE: EventPayload = {
  model: 'glm-5.3-flash:high',
  thinkingLevel: 'medium',
  thinkingLevels: ['off', 'low', 'high', 'max'],
  isStreaming: false,
  sessionId: 'mock-session',
  sessionName: '预览会话',
  contextUsage: { tokens: 42000, contextWindow: 200000, percent: 21 },
  tokensPerSecond: 88,
  messageCount: 2,
  systemPrompt: [
    `你是一个编码代理。\n\n# 工具\n使用 read/write 等工具完成任务。\n\n# 技能\n<skills>\n- demo-skill: 预览用技能示例（mock）\n- release-notes: 生成发布说明\n</skills>\n`,
    '当前项目：ompDesktop（Tauri + Vue 3）',
  ],
  todoPhases: [
    {
      name: '预览计划',
      tasks: [
        { content: '梳理接口协议与差异点', status: 'completed' },
        { content: '迁移 /api/wms 桥接与开关', status: 'in_progress' },
        { content: '重写 generate.js 通用规范', status: 'pending' },
        { content: '等待后端确认字段', status: 'blocked', blocker: '等 /api/wms 协议定稿' },
      ],
    },
  ],
  dumpTools: [
    { name: 'read', description: '读取文件内容', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'write', description: '写入文件内容', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
    { name: 'task', description: '派发子智能体', parameters: { type: 'object', properties: { prompt: { type: 'string' } } } },
    { name: 'browser', description: '浏览器自动化（mock）', parameters: { type: 'object', properties: {} } },
    { name: 'computer', description: '计算机操作（mock）', parameters: { type: 'object', properties: {} } },
    { name: 'web_search', description: '网页搜索（mock）', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'memory_edit', description: '记忆编辑（mock）', parameters: { type: 'object', properties: {} } },
    { name: 'eval', description: '动态工作流脚本（mock）', parameters: { type: 'object', properties: {} } },
    { name: 'acp_status', description: 'billion-context 压缩状态（mock）', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__example-stdio_read_file', description: 'MCP 文件读取（mock）', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'mcp__example-stdio_search', description: 'MCP 搜索（mock）', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'mcp__demo-remote_fetch', description: 'MCP 远程抓取（mock）', parameters: { type: 'object', properties: { url: { type: 'string' } } } },
  ],
  // 18.6.3+ 用量限制阶段：预览给一个 wrap-up 样例，验证状态条芯片渲染
  // slowMode 预览置 true：让「低优先级模式」开关在 Web 预览里可见可点（真实环境由
  // omp 按当前模型与账号上报，不支持的模型根本不显示）
  slowModeSupported: true,
  slowModeEnabled: false,
  slowModeScope: 'global',
  autoCompactionEnabled: true,
  usageLimit: { stage: 'wrap_up', resetsAtSec: Math.floor(Date.now() / 1000) + 5400, extraUsage: false },
}

const MOCK_REMOTE_STATE: EventPayload = {
  ...MOCK_STATE,
  model: 'remote-openai/qwen3-coder',
  thinkingLevel: 'high',
  thinkingLevels: ['low', 'high'],
  sessionId: 'mock-session',
  sessionName: '服务器上的会话',
}

/** 按会话保存开关覆盖，避免远端操作改写本地或其他会话的预览状态。 */
const mockSessionStates = new Map<string, Partial<EventPayload>>()
/** 预览用工作流剧本：每个会话最近一次启动的 runId 与开始时刻，get_entries 按经过时间推进阶段 */
const mockWorkflowRuns = new Map<string, { runId: string; startedAt: number }>()

/** 预览用工作流进度条目：形状与插件 appendEntry 写入 jsonl 的 custom 条目一致 */
function mockWorkflowEntries(tabId: string): EventPayload[] {
  const state = mockWorkflowRuns.get(tabId)
  if (!state) return []
  const elapsed = Date.now() - state.startedAt
  const iso = (offset: number) => new Date(state.startedAt + offset).toISOString()
  const base = { version: 1, runId: state.runId, name: 'dev-squad 预览', cwd: 'G:/demo' }
  const entry = (id: string, offset: number, data: EventPayload): EventPayload => ({
    type: 'custom',
    id,
    parentId: null,
    timestamp: iso(offset),
    customType: 'pi-dynamic-workflows:progress',
    data,
  })
  const entries: EventPayload[] = [
    entry('wf-1', 0, {
      ...base,
      status: 'running',
      currentPhase: 'Implement',
      agentCount: 3,
      runningCount: 2,
      doneCount: 1,
      errorCount: 0,
      tokens: 18400,
      estimatedTokens: true,
      cost: 0.0123,
      agentIds: [1, 2, 3],
      agents: [
        {
          id: 1,
          label: 'Intake',
          status: 'done',
          phase: 'Intake',
          model: 'glm-5.3-flash',
          tokens: 5200,
          estimatedTokens: true,
          promptPreview: '整理需求并拆分为可并行子任务…',
          resultPreview: '拆出 3 个独立子任务：数据层 / 进度卡 / 验证。',
        },
        {
          id: 2,
          label: '数据层实现',
          status: 'running',
          phase: 'Implement',
          model: 'glm-5.3-flash',
          tokens: 7100,
          estimatedTokens: true,
          promptPreview: '实现 workflow-progress 合并与轮询…',
          sessionFile: 'C:/preview/sessions/workflow-agent-2.jsonl',
        },
        {
          id: 3,
          label: '进度卡界面',
          status: 'running',
          phase: 'Implement',
          model: 'glm-5.3-flash',
          tokens: 6100,
          estimatedTokens: true,
          promptPreview: '在消息流末尾渲染只读进度卡…',
          sessionFile: 'C:/preview/sessions/workflow-agent-3.jsonl',
        },
      ],
    }),
  ]
  if (elapsed >= 6000) {
    entries.push(
      entry('wf-2', 6000, {
        ...base,
        status: 'running',
        currentPhase: 'Review',
        agentCount: 3,
        runningCount: 1,
        doneCount: 2,
        errorCount: 0,
        tokens: 26800,
        estimatedTokens: true,
        cost: 0.0198,
        agentIds: [1, 2, 3],
        agents: [
          {
            id: 2,
            label: '数据层实现',
            status: 'done',
            phase: 'Implement',
            model: 'glm-5.3-flash',
            tokens: 9600,
            estimatedTokens: true,
            promptPreview: '实现 workflow-progress 合并与轮询…',
            resultPreview: '已完成 merge / polling / 通知接线，单测通过。',
          },
          {
            id: 3,
            label: '进度卡界面',
            status: 'running',
            phase: 'Review',
            model: 'glm-5.3-flash',
            tokens: 6800,
            estimatedTokens: true,
            promptPreview: '在消息流末尾渲染只读进度卡…',
          },
        ],
      }),
    )
  }
  if (elapsed >= 12000) {
    entries.push(
      entry('wf-3', 12000, {
        ...base,
        status: 'completed',
        currentPhase: 'Review',
        agentCount: 3,
        runningCount: 0,
        doneCount: 3,
        errorCount: 0,
        tokens: 31200,
        estimatedTokens: true,
        cost: 0.0231,
        durationMs: 12000,
        agentIds: [1, 2, 3],
        resultPreview: '工作流完成：数据层、进度卡、验证全部通过。',
        agents: [
          {
            id: 3,
            label: '进度卡界面',
            status: 'done',
            phase: 'Review',
            model: 'glm-5.3-flash',
            tokens: 7400,
            estimatedTokens: true,
            promptPreview: '在消息流末尾渲染只读进度卡…',
            resultPreview: '进度卡渲染完成并通过浏览器预览检查。',
          },
        ],
      }),
    )
  }
  return entries
}

/** 预览用会话统计：get_session_stats 同构 */
const MOCK_SESSION_STATS: EventPayload = {
  sessionId: 'mock-session',
  userMessages: 2,
  assistantMessages: 2,
  toolCalls: 3,
  toolResults: 3,
  totalMessages: 4,
  tokens: { input: 46000, output: 3200, reasoning: 900, cacheRead: 39000, cacheWrite: 1400, total: 49200 },
  cost: 0,
  contextUsage: { tokens: 42000, contextWindow: 200000, percent: 21 },
}

function scriptedAnswer(tabId: string, promptId: unknown, message: string, noSession = false): void {
  if (noSession && tabId.startsWith('queue-merge-')) {
    frame(tabId, { type: 'message_start', promptId, message: { id: `m-user-${promptId}`, role: 'user', content: [{ type: 'text', text: message }] } })
    frame(tabId, { type: 'message_end', promptId, message: { id: `m-user-${promptId}`, role: 'user', content: [{ type: 'text', text: message }] } })
    const taskBlock = message.split('待提交任务：').at(-1) ?? message.split('Queued tasks:').at(-1) ?? ''
    let tasks: Array<{ id: string; text: string }> = []
    try {
      tasks = JSON.parse(taskBlock.trim()) as Array<{ id: string; text: string }>
    } catch {
      tasks = []
    }
    const groups = tasks.length >= 2
      ? [
          { id: 'g1', title: '相关修改', reason: '预览模式：首尾任务同组，中间任务独立', itemIds: [tasks[0].id, tasks[tasks.length - 1].id], after: [] },
          ...tasks.slice(1, -1).map((task, index) => ({ id: `g${index + 2}`, title: `任务 ${index + 2}`, reason: '预览模式：保持独立', itemIds: [task.id], after: [] })),
        ]
      : tasks.map((task, index) => ({ id: `g${index + 1}`, title: `任务 ${index + 1}`, reason: '预览模式：保持独立', itemIds: [task.id], after: [] }))
    const answer = JSON.stringify({ groups })
    const id = `m-assistant-${promptId}`
    frame(tabId, { type: 'agent_start' })
    frame(tabId, { type: 'message_start', message: { id, role: 'assistant' } })
    frame(tabId, { type: 'message_update', message: { id, role: 'assistant' }, data: { type: 'text_delta', delta: answer } })
    frame(tabId, { type: 'message_end', message: { id, role: 'assistant', stopReason: 'stop' } })
    frame(tabId, { type: 'agent_end', isTerminal: true })
    return
  }
  // 真实 omp 的 start/end 两帧都携带完整 content（transcript 的 user 分支按尾部文本
  // 去重正是为此）。end 帧只给 {id, role} 的话 partsToText 得到空串，与刚推入的
  // 非空用户消息对不上 → 预览模式每发一条消息就多一个空的「>」气泡。
  frame(tabId, { type: 'message_start', promptId, message: { id: 'm-user', role: 'user', content: [{ type: 'text', text: message }] } })
  frame(tabId, {
    type: 'message_end',
    promptId,
    message: { id: 'm-user', role: 'user', content: [{ type: 'text', text: message }] },
  })
  // 工作流剧本：消息点名「工作流」→ 发一条 eval 工具调用并登记 mock run。
  // get_entries 按时序返回插件格式的 custom 进度条目，进度卡 / 任务面板 /
  // 输入栏角标 / 侧栏运行态 / 终态通知都靠这条链路在浏览器预览里肉眼验收。
  if (message.includes('工作流')) {
    const startedAt = Date.now()
    const runId = `preview-workflow-${startedAt.toString(36)}`
    mockWorkflowRuns.set(tabId, { runId, startedAt })
    frame(tabId, { type: 'agent_start' })
    const messageId = `m-workflow-${startedAt}`
    frame(tabId, { type: 'message_start', message: { id: messageId, role: 'assistant' } })
    frame(tabId, {
      type: 'message_update',
      message: { id: messageId, role: 'assistant' },
      data: { type: 'text_delta', delta: '已启动后台工作流，进度见消息流末尾的进度卡。' },
    })
    const toolId = `call-workflow-${startedAt}`
    frame(tabId, {
      type: 'tool_execution_start',
      toolCallId: toolId,
      toolName: 'eval',
      messageId,
      args: { code: 'await tool.workflow({ script: "dev-squad.js", args: { task: "预览" } })' },
    })
    later(200, () => {
      frame(tabId, {
        type: 'tool_execution_end',
        toolCallId: toolId,
        toolName: 'eval',
        isError: false,
        messageId,
        result: { content: [{ type: 'text', text: `workflow started: ${runId}` }] },
      })
      frame(tabId, { type: 'message_end', message: { id: messageId, role: 'assistant', stopReason: 'stop' } })
      frame(tabId, { type: 'agent_end', isTerminal: true })
    })
    return
  }
  // 计划剧本：消息**明确要计划**才走这条 → 回一条「## 实施计划」停下。
  // 预览必备——智能计划卡片、待确认徽标、模式联动（自动进 plan / 批准恢复）全靠这条链路。
  //
  // 判据收紧为「点名的计划请求」，不是 message.includes('计划')：后者会把
  // 「这个计划怎么改」「看下 plan.md」这类普通提问也吞成计划，误触发模式切换。
  // 锚定开头 12 字并要求落在常见请求动词上；确认词本身必须排除——它会原样
  // 再触发一次计划，模型就永远停在计划等待里。
  const head = message.trim().slice(0, 12)
  const asksForPlan = /计划|规划|plan/i.test(head) && /帮我|请|出|来|写|做|给我|先|重新/i.test(head)
  const isPlanConfirm = /^(按计划执行|Run the plan|执行计划)/i.test(message.trim())
  if (asksForPlan && !isPlanConfirm) {
    // 消息 id 按次唯一：同一会话可能先后出多份计划，固定 id 会被 transcript
    // 的消息归并复用（第二轮的增量拼进第一条），也会让「计划 id 变化」类
    // 联动（模式自动切换）因 id 相同而短路。
    const planId = `m-plan-${Date.now()}`
    // agent_start 先行：与普通剧本同一不变量（回合必以 start 开场，streaming 靠它拉起，
    // 否则计划流式期间运行指示器是灭的）
    frame(tabId, { type: 'agent_start' })
    frame(tabId, { type: 'message_start', message: { id: planId, role: 'assistant' } })
    const plan =
      '## 实施计划\n\n- 目标：验证智能计划链路\n- 步骤：出计划 → 停下等确认 → 按计划执行\n- 风险：无（预览模式）\n'
    for (const [index, chunk] of (plan.match(/[\s\S]{1,24}/g) ?? []).entries()) {
      later(80 + index * 60, () => frame(tabId, { type: 'message_update', message: { id: planId, role: 'assistant' }, data: { type: 'text_delta', delta: chunk } }))
    }
    later(120 + (plan.match(/[\s\S]{1,24}/g) ?? []).length * 60, () => {
      frame(tabId, { type: 'message_end', message: { id: planId, role: 'assistant', stopReason: 'stop' } })
      frame(tabId, { type: 'agent_end', isTerminal: true })
    })
    return
  }
  // 审批剧本：消息点名「审批」→ 发一条引擎形态的工具审批 select（英文原文，
  // 验证桌面端显示层汉化与选项等宽对齐；引擎 RPC 审批见 pi-coding-agent
  // tools/approval.ts 的 ui.select(全文, ["Approve","Deny"])）。
  if (message.includes('审批')) {
    // agent_start 先行（回合不变量，同普通剧本）；随后补 agent_end 收口——
    // 否则 prompt() 置位的 awaitingResponse 占位永远不消（预览里「思考中」转圈不熄，
    // ocr 第三轮审计）。对话框由 extension_ui_request 帧驱动，agent_end 不影响它。
    frame(tabId, { type: 'agent_start' })
    later(300, () =>
      frame(tabId, {
        type: 'extension_ui_request',
        id: `ui-approval-${Date.now()}`,
        kind: 'select',
        title: 'OMP',
        message: "Allow tool: bash\nReason: approval mode is 'write' (exec tier requires a prompt)\nCommand: dir /b node_modules\\myui\\dist 2>NUL | findstr /i \"input select\"",
        options: ['Approve', 'Approve bash for this session', 'Deny'],
      }),
    )
    later(900, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
    return
  }
  // 会话变更剧本：发两条真实形态的文件工具终态，供「本会话」面板肉眼验收。
  if (message.includes('会话变更')) {
    frame(tabId, { type: 'agent_start' })
    const messageId = `m-changes-${Date.now()}`
    frame(tabId, { type: 'message_start', message: { id: messageId, role: 'assistant' } })
    const edits = [
      { id: 'mock-edit-1', name: 'edit', args: { file_path: 'src/api/omp/commands.ts', old_string: 'old', new_string: 'new' } },
      { id: 'mock-edit-2', name: 'edit', args: { file_path: 'src/api/omp/commands.ts', old_string: 'before', new_string: 'after' } },
      { id: 'mock-write-1', name: 'write', args: { path: 'docs/session-changes.md', content: '# Session changes\n' } },
    ]
    for (const [index, edit] of edits.entries()) {
      later(150 + index * 120, () => {
        frame(tabId, { type: 'tool_execution_start', toolCallId: edit.id, toolName: edit.name, args: edit.args, messageId })
        frame(tabId, {
          type: 'tool_execution_end', toolCallId: edit.id, toolName: edit.name, isError: false, messageId,
          result: { content: [{ type: 'text', text: edit.name === 'write' ? 'Wrote docs/session-changes.md' : 'Edited src/api/omp/commands.ts' }] },
        })
      })
    }
    later(150 + edits.length * 120, () => {
      frame(tabId, {
        type: 'message_end', message: { id: messageId, role: 'assistant', stopReason: 'stop', content: edits.map((edit) => ({ type: 'toolCall', ...edit })) },
      })
      frame(tabId, { type: 'agent_end', isTerminal: true })
    })
    return
  }
  // 路径护栏剧本：消息点名「护栏」→ 发一条护栏扩展的 select 确认框（四个放行
  // 范围，宽范围项带 ⚠）。真实弹窗只有写到项目外路径才出现，浏览器预览靠这条
  // 链路肉眼验：范围说明、⚠ 项常驻标红（UiRequestDialog 的 is-warning）。
  // 选项用**纯字符串数组**（与真实扩展一致）：宿主 parseUiRequest 对对象选项
  // 解析出的 value 是空串，应答回发的正是 option.value——对象形态会让用户选
  // 任何范围都变成拒绝。范围说明放 message，select 没有正文位。
  if (message.includes('护栏')) {
    frame(tabId, { type: 'agent_start' })
    later(300, () =>
      frame(tabId, {
        type: 'extension_ui_request',
        id: `ui-guard-${Date.now()}`,
        kind: 'select',
        title: '允许修改项目外文件「f:/tmp/cdp-shot.mjs」？',
        message:
          '「f:/tmp/cdp-shot.mjs」是项目外文件，不在本会话允许修改的范围内。\n当前允许范围：无\n\n请选择放行范围：\n· 仅允许本次 —— 只放行这一次；同一路径下次修改会重新询问。\n· 本会话允许修改此文件 —— 本会话内同一路径不再询问。\n· ⚠ 本会话允许操作所有项目外文件 —— 谨慎选择：本会话内所有项目外路径都不再询问。\n· 拒绝 —— 拦住本次修改，模型会收到拦截原因。',
        options: ['仅允许本次', '本会话允许修改此文件', '⚠ 本会话允许操作所有项目外文件', '拒绝'],
        timeout: 120000,
      }),
    )
    later(900, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
    return
  }
  // 提问（ask）剧本：点名「提问」→ 发一条引擎形态的 extension_ui_request ask
  // （两题，各带 recommended）。ask 卡片 / 逐题翻页 / 超时倒计时与「我自己选」
  // 都靠这条链路验证——设置 → 常规打开「提问超时自动按推荐项作答」后即见倒计时。
  if (message.includes('提问')) {
    frame(tabId, { type: 'agent_start' })
    later(300, () =>
      frame(tabId, {
        type: 'extension_ui_request',
        id: `ui-ask-${Date.now()}`,
        kind: 'ask',
        title: 'OMP',
        message: '',
        options: [],
        questions: [
          {
            id: 'q1',
            question: '用哪个数据库？',
            options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
            multi: false,
            recommended: 0,
          },
          {
            id: 'q2',
            question: '需要哪些能力？',
            options: [{ label: '缓存' }, { label: '队列' }],
            multi: true,
            recommended: 1,
          },
        ],
      }),
    )
    later(900, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
    return
  }
  // 表单（form）剧本：omp 19.1.0+ 的 ask 工具把整份提问塞进一段 <form> HTML
  // （单选 radio、多选 checkbox + 预勾的推荐项）。UiRequestDialog 的 form 分支
  // 没有别的预览入口：「推荐」徽章同行、方形/圆形选框、每组末尾的「自定义回答」
  // 都靠这条链路肉眼验（2026-11-28 用户报）。
  if (message.includes('表单')) {
    frame(tabId, { type: 'agent_start' })
    const html = [
      '<form>',
      '<fieldset><legend>主要使用的编辑器</legend>',
      '<label><input type="radio" name="editor" value="vscode" checked> VS Code</label>',
      '<label><input type="radio" name="editor" value="cursor"> Cursor</label>',
      '<label><input type="radio" name="editor" value="zed"> Zed</label>',
      '</fieldset>',
      '<fieldset><legend>你处于哪个年龄段（可多选）</legend>',
      '<label><input type="checkbox" name="age" value="18-22"> 18–22，学生/刚入行</label>',
      '<label><input type="checkbox" name="age" value="28-32" checked> 28–32，主力开发、开始搭工具链</label>',
      '<label><input type="checkbox" name="age" value="33-37"> 33–37，带项目/定规范</label>',
      '</fieldset>',
      '<fieldset><legend>补充线索</legend>',
      '<label>从业年限 <input type="text" name="years"></label>',
      '</fieldset>',
      '<fieldset><legend>附图</legend>',
      // 1×1 PNG：ask 弹窗里的插图预览（AppImageViewer）只能在真实弹窗链路里验，
      // 这段就是它的预览入口——打开后要能点关闭 / 空白处退出（reka 弹窗会把
      // body 锁成 pointer-events:none，查看器必须自己恢复指针事件）
      '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==" alt="预览插图">',
      '</fieldset>',
      '</form>',
    ].join('')
    later(300, () =>
      frame(tabId, { type: 'extension_ui_request', id: `ui-form-${Date.now()}`, kind: 'form', title: 'OMP', html }),
    )
    later(900, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
    return
  }
  // 引擎自动重试剧本：点名「引擎重试」→ 模拟 omp 退避重试的完整帧序（流中断报错 →
  // auto_retry_start 退避 8 秒 → 重试回合成功）。预览必备——「正在重试」倒计时占位、
  // 取消重试入口、退避结束的衔接都靠这条链路，否则浏览器预览无从验证。
  if (message.includes('引擎重试')) {
    const failId = `m-retry-fail-${Date.now()}`
    const okId = `m-retry-ok-${Date.now()}`
    frame(tabId, { type: 'agent_start' })
    later(150, () => frame(tabId, { type: 'message_start', message: { id: failId, role: 'assistant' } }))
    later(300, () =>
      frame(tabId, { type: 'message_update', message: { id: failId, role: 'assistant' }, data: { type: 'text_delta', delta: '正在生成回答……' } }),
    )
    later(900, () =>
      frame(tabId, {
        type: 'message_end',
        message: { id: failId, role: 'assistant', stopReason: 'error', errorMessage: 'OpenAI completions stream stalled while waiting for the next event' },
      }),
    )
    // 退避给足 8 秒：倒计时占位要肉眼可验（真实首次退避仅 375~500ms，一闪而过）
    later(1000, () => frame(tabId, { type: 'auto_retry_start', attempt: 1, maxAttempts: 10, delayMs: 8000 }))
    // omp 的时序：退避睡完才 settle 上一回合（isTerminal:false，streaming 不断），再起重试回合
    later(9100, () => frame(tabId, { type: 'agent_end', isTerminal: false }))
    later(9200, () => frame(tabId, { type: 'agent_start', reason: 'automatic-retry' }))
    later(9400, () => frame(tabId, { type: 'message_start', message: { id: okId, role: 'assistant' } }))
    later(9600, () =>
      frame(tabId, { type: 'message_update', message: { id: okId, role: 'assistant' }, data: { type: 'text_delta', delta: '（预览）重试成功，回答继续。' } }),
    )
    later(9900, () => frame(tabId, { type: 'message_end', message: { id: okId, role: 'assistant', stopReason: 'stop' } }))
    later(10000, () => frame(tabId, { type: 'auto_retry_end', success: true, attempt: 1 }))
    later(10100, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
    return
  }
  // 「接管重试」剧本：点名「接管重试」→ 429 失败 → 引擎刚要退避（auto_retry_start）就被
  // 桌面层 abort_retry 中止（见 'abort_retry' 命令分支）→ 回合以失败终态收尾 →
  // 桌面层按设定间隔 /retry → 第二轮成功。接管生效时引擎那两行（「请求失败，N 秒后
  // 自动重试（第 a/b 次）」与「已取消引擎的自动重试」）都不该出现。
  if (message.includes('接管重试')) {
    takeoverTabs.add(tabId)
    const failId = `m-takeover-fail-${Date.now()}`
    frame(tabId, { type: 'agent_start' })
    later(150, () => frame(tabId, { type: 'message_start', message: { id: failId, role: 'assistant' } }))
    later(400, () =>
      frame(tabId, {
        type: 'message_end',
        message: {
          id: failId,
          role: 'assistant',
          stopReason: 'error',
          errorStatus: 429,
          errorMessage: '429 您的账户已达到速率限制，请您控制请求频率 (type=1302)',
        },
      }),
    )
    later(600, () => frame(tabId, { type: 'auto_retry_start', attempt: 1, maxAttempts: 10, delayMs: 5000 }))
    return
  }
  // 指令块剧本：点名「指令块」→ 流式输出 ::: 提示块 / 折叠块 / diff 围栏，验证块在
  // 未收尾时按原文显示、收尾行到了成块（见 services/omp/markdown.ts 的指令块规则）。
  if (message.includes('指令块')) {
    frame(tabId, { type: 'agent_start' })
    frame(tabId, { type: 'message_start', message: { id: 'm-blocks', role: 'assistant' } })
    const text = [
      '三个风险点：',
      '',
      ':::warning 需要先确认',
      '- `session-changes.ts` 的终止行集合要覆盖 `*** End Patch`',
      '- 旧会话仍含 `@@:end`，保留兼容解析',
      ':::',
      '',
      ':::tip 可以直接升级',
      '建议版本升到 19.7.0 前先跑一遍 P0 三项。',
      ':::',
      '',
      ':::details 完整日志',
      '```text',
      '::: 这行在代码块里，不是收尾',
      '```',
      ':::',
      '',
      '```diff src/config/ompInstall.ts',
      "--- a/ompInstall.ts\n+++ b/ompInstall.ts\n-  '19.5.1'\n+  '19.7.0'",
      '```',
    ].join('\n')
    const chunks = text.match(/[\s\S]{1,48}/g) ?? []
    chunks.forEach((delta, index) =>
      later(80 + index * 60, () => frame(tabId, { type: 'message_update', message: { id: 'm-blocks' }, data: { type: 'text_delta', delta } })),
    )
    later(140 + chunks.length * 60, () => {
      frame(tabId, {
        type: 'message_end',
        message: { id: 'm-blocks', role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] },
      })
      frame(tabId, { type: 'agent_end', isTerminal: true })
    })
    return
  }
  // 中断回复：验证 19.4.1 interrupted 标记与旧 stopReason 的兼容展示
  if (message.includes('中断回复')) {
    frame(tabId, { type: 'agent_start' })
    later(60, () => frame(tabId, { type: 'message_start', message: { id: 'm-interrupted', role: 'assistant' } }))
    later(180, () => frame(tabId, { type: 'message_update', message: { id: 'm-interrupted' }, data: { type: 'text_delta', delta: '只写了一半的回答' } }))
    later(300, () => frame(tabId, { type: 'message_end', message: { id: 'm-interrupted', role: 'assistant', stopReason: 'aborted', interrupted: true } }))
    later(320, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
    return
  }
  // 思考块：验证折叠态的一行摘要（首个有内容行）
  // agent_start 必须先发：900ms 处的 agent_end 靠它把 streaming 拉起来，
  // 此前被误删成「只有批量段才 start」——于是普通剧本先终态、后 start 再终态，
  // 预览里的运行指示器会闪一下再灭。
  frame(tabId, { type: 'agent_start' })
  later(60, () => {
    frame(tabId, { type: 'message_start', message: { id: 'm-assistant', role: 'assistant' } })
    frame(tabId, { type: 'message_update', message: { id: 'm-assistant' }, data: { type: 'thinking_delta', delta: '先看看工程配置与依赖结构，再决定改哪里' } })
  })
  // 相邻两个读取 + 一个编辑：验证读类相邻分组（组行统计）与编辑输出的 diff 着色。
  // t0 批必须**先完整落定**再起 t1：原先 t1 120ms 就 start、t0 批 140ms 才起，
  // 消息流里工具顺序变成 t1,t0a,t0b,t0c，相邻读分组在预览里根本组不出来
  // （ocr 第三轮审计）。现 t0 批 40ms 起、300ms 收完，t1 500ms 才起。
  later(40, () => {
    frame(tabId, { type: 'tool_execution_start', id: 't0a', name: 'read', args: '{"path":"vite.config.ts"}' })
    later(180, () => frame(tabId, { type: 'tool_execution_end', id: 't0a', toolName: 'read', status: 'success', durationMs: 141, result: { content: [{ type: 'text', text: "import { defineConfig } from 'vite'\nexport default defineConfig({})" }] } }))
    frame(tabId, { type: 'tool_execution_start', id: 't0b', name: 'grep', args: '{"pattern":"version","path":"src"}' })
    later(220, () => frame(tabId, { type: 'tool_execution_end', id: 't0b', toolName: 'grep', status: 'success', durationMs: 98, result: { content: [{ type: 'text', text: 'package.json\n 5|  "version": "0.13.0"' }] } }))
    frame(tabId, { type: 'tool_execution_start', id: 't0c', name: 'edit', args: '{"path":"package.json"}' })
    later(260, () =>
      frame(tabId, {
        type: 'tool_execution_end',
        id: 't0c',
        toolName: 'edit',
        status: 'success',
        durationMs: 58,
        result: {
          content: [
            {
              type: 'text',
              text: '--- a/package.json\n+++ b/package.json\n@@ -4,3 +4,4 @@\n   "name": "ompdesktop",\n-  "version": "0.13.0"\n+  "version": "0.14.0",\n+  "private": true\n',
            },
          ],
        },
      }),
    )
  })

  later(500, () => {
    frame(tabId, { type: 'tool_execution_start', id: 't1', name: 'read', args: '{"path":"package.json"}' })
    later(200, () => frame(tabId, { type: 'tool_execution_update', id: 't1', partialOutput: '{\n  "name": "ompdesktop",\n  "version": "0.13.0"\n}' }))
    // 结果里带一张 1×1 PNG（data URL）：预览模式可验证工具卡片的结果图片渲染
    later(350, () =>
      frame(tabId, {
        type: 'tool_execution_end',
        id: 't1',
        status: 'success',
        durationMs: 352,
        result: {
          content: [
            { type: 'text', text: '（预览）已读取文件' },
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
            },
          ],
        },
      }),
    )
  })
  // 回合收口在 t1 收尾（500+350=850ms）之后
  later(900, () => {
    frame(tabId, {
      type: 'message_end',
      message: {
        id: 'm-assistant', role: 'assistant', stopReason: 'stop',
        content: [
          { type: 'thinking', thinking: '先看看工程配置与依赖结构，再决定改哪里', duration: 335 },
          { type: 'text', text: '（预览）已读取配置并完成修改。' },
        ],
      },
    })
    frame(tabId, { type: 'agent_end', isTerminal: true })
  })
  // 批量 task 派发（t2）：派发即返回（无 tool_execution_update），真状态只在子智能体快照里。
  // 预览必备——任务面板的智能体行与详情面板的实时输出都靠这条链路，没有它无从验证。
  later(1020, () => {
    frame(tabId, { type: 'agent_start' })
    frame(tabId, { type: 'message_start', message: { id: 'm-assistant-2', role: 'assistant' } })
    frame(tabId, {
      type: 'tool_execution_start',
      id: 't2',
      name: 'task',
      args: JSON.stringify({
        i: '并行调查两个面板组件',
        tasks: [
          { task: '摸清 SplitPane 的宽度与折叠实现', solutionSpace: '只读调查', name: 'SplitPane', agent: 'scout' },
          { task: '摸清 SettingsSlider 的取值链路', solutionSpace: '只读调查', name: 'SettingsSlider', agent: 'scout' },
        ],
      }),
    })
    later(300, () => frame(tabId, { type: 'tool_execution_end', id: 't2', status: 'success', durationMs: 268 }))
    // 派发后快照持续推进：详情面板的「当前活动 + 实时输出」随帧增长
    later(1200, () =>
      frame(tabId, {
        type: 'subagent_progress',
        payload: {
          index: 0,
          agent: 'scout',
          task: '摸清 SplitPane 的宽度与折叠实现',
          parentToolCallId: 't2',
          detached: true,
          sessionFile: 'mock-subagent.jsonl',
          progress: {
            id: 'sub-1',
            status: 'running',
            currentTool: 'read',
            currentToolArgs: '{path: "src/views/workbench/index.vue"}',
            lastIntent: '核对主副窗口的网格列宽',
            recentOutput: ['已确认右侧栏宽度由 grid 列宽决定，无独立写死值。', '正在读 workbench/index.vue 的布局段。'],
          },
        },
      }),
    )
    later(1250, () => {
      // 终端详情验证：命令带长参数（清单行会截断、详情窗口要显示完整原文）
      frame(tabId, {
        type: 'tool_execution_start',
        id: 't3',
        name: 'bash',
        args: JSON.stringify({
          command: 'pnpm vitest run tests/omp-side-panel.test.ts tests/omp-agent-runs.test.ts --reporter=verbose',
          i: '跑面板测试',
        }),
      })
      later(300, () => frame(tabId, { type: 'tool_execution_update', id: 't3', partialOutput: '✓ 右侧详情窗口 (7)\n' }))
      later(640, () =>
        frame(tabId, {
          type: 'tool_execution_end',
          id: 't3',
          toolName: 'bash',
          status: 'success',
          durationMs: 638,
          result: { content: [{ type: 'text', text: '✓ 右侧详情窗口 (7)\n✓ 子智能体运行详情面板 (12)\n\n20 passed' }] },
        }),
      )
    })
    // 自动转后台的 bash（t4）：返回即 success，但 details.async.state=running 且结算帧不来
    // → 每问小结出现「1 个后台任务仍在运行」胶囊（验证「回答完了状态却仍运行中」的说明）
    later(1600, () => {
      frame(tabId, {
        type: 'tool_execution_start',
        id: 't4',
        name: 'bash',
        args: JSON.stringify({ command: 'pnpm exec vitest run --reporter=dot', i: '跑全量测试' }),
      })
      later(250, () =>
        frame(tabId, {
          type: 'tool_execution_end',
          id: 't4',
          toolName: 'bash',
          status: 'success',
          durationMs: 240,
          result: {
            content: [
              { type: 'text', text: '[backgrounded as pnpm-exec-mock, deadline 1200s total; result arrives as follow-up; never poll]' },
            ],
            details: { async: { state: 'running', jobId: 'pnpm-exec-mock', type: 'bash' } },
          },
        }),
      )
    })
    later(2000, () => {
      frame(tabId, { type: 'message_end', message: { id: 'm-assistant-2', role: 'assistant', stopReason: 'stop' } })
      frame(tabId, { type: 'agent_end', isTerminal: true })
    })
  })
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const ptyActive = new Set<string>()

/** 能力清单 mock（浏览器预览用） */
const MOCK_CAPABILITIES: EventPayload = {
  subagents: [
    { name: 'scout', description: 'Fast read-only scout for exploratory codebase research (mock)', tools: ['read', 'grep', 'glob', 'web_search'], model: '@smol', source: 'bundled', disabled: false },
    { name: 'designer', description: 'UI/UX implementation, accessibility and visual polish specialist (mock)', tools: [], model: '@designer', source: 'bundled', disabled: false },
    { name: 'reviewer', description: 'Code review specialist for quality/security analysis (mock)', tools: ['read', 'grep', 'glob', 'bash', 'lsp'], model: '@slow', source: 'bundled', disabled: false },
    { name: 'librarian', description: 'Source-verified research for external libraries and APIs (mock)', tools: ['read', 'grep', 'glob', 'web_search'], model: '@smol', source: 'bundled', disabled: false },
    { name: 'task', description: 'General-purpose subagent with full capabilities (mock)', tools: [], model: '@task', source: 'bundled', disabled: false },
    { name: 'demo-writer', description: '预览用自定义子智能体示例', tools: ['read', 'write'], model: '', source: 'user', disabled: false, filePath: 'C:\\Users\\you\\.omp\\agent\\agents\\demo-writer.md' },
    // 插件来源示例：验证「插件 · <插件名>」标签与来源筛选（真实数据来自 claude-code-workflows）
    { name: 'team-lead', description: '插件带来的团队编排者（mock）', tools: ['read', 'grep'], model: '', source: 'plugin', disabled: false, pluginId: 'agent-teams@claude-code-workflows', pluginName: 'agent-teams' },
  ],
  mcpServers: [
    { name: 'example-stdio', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], url: null, envKeys: [], enabled: true, source: 'user', filePath: 'C:\\Users\\you\\.omp\\agent\\mcp.json' },
    { name: 'chrome-devtools', transport: 'stdio', command: 'chrome-devtools-mcp', args: [], url: null, envKeys: [], enabled: true, source: 'user', filePath: 'C:\\Users\\you\\.omp\\agent\\mcp.json' },
    { name: 'ssh-gateway', transport: 'stdio', command: 'npx', args: ['-y', '@example/mcp-ssh'], url: null, envKeys: [], enabled: true, source: 'user', filePath: 'C:\\Users\\you\\.omp\\agent\\mcp.json' },
  ],
  skills: [
    { name: 'demo-skill', description: '预览用技能示例（mock）', dir: 'C:\\Users\\you\\.omp\\agent\\skills\\demo-skill', source: 'user', disabled: false },
    // 桌面端内置技能示例：验证「内置」徽章与说明（真实数据由 builtin_skills 启动写入）
    { name: 'omp_dt_dynamic_workflows', description: '内置技能：发起、排查动态工作流（mock）', dir: 'C:\\Users\\you\\.omp\\agent\\skills\\omp_dt_dynamic_workflows', source: 'user', disabled: false },
  ],
  commands: [
    {
      name: 'review',
      description: '审查当前分支的改动（mock）',
      argumentHint: '<path>',
      path: 'C:\\Users\\you\\.omp\\agent\\commands\\review.md',
      kind: '',
      tool: '',
      source: 'user',
      extensionId: 'slash-command:review',
      disabled: false,
    },
    {
      name: 'release-notes',
      description: '根据暂存条目生成更新日志（mock）',
      argumentHint: '',
      path: 'C:\\Users\\you\\.omp\\agent\\commands\\release-notes.md',
      kind: '',
      tool: '',
      source: 'user',
      extensionId: 'slash-command:release-notes',
      disabled: false,
    },
  ],
  hooks: [
    {
      name: 'bash.sh',
      description: '',
      argumentHint: '',
      path: 'C:\\Users\\you\\.omp\\agent\\hooks\\pre\\bash.sh',
      kind: 'pre',
      tool: 'bash',
      source: 'user',
      extensionId: 'hook:pre:bash:bash.sh',
      disabled: false,
    },
    {
      name: '*.sh',
      description: '',
      argumentHint: '',
      path: 'C:\\Users\\you\\.omp\\agent\\hooks\\post\\*.sh',
      kind: 'post',
      tool: '*',
      source: 'user',
      extensionId: 'hook:post:*:*.sh',
      disabled: true,
    },
  ],
  tools: [
    {
      name: 'jira',
      description: 'jira custom tool',
      argumentHint: '',
      path: 'C:\\Users\\you\\.omp\\agent\\tools\\jira.json',
      kind: 'json',
      tool: '',
      source: 'user',
      extensionId: 'tool:jira',
      disabled: false,
    },
    {
      name: 'screenshot',
      description: 'screenshot custom tool',
      argumentHint: '',
      path: 'C:\\Users\\you\\.omp\\agent\\tools\\screenshot\\index.ts',
      kind: 'dir',
      tool: '',
      source: 'project',
      extensionId: 'tool:screenshot',
      disabled: false,
    },
  ],
  agentDir: 'C:\\Users\\you\\.omp\\agent',
  userMcpPath: 'C:\\Users\\you\\.omp\\agent\\mcp.json',
}

/** 已安装插件 mock（`omp plugin list --json` 同构，浏览器预览用） */
const MOCK_PLUGINS: EventPayload = {
  npm: [
    {
      name: '@dietrichgebert/ponytail',
      version: '4.10.0',
      path: 'C:\\Users\\you\\.omp\\plugins\\node_modules\\@dietrichgebert\\ponytail',
      isLinked: false,
      managedBy: '',
      description: 'Lazy senior dev mode for AI agents. The best code is the code you never wrote.',
      enabled: true,
      enabledFeatures: [],
      availableFeatures: [],
      extensionCount: 1,
      skillCount: 1,
    },
    {
      name: 'demo-toolkit',
      version: '1.2.0',
      path: 'C:\\Users\\you\\.omp\\plugins\\node_modules\\demo-toolkit',
      isLinked: false,
      managedBy: '',
      description: '预览用已禁用插件示例（mock）',
      enabled: false,
      enabledFeatures: ['web'],
      availableFeatures: ['web', 'search'],
      extensionCount: 2,
      skillCount: 0,
    },
    {
      name: '@quintinshaw/pi-dynamic-workflows',
      version: '3.16.0',
      path: 'C:\\Users\\you\\.omp\\plugins\\managed\\omp-dynamic-workflows\\3.16.0',
      isLinked: true,
      managedBy: 'ompDesktop',
      description: '应用内置的动态工作流执行后端（预览示例）',
      enabled: true,
      enabledFeatures: [],
      availableFeatures: [],
      extensionCount: 1,
      skillCount: 2,
      skillRoots: [],
    },
  ],
  marketplace: [
    {
      id: 'agent-sdk-dev@claude-plugins-official',
      name: 'agent-sdk-dev',
      marketplace: 'claude-plugins-official',
      scope: 'user',
      version: '1.0.0',
      enabled: true,
      shadowed: false,
    },
  ],
  error: '',
}

/** 已配置市场源 mock */
const MOCK_PLUGIN_MARKETPLACES: EventPayload[] = [
  {
    name: 'claude-plugins-official',
    sourceType: 'github',
    sourceUri: 'anthropics/claude-plugins-official',
    catalogPath: 'C:\\Users\\you\\.omp\\plugins\\cache\\marketplaces\\claude-plugins-official\\.claude-plugin\\marketplace.json',
    updatedAt: '2026-09-19T00:00:00.000Z',
  },
]

/** 市场可安装插件 mock（取自官方目录的真实条目，覆盖多种 source 形态） */
const MOCK_MARKETPLACE_PLUGINS: EventPayload[] = [
  {
    id: 'agent-sdk-dev@claude-plugins-official',
    name: 'agent-sdk-dev',
    marketplace: 'claude-plugins-official',
    description: 'Development kit for working with the Claude Agent SDK',
    version: '',
    category: 'development',
    author: 'Anthropic',
    homepage: 'https://github.com/anthropics/claude-plugins-public',
    sourceKind: 'path',
    installed: true,
  },
  {
    id: '42crunch-api-security-testing@claude-plugins-official',
    name: '42crunch-api-security-testing',
    marketplace: 'claude-plugins-official',
    description: 'Automate API security directly in Claude Code with 42Crunch — audit OpenAPI specs, detect OWASP API risks, apply AI-powered fixes.',
    version: '1.5.5',
    category: 'security',
    author: '42Crunch',
    homepage: 'https://42crunch.com',
    sourceKind: 'git-subdir',
    installed: false,
  },
  {
    id: 'adobe-for-creativity@claude-plugins-official',
    name: 'adobe-for-creativity',
    marketplace: 'claude-plugins-official',
    description: "Harness Adobe's creative AI-powered tools to edit images and automate design workflows.",
    version: '',
    category: 'design',
    author: 'Adobe',
    homepage: 'https://github.com/adobe/skills',
    sourceKind: 'git-subdir',
    installed: false,
  },
  {
    id: 'ai-plugins@claude-plugins-official',
    name: 'ai-plugins',
    marketplace: 'claude-plugins-official',
    description: 'Set up endorctl and use Endor Labs to scan and fix security risks across your software supply chain.',
    version: '',
    category: 'security',
    author: '',
    homepage: '',
    sourceKind: 'url',
    installed: false,
  },
  {
    id: 'skill-creator@claude-plugins-official',
    name: 'skill-creator',
    marketplace: 'claude-plugins-official',
    description: 'Scaffold, validate and benchmark new skills (mock 条目)',
    version: '',
    category: 'productivity',
    author: 'Anthropic',
    homepage: '',
    sourceKind: 'path',
    installed: false,
  },
]

/** 插件体检 mock */
const MOCK_PLUGIN_DOCTOR: EventPayload[] = [
  { name: 'plugins_directory', status: 'ok', message: 'Found at C:\\Users\\you\\.omp\\plugins', fixed: false },
  { name: 'package_manifest', status: 'ok', message: 'Found', fixed: false },
  { name: 'node_modules', status: 'ok', message: 'Found', fixed: false },
  { name: '@dietrichgebert/ponytail', status: 'ok', message: 'v4.10.0 - Lazy senior dev mode for AI agents.', fixed: false },
]

/** omp 全局配置 mock（浏览器预览用，保存时与 patch 合并回显） */
const MOCK_OMP_CONFIG: EventPayload = {
  path: 'C:\\Users\\you\\.omp\\agent\\config.yml',
  exists: true,
  raw: 'modelRoles:\n  default: zhipu-coding-plan/glm-5.3-flash:high\nsymbolPreset: nerd\ntheme:\n  dark: titanium\n',
  rawRevision: 'mockrevision0',
  modelRoles: { default: 'zhipu-coding-plan/glm-5.3-flash:high' },
  modelRoleStorage: '',
  themeDark: 'titanium',
  themeLight: '',
  symbolPreset: 'nerd',
  memoryBackend: 'off',
  approvalMode: 'yolo',
  marketplaceAutoUpdate: 'notify',
  startupQuiet: null,
  startupShowSplash: null,
  webSearchEnabled: true,
  enabledModels: [],
  taskMaxConcurrency: 5,
  taskPerCallModel: 'off',
  taskMaxEffort: '',
  mcpNamespaceThreshold: null,
  hindsightGlobalScope: false,
  btwInject: false,
  composerPredictionAlternatives: false,
  updateAuto: false,
  sttEnabled: true,
  sttLanguage: 'zh',
  projectPath: 'F:\\demo\\.omp\\config.yml',
  projectExists: false,
}

/** `omp config list` mock：覆盖各类型与分组，足够验证全量设置浏览器的渲染与保存 */
let MOCK_OMP_ENTRIES: EventPayload[] = [
  { key: 'theme.dark', tab: 'appearance', kind: 'string', options: [], value: 'titanium', set: true, redacted: false },
  { key: 'theme.light', tab: 'appearance', kind: 'string', options: [], value: '', set: false, redacted: false },
  { key: 'symbolPreset', tab: 'appearance', kind: 'enum', options: ['unicode', 'nerd', 'ascii'], value: 'nerd', set: true, redacted: false },
  { key: 'colorBlindMode', tab: 'appearance', kind: 'boolean', options: [], value: 'false', set: true, redacted: false },
  { key: 'display.usage.enabled', tab: 'appearance', kind: 'boolean', options: [], value: 'true', set: false, redacted: false },
  { key: 'display.usage.items', tab: 'appearance', kind: 'array', options: [], value: '["turn.time","turn.tokens","turn.cost"]', set: false, redacted: false },
  { key: 'context.applyToolChangesImmediately', tab: 'context', kind: 'boolean', options: [], value: 'false', set: false, redacted: false },
  { key: 'images.evictionStep', tab: 'context', kind: 'number', options: [], value: '25', set: false, redacted: false },
  { key: 'providers.geminiStreamToolArguments', tab: 'internal', kind: 'boolean', options: [], value: 'false', set: false, redacted: false },
  { key: 'tui.maxInlineImages', tab: 'appearance', kind: 'number', options: [], value: '8', set: true, redacted: false },
  { key: 'statusLine.leftSegments', tab: 'appearance', kind: 'array', options: [], value: '["vim","model"]', set: true, redacted: false },
  { key: 'edit.mode', tab: 'files', kind: 'enum', options: ['apply_patch', 'hashline', 'patch', 'replace', 'sloppy', 'magic', 'none'], value: 'sloppy', set: true, redacted: false },
  { key: 'edit.fuzzyThreshold', tab: 'files', kind: 'number', options: [], value: '0.95', set: true, redacted: false },
  { key: 'modelRoles', tab: 'internal', kind: 'record', options: [], value: '{"default":"zhipu-coding-plan/glm-5.3-flash:high"}', set: true, redacted: false },
  { key: 'tools.approvalMode', tab: 'interaction', kind: 'enum', options: ['always-ask', 'write', 'yolo'], value: 'yolo', set: true, redacted: false },
  { key: 'update.auto', tab: 'interaction', kind: 'boolean', options: [], value: 'false', set: false, redacted: false },
  { key: 'update.channel', tab: 'interaction', kind: 'enum', options: ['stable', 'canary'], value: 'stable', set: false, redacted: false },
  { key: 'web_search.enabled', tab: 'tools', kind: 'boolean', options: [], value: 'true', set: true, redacted: false },
  { key: 'browser.enabled', tab: 'tools', kind: 'boolean', options: [], value: 'true', set: true, redacted: false },
  { key: 'images.urls.credentials', tab: 'internal', kind: 'record', options: [], value: '', set: true, redacted: true },
]

/**
 * 模型管理 mock：自定义供应商（models.yml）+ omp 目录元数据。
 * 第二个供应商故意与目录里的 `zhipu-coding-plan` 撞名且只留一个模型——
 * 这是 omp 合并语义的真实形态（同名替换、其余保留），预览要能看到「目录另有的模型」。
 */
const MOCK_CUSTOM_PROVIDERS = [
  {
    id: 'my-gateway',
    baseUrl: 'https://gateway.example.com/v1',
    apiKey: '',
    api: 'openai-completions',
    authHeader: false,
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 131072, maxTokens: 8192, reasoning: false, input: ['text'], supportsTools: true },
    ],
  },
  {
    id: 'zhipu-coding-plan',
    alias: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKey: '',
    api: 'openai-completions',
    authHeader: true,
    models: [
      { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 200000, maxTokens: 128000, reasoning: true, input: ['text', 'image'], supportsTools: true },
    ],
  },
  {
    id: 'minimax',
    alias: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: '',
    api: 'openai-completions',
    authHeader: true,
    models: [
      { id: 'MiniMax-M3', name: 'MiniMax M3', contextWindow: 1000000, maxTokens: 128000, reasoning: true, input: ['text', 'image'], supportsTools: true },
    ],
  },
]

const MOCK_CATALOG_MODELS = [
  { provider: 'zhipu-coding-plan', id: 'glm-5.3-flash', selector: 'zhipu-coding-plan/glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 200000, maxTokens: 128000, reasoning: true, input: ['text', 'image'] },
  { provider: 'zhipu-coding-plan', id: 'glm-4.5', selector: 'zhipu-coding-plan/glm-4.5', name: 'GLM-4.5', contextWindow: 131072, maxTokens: 98304, reasoning: true, input: ['text'] },
  { provider: 'anthropic', id: 'claude-sonnet-4-6', selector: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200000, maxTokens: 64000, reasoning: true, input: ['text', 'image'] },
  { provider: 'minimax', id: 'MiniMax-M3', selector: 'minimax/MiniMax-M3', name: 'MiniMax M3', contextWindow: 1000000, maxTokens: 128000, reasoning: true, input: ['text', 'image'] },
]

/** 预览用用量统计：近 120 天 × 4 模型 × 3 供应商 × 3 项目的确定性伪随机数据 */
function buildMockUsageStats(): EventPayload {
  // 线性同余伪随机：同一进程内结果稳定，刷新面板不会跳数
  let seed = 20260920
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const models: Array<[string, string]> = [
    ['glm-5.3-flash', 'zhipu-coding-plan'],
    ['glm-5.3', 'zhipu-coding-plan'],
    ['claude-sonnet-4-6', 'anthropic'],
    ['gpt-5.2', 'openai'],
  ]
  const projects = ['C:\\Users\\demo\\web-app', 'C:\\Users\\demo\\api-service', 'C:\\Users\\demo\\scratch']
  const buckets: EventPayload[] = []
  const sessions: EventPayload[] = []
  const today = new Date()
  today.setHours(12, 0, 0, 0)

  for (let back = 119; back >= 0; back--) {
    const day = new Date(today)
    day.setDate(day.getDate() - back)
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    // 工作日活跃度高、周末明显回落，趋势图才有形状
    const weekend = day.getDay() === 0 || day.getDay() === 6
    const rounds = Math.round(rnd() * (weekend ? 3 : 9)) + (weekend ? 0 : 1)
    if (rounds === 0) continue
    let dayTotal = 0
    for (let i = 0; i < rounds; i++) {
      const [model, provider] = models[Math.floor(rnd() * models.length)]
      const project = projects[Math.floor(rnd() * projects.length)]
      const input = Math.round(400 + rnd() * 24_000)
      const output = Math.round(120 + rnd() * 6_000)
      const cacheRead = Math.round(rnd() * 96_000)
      const cacheWrite = Math.round(rnd() * 4_000)
      const total = input + output + cacheRead + cacheWrite
      dayTotal += total
      buckets.push({
        date,
        model,
        provider,
        project,
        input,
        output,
        cacheRead,
        cacheWrite,
        reasoning: Math.round(output * 0.35),
        total,
        cost: Number((total / 1_000_000 * 2.4).toFixed(4)),
        messages: 1 + Math.round(rnd() * 6),
      })
    }
    const started = new Date(day)
    started.setHours(9, Math.round(rnd() * 50), 0, 0)
    sessions.push({
      id: `mock-${date}-${back}`,
      project: projects[Math.floor(rnd() * projects.length)],
      date,
      startedAt: started.getTime(),
      endedAt: started.getTime() + Math.round((10 + rnd() * 240) * 60_000),
      durationMs: Math.round((10 + rnd() * 240) * 60_000),
      total: dayTotal,
      messages: rounds,
    })
  }
  const dates = buckets.map((bucket) => String(bucket.date)).sort()
  return { buckets, sessions, firstDate: dates[0] ?? '', lastDate: dates[dates.length - 1] ?? '' }
}

const MOCK_WORKFLOW_SAVED: EventPayload[] = [
  {
    id: 'release-review',
    scope: 'project',
    name: 'Release review',
    description: '并行审查实现、测试与发布风险，再汇总报告。',
    source: 'project',
    path: 'F:\\demo\\.omp\\workflows\\release-review.json',
    readable: true,
    definition: {
      id: 'release-review',
      schemaVersion: 1,
      name: 'Release review',
      description: '并行审查实现、测试与发布风险，再汇总报告。',
      parameters: { focus: { type: 'string', description: '要重点检查的目录', default: 'src' } },
      steps: [
        { id: 'code', name: 'Code review', kind: 'agent', dependsOn: [], prompt: 'Review {{focus}} for correctness.', agent: 'security-reviewer' },
        { id: 'tests', name: 'Test review', kind: 'agent', dependsOn: [], prompt: 'Review tests for {{focus}}.' },
        { id: 'summary', name: 'Summary', kind: 'report', dependsOn: ['code', 'tests'] },
      ],
    },
  },
  {
    id: 'team-due-diligence',
    scope: 'user',
    name: '尽调专家团（专家团）',
    description: '成员并行研判，主理人收口综合报告。',
    source: 'user',
    path: 'C:\\Users\\demo\\.omp\\agent\\workflows\\team-due-diligence.json',
    readable: true,
    definition: {
      id: 'team-due-diligence',
      schemaVersion: 1,
      name: '尽调专家团（专家团）',
      description: '成员并行研判，主理人收口综合报告。',
      parameters: { question: { type: 'string', description: '提交给专家团研判的问题', required: true } },
      steps: [
        { id: 'context', name: '共享事实', kind: 'agent', prompt: '收集全团共享的背景资料与数据' },
        { id: 'm0', name: '财务分析', kind: 'agent', dependsOn: ['context'], agent: 'team-due-diligence-finance', prompt: '分析' },
        { id: 'm1', name: '法务审查', kind: 'agent', dependsOn: ['context'], agent: 'team-due-diligence-legal', prompt: '分析' },
        { id: 'lead', name: '主理人收口', kind: 'agent', dependsOn: ['m0', 'm1'], agent: 'team-due-diligence-lead', prompt: '收口' },
      ],
    },
  },
]

/** 脚本引擎运行摘要（工作流面板的「运行」页签读这个列表） */
const MOCK_WORKFLOW_SCRIPT_RUNS: EventPayload[] = [
  {
    runId: 'script-run-1',
    workflowName: 'release_review',
    status: 'running',
    currentPhase: 'Test review',
    tokenTotal: 18400,
    cost: 0.021,
    updatedAt: new Date().toISOString(),
    sessionFile: 'C:\\Users\\demo\\.omp\\agent\\sessions\\--F--demo--\\mock.jsonl',
  },
  {
    runId: 'script-run-0',
    workflowName: 'auth_audit',
    status: 'completed',
    currentPhase: 'Verify',
    durationMs: 41200,
    tokenTotal: 96000,
    cost: 0.184,
    updatedAt: new Date(Date.now() - 3600_000).toISOString(),
    sessionFile: 'C:\\Users\\demo\\.omp\\agent\\sessions\\--F--demo--\\mock.jsonl',
  },
]

let MOCK_WORKFLOW_RUNS: EventPayload[] = [
  {
    schemaVersion: 1,
    runId: 'mock-run-1',
    definitionId: 'release-review',
    cwd: 'F:\\demo',
    status: 'completed',
    createdAt: 1758700000000,
    updatedAt: 1758700060000,
    sequence: 9,
    generation: 1,
    resumedFrom: null,
    definition: {
      id: 'release-review',
      schemaVersion: 1,
      name: 'Release review',
      description: '并行审查实现、测试与发布风险，再汇总报告。',
      parameters: { focus: { type: 'string', default: 'src' } },
      steps: [
        { id: 'code', name: 'Code review', kind: 'agent', dependsOn: [], prompt: 'Review {{param.focus}} for correctness.', agent: 'security-reviewer' },
        { id: 'tests', name: 'Test review', kind: 'agent', dependsOn: [], prompt: 'Review tests for {{param.focus}}.' },
        { id: 'summary', name: 'Summary', kind: 'report', dependsOn: ['code', 'tests'] },
      ],
    },
    args: { focus: 'src' },
    runtimeOptions: { excludedTools: [] },
    steps: [
      { id: 'code', kind: 'agent', status: 'completed', dependsOn: [], output: 'No blocking issue found.', attempts: 1, actorId: 'workflow-actor:mock-run-1:code' },
      { id: 'tests', kind: 'agent', status: 'completed', dependsOn: [], output: 'Coverage gaps are documented.', attempts: 1, actorId: 'workflow-actor:mock-run-1:tests' },
      { id: 'summary', kind: 'report', status: 'completed', dependsOn: ['code', 'tests'], output: { stepId: 'summary' }, attempts: 0 },
    ],
    reports: [{ stepId: 'summary', dependencies: {} }],
    artifacts: [],
    questions: [],
  },
]

/** 面板反复刷新时复用同一份 mock，避免数字每次重算 */
let mockUsageCache: EventPayload | null = null

/** 代理配置的内存镜像（预览模式没有 Rust 侧的 network-proxy.json） */
let mockProxySettings = {
  enabled: false,
  scheme: 'http',
  host: '',
  port: 8080,
  username: '',
  password: '',
}

/**
 * 预览模式下的默认提取脚本。
 *
 * 与 Rust 的 generic-http 默认脚本同形（含 `@quota-requests` 声明块），
 * 这样「变量」弹窗能显示出多请求预览，编辑器也有内容可改。
 */
const MOCK_QUOTA_DEFAULT_SCRIPT = `// 提取脚本：把供应商响应转换成统一配额档位。
// 多接口在下面这个块里声明，Rust 并发取数后按 name 合并交给 extract：
//   response.<name>   该接口的响应 JSON
//   response.$errors  失败接口的原因（全部成功时不存在这个键）
//
// @quota-requests
// {"name":"balance","method":"GET","url":"{{baseUrl}}/api/user/self","headers":{"Authorization":"Bearer {{token}}"},"timeoutSec":10}
// {"name":"usage","method":"GET","url":"{{baseUrl}}/api/usage","timeoutSec":10}

function extract(response) {
  const metrics = []
  console.log('开始解析…')

  const account = response.balance ?? {}
  const quota = Number(account.quota ?? account.balance)
  if (Number.isFinite(quota)) {
    metrics.push({ key: 'balance', kind: 'amount', window: 'none', unit: 'USD', remaining: quota * 0.000002 })
  }

  const usage = response.usage ?? {}
  const usedRate = Number(usage.used_rate ?? usage.used_percent)
  if (Number.isFinite(usedRate)) {
    metrics.push({ key: 'fiveHour', kind: 'percent', window: 'fiveHour', unit: '%', usedPercent: usedRate, resetsAt: usage.reset_at })
  }

  // 想看报错定位：把下面这行注释掉
  // return boom(1)

  return { planName: response.balance?.plan_name ?? '', accountLabel: '', metrics, supplements: [] }
}
`

/**
 * 「变量」弹窗的预览数据。
 *
 * 预览模式没有 models.yml 与登录抓取目录，所以凭据是占位值——但**形状与长度
 * 都照真实的来**（前缀 sk-、后四位可辨），这样打码、换行、复制这条链路能验到；
 * `accountToken` 故意留空并带 note，验证「没配好」那一支的展示。
 */
function mockQuotaScriptVars(args: EventPayload): EventPayload {
  const source = (args.source ?? {}) as EventPayload
  const baseUrl = String(source.baseUrl ?? '') || 'https://api.example.com'
  const isToken = source.credential === 'accountToken'
  const credential = isToken ? '' : 'sk-preview-0123456789abcdef-preview'
  const extraVars = (source.extraVars ?? {}) as Record<string, string>
  const vars: EventPayload[] = [
    { name: 'baseUrl', value: baseUrl, origin: 'builtin', secret: false, note: '' },
    { name: 'providerId', value: String(source.providerId ?? 'preview'), origin: 'builtin', secret: false, note: '' },
    {
      name: 'apiKey',
      value: credential,
      origin: 'credential',
      secret: true,
      note: isToken ? '尚未捕获登录 token：点「登录 token」旁的抓取按钮登录一次' : '',
    },
    { name: 'token', value: credential, origin: 'credential', secret: true, note: isToken ? '尚未捕获登录 token' : '' },
  ]
  for (const [name, value] of Object.entries(extraVars)) {
    vars.push({ name, value: String(value ?? ''), origin: 'extra', secret: false, note: value ? '' : '值为空' })
  }
  const hasDeclared = String(source.extractor ?? '').includes('@quota-requests')
  const requests: EventPayload[] = hasDeclared
    ? [
        {
          name: 'balance',
          method: 'GET',
          url: `${baseUrl}/api/user/self`,
          headers: { Authorization: `Bearer ${credential}` },
          body: '',
          error: '',
        },
        {
          name: 'usage',
          method: 'GET',
          url: `${baseUrl}/api/usage`,
          headers: credential ? { Authorization: `Bearer ${credential}` } : {},
          body: '',
          error: '',
        },
      ]
    : [
        {
          name: '',
          method: 'GET',
          url: `${baseUrl}/api/user/self`,
          headers: credential ? { Authorization: `Bearer ${credential}` } : {},
          body: '',
          error: '',
        },
      ]
  return {
    vars,
    requests,
    customScript: Boolean(String(source.extractor ?? '').trim()),
  }
}

/**
 * 「试查询」的预览数据。
 *
 * 三种结果各给一条固定样本，覆盖界面上的三条分支：
 * - 脚本正常：有档位、有日志、有响应；
 * - 脚本运行时报错：`scriptError.message` 带函数名；
 * - 脚本语法错误：`scriptError.line` 有值（编辑器据此标红那一行）。
 * 判据是草稿脚本里的固定标记，用户能在编辑器里改出来验证。
 */
function mockQuotaQueryTest(args: EventPayload): EventPayload {
  const source = (args.source ?? {}) as EventPayload
  const extractor = String(source.extractor ?? '')
  const includeTrace = args.includeTrace === true
  const snapshot: EventPayload = {
    providerId: String(source.providerId ?? 'preview'),
    providerName: String(source.providerName ?? '预览供应商'),
    planName: 'Coding Plan Pro',
    baseUrl: String(source.baseUrl ?? '') || 'https://api.example.com',
    accountLabel: 'preview@example.com',
    metrics: [
      { key: 'fiveHour', kind: 'percent', window: 'fiveHour', label: '', unit: '%', usedPercent: 37, used: null, total: null, remaining: null, resetsAt: '' },
      { key: 'week', kind: 'percent', window: 'week', label: '', unit: '%', usedPercent: 88, used: null, total: null, remaining: null, resetsAt: '' },
    ],
    supplements: [],
    fetchedAt: new Date().toISOString(),
    error: '',
  }
  let scriptError: EventPayload | null = null
  // 判据与默认脚本里教的操作严格一致（见 MOCK_QUOTA_DEFAULT_SCRIPT 的注释：
  // 「想看报错定位：把下面这行注释掉 // return boom(1)」）——两处对不上，
  // 用户照注释改完会发现毫无反应。
  if (extractor.includes('return boom(1)') && !/^\s*\/\/\s*return boom\(1\)/m.test(extractor)) {
    scriptError = { message: '脚本运行时报错：boom is not defined（发生在 helper 里）', line: null, column: null }
    snapshot.error = scriptError.message
    snapshot.metrics = []
  } else if (extractor.includes('// preview:syntax-error')) {
    scriptError = { message: "脚本语法错误：SyntaxError: unexpected token ';' at line 3, col 11 (native)", line: 3, column: 11 }
    snapshot.error = String(scriptError.message)
    snapshot.metrics = []
  }
  if (!includeTrace) {
    return { snapshot, response: null, logs: [], scriptError, requests: [] }
  }
  return {
    snapshot,
    response: {
      data: {
        level: 'Coding Plan Pro',
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 37, nextResetTime: 1777528800000 },
          { type: 'TOKENS_LIMIT', unit: 6, percentage: 88, nextResetTime: 1777615200000 },
          { type: 'TIME_LIMIT', usage: 100, currentValue: 12, nextResetTime: 1777615200000 },
        ],
      },
    },
    logs: scriptError
      ? ['开始解析…', '接口返回 3 个 limits']
      : ['开始解析…', '接口返回 3 个 limits', '已产出 2 个档位'],
    scriptError,
    requests: (mockQuotaScriptVars(args).requests ?? []) as EventPayload[],
  }
}

export async function invokeMock<T>(cmd: string, args: EventPayload = {}): Promise<T> {
  const tabId = String(args.tabId ?? '')
  switch (cmd) {
    case 'session_lean_list':
      return [] as T
    case 'session_lean_set':
      return undefined as T
    case 'desktop_activity_latest':
      // 浏览器预览没有真实浮窗：返回一条示例，用于核对提示卡样式
      return { session: '预览会话 · 桌面操作', action: '点击', target: 'ref 42（保存按钮）' } as unknown as T
    case 'desktop_activity_show':
    case 'desktop_activity_hide':
      return null as unknown as T
    case 'desktop_notice_update':
    case 'desktop_notice_hide':
    case 'desktop_notice_open':
    case 'desktop_notice_dismiss':
      return null as unknown as T
    case 'desktop_notice_latest':
      // 浏览器预览没有真实浮窗：返回示例卡片，用于核对样式
      return [
        { id: 'preview-approval', taskId: 'preview', title: '预览会话 · 审批', kind: 'approval', detail: 'bash: npm run build' },
        { id: 'preview-plan', taskId: 'preview-plan', title: '预览会话 · 计划', kind: 'plan', detail: '' },
        { id: 'preview-done', taskId: 'preview-done', title: '预览会话 · 完成', kind: 'done', detail: '' },
        { id: 'preview-failed', taskId: 'preview-failed', title: '预览会话 · 失败', kind: 'failed', detail: '' },
      ] as unknown as T
    case 'get_session_history_page':
      // 工作流子智能体转录（详情窗按 sessionFile 读本地会话尾页）
      return {
        messages: [
          { id: 'wf-u1', role: 'user', content: [{ type: 'text', text: '（预览模式）工作流子智能体的任务描述' }] },
          { id: 'wf-a1', role: 'assistant', content: [{ type: 'text', text: '（预览模式）工作流子智能体的实时执行记录与工具调用。' }] },
        ],
        hasMore: false,
        totalMessages: 2,
        warnings: [],
      } as unknown as T
    case 'agent_start': {
      const remote = args.remoteHostId != null
      remoteTabs.set(tabId, remote)
      mockSessionStates.delete(tabId)
      const noSession = Array.isArray(args.cliFlags) && args.cliFlags.includes('--no-session')
      if (noSession) noSessionTabs.add(tabId)
      else noSessionTabs.delete(tabId)
      later(100, () => frame(tabId, { type: 'ready', protocolVersion: 1 }))
      if (!noSession) later(150, () => frame(tabId, {
        type: 'session_info_update',
        sessionId: 'mock-session',
        sessionName: remote ? '服务器上的会话' : '预览会话',
      }))
      later(180, () => frame(tabId, { type: 'available_commands_update', commands: MOCK_COMMANDS }))
      return undefined as T
    }
    case 'agent_send': {
      let parsed: EventPayload = {}
      try {
        parsed = JSON.parse(String(args.line ?? '{}')) as EventPayload
      } catch {
        parsed = {}
      }
      const id = parsed.id
      switch (parsed.type) {
        case 'get_state':
          // goal 随会话状态一起回传（含 null：键存在才让前端知道「确实没有目标」）
          later(30, () => response(tabId, id, true, {
            state: {
              ...(remoteTabs.get(tabId) ? MOCK_REMOTE_STATE : MOCK_STATE),
              ...mockSessionStates.get(tabId),
              goal: goalMock,
            },
          }))
          break
        case 'get_session_stats':
          later(30, () => response(tabId, id, true, MOCK_SESSION_STATS))
          break
        case 'get_available_models':
          later(30, () => response(tabId, id, true, remoteTabs.get(tabId)
            ? { models: MOCK_REMOTE_MODELS, defaultId: 'remote-openai/qwen3-coder' }
            : { models: MOCK_MODELS, defaultId: 'glm-5.3-flash:high' }))
          break
        case 'get_available_commands':
          later(30, () => response(tabId, id, true, { commands: MOCK_COMMANDS }))
          break
        case 'get_messages_page':
          later(30, () => response(tabId, id, true, { messages: [], totalMessages: 0 }))
          break
        case 'get_entries': {
          const all = mockWorkflowEntries(tabId)
          const since = typeof parsed.since === 'string' ? parsed.since : ''
          const index = since ? all.findIndex((item) => item.id === since) : -1
          let entries = all
          if (since) entries = index >= 0 ? all.slice(index + 1) : []
          later(30, () => response(tabId, id, true, { entries, leafId: all.at(-1)?.id ?? null }))
          break
        }
        case 'prompt': {
          const message = String(parsed.message ?? '')
          const name = /^\/(\S+)/.exec(message.trim())?.[1] ?? ''
          if (name) {
            // 「接管重试」剧本的 /retry：桌面层接管后真的重发回合（第二轮成功）
            if (name === 'retry' && retriedTabs.delete(tabId)) {
              later(40, () => response(tabId, id, true, { agentInvoked: true }))
              later(60, () => takeoverAnswer(tabId))
              break
            }
            // 本地斜杠命令：只回 command_output，不起 agent 回合（与 omp 一致）
            later(40, () => frame(tabId, { type: 'command_output', text: `（预览模式）/${name} 的本地输出示例\nSession: mock-session\nCWD: F:\\demo` }))
            later(60, () => response(tabId, id, true, { agentInvoked: false }))
            break
          }
          later(50, () => scriptedAnswer(tabId, id, message, noSessionTabs.has(tabId)))
          later(60, () => response(tabId, id, true))
          break
        }
        case 'get_login_providers':
          later(30, () =>
            response(tabId, id, true, {
              providers: [
                { id: 'anthropic', name: 'Claude Pro', available: true, authenticated: true },
                { id: 'openai-codex', name: 'ChatGPT Codex', available: true, authenticated: false },
                { id: 'github-copilot', name: 'GitHub Copilot', available: false, authenticated: false },
              ],
            }),
          )
          break
        case 'get_logout_accounts':
          later(30, () => response(tabId, id, true, { accounts: logoutAccountsMock }))
          break
        case 'logout': {
          // 真的从清单里移除：否则预览里删除后重拉还是原样，看不出功能是否生效
          const removed = typeof parsed.credentialId === 'number' ? parsed.credentialId : 0
          logoutAccountsMock = logoutAccountsMock.filter((account) => account.credentialId !== removed)
          later(40, () => response(tabId, id, true, {}))
          break
        }
        case 'get_subagents':
          later(30, () => response(tabId, id, true, { subagents: subagentMocks }))
          break
        case 'get_subagent_messages':
          // 子智能体转录：没有它 SubagentPanel 会因字节游标校验失败而常驻报错
          later(30, () =>
            response(tabId, id, true, {
              sessionFile: 'mock-subagent.jsonl',
              fromByte: 0,
              nextByte: 0,
              reset: false,
              messages: [
                { id: 'sub-m1', role: 'user', content: '（预览模式）子智能体的任务描述' },
                { id: 'sub-m2', role: 'assistant', content: '（预览模式）子智能体的执行说明。' },
              ],
            }),
          )
          break
        case 'cancel_subagent': {
          // 取消要把对应行真的改成终态：否则面板刷新后它还是 running，看不出效果
          const targetId = typeof parsed.subagentId === 'string' ? parsed.subagentId : ''
          subagentMocks = subagentMocks.map((item) =>
            item.id === targetId ? { ...item, status: 'aborted', lastUpdate: Date.now() } : item,
          )
          later(40, () => response(tabId, id, true, { cancelled: Boolean(targetId) }))
          break
        }
        case 'steer_subagent':
          later(40, () => response(tabId, id, true, {}))
          break
        case 'set_ask_dialog':
          later(30, () => response(tabId, id, true, { enabled: true }))
          break
        case 'set_event_filter':
          // 白名单命令：回显 omp 实际生效的清单（客户端会忽略内容，这里只求形状一致）
          later(30, () => response(tabId, id, true, { events: parsed.events ?? null, messageUpdates: parsed.messageUpdates ?? 'full' }))
          break
        case 'fork':
          // 预览模式不分叉文件：回 cancelled=true 让 UI 走「omp 未执行」的非破坏分支
          later(40, () => response(tabId, id, true, { cancelled: true }))
          break
        case 'get_btw_history':
          later(30, () => response(tabId, id, true, { records: mockBtwRecords(tabId) }))
          break
        case 'btw': {
          // 造一个话题并流式吐几段回答，便于验证增量归并与状态切换。
          // 队列整合问题返回合法分组 JSON，让预览环境也能走完整条链路。
          const question = String(parsed.question ?? '（空问题）')
          const recordId = typeof parsed.recordId === 'string' && parsed.recordId
            ? parsed.recordId
            : `btw-mock-${Date.now().toString(36)}`
          const queueAnswer = mockQueueConsolidationAnswer(question)
          const flowAnswer = mockFlowComposeAnswer(question)
          const answer = queueAnswer ?? flowAnswer ?? '这是预览模式下的示例回答：侧问不打断主回合。'
          const record: MockBtwRecord = { question, answer: '', status: 'running' }
          btwMock.set(recordId, record)
          later(40, () => {
            if (btwMock.get(recordId) !== record) return
            frame(tabId, {
              type: 'btw_record',
              record: { id: recordId, question, answer: '', status: 'running', createdAt: Date.now(), updatedAt: Date.now() },
            })
          })
          const injectText = parsed.inject === true ? '预览：暂停当前重构，先修复失败的测试再继续。' : ''
          const parts = queueAnswer || flowAnswer
            ? [answer]
            : [
                '这是预览模式下的',
                '示例回答：',
                '侧问不打断主回合。',
                ...(injectText ? [`\n\n<inject>${injectText}</inject>`] : []),
              ]
          parts.forEach((part, index) => {
            later(160 + index * 120, () => {
              if (btwMock.get(recordId) !== record || record.status !== 'running') return
              record.answer += part
              frame(tabId, { type: 'btw_delta', recordId, delta: part })
            })
          })
          later(160 + parts.length * 120, () => {
            if (btwMock.get(recordId) !== record || record.status !== 'running') return
            record.status = 'complete'
            // 与 omp 19.4.3+ rpc-btw.ts 对齐：inject 在 btw_record 帧顶层，不在 record 内
            frame(tabId, {
              type: 'btw_record',
              record: {
                id: recordId,
                question,
                answer: record.answer,
                status: 'complete',
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
              ...(injectText ? { inject: injectText } : {}),
            })
          })

          later(60, () => response(tabId, id, true, { record: { id: recordId, question, answer: '', status: 'running' } }))
          break
        }
        case 'btw_cancel': {
          const recordId = typeof parsed.recordId === 'string' && parsed.recordId ? parsed.recordId : undefined
          const entries = [...btwMock.entries()].reverse()
          const target = recordId
            ? entries.find(([entryId]) => entryId === recordId)
            : entries.find(([, record]) => record.status === 'running')
          if (!target || target[1].status !== 'running') {
            later(40, () => response(tabId, id, true, { cancelled: false }))
            break
          }
          const [targetId, record] = target
          record.status = 'cancelled'
          later(30, () => {
            if (btwMock.get(targetId) !== record) return
            frame(tabId, {
              type: 'btw_record',
              record: {
                id: targetId,
                question: record.question,
                answer: record.answer,
                status: 'cancelled',
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            })
          })
          later(40, () => response(tabId, id, true, { cancelled: true }))
          break
        }
        case 'goal': {
          const op = String(parsed.op ?? 'get')
          const payload = goalMock ? (goalMock.goal as EventPayload) : null
          if (op === 'create') {
            const objective = String(parsed.objective ?? '')
            if (!objective) {
              later(30, () => response(tabId, id, false, undefined, 'objective is required when op=create'))
              break
            }
            const budget = typeof parsed.token_budget === 'number' ? parsed.token_budget : undefined
            goalMock = makeGoalMock(objective, budget)
          } else if (op === 'pause' && payload) {
            // 暂停：enabled=false，mode 仍为 active（与 omp 实测一致）
            goalMock = { ...goalMock, enabled: false, goal: { ...payload, status: 'paused' } }
          } else if (op === 'resume' && payload) {
            goalMock = { ...goalMock, enabled: true, goal: { ...payload, status: 'active' } }
          } else if (op === 'drop') {
            goalMock = null
          }
          // 与 omp 一致：无目标时 goal/state 双 null；有目标时 state 内嵌 enabled/mode/goal
          later(30, () =>
            response(tabId, id, true, goalMock ? { goal: goalMock.goal, state: goalMock } : { goal: null, state: null }),
          )
          break
        }
        case 'bash':
          later(60, () => response(tabId, id, true, { output: '（预览模式）命令输出省略' }))
          break
        // 三个开关类命令：把预览态回写成 omp 的真实响应形状（set_auto_compaction /
        // abort_retry 只回 { command }，set_slow_mode 回生效后的 enabled），
        // 好让「点开关 → 乐观值被服务端值校正」这条路径在预览里也走一遍。
        // 参数一律读 parsed（本 switch 按 parsed.type 分派，RPC 载荷在 parsed 里；
        // args 只有 {tabId, line}，读它恒得 undefined）。
        case 'set_slow_mode': {
          const enabled = parsed.enabled === true
          mockSessionStates.set(tabId, { ...mockSessionStates.get(tabId), slowModeEnabled: enabled })
          later(30, () => response(tabId, id, true, { enabled }))
          break
        }
        case 'set_auto_compaction': {
          const enabled = parsed.enabled === true
          mockSessionStates.set(tabId, { ...mockSessionStates.get(tabId), autoCompactionEnabled: enabled })
          later(30, () => response(tabId, id, true))
          break
        }
        case 'clear_context':
          later(30, () => response(tabId, id, true, { droppedCount: 2 }))
          break
        case 'abort_retry':
          // 与真实 omp 同形：取消会引来一条 success:false + "Retry cancelled"
          later(40, () => frame(tabId, { type: 'auto_retry_end', success: false, attempt: 1, finalError: 'Retry cancelled' }))
          // 「接管重试」剧本：接管引发的中止，回合以失败终态交回桌面层（它会 /retry）
          if (takeoverTabs.delete(tabId)) {
            retriedTabs.add(tabId)
            later(80, () => frame(tabId, { type: 'agent_end', isTerminal: true }))
          }
          later(60, () => response(tabId, id, true))
          break
        case 'abort_and_restore_queue':
          // 与真实 omp 同形（18.13.2+）：把撤回的队列原文还回来，让「停止 → 回填
          // 本地队列 → 可重发」这条链路在预览态可验证（ComposerBar.stopTurn 依赖它）
          later(40, () =>
            response(tabId, id, true, {
              steering: ['（预览）撤回的插话'],
              followUp: ['（预览）撤回的追问'],
            }),
          )
          break
        default:
          later(30, () => response(tabId, id, true))
      }
      return undefined as T
    }
    case 'agent_stop':
      remoteTabs.delete(tabId)
      noSessionTabs.delete(tabId)
      mockSessionStates.delete(tabId)
      later(30, () => emit('omp-exit', { tabId, code: 0 }))
      return undefined as T
    case 'pty_start': {
      ptyActive.add(tabId)
      later(80, () => emit('pty-output', { tabId, data: toBase64('OMP Desktop 预览终端（mock）\r\n') }))
      later(160, () => emit('pty-output', { tabId, data: toBase64('PS C:\\> ') }))
      return undefined as T
    }
    case 'pty_input': {
      if (!ptyActive.has(tabId)) return undefined as T
      const data = String(args.data ?? '')
      if (data.includes('\r')) {
        emit('pty-output', { tabId, data: toBase64('\r\n（预览模式）本地终端需要 Tauri 桌面壳。\r\nPS C:\\> ') })
      } else {
        emit('pty-output', { tabId, data: toBase64(data) })
      }
      return undefined as T
    }
    case 'pty_resize':
    case 'pty_stop':
      ptyActive.delete(tabId)
      return undefined as T
    case 'get_usage_stats': {
      // 预览模式没有会话文件：返回确定性伪随机数据，完整驱动统计面板
      mockUsageCache ??= buildMockUsageStats()
      return mockUsageCache as T
    }
    case 'app_perf_snapshot': {
      // 预览模式没有真实进程树：给一组稳定的假数据，让页脚展示能走通
      return {
        available: true,
        cpuPercent: 3.5,
        workingSetBytes: 2327 * 1024 * 1024,
        commitBytes: 7217 * 1024 * 1024,
        processCount: 162,
        categories: [
          { category: 'engine', processCount: 12, workingSetBytes: 1180 * 1024 * 1024 },
          { category: 'userTool', processCount: 80, workingSetBytes: 640 * 1024 * 1024 },
          { category: 'ui', processCount: 7, workingSetBytes: 260 * 1024 * 1024 },
          { category: 'mcp', processCount: 15, workingSetBytes: 247 * 1024 * 1024 },
        ],
        top: [
          { name: 'bun.exe', workingSetBytes: 241 * 1024 * 1024, commitBytes: 959 * 1024 * 1024, category: 'engine' },
          { name: 'msedgewebview2.exe', workingSetBytes: 260 * 1024 * 1024, commitBytes: 279 * 1024 * 1024, category: 'ui' },
          { name: 'node.exe', workingSetBytes: 318 * 1024 * 1024, commitBytes: 340 * 1024 * 1024, category: 'userTool' },
          { name: 'node.exe', workingSetBytes: 125 * 1024 * 1024, commitBytes: 130 * 1024 * 1024, category: 'mcp' },
        ],
        sessions: [
          { tabId: 'mock-0001', workingSetBytes: 1180 * 1024 * 1024, commitBytes: 2900 * 1024 * 1024, processCount: 34 },
          { tabId: 'mock-0002', workingSetBytes: 260 * 1024 * 1024, commitBytes: 640 * 1024 * 1024, processCount: 12 },
        ],
      } as T
    }
    case 'omp_daemon_units': {
      return {
        available: true,
        daemonPid: 24320,
        units: [
          { id: 'lsp-1', kind: 'lsp', label: 'typescript-language-server', state: 'ready', scopeKind: 'project', scopeName: 'F:/demo', pids: [20344], workingSetBytes: 96 * 1024 * 1024, leases: 1, idleMs: 300000, idleAt: null, idleOverdue: false },
          { id: 'mcp-1', kind: 'mcp', label: 'mcp obsidian', state: 'ready', scopeKind: 'project', scopeName: 'G:/vault', pids: [45288], workingSetBytes: 128 * 1024 * 1024, leases: 0, idleMs: 300000, idleAt: 1, idleOverdue: true },
          { id: 'browser-1', kind: 'proc', label: 'Shared headless Chromium', state: 'ready', scopeKind: 'project', scopeName: 'F:/demo', pids: [40296], workingSetBytes: 412 * 1024 * 1024, leases: 0, idleMs: 3000, idleAt: null, idleOverdue: false },
        ],
      } as T
    }
    case 'save_transcript_output': {
      const text = String(args.text ?? '')
      const folder = 'C:\\Users\\you\\AppData\\Local\\com.argustang.ompdesktop\\transcript-outputs'
      const format = (() => {
        try {
          const value = JSON.parse(text) as unknown
          return value && typeof value === 'object' ? 'json' : 'text'
        } catch {
          return 'text'
        }
      })()
      return {
        path: `${folder}\\preview-tool-output.${format === 'json' ? 'json' : 'txt'}`,
        folder,
        bytes: new TextEncoder().encode(text).length,
        lines: text ? text.split(/\r\n|\r|\n/).length : 0,
        format,
      } as T
    }
    case 'remote_host_list':
      return [
        { id: 'preview-server', name: '预览服务器', host: 'example.com', user: 'deploy', port: 22, workspace: '~/projects/demo' },
      ] as T
    case 'remote_host_probe':
      return { stage: 'ready', ok: true, message: '远程 omp 已就绪（预览）', version: '18.14.0', recommendedVersion: '18.14.0', workspaceValid: true, python3Valid: true } as T
    case 'remote_host_import_ssh_config':
      return [{ alias: 'preview-server', host: 'example.com', user: 'deploy', port: 22, identityFile: '~/.ssh/id_ed25519' }] as T
    case 'remote_host_list_dirs': {
      const base = String(args.path ?? '~/projects/demo').replace(/\/$/, '')
      if (base.endsWith('/src')) {
        return [
          { name: 'components', path: `${base}/components`, isDir: true },
          { name: 'main.ts', path: `${base}/main.ts`, isDir: false },
        ] as T
      }
      if (base.endsWith('/src/components')) {
        return [{ name: 'App.vue', path: `${base}/App.vue`, isDir: false }] as T
      }
      return [
        { name: 'src', path: `${base}/src`, isDir: true },
        { name: 'docs', path: `${base}/docs`, isDir: true },
      ] as T
    }
    case 'remote_sessions_list':
      return [
        { id: 'remote-preview-1', title: '服务器上的会话', cwd: String(args.workspace ?? '/home/deploy/projects/demo'), timestamp: '2026-12-01T09:00:00Z', modified: 1793514000 },
      ] as T
    case 'remote_search_files':
      return [{ path: 'src/main.ts', isDir: false }, { path: 'src/components', isDir: true }] as T
    case 'remote_file_read':
      return { content: '# 远端文件预览\n\n这是浏览器预览中的服务器文件内容。\n', bytes: 82, truncated: false, isBinary: false, utf8Valid: true, revision: 'preview-revision', mtimeMs: Date.now() } as T
    case 'remote_file_write':
    case 'remote_host_save':
    case 'remote_host_remove':
    case 'hermes_config_save':
    case 'hermes_gateway_disconnect':
      return undefined as T
    case 'remote_path_resolve': {
      const path = String(args.path ?? '~/projects/demo')
      const home = '/home/deploy'
      const resolved = path === '~' ? home : path.startsWith('~/') ? `${home}/${path.slice(2)}` : path
      return (resolved.replace(/\/+$/, '') || '/') as T
    }
    case 'hermes_config_get':
      return { hostId: 'preview-server' } as T
    case 'remote_git_status':
      return { repoRoot: '~/projects/demo', isRepository: true, branch: 'main', changes: [{ path: 'src/main.ts', section: 'unstaged', kind: 'modified' }] } as T
    case 'remote_git_diff':
      return { path: String(args.path ?? ''), patch: '@@ -1 +1 @@\n-old\n+new\n', truncated: false } as T
    case 'list_sessions':
      return [
        { id: 'mock-0001', title: '预览历史会话 A', cwd: 'F:\\demo', file: '', timestamp: '2026-09-14T10:00:00Z', modified: 1757900000, size: 1024, owned: true },
        { id: 'mock-0002', title: '预览历史会话 B', cwd: 'F:\\demo', file: '', timestamp: '2026-09-13T09:00:00Z', modified: 1757800000, size: 2048, owned: true },
        // worktree 列表按 cwd 匹配最近会话：给两个工作树路径各配一条，预览里能看到会话名与「无会话」占位
        { id: 'mock-0003', title: '预览 worktree 会话', cwd: 'C:\\Users\\preview\\.omp\\wt\\feat-x-0123abcd', file: '', timestamp: '2026-09-14T11:00:00Z', modified: 1757910000, size: 1024, owned: true },
        { id: 'mock-0004', title: '主检出会话', cwd: 'F:\\projects\\ompDesktop', file: '', timestamp: '2026-09-14T12:00:00Z', modified: 1757920000, size: 1024, owned: true },
      ] as T
    case 'load_session_plan':
      return '' as T
    case 'save_session_plan':
    case 'delete_session_plan':
      return undefined as T
    case 'desktop_sessions_state':
    case 'mark_desktop_session':
    case 'enable_desktop_only':
      return { baselineAt: 1757900000000, count: 2 } as T
    case 'list_session_prompts':
      // 预览模式没有真实会话文件：给几条示例让「历史问题」域有内容可看
      return [
        { sessionId: 'mock-0001', title: '预览历史会话 A', cwd: 'F:\\demo', timestamp: 1757900000000, text: '预览问题：这个项目的打包流程怎么走？' },
        { sessionId: 'mock-0001', title: '预览历史会话 A', cwd: 'F:\\demo', timestamp: 1757900100000, text: '预览问题：历史问题面板能不能跳转？' },
        { sessionId: 'mock-0002', title: '预览历史会话 B', cwd: 'F:\\demo', timestamp: 1757800000000, text: '预览问题：搜索面板支持哪些过滤域？' },
      ] as T
    case 'list_session_duplicates':
      // 预览模式没有真实会话文件：给一条示例让回收站分区不空着
      return [
        {
          session: { id: 'mock-0002', title: '预览历史会话 B', cwd: 'F:\\demo', file: 'F:\\demo\\mock-0002.jsonl', timestamp: '2026-09-13T09:00:00Z', modified: 1757800000, size: 2048 },
          keptFile: 'F:\\demo\\mock-0001.jsonl',
          keptId: 'mock-0001',
        },
      ] as T
    case 'delete_sessions':
      // 预览模式没有真实会话文件，模拟全部删除成功
      return Array.isArray(args.files) ? (args.files.length as T) : (0 as T)
    case 'copy_session':
      // 预览模式没有真实会话文件：返回一条与来源同形的副本元信息，侧栏据此多出一行
      return {
        id: 'mock-copy-0001',
        title: '预览历史会话 A',
        cwd: 'F:\\demo',
        file: 'F:\\demo\\mock-copy-0001.jsonl',
        timestamp: '2026-09-14T11:00:00Z',
        modified: 1757903600,
        size: 1024,
      } as T
    case 'open_in_app':
      // 预览模式没有真实文件系统：调用方已做预览拦截，这里兜底静默成功
      return undefined as T
    case 'open_file':
      // 预览模式没有真实文件系统：调用方已做预览拦截，这里兜底静默成功
      return undefined as T
    case 'open_url':
      // 预览模式不真的开浏览器：静默成功
      return undefined as T
    case 'read_project_file': {
      // 预览模式给真实形状的文本，文件树与本会话变更共用的预览才能走通。
      const path = String(args.path ?? '')
      const content = `// 预览文件：${path}\nexport const preview = true\n`
      return { path, content, bytes: content.length, lines: 2, truncated: false, isBinary: false, utf8Valid: true } as T
    }
    case 'list_project_dir': {
      // 预览里按项目名模拟「带清单 / 不带清单」两种工作区：真机测试入口按项目是否
      // 有 docs/manual-qa.json 决定显示，不模拟这条就永远看不到该 chip
      const cwd = String(args.cwd ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
      return (args.dir === 'docs' && /\/ompdesktop$/i.test(cwd)
        ? [{ name: 'manual-qa.json', path: 'docs/manual-qa.json', isDir: false }]
        : []) as T
    }
    case 'write_project_file':
      return { ok: true } as T
    case 'read_image_file':
      // 预览模式没有真实文件系统：给一张可解码的 1×1 PNG（之前给的是非图片字节，
      // 预览里所有本地图都停在破图上，连正常路径都看不出来）
      return [
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
        'image/png',
      ] as unknown as T
    case 'zai_oauth_start':
      // 预览模式不联网：给一个占位授权页（前端照样会走「开浏览器 → 轮询」的状态机）
      return { authorizeUrl: 'https://bigmodel.cn/preview-oauth' } as T
    case 'zai_oauth_poll':
      // 预览模式不联网：恒 pending，前端会在超时后提示重试（与真实未授权时同形）
      return { status: 'pending', account: '', plans: [] } as T
    case 'zai_auth_status':
      // 预览模式不联网：报「尚未登录」，让状态行展示 none 态
      return { state: 'none', account: '', capturedAt: '', plans: 0 } as T
    case 'zcode_proxy_info':
      // 预览模式没有真实转发器：给一个占位端口与令牌，让「走本地转发器」的
      // 通道（ZCode 套餐 / MiniMax Code）能正常保存，不会被「转发器不可用」拦下
      return { port: 48770, token: 'preview-proxy-token' } as T
    case 'list_provider_models':
      // 预览模式不联网：返回一组模拟模型 id，便于看「拉取模型」交互
      return {
        ok: true,
        message: '预览：4 个模型（含 1 个生图）',
        models: ['preview-chat', 'preview-reasoner', 'preview-vision', 'preview-image'],
        imageModels: ['preview-image'],
      } as T
    case 'lookup_model_metadata': {
      // 预览模式不联网：给出部分命中 + 一条未命中，便于看「已识别 n/m」两种态
      const ids = Array.isArray(args.ids) ? (args.ids as string[]) : []
      const known: Record<string, Record<string, unknown>> = {
        'preview-chat': { matched: true, contextLength: 131_072, outputLength: 32_768, images: false, reasoning: false },
        'preview-vision': { matched: true, contextLength: 200_000, outputLength: 64_000, images: true, reasoning: true },
      }
      return {
        fetched: true,
        savedAt: Date.now(),
        models: ids.map((id) => [id, known[id] ?? { matched: false }]),
      } as T
    }
    case 'openrouter_catalog_status':
      // 预览模式：报告一份「已就绪」的目录状态
      return { fetched: true, savedAt: Date.now(), count: 446, stale: false } as T
    case 'fetch_releases_page':
      // 预览模式不联网；但 fetchLatestRelease 在预览下根本不调它，这里只保证
      // 命令表完整（漏了会在 mock 中间件里抛「未实现」）
      return '' as T
    case 'download_app_update': {
      // 预览模式不联网：按固定节奏假下载并发进度事件，便于完整走一遍更新交互
      const total = 5_700_000
      let downloaded = 0
      return new Promise<string>((resolve) => {
        const step = (): void => {
          downloaded = Math.min(total, downloaded + Math.round(total / 12))
          emit('app-update://progress', { downloaded, total })
          if (downloaded < total) later(180, step)
          else resolve('C:\\Users\\you\\AppData\\Roaming\\com.argustang.ompdesktop\\omp-update-setup.exe')
        }
        later(180, step)
      }) as Promise<T>
    }
    case 'install_app_update':
      // 预览模式不落盘、不退出应用：直接按成功回执（真实安装必然退出进程）
      return undefined as T
    case 'telemetry_get':
      return {
        enabled: mockTelemetryMandatory ? true : mockTelemetry.enabled,
        consentRequired: mockTelemetry.consentRequired,
        configured: false,
        locked: false,
        mandatory: mockTelemetryMandatory,
        installationId: '0123456789abcdef0123456789abcdef',
        pending: mockTelemetry.pending,
        lastSentAt: 0,
        lastError: '',
      } as T
    case 'telemetry_set':
      mockTelemetry.consentRequired = false
      mockTelemetry.enabled = mockTelemetryMandatory ? true : Boolean(args.enabled)
      if (!mockTelemetry.enabled) mockTelemetry.pending = 0
      return await invokeMock<T>('telemetry_get')
    case 'telemetry_acknowledge':
      mockTelemetry.consentRequired = false
      mockTelemetry.enabled = mockTelemetryMandatory ? true : Boolean(args.enabled)
      if (!mockTelemetry.enabled) mockTelemetry.pending = 0
      return await invokeMock<T>('telemetry_get')
    case 'telemetry_record_error':
      return undefined as T
    case 'app_log_dir':
      return 'C:\\Users\\you\\AppData\\Local\\com.argustang.ompdesktop\\logs' as T
    case 'app_log_settings':
      return { retentionDays: 7, minRetentionDays: 1, maxRetentionDays: 365 } as T
    case 'set_log_retention':
      // 预览模式不落盘：按回执原样返回，切换后设置页仍能回显
      return { retentionDays: Number(args.days ?? 7), minRetentionDays: 1, maxRetentionDays: 365 } as T
    case 'app_log_tail':
      // 预览模式拿不到真实日志：给一段占位文本，保留「能复制」的交互链路
      return {
        text: '[预览模式] 此处为应用日志尾部占位内容。\\n浏览器预览（pnpm dev）不落盘日志，桌面端才会写入 app.log。',
        truncated: false,
        retentionDays: 7,
      } as T
    case 'remote_client_log':
      return undefined as T
    /* ---------- 远程控制：预览模式没有真 relay，但界面要能完整浏览与验排版 ---------- */
    case 'remote_snapshot':
      return previewRemoteSnapshot() as T
    case 'remote_update_config': {
      // 预览模式不落盘：把 patch 合并回内存快照，「保存后回显」体验与真实一致
      const patch = (args ?? {}) as EventPayload
      if (typeof patch.relayUrl === 'string') MOCK_REMOTE.config.relayUrl = patch.relayUrl
      if (typeof patch.deviceSecret === 'string') MOCK_REMOTE.config.deviceSecret = patch.deviceSecret
      if (typeof patch.enrollId === 'string') MOCK_REMOTE.config.enrollId = patch.enrollId
      if (typeof patch.roomTtlDays === 'number') MOCK_REMOTE.config.roomTtlDays = patch.roomTtlDays
      if (typeof patch.viewOnly === 'boolean') MOCK_REMOTE.config.viewOnly = patch.viewOnly
      MOCK_REMOTE.config.enrolled = MOCK_REMOTE.config.deviceSecret.trim().length > 0
      return emitRemoteStatus() as T
    }
    case 'remote_set_enabled':
      // 房间随开关生死：与 Rust 侧 start()/stop() 同口径。关掉时销毁、
      // 开启时重建——否则预览里会出现「开关是开的但房间不在」的空态。
      MOCK_REMOTE.config.enabled = args.enabled === true
      MOCK_REMOTE.phase = MOCK_REMOTE.config.enabled ? 'running' : 'idle'
      MOCK_REMOTE.link = MOCK_REMOTE.config.enabled ? MOCK_ROOM : null
      return emitRemoteStatus() as T
    case 'remote_set_code': {
      MOCK_REMOTE.config.codeMode = args.mode as 'auto' | 'custom'
      if (typeof args.customCode === 'string') MOCK_REMOTE.config.customCode = args.customCode
      MOCK_REMOTE.code = MOCK_REMOTE.config.codeMode === 'custom' ? MOCK_REMOTE.config.customCode : '842713'
      return emitRemoteStatus() as T
    }
    case 'remote_refresh':
      MOCK_REMOTE.link = { ...MOCK_ROOM }
      return emitRemoteStatus() as T
    case 'remote_reset_enrollment':
      MOCK_REMOTE.config.enrolled = false
      return emitRemoteStatus() as T
    case 'remote_set_models_sync_enabled':
      MOCK_REMOTE.config.modelsSyncEnabled = args.enabled === true
      return emitRemoteStatus() as T
    case 'remote_set_models_sync_key':
      // 预览不落盘：只翻转「已设置」这个结论，让输入框的占位文案能切
      MOCK_REMOTE.config.modelsSyncKeySet = String(args.key ?? '').trim().length > 0
      return emitRemoteStatus() as T
    case 'remote_models_pull':
      // 预览没有真 relay：回一份空报告，界面走「已合并 0 个」的正常路径
      return { imported: 0, revision: 0, updatedAt: 0, updatedBy: '' } as T
    case 'remote_models_push':
      return { revision: 1, at: Date.now(), conflict: null } as T
    case 'read_omp_config':
      return MOCK_OMP_CONFIG as T
    // 浏览器预览没有本地模型要装：准备与重启都当成功
    case 'prepare_dictation_model':
    case 'restart_dictation_worker':
      return (cmd === 'restart_dictation_worker' ? 0 : undefined) as T
    case 'save_omp_config': {
      // 预览模式不落盘：把 patch 合并回快照，保证表单「保存后回显」体验一致
      const patch = (args.patch ?? {}) as EventPayload
      return { ...MOCK_OMP_CONFIG, ...patch, exists: true } as T
    }
    case 'write_omp_config_raw':
      return { ...MOCK_OMP_CONFIG, raw: String(args.raw ?? ''), exists: true } as T
    case 'list_omp_config_entries':
      return [...MOCK_OMP_ENTRIES] as T
    case 'save_omp_config_entries': {
      const patches = (Array.isArray(args.entries) ? args.entries : []) as EventPayload[]
      MOCK_OMP_ENTRIES = MOCK_OMP_ENTRIES.map((entry) => {
        const next = patches.find((patch) => patch?.key === entry.key)
        if (!next) return entry
        const value = String(next.value ?? '')
        return { ...entry, value, set: value !== '' } as EventPayload
      })
      return { ...MOCK_OMP_CONFIG, exists: true } as T
    }
    case 'get_omp_info':
      return { version: `${OMP_RECOMMENDED_VERSION} (web 预览)`, configDir: '', configYml: '# 浏览器预览模式：无本地配置', home: '' } as T
    case 'read_models_config':
      return { path: 'C:\\Users\\you\\.omp\\agent\\models.yml', providers: MOCK_CUSTOM_PROVIDERS } as T
    case 'list_omp_models':
      return MOCK_CATALOG_MODELS as T
    case 'save_models_provider':
    case 'delete_models_provider':
      return undefined as T
    case 'update_omp': {
      // 预览模式：模拟后台静默更新（命令按渠道回显，不真的执行）
      const channel = String(args.channel ?? 'unknown')
      const targetVersion = String(args.targetVersion ?? '')
      const spec = targetVersion ? `@oh-my-pi/pi-coding-agent@${targetVersion}` : null
      const command =
        channel === 'bun'
          ? `bun ${spec ? 'add' : 'update'} -g ${spec ?? '@oh-my-pi/pi-coding-agent'}`
          : channel === 'npm'
            ? `npm install -g ${spec ?? '@oh-my-pi/pi-coding-agent@latest'}`
            : 'omp update'
      return {
        ok: true,
        channel,
        command,
        output: `（浏览器预览）已模拟静默执行：${command}`,
        exitCode: 0,
        versionBefore: '19.4.9',
        versionAfter: OMP_RECOMMENDED_VERSION,
        error: '',
      } as T
    }
    case 'check_omp_install':
      return {
        installed: true,
        version: OMP_RECOMMENDED_VERSION,
        rawVersion: `omp ${OMP_RECOMMENDED_VERSION} (web 预览)`,
        path: 'C:\\Users\\you\\.bun\\bin\\omp',
        channel: 'bun',
        platform: 'windows',
        arch: 'x86_64',
        npmRegistry: 'https://registry.npmjs.org',
        error: '',
        runtimeError: '',
        bunSource: 'standalone',
        managedBy: '',
      } as T
    case 'install_omp':
      return {
        ok: true,
        mode: 'install',
        command: '（浏览器预览）irm https://omp.sh/install.ps1 | iex',
        output: '（浏览器预览）已模拟一键安装',
        exitCode: 0,
        versionBefore: '',
        versionAfter: '18.13.2',
        error: '',
      } as T
    case 'list_capabilities':
      return MOCK_CAPABILITIES as T
    case 'skill_list_files':
      return {
        dir: `C:\\Users\\you\\.omp\\agent\\skills\\${String(args.name ?? 'demo-skill')}`,
        files: [{ path: 'SKILL.md', bytes: 1200, mtimeMs: Date.now() }],
        backups: [],
      } as T
    case 'read_capability_file':
      return '# 预览示例\n\n## 何时使用\n\n浏览器预览里的技能正文示例。\n' as T
    case 'skill_write_file':
      return String(args.relPath ?? 'scripts/file.mjs') as T
    case 'skill_restore_backup':
      return undefined as T
    case 'workflow_capabilities':
      return { version: 1, features: ['dag', 'typed-actor', 'journal', 'artifact', 'resume'], maxConcurrency: 4, formats: ['json'] } as T
    case 'workflow_list_saved':
      return MOCK_WORKFLOW_SAVED as T
    case 'workflow_get_saved': {
      const id = String(args.id ?? '')
      return (MOCK_WORKFLOW_SAVED.find((item) => item.id === id) ?? MOCK_WORKFLOW_SAVED[0]) as T
    }
    case 'workflow_save_saved': {
      const definition = (args.definition ?? {}) as EventPayload
      const name = String(definition.name ?? 'workflow')
      const id = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workflow'
      const entry = {
        id,
        name,
        description: String(definition.description ?? ''),
        source: 'project',
        path: `F:\\demo\\.omp\\workflows\\${id}.json`,
        readable: true,
        definition,
      }
      const index = MOCK_WORKFLOW_SAVED.findIndex((item) => item.id === id)
      if (index >= 0) MOCK_WORKFLOW_SAVED[index] = entry
      else MOCK_WORKFLOW_SAVED.push(entry)
      return entry as T
    }
    case 'workflow_delete_saved': {
      const id = String(args.id ?? '')
      const index = MOCK_WORKFLOW_SAVED.findIndex((item) => item.id === id)
      if (index >= 0) MOCK_WORKFLOW_SAVED.splice(index, 1)
      return undefined as T
    }
    case 'workflow_list_runs':
      return MOCK_WORKFLOW_RUNS as T
    case 'workflow_list_script_runs':
      return MOCK_WORKFLOW_SCRIPT_RUNS as T
    case 'workflow_write_pending_script':
      return `.pi/workflows/pending/${String(args.name ?? 'mock')}.js` as T
    case 'workflow_export_script_artifacts':
      return [] as T
    case 'workflow_get_run': {
      const runId = String(args.runId ?? '')
      return (MOCK_WORKFLOW_RUNS.find((item) => item.runId === runId) ?? MOCK_WORKFLOW_RUNS[0]) as T
    }
    case 'workflow_start': {
      const definitionId = String(args.definitionId ?? '')
      const entry = MOCK_WORKFLOW_SAVED.find((item) => item.id === definitionId)
      const now = Date.now()
      const definition = (entry?.definition ?? {}) as EventPayload
      const steps = Array.isArray(definition.steps) ? definition.steps : []
      const run = {
        schemaVersion: 1,
        runId: `mock-run-${now}`,
        definitionId,
        cwd: String(args.cwd ?? 'F:\\demo'),
        status: 'running',
        createdAt: now,
        updatedAt: now,
        sequence: 1,
        generation: 1,
        resumedFrom: null,
        definition,
        args: (args.args ?? {}) as EventPayload,
        runtimeOptions: (args.runtimeOptions ?? {}) as EventPayload,
        steps: steps.map((step: EventPayload) => ({
          id: String(step.id ?? ''),
          kind: String(step.kind ?? 'agent'),
          status: 'pending',
          dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn : [],
          attempts: 0,
        })),
        reports: [],
        artifacts: [],
        questions: [],
      }
      MOCK_WORKFLOW_RUNS.unshift(run)
      return run.runId as T
    }
    case 'workflow_stop': {
      const runId = String(args.runId ?? '')
      const run = MOCK_WORKFLOW_RUNS.find((item) => item.runId === runId)
      if (run) {
        run.status = 'cancelled'
        run.updatedAt = Date.now()
      }
      return undefined as T
    }
    case 'workflow_resume': {
      const runId = String(args.runId ?? '')
      const run = MOCK_WORKFLOW_RUNS.find((item) => item.runId === runId)
      if (run) {
        run.status = 'running'
        run.updatedAt = Date.now()
        if (args.runtimeOptions) run.runtimeOptions = args.runtimeOptions
      }
      return runId as T
    }
    case 'read_bili_status':
      return {
        installed: true,
        enabled: true,
        version: '0.1.219',
        blocks: 7,
        netSaved: 228217,
        foldCount: 7,
        cacheHitPct: 89,
        contextTokens: 60350,
        contextLimit: 1000000,
        webUrl: 'http://127.0.0.1:33445/__bili/#/session/mock-session',
      } as T
    case 'list_plugins':
      return MOCK_PLUGINS as T
    case 'list_plugin_marketplaces':
      return MOCK_PLUGIN_MARKETPLACES as T
    case 'list_marketplace_plugins': {
      const marketplace = String(args.marketplace ?? '')
      const items = marketplace
        ? MOCK_MARKETPLACE_PLUGINS.filter((item) => item.marketplace === marketplace)
        : MOCK_MARKETPLACE_PLUGINS
      return items as T
    }
    case 'plugin_doctor':
    case 'plugin_doctor_fix':
      return MOCK_PLUGIN_DOCTOR as T
    case 'plugin_features':
    case 'plugin_set_features': {
      const name = String(args.name ?? '')
      const npmList = Array.isArray(MOCK_PLUGINS.npm)
        ? (MOCK_PLUGINS.npm as Array<{ name?: string; enabledFeatures?: string[]; availableFeatures?: string[] }>)
        : []
      const entry = npmList.find((item) => item.name === name)
      const available = entry?.availableFeatures ?? []
      let enabled = [...(entry?.enabledFeatures ?? [])]
      if (cmd === 'plugin_set_features') {
        const enableArg = Array.isArray(args.enable) ? args.enable.map(String) : null
        const disableArg = Array.isArray(args.disable) ? args.disable.map(String) : null
        if (enableArg !== null) {
          enabled = [...new Set(enableArg)]
        }
        if (disableArg !== null) {
          const disabled = new Set(disableArg)
          enabled = enabled.filter((item) => !disabled.has(item))
        }
        if (entry) entry.enabledFeatures = [...enabled]
      }
      return {
        plugin: name,
        enabledFeatures: [...enabled],
        availableFeatures: [...available],
      } as T
    }
    case 'plugin_install':
    case 'market_skill_search': {
      const source = String(args.source ?? 'modelscope')
      return {
        entries: [
          {
            source,
            id: source === 'skillhub' ? 'ake/dev-god' : '@anthropics/frontend-design',
            name: source === 'skillhub' ? '编程大神.Skill' : 'frontend-design',
            description: '预览数据：创建具有高设计质量的独特、生产级前端界面。',
            descriptionEn: 'Preview data: build distinctive, production-grade frontend interfaces.',
            publisher: source === 'skillhub' ? '阿客实验室' : 'anthropics',
            license: source === 'skillhub' ? '' : 'MIT License',
            version: source === 'skillhub' ? '1.2.4' : '',
            downloads: source === 'skillhub' ? 12632907 : 17440,
            homepage: 'https://github.com/anthropics/claude-code',
            category: 'frontend-development',
            requiresApiKey: false,
            installed: false,
          },
        ],
        total: 1,
      } as T
    }
    case 'market_skill_preview':
      return {
        stagingId: 'skillhub__ake_dev-god',
        source: String(args.source ?? 'skillhub'),
        id: String(args.id ?? 'ake/dev-god'),
        name: '编程大神.Skill',
        publisher: '阿客实验室',
        license: '',
        version: '1.2.4',
        homepage: 'https://github.com/example/dev-god',
        skillName: 'dev-god',
        fileCount: 3,
        byteCount: 4096,
        files: [
          { path: 'SKILL.md', bytes: 2048 },
          { path: 'references/guide.md', bytes: 1536 },
          { path: 'scripts/check.py', bytes: 512 },
        ],
        rejected: [],
        integrity: [
          { name: '平台签名', ok: true, detail: 'Ed25519 签名有效（skillhub-platform-v1）' },
          { name: '内容指纹', ok: true, detail: '与平台签名中的 content_hash 一致' },
          { name: '文件数量', ok: true, detail: '签名记录 3 个，包内 3 个' },
        ],
        platformReports: [
          { lab: '腾讯科恩实验室', status: 'benign', statusText: '安全，无风险', url: 'https://tix.qq.com/' },
          { lab: '腾讯云鼎实验室', status: 'benign', statusText: '安全，无风险', url: 'https://cloudsec.tencent.com/' },
        ],
        publisherVerified: true,
        verdict: 'warn',
        blockedReason: '',
        findings: [
          {
            severity: 'medium',
            rule: 'K5',
            file: 'scripts/check.py',
            line: 12,
            evidence: 'subprocess.run(cmd, shell=True)',
            reason: '引用系统持久化或自动执行钩子（预览数据）',
          },
        ],
        probeHits: [],
        existingDir: '',
        deepScanned: false,
      } as T
    case 'market_skill_deep_scan': {
      const base = (await invokeMock<Record<string, unknown>>('market_skill_preview', args)) as Record<string, unknown>
      return { ...base, deepScanned: true } as T
    }
    case 'market_skill_install':
      return {
        name: 'dev-god',
        dir: 'C:/Users/you/.omp/agent/skills/dev-god',
        verdict: 'warn',
        quarantined: false,
      } as T
    case 'market_mcp_search':
      return {
        entries: [
          {
            source: String(args.source ?? 'official'),
            id: 'io.github.upstash/context7',
            name: 'Context7',
            description: 'Preview data: up-to-date docs for AI code editors.',
            descriptionEn: 'Preview data: up-to-date docs for AI code editors.',
            publisher: 'upstash',
            website: 'https://context7.com',
            version: '4.9.7',
            transport: 'stdio',
            downloads: 0,
            verified: true,
          },
          {
            source: 'modelscope',
            id: '@modelcontextprotocol/fetch',
            name: 'Fetch网页内容抓取',
            description: '预览数据：抓取网页并转成 markdown。',
            descriptionEn: 'Preview data: fetch a URL and convert it to markdown.',
            publisher: '@modelcontextprotocol/fetch',
            website: 'https://github.com/modelcontextprotocol/servers',
            version: '',
            transport: 'stdio',
            downloads: 666703,
            verified: true,
          },
        ],
        total: 2,
        notice: '',
      } as T
    case 'market_mcp_preview':
      return {
        source: String(args.source ?? 'official'),
        id: String(args.id ?? 'io.github.upstash/context7'),
        name: 'Context7',
        description: 'Preview data: up-to-date docs for AI code editors.',
        descriptionEn: 'Preview data: up-to-date docs for AI code editors.',
        publisher: 'upstash',
        license: '',
        version: '4.9.7',
        website: 'https://context7.com',
        repository: 'https://github.com/upstash/context7',
        verified: true,
        draft: {
          name: 'context7',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp@4.9.7'],
          url: null,
          env: { CONTEXT7_API_KEY: '${CONTEXT7_API_KEY}' },
          headers: {},
        },
        inputs: [
          {
            name: 'CONTEXT7_API_KEY',
            description: 'API key for authentication',
            secret: true,
            required: false,
            kind: 'env',
          },
        ],
        notes: [],
        findings: [],
        verdict: 'clean',
        auditHash: 'preview-hash',
        raw: '{\n  "registryType": "npm",\n  "identifier": "@upstash/context7-mcp",\n  "version": "4.9.7"\n}',
        existingName: false,
      } as T
    case 'market_mcp_install':
      return { name: String(args.serverName ?? 'context7'), verdict: 'clean' } as T
    case 'market_sources_get':
      return { disabled: [], skillhubKeySet: false, skillhubKeyMasked: '' } as T
    case 'market_sources_set': {
      const key = String(args.skillhubKey ?? '')
      return {
        disabled: Array.isArray(args.disabled) ? args.disabled : [],
        skillhubKeySet: key.length > 0,
        skillhubKeyMasked: key.length > 0 ? '••••••••' : '',
      } as T
    }
      return {
        ok: true,
        command: `omp plugin install ${String(args.target ?? '')}`,
        output: '（预览模式）已模拟安装，未真的调用 omp',
        exitCode: 0,
        error: '',
      } as T
    case 'plugin_check_updates':
      // 与真实 omp 的 dry-run 结论同形：一条待升级项，让预览态的更新卡片 /
      // 忽略按钮 / summaryLines 整条链路可验证（恒空等于预览态看不到该功能）
      return {
        updates: [{ id: 'mattpocock-skills@mattpocock', name: 'mattpocock-skills', current: '1.3.1', latest: '1.3.2' }],
        error: '',
      } as T
    case 'plugin_upgrade':
      return {
        ok: true,
        command: 'omp plugin upgrade',
        output: '（预览模式）已模拟升级',
        exitCode: 0,
        error: '',
      } as T
    case 'plugin_uninstall':
    case 'plugin_set_enabled':
    case 'plugin_marketplace_add':
    case 'plugin_marketplace_remove':
    case 'plugin_marketplace_update':
      return {
        ok: true,
        command: '（预览模式）插件命令已模拟执行',
        output: '',
        exitCode: 0,
        error: '',
      } as T
    case 'cc_safety_net_state':
      return {
        installed: true,
        version: '2.9.2',
        level: 'standard',
        policyPath: '~/.cc-safety-net/policy.json',
        executablePath: 'C:/Users/you/.omp/plugins/node_modules/.bin/cc-safety-net.exe',
        keyConfigured: true,
        signingKeyPath: 'C:\\Users\\you\\.omp-update-key.pem',
        probeAllowed: false,
        exactAllowPath: false,
        ruleId: 'secret.ext.pem',
        reason: 'Access to a sensitive path is not allowed.',
        detail: '发布签名私钥仍受 secret.ext.pem 保护。',
      } as T
    case 'cc_safety_net_open_gui':
      return undefined as T
    case 'cc_safety_net_create_proposal':
      return {
        proposalPath: 'C:\\Users\\you\\AppData\\Local\\com.argustang.ompdesktop\\cc-safety-net\\ompdesktop-policy-proposal.json',
        applyCommand: 'cc-safety-net policy apply "C:/Users/you/AppData/Local/com.argustang.ompdesktop/cc-safety-net/ompdesktop-policy-proposal.json" --global',
        checkOutput: 'Changes (1):\nsecret_protection.allow_paths: (unset) -> ["C:/Users/you/.omp-update-key.pem"]',
      } as T
    case 'skill_security_state':
      return {
        records: [],
        blacklist: [],
        installed: [
          {
            pluginId: '@dietrichgebert/ponytail',
            name: '@dietrichgebert/ponytail',
            version: '4.10.0',
            source: 'npm',
            status: 'unscanned',
            stale: false,
            skillCount: 9,
            quarantinedSkills: [],
            scannedAt: '',
          },
        ],
      } as T
    case 'skill_security_scan_plugin':
      return {
        pluginId: String(args.pluginId ?? ''),
        version: '4.10.0',
        status: 'clean',
        skills: [],
        quarantined: [],
        error: '',
      } as T
    case 'plugin_source_audit':
      return {
        pluginId: String(args.pluginId ?? ''),
        dir: String(args.dir ?? 'F:/tmp/pi-harnessmm'),
        status: 'clean',
        findings: [],
        probeHits: [],
        contentHash: 0,
        fileCount: 0,
        byteCount: 0,
        auditedAt: '',
      } as T
    case 'plugin_source_verify':
      return {
        pluginId: String(args.pluginId ?? ''),
        audited: false,
        auditedAt: '',
        auditedDir: '',
        installedDir: '',
        contentHash: 0,
        matches: false,
        error: '',
      } as T
    case 'skill_security_release':
      return undefined as T
    case 'skill_security_repair_prompt':
      return '（预览模式）修复提示词：请检查该技能目录并移除风险行为。' as T
    case 'skill_catalog_get_patch':
      return { hidden: [], modified: {}, custom: [] } as T
    case 'skill_catalog_set_patch':
      return undefined as T
    case 'project_stack_analyze':
      return {
        languages: ['typescript', 'rust'],
        packages: ['vue', 'vite', 'pinia', 'vitest', 'tauri'],
        manifestFiles: ['package.json', 'Cargo.toml'],
      } as T
    case 'save_subagent':
    case 'delete_subagent':
    case 'set_subagent_enabled':
    case 'set_session_agent_model_overrides':
    case 'cross_session_sync_config':
      return undefined as T
    case 'set_subagent_model_override': {
      const target = String(args.name ?? '')
      const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined
      const list = MOCK_CAPABILITIES.subagents as Array<Record<string, unknown>>
      const hit = list.find((item) => item.name === target)
      if (hit) hit.modelOverride = model
      return undefined as T
    }
    case 'save_mcp_server':
    case 'delete_mcp_server':
    case 'set_mcp_enabled':
    case 'set_mcp_session_override':
    case 'save_skill':
    case 'delete_skill':
    case 'set_skill_enabled':
    case 'set_resource_enabled':
    case 'delete_resource':
    case 'save_command':
    case 'save_hook':
    case 'save_tool':
      return undefined as T
    case 'probe_mcp_server':
      return {
        ok: true,
        detail: 'mock-server（预览）',
        serverName: 'mock-server',
        serverVersion: '1.0.0',
        protocolVersion: '2024-11-05',
        tools: [
          {
            name: 'mock_read',
            description: '预览用只读工具',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
            outputSchema: { type: 'object' },
          },
        ],
        warnings: [],
      } as T
    case 'git_status':
      return {
        isRepository: true,
        gitAvailable: true,
        repoRoot: String(args.cwd ?? 'F:\\demo'),
        branch: 'master',
        upstream: 'origin/master',
        detached: false,
        ahead: 2,
        behind: 0,
        operation: null,
        identityConfigured: true,
        changes: [
          { path: 'src/views/workbench/index.vue', kind: 'modified', section: 'unstaged', added: 42, removed: 7 },
          { path: 'src/api/omp/commands.ts', kind: 'modified', section: 'staged', added: 18, removed: 2 },
          { path: 'src/stores/modules/omp-git.ts', kind: 'added', section: 'untracked', added: 0, removed: 0 },
          { path: 'docs/legacy.md', kind: 'renamed', section: 'staged', originalPath: 'docs/old.md', added: 0, removed: 0 },
        ],
      } as T
    case 'git_branches': {
      const locals = [
        {
          name: 'master',
          kind: 'local',
          isCurrent: true,
          upstream: 'origin/master',
          commit: 'e1c9bc4',
          timestamp: 1_790_493_573,
          ahead: 2,
          behind: 0,
        },
        {
          name: 'feature/git-panel',
          kind: 'local',
          isCurrent: false,
          upstream: 'origin/feature/git-panel',
          commit: 'a1b2c3d',
          timestamp: 1_790_400_000,
          ahead: 0,
          behind: 3,
        },
        {
          name: 'release/1.90',
          kind: 'local',
          isCurrent: false,
          upstream: null,
          commit: 'b7c8d9e',
          timestamp: 1_790_300_000,
          ahead: 0,
          behind: 0,
        },
      ]
      const remotes = [
        {
          name: 'origin/master',
          kind: 'remote',
          isCurrent: false,
          upstream: null,
          commit: 'e1c9bc4',
          timestamp: 1_790_493_573,
          ahead: 0,
          behind: 0,
        },
        {
          name: 'origin/feature/git-panel',
          kind: 'remote',
          isCurrent: false,
          upstream: null,
          commit: '9f8e7d6',
          timestamp: 1_790_455_000,
          ahead: 0,
          behind: 0,
        },
        {
          name: 'origin/feature/remote-only',
          kind: 'remote',
          isCurrent: false,
          upstream: null,
          commit: '5a4b3c2',
          timestamp: 1_790_200_000,
          ahead: 0,
          behind: 0,
        },
      ]
      return (args.includeRemote ? [...locals, ...remotes] : locals) as T
    }
    case 'git_log': {
      const skip = Number(args.skip ?? 0)
      const total = 4
      const commits = Array.from({ length: Math.max(0, Math.min(3, total - skip)) }, (_, index) => {
        const n = skip + index
        return {
          hash: `hash${n}`,
          short: `h${n}`,
          author: 'tester',
          authorEmail: 'tester@example.com',
          timestamp: 1_790_493_573 - n * 3600,
          committer: 'tester',
          committerTimestamp: 1_790_493_573 - n * 3600,
          subject: `feat: 预览提交 ${n + 1}`,
          body: n === 0 ? '这是提交正文的第一行。\n第二行说明改动原因。' : '',
          refs: n === 0 ? ['main'] : [],
          // 第二条演示合并：一个提交有多个父提交，泳道图要画汇合
          parents: n === 1 ? [`hash${n}`, `hash${n + 2}`] : n === 2 ? [`hash${n + 1}`] : [],
        }
      })
      return { commits, hasMore: skip + commits.length < total } as T
    }
    case 'git_commit_files':
      return [
        { path: 'src/views/workbench/components/GitPanel.vue', added: 120, removed: 8 },
        { path: 'src/services/omp/git-graph.ts', added: 96, removed: 0 },
      ] as T
    case 'git_stage':
    case 'git_commit':
    case 'git_create_branch':
    case 'git_switch_branch':
    case 'git_checkout_remote_branch':
    case 'git_branch_delete':
    case 'git_init':
      return { ok: true, output: '（预览模式）', exitCode: 0 } as T
    case 'install_portable_git':
      return { path: 'F:/demo/portable-git/cmd/git.exe', version: 'git version 2.56.1.windows.2' } as T
    case 'git_fetch':
    case 'git_discard':
    case 'git_pull':
    case 'git_push':
      return { ok: true, output: '（预览模式）', exitCode: 0 } as T
    case 'git_operation':
      return { ok: true, output: '（预览模式）', exitCode: 0 } as T
    case 'git_checkpoint_snapshot':
      return `refs/omp/checkpoints/${String(args.name ?? 'session/baseline')}` as T
    case 'git_checkpoint_chain':
      return {
        sessionKey: String(args.session ?? 'session'),
        entries: [
          { name: `${String(args.session ?? 'session')}/baseline`, refName: `refs/omp/checkpoints/${String(args.session ?? 'session')}/baseline`, treeOid: 'baseline', createdAt: Date.now() * 1_000_000, kind: 'baseline', files: [] },
          { name: `${String(args.session ?? 'session')}/after`, refName: `refs/omp/checkpoints/${String(args.session ?? 'session')}/after`, treeOid: 'after', createdAt: Date.now() * 1_000_000, kind: 'after', files: [] },
        ],
        history: [],
      } as T
    case 'git_checkpoint_record_rewind':
    case 'git_checkpoint_drop_rewind':
      return { ok: true, output: '（预览模式）', exitCode: 0 } as T
    case 'git_checkpoint_preview':
      return (Array.isArray(args.paths) ? args.paths : []).map((path) => ({
        path: String(path),
        state: 'safe',
      })) as T
    case 'git_checkpoint_rewind':
      return { ok: true, output: '（预览模式）', files: [] } as T
    case 'git_worktree_list': {
      const list = [
        {
          path: 'F:/projects/ompDesktop',
          head: '0f1e2d3c4b5a69788796a5b4c3d2e1f0a1b2c3d4',
          branch: 'master',
          detached: false,
          bare: false,
          locked: null,
          prunable: null,
          isMain: true,
          managed: false,
          dirty: true,
          untracked: false,
        },
        {
          path: 'C:/Users/preview/.omp/wt/feat-x-0123abcd',
          head: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          branch: 'feat/x',
          detached: false,
          bare: false,
          locked: null,
          prunable: null,
          isMain: false,
          managed: true,
          dirty: true,
          untracked: true,
        },
      ]
      return list.filter((entry) => !previewRemovedWorktrees.has(entry.path)) as T
    }
    // worktree：必须显式给形状。落到 default 会返回 undefined，调用方取 .path 直接
    // TypeError（被 catch 吞成「worktree 创建失败」），预览里这个开关等于不可验证。
    case 'git_worktree_create': {
      const source = String(args.cwd ?? 'F:/projects/ompDesktop')
      return {
        path: `${source}/../.omp-wt-preview`,
        branch: 'wt/20261009-150407',
        sourceCwd: source,
        baseCommit: '0f1e2d3c4b5a69788796a5b4c3d2e1f0a1b2c3d4',
      } as T
    }
    case 'git_worktree_remove':
      previewRemovedWorktrees.add(String(args.path ?? ''))
      return { ok: true, output: '（预览模式）worktree 已移除', exitCode: 0 } as T
    case 'git_branch_changes':
      return [
        {
          path: 'src/views/workbench/components/GitPanel.vue',
          kind: 'modified',
          section: 'branch',
          added: 120,
          removed: 8,
        },
      ] as T
    case 'git_diff':
      return {
        path: String(args.path ?? ''),
        availability: 'patch',
        patch: [
          '--- a/src/app.ts',
          '+++ b/src/app.ts',
          '@@ -1,3 +1,4 @@',
          ' const app = createApp()',
          '+app.use(git)',
          ' ',
          ' export default app',
        ].join('\n'),
        added: 1,
        removed: 0,
        summary: '',
      } as T
    case 'import_provider_config':
      return [
        { id: 'imported-preview', baseUrl: 'https://api.example.com/v1', apiKey: '', models: ['preview-model'] },
      ] as T
    // 预览模式没有真引擎：形状必须与 Rust 结构一致，否则面板读 result.ok 直接炸
    case 'omp_gc_preview':
      return {
        ok: true,
        applied: false,
        output: '（预览）将回收 0 个无引用 blob、归档 0 个冷会话、压缩 0 个文件',
        exitCode: 0,
        error: '',
      } as T
    case 'omp_gc_apply':
      return { ok: true, applied: true, output: '已回收 0 个无引用 blob', exitCode: 0, error: '' } as T
    case 'omp_commit_generate':
      return {
        ok: true,
        output: 'feat: preview commit message\n\nGenerated by the mock engine.',
        exitCode: 0,
        error: '',
      } as T
    // 预览模式没有 Rust 侧配置目录：用内存镜像让「回填 → 改 → 保存」链路能走通
    case 'proxy_settings_get':
      return { ...mockProxySettings } as T
    case 'proxy_settings_set':
      mockProxySettings = { ...(args.settings as EventPayload) } as typeof mockProxySettings
      return { ...mockProxySettings } as T
    case 'app_restart':
      return undefined as T
    /* ---------- 配额调试：预览模式没有真实凭据与网络，但界面要能完整走一遍 ---------- */
    case 'quota_default_script':
      // 预览模式给一份带声明块的脚本：变量弹窗能显示出两条请求预览
      return MOCK_QUOTA_DEFAULT_SCRIPT as T
    case 'quota_script_vars':
      return mockQuotaScriptVars(args as EventPayload) as T
    case 'quota_query_test':
      return mockQuotaQueryTest(args as EventPayload) as T
    /* ---------- 控制台账号 / MiniMax 积分：预览模式给一份可核对的假账 ---------- */
    case 'account_token_status':
      return {
        minimax: { source: 'cookiejar:_token', capturedAt: new Date().toISOString(), accountLabel: 'demo***@example.com' },
        'zhipu-coding-plan': { source: 'localStorage:zcodejwttoken', capturedAt: new Date().toISOString(), accountLabel: 'demo@example.com' },
      } as T
    case 'quota_login_profile':
      return { profile: String(args.providerId ?? ''), template: '' } as T
    case 'open_login_capture':
      return undefined as T
    case 'minimax_credit_status':
      return {
        totalCredits: 20903,
        usedCredits: 4000,
        remainingCredits: 16903,
        fallbackEnabled: true,
        accountLabel: 'demo***@example.com',
        opCredits: { total: 20903, purchased: 8531, free: 12372 },
        codeAuthed: true,
        sessionAuthed: true,
        sessionError: '',
      } as T
    case 'minimax_reset_status':
      return { accountLabel: 'demo***@example.com', cards: [], total: 0, fetchedAt: new Date().toISOString() } as T
    /* 悬浮面板/悬浮球挂载时读最近一次广播：预览模式给一份 MiniMax 快照，
       积分区块（订阅积分 + 付费/免费池）才能看到完整形态 */
    case 'last_quota':
      return {
        primary: 'minimax',
        displayMode: 'used',
        snapshots: [
          {
            providerId: 'minimax',
            providerName: 'MiniMax',
            planName: 'MiniMax Coding Plan',
            baseUrl: 'https://api.minimaxi.com/v1',
            accountLabel: 'demo***@example.com',
            accountProfile: 'minimax',
            captureTemplate: 'minimax',
            error: '',
            fetchedAt: new Date().toISOString(),
            metrics: [
              { key: 'fiveHour', kind: 'percent', window: 'fiveHour', label: '', unit: '%', usedPercent: 32, used: null, total: 100, remaining: null, resetsAt: '' },
              { key: 'week', kind: 'percent', window: 'week', label: '', unit: '%', usedPercent: 55, used: null, total: 100, remaining: null, resetsAt: '' },
              { key: 'credits', kind: 'credits', window: 'none', label: '', unit: '积分', usedPercent: null, used: 4000, total: 20903, remaining: 16903, resetsAt: '' },
            ],
          },
        ],
      } as T
    default:
      return undefined as T
  }
}
