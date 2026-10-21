/**
 * 会话树视图的回归用例（挂在合并后的历史问题面板下）。
 *
 * 契约来源：两次审计发现的两条 HIGH + 一次用户实测反馈，均经实测/源码确认：
 *  H1 loadSeq 与动作共用 → 动作飞行中一旦拉树，actingId 永不复位，全树按钮永久禁用；
 *  H2 递归嵌套渲染 → 实测 600 层即 RangeError（Vue 挂载是同步递归），而 omp 会话树
 *     深度≈条目数，本视图正是冲着超长会话去的；
 *  U1 缩进按树深度 → 用户实测 700 条消息缩进到 1 万像素、正文被挤出可视区。
 *
 * 这三条的共同点是「只在特定数据形态或交互序列下暴露」，纯靠手测极易漏，故固化成用例。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import QuestionHistoryPanel from '@/views/workbench/components/QuestionHistoryPanel.vue'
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

/** 造一条深度为 depth 的线性链（omp 会话树的实际形态：user→assistant→…） */
function chain(depth: number): SessionTreeNodeView {
  const build = (level: number): SessionTreeNodeView => ({
    id: `n-${level}`,
    parentId: level === 0 ? null : `n-${level - 1}`,
    role: level % 2 === 0 ? 'user' : 'assistant',
    text: `消息 ${level} 的正文`,
    children: level + 1 < depth ? [build(level + 1)] : [],
    active: true,
    branchCount: 1,
  })
  return build(0)
}

/** 造一棵带分叉的树：根 → 两个子节点（各带一个孙节点） */
function forked(): SessionTreeNodeView {
  const leaf = (id: string, active: boolean): SessionTreeNodeView => ({
    id,
    parentId: 'root',
    role: 'user',
    text: `分支 ${id}`,
    children: [
      {
        id: `${id}-a`,
        parentId: id,
        role: 'assistant',
        text: `回答 ${id}`,
        children: [],
        active,
        branchCount: 1,
      },
    ],
    active,
    branchCount: 1,
  })
  return {
    id: 'root',
    parentId: null,
    role: 'user',
    text: '根提问',
    children: [leaf('b1', true), leaf('b2', false)],
    active: true,
    branchCount: 2,
  }
}

function viewOf(root: SessionTreeNodeView, extraUserMessages: Array<{ id: string; text: string }> = []): SessionTreeView {
  const all: SessionTreeNodeView[] = []
  const walk = (node: SessionTreeNodeView): void => {
    all.push(node)
    for (const child of node.children) walk(child)
  }
  walk(root)
  return {
    nodes: [root],
    leafId: root.id,
    allNodes: all,
    // 面板的配对要用消息流；这里给最小可用集合（与节点文本一致才能配上）
    ...(extraUserMessages.length ? {} : {}),
  } as unknown as SessionTreeView
}

/** 造会话桩：消息流里的 user 消息文本与树的 user 节点一致，使配对成功 */
let treeSessionSeq = 0
function fakeSession(tree: SessionTreeView, userTexts: string[], overrides: Record<string, unknown> = {}) {
  treeSessionSeq += 1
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
    // 显示状态（历史视图）按 tabId 隔离：每份 fixture 唯一 id，防跨用例污染
    tabId: `tree-test-${treeSessionSeq}`,
    state: { status: { streaming: false, awaitingResponse: false, exited: false }, messages },
    getSessionTree: vi.fn(async () => tree),
    branchAt: vi.fn(async () => ({ text: '草稿', cancelled: false })),
    forkAt: vi.fn(async () => ({ text: '', cancelled: false })),
    reloadTranscript: vi.fn(async () => undefined),
    refreshState: vi.fn(async () => undefined),
    ...overrides,
  }
}

/** 挂载面板并切到树形视图 */
async function mountTreeView(session: unknown) {
  const wrapper = mount(QuestionHistoryPanel, {
    props: { session: session as never, modelValue: true },
    global: { plugins: [ElementPlus, i18n] },
  })
  await nextTick()
  await nextTick()
  // 切到树形视图（视图切换按钮的第二枚）
  const viewButtons = wrapper.findAll('.qh-view-btn')
  expect(viewButtons.length).toBe(2)
  await viewButtons[1].trigger('click')
  await nextTick()
  return { wrapper }
}

describe('会话树视图：缩进按分叉层级（U1 回归）', () => {
  it('线性链不缩进：700 层深链的每一行 paddingLeft 都相同', async () => {
    // 用户实测现象：按树深度缩进时 700 条消息缩进到 1 万像素，正文被挤出可视区
    const root = chain(700)
    const texts = Array.from({ length: 350 }, (_, i) => `消息 ${i * 2} 的正文`)
    const session = fakeSession(viewOf(root), texts)
    const { wrapper } = await mountTreeView(session)

    const rows = wrapper.findAll('.st-row')
    expect(rows.length).toBe(700)
    const paddings = new Set(rows.map((row) => row.attributes('style')))
    // 全链没有分叉 → 所有行的缩进必须一致（只有一份 padding 值）
    expect(paddings.size).toBe(1)
    // 且该缩进不含任何层级累加（顶层值）
    expect([...paddings][0]).toContain('padding-left: 6px')
  })

  it('分叉才缩进：分叉点的子节点比根多一级，线性孙节点不再加深', async () => {
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1', '分支 b2'])
    const { wrapper } = await mountTreeView(session)

    const rows = wrapper.findAll('.st-row')
    expect(rows.length).toBe(5)
    const paddingOf = (index: number): string => rows[index].attributes('style') ?? ''
    // 根：0 级
    expect(paddingOf(0)).toContain('padding-left: 6px')
    // 根的两个子节点：分叉 → 1 级（22px）
    expect(paddingOf(1)).toContain('padding-left: 22px')
    // 孙节点：父节点未分叉 → 不再加深（仍 22px，不是 38px）
    expect(paddingOf(2)).toContain('padding-left: 22px')
  })
})

describe('会话树视图：长会话不爆栈（H2 回归）', () => {
  it('深链（800 层）能渲染出来，不抛 Maximum call stack', async () => {
    const root = chain(800)
    const texts = Array.from({ length: 400 }, (_, i) => `消息 ${i * 2} 的正文`)
    const session = fakeSession(viewOf(root), texts)
    await expect(mountTreeView(session)).resolves.toBeTruthy()
  })

  it('折叠某节点后其后代从可见行中消失', async () => {
    const session = fakeSession(viewOf(chain(5)), ['消息 0 的正文', '消息 2 的正文', '消息 4 的正文'])
    const { wrapper } = await mountTreeView(session)
    expect(wrapper.findAll('.st-row')).toHaveLength(5)
    // 点根节点的折叠箭头
    await wrapper.find('.st-caret').trigger('click')
    await nextTick()
    expect(wrapper.findAll('.st-row')).toHaveLength(1)
  })
})

describe('会话树视图：路径标签只在分叉点显示（U1 附带）', () => {
  it('线性链不出现「当前路径」标签（否则满屏噪声）', async () => {
    const session = fakeSession(viewOf(chain(6)), ['消息 0 的正文', '消息 2 的正文', '消息 4 的正文'])
    const { wrapper } = await mountTreeView(session)
    // 无分叉 → 一行标签都不该有
    expect(wrapper.text()).not.toContain(i18n.global.t('omp.sessionTreeCurrent'))
  })

  it('分叉点的活动分支显示「当前路径」，非活动分支显示「其他分支」', async () => {
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1', '分支 b2'])
    const { wrapper } = await mountTreeView(session)
    const text = wrapper.text()
    expect(text).toContain(i18n.global.t('omp.sessionTreeCurrent'))
    expect(text).toContain(i18n.global.t('omp.sessionTreeOther'))
  })
})

describe('会话树视图：动作状态机（H1 回归）', () => {
  it('动作飞行中发生拉树，动作完成后按钮仍可用（actingId 复位）', async () => {
    // branchAt 卡住不返回，模拟 RPC 慢；期间切视图触发重渲染
    let resolveBranch: ((value: { text: string; cancelled: boolean }) => void) | undefined
    const session = fakeSession(viewOf(forked()), ['根提问', '分支 b1', '分支 b2'], {
      branchAt: vi.fn(
        () =>
          new Promise<{ text: string; cancelled: boolean }>((resolve) => {
            resolveBranch = resolve
          }),
      ),
    })
    const { wrapper } = await mountTreeView(session)

    // 点第一个分支按钮
    await wrapper.findAll('.st-act')[1].trigger('click')
    await nextTick()

    // 关键：动作还在飞时切回清单再切回树形（推进代际 / 重渲染）
    const viewButtons = wrapper.findAll('.qh-view-btn')
    await viewButtons[0].trigger('click')
    await nextTick()
    await viewButtons[1].trigger('click')
    await nextTick()

    resolveBranch?.({ text: '草稿', cancelled: false })
    await vi.waitFor(() => {
      const acts = wrapper.findAll('.st-act')
      expect(acts.length).toBeGreaterThan(0)
      for (const act of acts) {
        // 修复前 actingId 卡死 → 全部按钮永久 disabled
        expect(act.attributes('disabled')).toBeUndefined()
      }
    })
  })
})
