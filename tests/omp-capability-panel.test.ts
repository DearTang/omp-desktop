/**
 * 能力面板（CapabilityPanel）的组件级契约。
 *
 * 面板把三段「本会话挂了什么」收进一个弹窗：技能清单 / MCP 运行态 / 扩展上报状态。
 * 这里测三条最容易漂移的行为：
 * - omp 上报的技能命令带 `skill:` 前缀、桌面兜底清单不带——展示层必须归一，
 *   否则切会话（上报 ↔ 兜底）时面板里的技能名会忽长忽短；
 * - MCP 运行态按服务器展示工具数与 token 估算（从上下文面板迁移过来的读数）；
 * - 扩展状态段只是排位，渲染（清洗 / 封顶 / 纯文本）仍归 ExtensionWidgetCards。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { readFileSync } from 'node:fs'
import { i18n } from '@/languages'
import { createTranscriptState } from '@/services/omp/transcript'
import CapabilityPanel from '@/views/workbench/components/CapabilityPanel.vue'
import type { AgentStatus } from '@/services/omp/transcript'
import { listCapabilities } from '@/api/omp/commands'

setupMyUII18n(i18n)

// 配置态走 mock 桥也要 30ms 延迟；对账警示另有 transcript 层数据驱动，这里不必等它
vi.mock('@/api/omp/commands', () => ({ listCapabilities: vi.fn().mockRejectedValue(new Error('no ipc')) }))

// 兜底技能清单来自磁盘扫描（~/.omp/agent/skills 等），随机器而变：
// 固定成一条，才能对「引擎未上报 → 显示磁盘口径提示」这条分支做断言。
vi.mock('@/services/omp/skill-commands', () => ({
  fallbackSlashCommands: vi.fn().mockReturnValue([
    { name: 'ponytail', description: '极简编码风格约束', source: 'skill', subcommands: [] },
  ]),
}))

function mountPanel(patch: {
  commands?: { name: string; description: string; source: string }[]
  mcpMounted?: AgentStatus['mcpMounted']
  runtimeTools?: AgentStatus['runtimeTools']
  /** 会话已产出状态帧（omp 的 sessionId 就位）：静默失败警示的前提 */
  sessionId?: string
  statuses?: AgentStatus extends never ? never : { key: string; text: string }[]
  widgets?: { key: string; lines: string[]; more: number }[]
  /** 本会话允许集：对账警示只看允许集里的服务器（默认全禁下空集不触发警示） */
  sessionMcpAllowed?: string[]
}) {
  const state = createTranscriptState()
  state.status.mcpMounted = patch.mcpMounted ?? []
  state.status.runtimeTools = patch.runtimeTools ?? []
  state.status.sessionId = patch.sessionId ?? ''
  return mount(CapabilityPanel, {
    props: {
      status: state.status,
      commands: patch.commands ?? [],
      statuses: patch.statuses ?? [],
      widgets: patch.widgets ?? [],
      // messages 是必填 prop（CapabilityPanel 的「已用」视图扫它）：
      // 漏传时组件内 for...of 直接抛 "props.messages is not iterable"，整份文件全挂。
      messages: [],
      sessionMcpAllowed: patch.sessionMcpAllowed,
    },
    global: { plugins: [ElementPlus, i18n] },
  })
}

/**
 * 切到「全部」视图。
 *
 * 面板默认 scope='used'（只列本会话实际调用过的技能 / MCP），技能清单、兜底口径
 * 提示、运行态 MCP 统计全在「全部」视图里——断言那些内容前必须先切，否则读到的
 * 永远是「已用」视图的空态文案。
 */
async function switchToAll(w: VueWrapper): Promise<void> {
  const button = w.findAll('.scope-switch .el-radio-button').find((node) => node.text() === '全部')
  expect(button, '应渲染「已用 / 全部」视图切换').toBeTruthy()
  // 点内部真实的 radio input：el-radio-button 只是包装层，点它不触发 v-model 更新。
  await button!.find('input[type="radio"]').setValue(true)
  await Promise.resolve()
}

describe('能力面板', () => {
  it('技能名去掉 omp 上报的 skill: 前缀，与兜底清单形态一致', async () => {
    const w = mountPanel({
      commands: [
        { name: 'skill:ponytail', description: '极简编码风格约束', source: 'skill' },
        { name: 'export', description: '内置命令', source: 'builtin' },
      ],
    })
    await switchToAll(w)
    expect(w.text()).toContain('ponytail')
    expect(w.text()).not.toContain('skill:ponytail')
    // 非 skill 来源的命令不进技能段
    expect(w.text()).not.toContain('export')
    expect(w.text()).toContain('极简编码风格约束')
  })

  it('运行时能力区从 dumpTools 展示五类底层能力状态', () => {
    const w = mountPanel({
      runtimeTools: [
        { name: 'browser', description: '浏览器' },
        { name: 'computer', description: '计算机' },
        { name: 'web_search', description: '搜索' },
        { name: 'memory_edit', description: '记忆' },
        { name: 'eval', description: '工作流' },
      ],
    })
    const rows = w.findAll('.runtime-row')
    expect(rows).toHaveLength(5)
    expect(rows.map((row) => row.text()).join(' ')).toContain('工具已挂载')
    expect(w.text()).toContain('浏览器')
    expect(w.text()).toContain('记忆')
  })

  it('运行时能力区在工具缺失时回落到命令可用，并只暴露只读动作', async () => {
    const w = mountPanel({
      commands: [
        { name: 'browser', description: '', source: 'builtin' },
        { name: 'memory', description: '', source: 'builtin' },
        { name: 'workflows', description: '', source: 'extension' },
      ],
    })
    expect(w.text()).toContain('命令可用')
    expect(w.text()).toContain('未启用')
    const actions = w.findAll('.runtime-action')
    expect(actions).toHaveLength(3)
    await actions[0]!.trigger('click')
    expect(w.emitted('run-command')?.[0]).toEqual(['/browser'])
  })

  it('真实 omp 19.4.0 快照按工具 / 命令分流展示五类能力与入口', async () => {
    const w = mountPanel({
      runtimeTools: ['ask', 'bash', 'edit', 'eval', 'glob', 'grep', 'read', 'task', 'todo', 'wait', 'web_search', 'write'].map(
        (name) => ({ name, description: '' }),
      ),
      commands: [
        { name: 'browser', description: 'Toggle browser eval-prelude headless vs visible mode', source: 'builtin' },
        { name: 'computer', description: 'Toggle computer use for this session', source: 'builtin' },
        { name: 'tools', description: 'Show available tools', source: 'builtin' },
        { name: 'memory', description: 'Manage memory', source: 'builtin' },
        { name: 'workflows', description: 'Manage workflow runs', source: 'extension' },
      ],
    })
    const rows = w.findAll('.runtime-row')
    expect(rows.map((row) => row.find('.entry-meta').text())).toEqual([
      '命令可用',
      '命令可用',
      '工具已挂载',
      '命令可用',
      '工具已挂载',
    ])
    const actions = w.findAll('.runtime-action')
    expect(actions).toHaveLength(5)
    await actions[4]!.trigger('click')
    expect(w.emitted('run-command')?.[0]).toEqual(['/workflows'])
  })

  it('技能兜底清单（引擎未上报）要标明口径，不冒充本会话可用集合', async () => {
    // skills.enableSkillCommands 关掉时引擎一条 /skill: 都不注册，
    // 此时面板列的是磁盘扫描结果——用户点下去用不了，必须说清。
    const w = mountPanel({ commands: [] })
    await switchToAll(w)
    // findAll 而非 find：面板有多个 .panel-hint，find 只取第一个，断言会读到别段的文案。
    const hints = w.findAll('.panel-hint').map((node) => node.text()).join(' | ')
    expect(hints).toContain('磁盘扫描')
    expect(w.text()).toContain('skills.enableSkillCommands')
  })

  it('引擎已上报技能时不显示口径提示', async () => {
    const w = mountPanel({
      commands: [{ name: 'skill:ponytail', description: '极简编码风格约束', source: 'skill' }],
    })
    await switchToAll(w)
    expect(w.text()).not.toContain('磁盘扫描')
  })

  it('MCP 已挂载按服务器展示工具数与 token 估算', async () => {
    const w = mountPanel({
      mcpMounted: [
        { name: 'mcp__obsidian_read', tokens: 4_050 },
        { name: 'mcp__obsidian_search', tokens: 4_050 },
      ],
    })
    await switchToAll(w)
    expect(w.text()).toContain('obsidian')
    expect(w.text()).toContain('2 个工具')
    expect(w.text()).toContain('8.1K')
  })

  it('允许集里的服务器一条工具都没挂上 → 报静默失败', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({ mcpServers: [{ name: 'obsidian', enabled: true }] } as never)
    const w = mountPanel({ sessionId: 'session-1', sessionMcpAllowed: ['obsidian'] })
    await Promise.resolve()
    await Promise.resolve()
    expect(w.find('p[role="alert"]').text()).toContain('未检测到已挂载的 MCP 工具')
  })

  it('已挂载的服务器都在配置里时不报警', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({ mcpServers: [{ name: 'chrome-devtools', enabled: true }] } as never)
    const w = mountPanel({
      sessionId: 'session-1',
      mcpMounted: [{ name: 'mcp__chrome_devtools_click', tokens: 0 }],
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(w.find('p[role="alert"]').exists()).toBe(false)
    await switchToAll(w)
    // 分组按配置原名（不是首个下划线切出来的 chrome）。
    // 不能对整段 text() 用 `^chrome\b/m`：VTU 的 text() 是各根节点 textContent
    // 直接拼接、不插换行，`^`+`m` 只可能匹配整段开头，那条断言永远为真。
    const names = w.findAll('.entry-name').map((node) => node.text())
    expect(names).toContain('chrome-devtools')
    expect(names).not.toContain('chrome')
  })

  it('「已用」认出 xd:// 设备形态的 MCP 调用（普通 RPC 会话的真实调用形态）', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({ mcpServers: [{ name: 'obsidian', enabled: true }] } as never)
    const state = createTranscriptState()
    const w = mount(CapabilityPanel, {
      props: {
        status: state.status,
        commands: [],
        statuses: [],
        widgets: [],
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            text: '',
            thinking: '',
            streaming: false,
            tools: [
              {
                id: 't1',
                name: 'write',
                argsText: '{"content":"{}","path":"xd://mcp__obsidian_search_vault"}',
                output: '',
                status: 'success',
              },
            ],
          },
        ],
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await Promise.resolve()
    // 默认就是「已用」视图：不切 tab 也应看到服务器名
    expect(w.text()).toContain('obsidian')
    expect(w.text()).toContain('调用 1 次')
  })

  it('扩展状态段渲染setStatus 卡片（key + 文本），配置态拉取失败不炸', async () => {
    const w = mountPanel({
      statuses: [{ key: 'ponytail', text: '○ 🐴 ponytail: ⚡ FULL' }],
    })
    await Promise.resolve()
    expect(w.find('.ext-card--status').exists()).toBe(true)
    expect(w.text()).toContain('ponytail: ⚡ FULL')
  })

  it('已用视图同段显示 MCP 清单与启停开关（不必切到「全部」）', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'dbx', enabled: true },
      ],
    } as never)
    const state = createTranscriptState()
    state.status.mcpMounted = [
      { name: 'mcp__obsidian_read', tokens: 4_050 },
      { name: 'mcp__obsidian_search', tokens: 4_050 },
    ]
    const w = mount(CapabilityPanel, {
      props: {
        status: state.status,
        commands: [],
        statuses: [],
        widgets: [],
        messages: [],
        sessionMcpAllowed: ['obsidian', 'dbx'],
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await Promise.resolve()
    await Promise.resolve()
    // 默认视图（不切 tab）：运行态清单里同时有工具数与调用次数
    const listText = w.find('.mcp-usage-list').text()
    expect(listText).toContain('obsidian')
    expect(listText).toContain('2 个工具')
    expect(listText).toContain('8.1K')
    expect(listText).toContain('调用 0 次')
    // 开关与清单同段：关掉 dbx 后不必切视图即可确认它从清单里消失
    expect(w.findAll('.session-row')).toHaveLength(2)
  })

  it('运行态为空时 MCP 段回落到调用记录，开关仍在同段', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({ mcpServers: [{ name: 'obsidian', enabled: true }] } as never)
    const state = createTranscriptState()
    const w = mount(CapabilityPanel, {
      props: {
        status: state.status,
        commands: [],
        statuses: [],
        widgets: [],
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            text: '',
            thinking: '',
            streaming: false,
            tools: [
              {
                id: 't1',
                name: 'mcp__obsidian_search_vault',
                argsText: '{}',
                output: '',
                status: 'success',
              },
            ],
          },
        ],
        sessionMcpAllowed: ['obsidian'],
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await Promise.resolve()
    // 运行态还没到：只剩「用过哪些服务器」可显示，好过整段消失
    expect(w.text()).toContain('obsidian')
    expect(w.text()).toContain('调用 1 次')
    expect(w.find('.session-row').exists()).toBe(true)
  })

  it('本会话启停段列出全部登记服务器，未加载的给出「排除 / 本会话已关」两种口径', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'dbx', enabled: true },
        { name: 'mem0', enabled: true },
      ],
    } as never)
    const state = createTranscriptState()
    const w = mount(CapabilityPanel, {
      props: {
        status: state.status,
        commands: [],
        statuses: [],
        widgets: [],
        messages: [],
        // 宿主下发的 sessionMcpAllowed 是最终解析结果（默认集 ∪ 打开 − 关闭），
        // 面板不再自己合并——两处推导必然漂移。
        // mem0 在默认集但不在允许集 = 本会话临时关的；dbx 两边都不在 = 设置页排除了。
        sessionMcpAllowed: ['obsidian'],
        mcpDefaultSet: ['obsidian', 'mem0'],
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await Promise.resolve()
    await Promise.resolve()

    // 开关已在默认的「已用」视图：不再切 tab
    const rows = w.findAll('.session-row')
    expect(rows.length, '全部登记的服务器都应有本会话开关').toBe(3)
    const text = rows.map((row) => row.text()).join(' | ')
    expect(text).toContain('obsidian')
    // dbx 是设置页排除的，mem0 在默认集但本会话关了：两种原因要能区分
    expect(text).toContain('设置页已排除')
    expect(text).toContain('本会话已关')
  })

  it('翻转本会话开关把「目标加载状态」抛给宿主（不在面板内取反两次）', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({ mcpServers: [{ name: 'dbx', enabled: true }] } as never)
    const w = mount(CapabilityPanel, {
      ...{},
      props: {
        status: createTranscriptState().status,
        commands: [],
        statuses: [],
        widgets: [],
        messages: [],
        // 默认关（不在允许集）→ 点开 = allowed true
        sessionMcpAllowed: [],
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await Promise.resolve()
    await Promise.resolve()

    // 「已用」视图即可见：不必切到「全部」
    const switchInput = w.find('.session-row .el-switch')
    expect(switchInput.exists()).toBe(true)
    // 关闭态 → 打开 = allowed true；第三参 unlisted=false（这台服务器全局是启用的）
    await switchInput.trigger('click')
    const events = w.emitted('toggle-session-mcp')
    expect(events?.[0]).toEqual(['dbx', true, false])
  })

  it('全局停用的服务器可开：开关不禁用，且抛 unlisted=true 让宿主办禁', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({ mcpServers: [{ name: 'dbx', enabled: false }] } as never)
    const w = mountPanel({})
    await Promise.resolve()
    await Promise.resolve()

    const row = w.find('.session-row')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('全局已停用')
    // 开关必须可点：宿主能写 enabledServers 解禁它（overlay 只能减不能加）
    expect(row.find('.el-switch').classes()).not.toContain('is-disabled')
    await row.find('.el-switch').trigger('click')
    expect(w.emitted('toggle-session-mcp')?.[0]).toEqual(['dbx', true, true])
  })

  it('没进本会话允许集的服务器不参与「配置了却没挂上」对账（假警报）', async () => {
    const mocked = vi.mocked(listCapabilities)
    mocked.mockResolvedValueOnce({
      mcpServers: [
        { name: 'obsidian', enabled: true },
        { name: 'dbx', enabled: true },
      ],
    } as never)
    const state = createTranscriptState()
    // 只允许 obsidian：dbx 没进允许集当然不挂载，不该被算成握手失败
    state.status.sessionId = 'sess-1'
    state.status.mcpMounted = [{ name: 'mcp__obsidian_read', tokens: 10 }]
    const w = mount(CapabilityPanel, {
      props: {
        status: state.status,
        commands: [],
        statuses: [],
        widgets: [],
        messages: [],
        sessionMcpAllowed: ['obsidian'],
        mcpDefaultSet: ['obsidian'],
      },
      global: { plugins: [ElementPlus, i18n] },
    })
    await Promise.resolve()
    await Promise.resolve()
    await switchToAll(w)
    expect(w.findAll('.panel-warning')).toHaveLength(0)
  })
})

describe('能力面板 · 状态条接线（源码契约）', () => {
  const PANE = readFileSync('src/views/workbench/components/TranscriptPane.vue', 'utf8')

  it('Blocks 入口挂在上下文胶囊右侧，带 aria-expanded 与标题', () => {
    const contextAt = PANE.indexOf('class="context-trigger"')
    const capabilityAt = PANE.indexOf('class="capability-trigger"')
    expect(contextAt).toBeGreaterThan(-1)
    expect(capabilityAt).toBeGreaterThan(contextAt)
    const trigger = PANE.match(/<button[^>]*class="capability-trigger"[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(trigger).toContain(':aria-expanded="capabilityPanelVisible"')
    expect(trigger).toContain(':title="t(\'omp.capPanelTitle\')"')
    expect(trigger).toContain('<MyIcon name="Blocks"')
  })

  it('扩展状态卡不再常驻消息区（只在弹窗内渲染），数据仍来自同一份 state', () => {
    // 挂载点已删：消息流顶部不再被常驻卡片顶下去
    expect(PANE).not.toMatch(/<ExtensionWidgetCards/)
    // 数据经弹窗透传给 CapabilityPanel（statuses / widgets / commands / workspace）
    const mount = PANE.match(/<CapabilityPanel[\s\S]*?\/>/)?.[0] ?? ''
    expect(mount).toContain(':statuses="extStatuses"')
    expect(mount).toContain(':widgets="extWidgets"')
    expect(mount).toContain(':commands="sessionCommands"')
    // 弹层限高与上下文面板同一族（popper teleport 到 body，全局类）
    expect(PANE).toContain('popper-class="capability-panel-popper"')
  })

  it('开关归会话显示状态，打开时补拉引擎状态与命令清单', () => {
    expect(PANE).toContain('sessionUi.value.capabilityPanelOpen')
    expect(PANE).toMatch(/watch\(capabilityPanelVisible[\s\S]{0,260}refreshState/)
    expect(PANE).toMatch(/watch\(capabilityPanelVisible[\s\S]{0,320}refreshCommands/)
  })

  it('远程会话不挂载能力面板，避免暴露本地浏览器 / 计算机控制入口', () => {
    const popover = PANE.match(/<MyPopover[\s\S]*?capability-panel-popper[\s\S]*?<\/MyPopover>/)?.[0] ?? ''
    expect(popover).toContain('v-if="!props.remoteSession"')
  })
})

describe('本会话 MCP 开关 · 宿主接线（源码契约）', () => {
  const WORKBENCH = readFileSync('src/views/workbench/index.vue', 'utf8')
  const SESSIONS = readFileSync('src/views/workbench/components/use-workbench-sessions.ts', 'utf8')

  /**
   * 覆盖表决定「这个会话加载哪些服务器」，但引擎只在重启 / `/mcp reload` 时
   * 重读名单。回合进行中翻转时若直接放弃，开关就是纯装饰；写成覆盖表却不登记
   * 待应用项，界面会长期停在目标态而进程仍是旧集合。
   */
  it('忙时先写覆盖表再登记待应用，且提示「回合结束后生效」', () => {
    const fn = SESSIONS.match(/async function onToggleSessionMcp[\s\S]*?\n}/)?.[0] ?? ''
    expect(fn, '应存在 onToggleSessionMcp').not.toBe('')
    const busyBlock = fn.match(/if \(isSessionBusy\(session\)\) \{[\s\S]*?\n  \}/)?.[0] ?? ''
    expect(busyBlock, '应保留忙碌分支').not.toBe('')
    const writeAt = busyBlock.indexOf('setSessionMcpAllowed(sessionId')
    const markAt = busyBlock.indexOf('markMcpApplyPending(task.taskId)')
    expect(writeAt).toBeGreaterThan(-1)
    expect(markAt, '忙碌分支必须登记待应用项').toBeGreaterThan(writeAt)
    expect(busyBlock).toContain('omp.capMcpQueued')
  })

  it('会话空闲后由轮询把待应用项落进引擎', () => {
    const drain = SESSIONS.match(/async function drainPendingMcpApply[\s\S]*?\n}/)?.[0] ?? ''
    expect(drain, '应存在 drainPendingMcpApply').not.toBe('')
    expect(drain).toContain('isSessionBusy(session)')
    expect(drain).toContain('clearMcpApplyPending(taskId)')
    expect(drain).toMatch(/applySessionMcpChange\(task, session/)
  })

  it('启动路径把解析后的允许集交给 startAgent', () => {
    expect(SESSIONS).toMatch(/mcpAllowed:\s*options\.remoteHostId\s*\?\s*undefined\s*:\s*resolveSessionMcpAllowed\(/)
  })

  it('关闭会话时同批清掉待应用项', () => {
    expect(SESSIONS).toContain('clearMcpApplyPending(task.taskId)')
  })

  /**
   * 回归：`restartTaskSession` 曾把「进程已退出」也归进统一的提前返回，于是
   * 「重启以加载记忆」这类交互动作对着已退出的会话变成静默空操作（改造前是
   * --resume 复活它）。自动应用路径才是该跳过的那一侧。
   */
  it('进程已退出的会话只在自动路径跳过重启', () => {
    const fn = SESSIONS.match(/async function restartTaskSession[\s\S]*?\n}/)?.[0] ?? ''
    expect(fn, '应存在 restartTaskSession').not.toBe('')
    expect(fn).toMatch(/if \(quiet && session\?\.state\.status\.exitCode !== null\) return 'failed'/)
  })
})

/**
 * MCP 段的高度约束（源码契约）。
 *
 * 开关从「全部」视图并到默认的「已用」视图后，同一段里是上下两份清单：都吃满
 * 260px 会把弹层撑到视口外（实测两份叠加 392px + 标题提示 ≈ 500px，而工作台
 * 窗口高约 700px、弹层还要给状态条留位）。分工不同所以限额不同：
 * - 「已挂载」清单行短信息密（工具数 + token + 调用次数），给足 260px；
 * - 「会话启停」清单行高且带开关，132px 约 6 行——够扫一眼+操作，
 *   再多靠内部滚动，极端量（十几台全停用逐个解禁）由外层弹层滚动兜底。
 */
describe('MCP 段高度约束（源码契约）', () => {
  const PANEL = readFileSync('src/views/workbench/components/CapabilityPanel.vue', 'utf8')

  it('会话启停清单有自己的封顶，不与已挂载清单叠加撑满', () => {
    expect(PANEL).toMatch(/\.mcp-session-block\s*>\s*\.entry-list\s*\{[^}]*max-height:\s*132px/)
    // 全局那份（技能 / 已挂载）保持 260px：回退值改小会让长清单更早开始滚
    expect(PANEL).toMatch(/\.entry-list\s*\{[^}]*max-height:\s*260px/)
  })

  it('弹层仍有视口兜底（popper teleport 到 body，全局类）', () => {
    const theme = readFileSync('src/styles/element-theme.scss', 'utf8')
    expect(theme).toMatch(/\.capability-panel-popper\s*\{[^}]*max-height:\s*calc\(100vh/)
  })
})
