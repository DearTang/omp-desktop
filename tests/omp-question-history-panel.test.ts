/**
 * 历史问题面板的回归用例（树形视图已于本轮移除，只剩清单渲染）。
 *
 * 保留的契约：
 *  H1 loadSeq 与动作共用 → 动作飞行中一旦拉树，actingId 永不复位，按钮永久禁用；
 *  P1 配对：树到位后清单覆盖全分支，非当前分支的问题也在列；
 *  复制问题：清单里的复制按钮写入的是剥离档位指令后的正文。
 *
 * 树形渲染为什么删掉（数据见 QuestionHistoryPanel 头部注释）：抽样 12 个真实会话
 * 4175 条 assistant 条目里 89.1% 正文为空（omp 每次工具调用单独写一个纯工具轮），
 * 20 个会话约 15000 条目里分叉数为 0——树形唯一独有的结构信息不存在，而它的四项
 * 动作（跳转 / 分支 / 另存为新会话 / 复制问题）清单已全部覆盖。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import QuestionHistoryPanel from '@/views/workbench/components/QuestionHistoryPanel.vue'
import { toast } from '@/components/MyUI'
import type { SessionTreeNodeView, SessionTreeView } from '@/services/omp/transcript'

setupMyUII18n(i18n)

vi.mock('@/components/MyUI', () => ({
  MyIcon: defineComponent({ name: 'MyIcon', setup: () => () => h('i') }),
  MyResultState: defineComponent({ name: 'MyResultState', setup: () => () => h('div') }),
  MyTooltip: defineComponent({ name: 'MyTooltip', setup: (_p, { slots }) => () => h('span', slots.default?.()) }),
  MyTag: defineComponent({ name: 'MyTag', setup: (_p, { slots }) => () => h('span', slots.default?.()) }),
  confirmDialog: vi.fn(async () => true),
  toast: vi.fn(),
}))
vi.mock('@/stores/modules/omp-tasks', () => ({
  useOmpTasksStore: () => ({ loadTasks: vi.fn(async () => undefined) }),
  relativeTimeKey: () => ({ key: '', n: 0 }),
}))

/** 造一条 user 节点 */
function userNode(id: string, text: string, active: boolean, children: SessionTreeNodeView[] = []): SessionTreeNodeView {
  return { id, parentId: null, role: 'user', text, children, active, branchCount: children.length }
}

/** 造一棵树：活动分支 b1 + 非活动分支 b2（各带一条 assistant 回答） */
function forked(): SessionTreeNodeView {
  const withReply = (id: string, active: boolean): SessionTreeNodeView =>
    userNode(id, `分支 ${id}`, active, [
      { id: `${id}-a`, parentId: id, role: 'assistant', text: `回答 ${id}`, children: [], active, branchCount: 0 },
    ])
  return userNode('root', '根提问', true, [withReply('b1', true), withReply('b2', false)])
}

function viewOf(root: SessionTreeNodeView): SessionTreeView {
  const all: SessionTreeNodeView[] = []
  const walk = (node: SessionTreeNodeView): void => {
    all.push(node)
    for (const child of node.children) walk(child)
  }
  walk(root)
  return { nodes: [root], leafId: root.id, allNodes: all, activePath: new Set() }
}

let sessionSeq = 0
/** 造会话桩：消息流由 user 文本给出（清单在树未到位时用它渲染） */
function fakeSession(tree: SessionTreeView | null, userTexts: string[], overrides: Record<string, unknown> = {}) {
  sessionSeq += 1
  const messages = userTexts.map((text, index) => ({
    id: `m-${index}`,
    role: 'user' as const,
    text,
    thinking: '',
    tools: [],
    images: [],
    streaming: false,
  }))
  return {
    tabId: `qh-test-${sessionSeq}`,
    state: { status: { streaming: false, awaitingResponse: false, exited: false }, messages },
    getSessionTree: vi.fn(async () => tree),
    // 默认走 navigate_tree（同文件内移动叶子）；老版本回退用例单独覆盖 branchAt
    navigateTree: vi.fn(async () => ({ cancelled: false, text: '草稿' })),
    branchAt: vi.fn(async () => ({ text: '草稿', cancelled: false })),
    forkAt: vi.fn(async () => ({ text: '', cancelled: false })),
    reloadTranscript: vi.fn(async () => undefined),
    refreshState: vi.fn(async () => undefined),
    ...overrides,
  }
}

async function mountPanel(session: unknown) {
  const wrapper = mount(QuestionHistoryPanel, {
    props: { session: session as never, modelValue: true },
    global: { plugins: [ElementPlus, i18n] },
  })
  await nextTick()
  await nextTick()
  return wrapper
}

describe('历史问题面板：清单渲染', () => {
  it('树到位后覆盖全分支：非当前分支的问题也成行，且只有活动路径可跳转', async () => {
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1'])
    const wrapper = await mountPanel(session)

    const rows = wrapper.findAll('.qh-row')
    expect(rows.length).toBe(3)
    // 新→旧：两个分支在前，根在后
    expect(rows.map((row) => row.find('.qh-text').text())).toEqual(['分支 b2', '分支 b1', '根提问'])
    // 非活动分支带「其他分支」标签
    expect(wrapper.text()).toContain(i18n.global.t('omp.sessionTreeOther'))
    // 三行都有分支按钮（非活动分支也能从那里切过去）
    expect(wrapper.findAll('.qh-branch-btn').length).toBe(6)
    // 跳转入口：活动行可点、非活动分支禁用并给原因
    const jumpButtons = wrapper.findAll('.qh-jump-btn')
    expect(jumpButtons.length).toBe(3)
    expect(jumpButtons.filter((button) => button.attributes('disabled') !== undefined).length).toBe(1)
  })

  it('树没到位时退回消息流：每行仍可跳转，但没有分支按钮', async () => {
    const session = fakeSession(null, ['第一问', '第二问'])
    const wrapper = await mountPanel(session)

    const rows = wrapper.findAll('.qh-row')
    expect(rows.length).toBe(2)
    expect(wrapper.findAll('.qh-branch-btn').length).toBe(0)
    expect(wrapper.findAll('.qh-jump-btn').length).toBe(2)
  })

  it('当前路径但未载入的早期提问：历史未标截断也给跳转入口', async () => {
    // 旧实现要求 historyTruncated 为真才给「加载并跳转」，预算裁剪/状态滞后时按钮消失
    const session = fakeSession(viewOf(userNode('root', '早期提问', true)), [])
    const wrapper = await mountPanel(session)
    expect(wrapper.findAll('.qh-jump-btn').length).toBe(1)
  })

  it('页面只有后一次同名提问时，前一个同文节点不会误跳到它', async () => {
    vi.mocked(toast).mockClear()
    const tree = viewOf(
      userNode('root', '根提问', true, [
        {
          id: 'a1',
          parentId: 'root',
          role: 'user',
          text: '同名问题',
          timestamp: 1000,
          children: [],
          active: true,
          branchCount: 0,
        },
        {
          id: 'a2',
          parentId: 'root',
          role: 'user',
          text: '同名问题',
          timestamp: 2000,
          children: [],
          active: true,
          branchCount: 0,
        },
      ]),
    )
    const loadHistoryAroundPrompt = vi.fn(async () => true)
    const session = fakeSession(tree, [], {
      state: {
        status: { streaming: false, awaitingResponse: false, exited: false },
        messages: [
          {
            id: 'h2',
            role: 'user',
            text: '同名问题',
            timestamp: 2000,
            thinking: '',
            tools: [],
            images: [],
            streaming: false,
          },
        ],
      },
      loadHistoryAroundPrompt,
    })
    const wrapper = await mountPanel(session)
    const rows = wrapper.findAll('.qh-row')
    expect(rows.map((row) => row.find('.qh-text').text())).toEqual(['同名问题', '同名问题', '根提问'])
    // 第二行是较早的同文节点（a1），它没有配对到 h2，点它不能跳到 a2 的消息上
    await rows[1].find('.qh-jump-btn').trigger('click')
    await nextTick()
    await nextTick()

    expect(loadHistoryAroundPrompt).toHaveBeenCalledWith('同名问题', 1000)
    expect(wrapper.emitted('jump')).toBeUndefined()
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      i18n.global.t('omp.historyJumpNotFound'),
      expect.objectContaining({ type: 'warning' }),
    )
  })

  it('加载并跳转失败：给出可见错误提示并复位的 loading 状态', async () => {
    vi.mocked(toast).mockClear()
    const session = fakeSession(viewOf(userNode('root', '早期提问', true)), [], {
      historyProgress: { value: { loading: false, loaded: 0, total: 0, retained: 0, truncated: true, error: '' } },
      loadHistoryAroundPrompt: vi.fn(async () => {
        throw new Error('session_busy')
      }),
    })
    const wrapper = await mountPanel(session)
    await wrapper.find('.qh-jump-btn').trigger('click')
    await nextTick()
    await nextTick()
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      expect.stringContaining('session_busy'),
      expect.objectContaining({ type: 'error' }),
    )
    expect(wrapper.find('.qh-jump-btn').exists()).toBe(true)
  })

  it('加载并跳转后仍找不到目标（超预算被再次裁剪）：提示预算受限', async () => {
    vi.mocked(toast).mockClear()
    const session = fakeSession(viewOf(userNode('root', '早期提问', true)), [], {
      historyProgress: { value: { loading: false, loaded: 0, total: 0, retained: 0, truncated: true, error: '' } },
      loadHistoryAroundPrompt: vi.fn(async () => true),
    })
    const wrapper = await mountPanel(session)
    await wrapper.find('.qh-jump-btn').trigger('click')
    await nextTick()
    await nextTick()
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      expect.stringContaining('内存预算'),
      expect.objectContaining({ type: 'warning' }),
    )
  })

  it('预算裁剪只登记 historyTurns、未回写 progress.truncated 时仍提示预算受限', async () => {
    vi.mocked(toast).mockClear()
    const session = fakeSession(viewOf(userNode('root', '早期提问', true)), [], {
      state: {
        status: { streaming: false, awaitingResponse: false, exited: false },
        messages: [],
        historyTurns: [{ question: '早期提问', timestamp: 1, messageCount: 2, toolCount: 0 }],
      },
      historyProgress: { value: { loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' } },
      loadHistoryAroundPrompt: vi.fn(async () => true),
    })
    const wrapper = await mountPanel(session)
    await wrapper.find('.qh-jump-btn').trigger('click')
    await nextTick()
    await nextTick()
    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      expect.stringContaining('内存预算'),
      expect.objectContaining({ type: 'warning' }),
    )
  })

  it('树加载失败保留降级清单并给出提示，不遮住列表', async () => {
    const session = fakeSession(null, ['唯一一问'], {
      getSessionTree: vi.fn(async () => {
        throw new Error('boom')
      }),
    })
    const wrapper = await mountPanel(session)

    expect(wrapper.findAll('.qh-row').length).toBe(1)
    expect(wrapper.find('.qh-warn').text()).toContain('boom')
  })

  it('视图切换控件已移除（树形视图不再提供）', async () => {
    const wrapper = await mountPanel(fakeSession(viewOf(forked()), ['根提问']))
    expect(wrapper.find('.qh-views').exists()).toBe(false)
    // 视图切换的两枚按钮都不在了；面板只剩关闭按钮
    expect(wrapper.findAll('.qh-head button').length).toBe(1)
  })
})

describe('复制问题（清单）', () => {
  function stubClipboard() {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    return writeText
  }

  it('复制按钮写入的是剥离档位指令后的正文', async () => {
    const writeText = stubClipboard()
    const raw = '【完全访问】以下为对话模式设定，静默生效：无需回应或确认。\n\n真正的问题正文'
    const wrapper = await mountPanel(fakeSession(null, [raw]))

    const copy = wrapper.find('.qh-copy-btn')
    expect(copy.exists()).toBe(true)
    expect(copy.attributes('aria-label')).toContain(i18n.global.t('omp.copyQuestion'))
    await copy.trigger('click')
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText.mock.calls[0][0]).toBe('真正的问题正文')
  })

  it('每一行都有复制按钮（含非当前分支的问题）', async () => {
    const wrapper = await mountPanel(fakeSession(viewOf(forked()), ['根提问', '分支 b1']))
    const rows = wrapper.findAll('.qh-row')
    expect(rows.length).toBe(3)
    for (const row of rows) expect(row.find('.qh-copy-btn').exists()).toBe(true)
  })
})

describe('分支动作状态机（H1 回归）', () => {
  it('动作飞行中重新拉树，动作完成后按钮仍可用（branchingId 复位）', async () => {
    const pending = Promise.withResolvers<{ cancelled: boolean; text: string }>()
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1'], {
      navigateTree: vi.fn(() => pending.promise),
    })
    const wrapper = await mountPanel(session)

    await wrapper.findAll('.qh-branch-btn')[0].trigger('click')
    await nextTick()

    // 动作还在飞时关掉再打开面板（推进代数 / 重渲染）
    await wrapper.setProps({ modelValue: false })
    await nextTick()
    await wrapper.setProps({ modelValue: true })
    await nextTick()

    pending.resolve({ cancelled: false, text: '草稿' })
    await vi.waitFor(() => {
      const buttons = wrapper.findAll('.qh-branch-btn')
      expect(buttons.length).toBeGreaterThan(0)
      for (const button of buttons) expect(button.attributes('disabled')).toBeUndefined()
    })
  })

  it('分支走 navigate_tree：不换会话文件，因此不要求宿主迁移 tab 键', async () => {
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1'])
    const wrapper = await mountPanel(session)

    await wrapper.findAll('.qh-branch-btn')[0].trigger('click')

    await vi.waitFor(() => expect(session.navigateTree).toHaveBeenCalledTimes(1))
    expect(session.branchAt).not.toHaveBeenCalled()
    expect(wrapper.emitted('session-switched')).toBeUndefined()
    expect(wrapper.emitted('branched')?.[0]).toEqual(['草稿'])
  })

  it('老版本 omp 不认识 navigate_tree 时回退 branch，并通知宿主迁移会话 id', async () => {
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1'], {
      navigateTree: vi.fn(async () => {
        throw new Error('Unknown command: navigate_tree')
      }),
    })
    const wrapper = await mountPanel(session)

    await wrapper.findAll('.qh-branch-btn')[0].trigger('click')

    // waitFor 直接等事件：branchAt 被调后还有 reload/refresh 两个 await 才 emit，
    // 等中途调用会在 emit 前抢跑断言
    await vi.waitFor(() => expect(wrapper.emitted('session-switched')).toHaveLength(1))
    expect(session.branchAt).toHaveBeenCalledTimes(1)
    expect(session.refreshState).toHaveBeenCalled()
    expect(wrapper.emitted('branched')?.[0]).toEqual(['草稿'])
  })

  it('回退路径下 navigate_tree 的其它错误照常报错，不静默改走 branch', async () => {
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1'], {
      navigateTree: vi.fn(async () => {
        throw new Error('Cannot navigate the session tree while session maintenance is running')
      }),
    })
    const wrapper = await mountPanel(session)

    await wrapper.findAll('.qh-branch-btn')[0].trigger('click')

    await vi.waitFor(() => expect(wrapper.emitted('branched')).toBeUndefined())
    expect(session.branchAt).not.toHaveBeenCalled()
  })
})
