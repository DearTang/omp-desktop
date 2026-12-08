/**
 * 历史问题面板 → 消息流跳转（端到端挂载）。
 *
 * 覆盖的是整条链：面板行 → jump 事件 → TranscriptPane.jumpToMessage →
 * 渲染窗口扩容 → 锚点登记 → scrollIntoView。中间任一环断了都表现为
 * 「点了问题没反应」，而单测此前只测了 buildQuestionRows 的配对结果，
 * 挂点之后的行为完全没有断言。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { reactive, ref, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { discardSessionUi } from '@/views/workbench/components/session-ui-state'
import { createTranscriptState, type ChatMessage, type SessionTreeView } from '@/services/omp/transcript'

setupMyUII18n(i18n)

const PAIRS = 60 // 120 条消息 > 渲染窗口初值，逼出「先扩窗再滚」
const BIG_PAIRS = 600 // 1200 条：真实长会话量级

function userMessage(id: string, text: string): ChatMessage {
  return { id, role: 'user', text, thinking: '', tools: [], streaming: false, timestamp: 0 }
}

function assistantMessage(id: string): ChatMessage {
  return { id, role: 'assistant', text: `回答 ${id}`, thinking: '', tools: [], streaming: false, timestamp: 0 }
}

let sessionSeq = 0
function makeSession(tree: SessionTreeView | null = null, pairs = PAIRS) {
  sessionSeq += 1
  const state = reactive(createTranscriptState())
  for (let i = 0; i < pairs; i += 1) {
    state.messages.push(userMessage(`u${i}`, `第 ${i} 个问题`))
    state.messages.push(assistantMessage(`a${i}`))
  }
  return {
    // 显示状态（面板开关）按 tabId 隔离：每份 fixture 要拿唯一 id，
    // 否则跨用例共享同一份（首个用例的面板开合会污染后面的）
    tabId: `hist-test-${sessionSeq}`,
    state,
    historyProgress: ref({ loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' }),
    loadFullHistory: async () => undefined,
    getSessionTree: async () => tree,
    refreshState: async () => undefined,
    refreshSessionStats: async () => undefined,
    renameSession: async () => undefined,
  }
}

/** happy-dom 不实现布局也不实现 scrollIntoView：记录每次调用及其宿主元素 */
function spyScrollIntoView() {
  const calls: Array<{ text: string; options: unknown }> = []
  const spy = vi.fn(function (this: HTMLElement, options?: unknown) {
    calls.push({ text: this.textContent ?? '', options })
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    value: spy,
    configurable: true,
    writable: true,
  })
  return { calls, spy }
}

async function openPanel(wrapper: ReturnType<typeof mount>) {
  await wrapper.find('.float-tools .history-questions').trigger('click')
  // 面板开合走 v-if，且树是 await 回来的：等几拍让清单渲染完
  for (let i = 0; i < 5; i += 1) await nextTick()
}

describe('历史问题跳转', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    document.body.innerHTML = ''
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
  })

  /** 用例收尾：清掉该会话的显示状态，防跨用例污染（tabId 唯一已防串，这里防 store 累积） */
  afterEach(() => {
    for (let i = 1; i <= sessionSeq; i += 1) discardSessionUi(`hist-test-${i}`)
  })

  it('每条当前路径的问题都有跳转按钮', async () => {
    const wrapper = mount(TranscriptPane, {
      props: { session: makeSession() as never },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await openPanel(wrapper)

    expect(wrapper.findAll('.qh-jump-btn').length).toBe(PAIRS)
    wrapper.unmount()
  })

  it('点击问题跳到该问题：滚到对应锚点而不是被底部跟随拽回', async () => {
    const { calls } = spyScrollIntoView()
    const wrapper = mount(TranscriptPane, {
      props: { session: makeSession() as never },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await openPanel(wrapper)

    // 清单是新→旧，最后一行是最早那个问题；它在渲染窗口外，必须先扩窗
    const rows = wrapper.findAll('.qh-row')
    const oldest = rows[rows.length - 1]
    expect(oldest.text()).toContain('第 0 个问题')

    await oldest.find('.qh-jump-btn').trigger('click')
    for (let i = 0; i < 5; i += 1) await nextTick()

    expect(calls.length).toBeGreaterThan(0)
    expect(calls.at(-1)?.text).toContain('第 0 个问题')
    // 必须瞬时：smooth 的中间滚动会触发窗口重算，把还远在视口外的目标行卸载，
    // 动画随之停住（用户看到的「点了只挪一点 / 没跳到位」）
    expect(calls.at(-1)?.options).toMatchObject({ behavior: 'auto', block: 'start' })
    // 面板点击后应自行关闭
    expect(wrapper.find('.qh-panel').exists()).toBe(false)

    wrapper.unmount()
  })

  it('长会话可显式切换完整渲染，切会话后恢复默认虚拟化', async () => {
    const wrapper = mount(TranscriptPane, {
      props: { session: makeSession(null, BIG_PAIRS) as never },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    const toggle = wrapper.find('.transcript-render-mode')
    expect(toggle.exists()).toBe(true)
    expect(wrapper.findAll('.message-spacer')).toHaveLength(2)
    await toggle.trigger('click')
    expect(wrapper.findAll('.message-spacer')).toHaveLength(0)
    expect(wrapper.findAll('.user-block').length).toBe(BIG_PAIRS)
    await wrapper.setProps({ session: makeSession(null, 2) as never })
    expect(wrapper.find('.transcript-render-mode').exists()).toBe(false)
    expect(wrapper.findAll('.message-spacer')).toHaveLength(0)
    await wrapper.setProps({ session: makeSession(null, BIG_PAIRS) as never })
    expect(wrapper.findAll('.message-spacer')).toHaveLength(2)
    wrapper.unmount()
  }, 30_000)

  /**
   * 显式超时 30s（默认 15s 不够）：本用例与下一条用 BIG_PAIRS=600（1200 条消息）
   * 挂真实 MyUI 组件渲染，实测单跑约 12–13s，机器负载高时逼近 15s 阈值——
   * 2026-10-09 全量并发跑时曾超时，且经对照实验确认与业务代码无关
   * （改前版本单跑同样失败）。保持消息规模不变以免削弱虚拟化断言，
   * 改为给这两条重型用例显式放宽预算。
   */
  it('跳到很早的问题不会把目标到末尾的消息全渲染出来', async () => {
    spyScrollIntoView()
    const wrapper = mount(TranscriptPane, {
      props: { session: makeSession(null, BIG_PAIRS) as never },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await openPanel(wrapper)

    const rows = wrapper.findAll('.qh-row')
    await rows[rows.length - 1].find('.qh-jump-btn').trigger('click')
    for (let i = 0; i < 5; i += 1) await nextTick()

    // 虚拟化的意义就在这里：跳到最老的问题后，DOM 里仍应是有限的一屏，
    // 而不是「目标到末尾」上千条全量重渲染（markdown 解析随之一起爆掉）
    const rendered = wrapper.findAll('.user-block').length + wrapper.findAll('.assistant-row').length
    expect(rendered).toBeLessThanOrEqual(300)

    wrapper.unmount()
  }, 30_000)

  it('跳到历史位置后「回到底部」能把窗口带回最新行', async () => {
    spyScrollIntoView()
    const wrapper = mount(TranscriptPane, {
      props: { session: makeSession(null, BIG_PAIRS) as never },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await openPanel(wrapper)

    const rows = wrapper.findAll('.qh-row')
    await rows[rows.length - 1].find('.qh-jump-btn').trigger('click')
    for (let i = 0; i < 5; i += 1) await nextTick()

    const lastText = wrapper.findAll('.user-block').at(-1)?.text() ?? ''
    expect(lastText).not.toContain(`第 ${BIG_PAIRS - 1} 个问题`)

    // 脱离跟随时「回到底部」按钮才出现
    const back = wrapper.findAll('.float-tools .float-btn')
    await back[back.length - 1].trigger('click')
    for (let i = 0; i < 5; i += 1) await nextTick()

    // 回到底部后，有限窗口必须重新包含最新一条问题。
    expect(wrapper.findAll('.user-block').length).toBeGreaterThan(0)
    expect(wrapper.findAll('.user-block').at(-1)?.text()).toContain(`第 ${BIG_PAIRS - 1} 个问题`)

    wrapper.unmount()
  }, 30_000)

  /**
   * 保留窗口外的早期提问：正文不在内存（messageId 配不上），此前整行不可跳转。
   * 现在点跳转 = 先全量加载（顶部提示条给进度）→ rows 按全量消息重新配对 → 跳回该问。
   */
  it('未加载的早期提问：点跳转先全量加载，配对成功后跳回该问题', async () => {
    const { calls } = spyScrollIntoView()
    const RETAINED = 5
    const ALL = 24
    // 会话树：完整 ALL 问全在当前路径；内存只留最近 RETAINED 问（保留窗口）
    const nodes = Array.from({ length: ALL }, (_, i) => ({
      id: `n${i}`,
      parentId: i === 0 ? null : `n${i - 1}`,
      role: 'user' as const,
      text: `第 ${i} 个问题`,
      timestamp: 1_700_000_000_000 + i * 1000,
      children: [],
      active: true,
      branchCount: 1,
    }))
    const tree = { nodes: [nodes[0]], allNodes: nodes, leafId: `n${ALL - 1}`, activePath: new Set(nodes.map((n) => n.id)) }
    const session = makeSession(tree as never, 0)
    for (let i = ALL - RETAINED; i < ALL; i += 1) {
      session.state.messages.push(userMessage(`u${i}`, `第 ${i} 个问题`))
      session.state.messages.push(assistantMessage(`a${i}`))
    }
    session.historyProgress.value = {
      loading: false,
      loaded: ALL * 2,
      total: ALL * 2,
      retained: RETAINED * 2,
      truncated: true,
      error: '',
    }
    session.state.historyTurns = Array.from({ length: ALL - RETAINED }, (_, i) => ({
      question: `第 ${i} 个问题`,
      timestamp: 1_700_000_000_000 + i * 1000,
      messageCount: 2,
      toolCount: i % 3,
      durationMs: 60_000 + i,
    }))
    const fullLoad = vi.fn(async () => {
      for (let i = ALL - RETAINED - 1; i >= 0; i -= 1) {
        session.state.messages.unshift(assistantMessage(`a${i}`))
        session.state.messages.unshift(userMessage(`u${i}`, `第 ${i} 个问题`))
      }
      session.historyProgress.value = { ...session.historyProgress.value, truncated: false }
    })
    ;(session as { loadFullHistory: unknown }).loadFullHistory = fullLoad

    const wrapper = mount(TranscriptPane, {
      props: { session: session as never },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await openPanel(wrapper)

    // 截断提示 + 未加载行也带跳转按钮；最早一问还带骨架元信息
    expect(wrapper.find('.qh-panel').text()).toContain('未在内存中')
    expect(wrapper.findAll('.qh-jump-btn').length).toBe(ALL)
    const oldest = wrapper.findAll('.qh-row').at(-1)
    expect(oldest?.text()).toContain('第 0 个问题')
    expect(oldest?.text()).toContain('2 条消息')

    await oldest!.find('.qh-jump-btn').trigger('click')
    for (let i = 0; i < 8; i += 1) await nextTick()

    // 全量加载被触发，成功后面板关闭并跳到最早一问
    expect(fullLoad).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.qh-panel').exists()).toBe(false)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.at(-1)?.text).toContain('第 0 个问题')

    wrapper.unmount()
  })
})
