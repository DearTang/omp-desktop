/**
 * 会话消息流：提问后到首个回应帧之间的「思考中」占位渲染。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)

/** 真实 OmpSession 的 state 是 reactive()（见 rpc-client.ts），测试必须一致才能观察变更 */
function makeSession() {
  const state = reactive(createTranscriptState())
  return {
    state,
    historyProgress: ref({ loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' }),
    loadFullHistory: async () => undefined,
    refreshState: async () => undefined,
    refreshSessionStats: async () => undefined,
    renameSession: async () => undefined,
    setModel: async () => undefined,
    setThinkingLevel: async () => undefined,
    setFastMode: async () => undefined,
    prompt: async () => undefined,
    abort: async () => undefined,
    compact: async () => undefined,
    handoff: async () => undefined,
  }
}

function mountPane(session: ReturnType<typeof makeSession>) {
  return mount(TranscriptPane, {
    props: { session: session as unknown as OmpSession },
    global: { plugins: [ElementPlus, i18n] },
    attachTo: document.body,
  })
}

describe('等待回应占位（渲染）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    document.body.innerHTML = ''
  })

  it('awaitingResponse 时显示旋转图标与「思考中」，且不再显示空态', async () => {
    const session = makeSession()
    session.state.status.awaitingResponse = true
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()

    const pending = wrapper.find('.pending-row')
    expect(pending.exists()).toBe(true)
    expect(pending.text()).toContain('思考中')
    // 「进行中」转起来表意（is-spin）：v1.8.0 曾改成静态 is-busy 换取低空闲 CPU，
    // v1.28.0 交还用户选择——默认开动效，开关在设置页 → 外观。
    expect(pending.find('.my-icon.is-spin').exists()).toBe(true)
    // 颜色不依赖动效：占位块自带 is-pending 语义类，动效关掉后「在思考」依然读得出来
    expect(pending.find('.thinking-block.is-pending').exists()).toBe(true)
    // 空态不应与占位同屏
    expect(wrapper.find('.my-result-state').exists()).toBe(false)
  })

  it('内容到达后占位消失', async () => {
    const session = makeSession()
    session.state.status.awaitingResponse = true
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(true)

    session.state.status.awaitingResponse = false
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(false)
  })

  it('进程退出后即使标志残留也不显示占位', async () => {
    const session = makeSession()
    session.state.status.awaitingResponse = true
    session.state.status.exited = true
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(false)
  })
  it('自动恢复期间显示恢复占位，结束后收回', async () => {
    const session = makeSession()
    session.state.status.recoveryPhase = 'recovering'
    session.state.status.recoveryAttempt = 1
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').text()).toContain('正在自动恢复')

    session.state.status.recoveryPhase = 'idle'
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(false)
  })

  it('自动恢复失败时保留明确的失败提示', async () => {
    const session = makeSession()
    session.state.status.recoveryPhase = 'failed'
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').text()).toContain('自动恢复失败')
  })
})

/**
 * 自动重试期间的两段窗口：退避倒计时与「重试请求在途但还没产出」。
 *
 * 这两段的旧表现都是界面卡死——退避期那一行静态系统行写完不再变化，
 * 在途期占位被 agent_start 清掉、只剩一句「1 秒后自动重试」的历史记录，
 * 用户等半小时也看不出在跑（实测报障）。
 */
describe('自动重试占位（渲染）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    document.body.innerHTML = ''
  })

  it('退避窗口显示实时倒计时，并按秒递减', async () => {
    vi.useFakeTimers()
    try {
      const session = makeSession()
      const status = session.state.status
      status.retrying = true
      status.retryAttempt = 2
      status.retryMaxAttempts = 10
      status.retryStartedAt = Date.now()
      status.retryDeadline = Date.now() + 8000

      const wrapper = mountPane(session)
      await wrapper.vm.$nextTick()
      const pending = wrapper.find('.pending-row')
      expect(pending.exists()).toBe(true)
      expect(pending.text()).toContain('8 秒')
      expect(pending.text()).toContain('2/10')

      // 走三秒，数字必须跟着变——「1s 不变」正是报障现象
      await vi.advanceTimersByTimeAsync(3000)
      await wrapper.vm.$nextTick()
      expect(wrapper.find('.pending-row').text()).toContain('5 秒')

      // 退避到点（重试请求已发出）：改为「已等待 N 秒」，占位不消失
      status.retrying = false
      status.retryDeadline = 0
      await vi.advanceTimersByTimeAsync(1000)
      await wrapper.vm.$nextTick()
      const inFlight = wrapper.find('.pending-row').text()
      expect(inFlight).toContain('已等待')
      expect(inFlight).toContain('2/10')
    } finally {
      vi.useRealTimers()
    }
  })

  it('重试回合吐出正文后占位让位给真实内容', async () => {
    const session = makeSession()
    const status = session.state.status
    status.streaming = true
    status.retryAttempt = 1
    status.retryMaxAttempts = 10
    status.retryStartedAt = Date.now() - 5000
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(true)

    status.retryProduced = true
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(false)
  })

  it('重试结束后占位与取消入口一起收起', async () => {
    const session = makeSession()
    const status = session.state.status
    status.retrying = true
    status.retryAttempt = 1
    status.retryMaxAttempts = 3
    status.retryStartedAt = Date.now()
    status.retryDeadline = Date.now() + 5000
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(true)
    expect(wrapper.find('.retry-chip').exists()).toBe(true)

    status.retrying = false
    status.retryDeadline = 0
    status.retryStartedAt = 0
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.pending-row').exists()).toBe(false)
    expect(wrapper.find('.retry-chip').exists()).toBe(false)
  })
})

describe('历史加载提示缺席时的降级', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    document.body.innerHTML = ''
  })

  /**
   * 历史加载提示是纯信息性的，却挂在整条消息流的渲染路径上。
   * 上一版直接 `props.session.historyProgress.value`，session 上少这一个字段就抛，
   * 结果是整条对话白屏——三个挂载消息流的用例集体红，却没人看出是产品回归。
   * 这里钉住降级口径：提示可以缺席，消息流必须照常渲染。
   */
  it('session 缺 historyProgress 时消息流照常渲染，不整体崩掉', async () => {
    const { historyProgress: _omitted, loadFullHistory: _omittedToo, ...partial } = makeSession()
    expect('historyProgress' in partial).toBe(false)

    const wrapper = mountPane(partial as ReturnType<typeof makeSession>)
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.message-list').exists()).toBe(true)
    // 标题栏的历史芯片在字段缺席时不出现在屏幕上，而不是渲染到一半
    expect(wrapper.find('.history-chip').exists()).toBe(false)
  })

  it('historyProgress 正常时加载中给出进度提示', async () => {
    const session = makeSession()
    session.historyProgress.value = { loading: true, loaded: 12, total: 40, retained: 40, truncated: false, error: '' }
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()

    // 芯片在标题栏状态条里，加载中给出进度且不出动作按钮
    const chip = wrapper.find('.status-bar .history-chip')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toContain('12')
    expect(wrapper.find('.history-bar-btn').exists()).toBe(false)
  })

  /**
   * 失败文案由 rpc-client 写进会话状态（初始加载 / 手动全量 / 分支重载共用），
   * 组件只负责渲染：错误态在标题栏挂红色芯片 + 「重试」动作，不再依赖组件局部 ref。
   * （背景：忙态错误曾只落局部 ref，初始加载失败则完全无声，消息流静默空白。）
   */
  it('加载失败文案落在会话状态时，标题栏红色芯片带「重试」入口', async () => {
    const session = makeSession()
    session.historyProgress.value = {
      loading: false,
      loaded: 0,
      total: 0,
      retained: 0,
      truncated: false,
      error: '会话正在运行中，暂无法加载完整历史；本轮结束后再点重试',
    }
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()

    const chip = wrapper.find('.status-bar .history-chip')
    expect(chip.exists()).toBe(true)
    expect(chip.classes()).toContain('is-error')
    expect(chip.text()).toContain('历史未完整加载')
    const buttons = wrapper.findAll('.status-bar .history-bar-btn')
    expect(buttons.map((button) => button.text())).toContain('重试')
    expect(buttons.map((button) => button.text())).toContain('导出 HTML')
  })

  it('截断态芯片给出已载比例，「查看完整会话」与「导出 HTML」同排可用', async () => {
    const session = makeSession()
    session.historyProgress.value = {
      loading: false,
      loaded: 4113,
      total: 4113,
      retained: 400,
      truncated: true,
      error: '',
    }
    const wrapper = mountPane(session)
    await wrapper.vm.$nextTick()

    const chip = wrapper.find('.status-bar .history-chip')
    expect(chip.exists()).toBe(true)
    expect(chip.text()).toContain('400')
    expect(chip.classes()).not.toContain('is-error')
    const buttons = wrapper.findAll('.status-bar .history-bar-btn')
    expect(buttons.map((button) => button.text())).toEqual(['查看完整会话', '导出 HTML'])
    // 单独一行的提示条不复存在
    expect(wrapper.find('.history-notice').exists()).toBe(false)
  })
})
