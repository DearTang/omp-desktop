/**
 * 审计回归用例：守护本次 ocr 本地模式审计发现并修掉的两类缺陷。
 *
 * 这两条都属「静默失效」——界面能打开、没有报错，但功能实际不可用：
 *   1. MyDialog 同时给 `hide-footer` 和自定义 `#footer` 时，footer 插槽整体不注册，
 *      对话框只剩右上角 X，goal 的创建/暂停/丢弃全部点不到。
 *   2. ask 单选问题同时带 selectedOptions 与 customInput 时，omp 服务端抛
 *      `is single-select but carries more than one answer`，整份应答被拒、用户答案丢失。
 *
 * 两条都不会被「渲染不报错」或「载荷形状对」的测试发现，所以这里专测行为与边界。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { reactive, nextTick } from 'vue'
import { i18n } from '@/languages'
import GoalChip from '@/views/workbench/components/GoalChip.vue'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { MyDialog } from '@/components/MyUI'
import { createTranscriptState } from '@/services/omp/transcript'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { OmpGoalState, OmpUiRequest } from '@/api/omp/types'

/**
 * 渲染冲刷：两次 nextTick。
 *
 * 组件里的焦点搬运（focusAskOption）自身挂在一个 nextTick 上，事件处理后要再等
 * 一拍才看得到 DOM 结果；挂载时 teleport 的 .my-dialog 也要一拍才进 document。
 * 用确定性 tick 而不是 sleep：不绑定真实时间，也不会把竞态藏成超时。
 */
async function flush(): Promise<void> {
  await nextTick()
  await nextTick()
}

/**
 * 轮询等一个条件成立（用于「焦点已搬到位」这类异步 DOM 结果）。
 *
 * 用宏任务（setTimeout 0）轮询而不是 nextTick：focusAskOption 内部的
 * nextTick 回调要真实宏任务才 flush 得动，nextTick 轮询会空转到超时。
 * 与 waitForInDialog 同口径；不猜时长，条件成立即返回。
 */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('条件未在预期轮次内成立')
}

function goalState(): OmpGoalState {
  return {
    enabled: true,
    mode: 'active',
    goal: {
      id: 'g1',
      objective: '把登录迁移到 JWT',
      status: 'active',
      tokenBudget: 5000,
      tokensUsed: 1000,
      timeUsedSeconds: 90,
      createdAt: 1,
      updatedAt: 2,
    },
  }
}

function makeSession(overrides: Partial<{ goal: OmpGoalState | null; uiRequests: OmpUiRequest[] }> = {}) {
  const state = reactive(createTranscriptState())
  state.goal = overrides.goal === undefined ? goalState() : overrides.goal
  if (overrides.uiRequests) state.uiRequests = overrides.uiRequests
  const calls: Array<{ method: string; args: unknown[] }> = []
  const session = {
    tabId: 'tab-audit',
    state,
    respondUi: async (...args: unknown[]) => {
      calls.push({ method: 'respondUi', args })
    },
    goal: async (...args: unknown[]) => {
      calls.push({ method: 'goal', args })
      return null
    },
  } as unknown as OmpSession
  return { session, calls }
}

/**
 * ask 请求替身：两题（一单选一多选），一次 ask 打包多题的最小形态。
 * 放在文件级：多个 describe 都要用它构造「翻页后键盘」场景。
 */
function askRequest(): OmpUiRequest {
  return {
    id: 'ui-ask',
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
      },
      {
        id: 'q2',
        question: '需要哪些能力？',
        options: [{ label: '缓存' }, { label: '队列' }],
        multi: true,
      },
    ],
    requestedAt: Date.now(),
  }
}

/** 真实 MyDialog 上层弹层：用输入框持有焦点，模拟命令面板/搜索框。 */
async function mountForeignDialog() {
  const wrapper = mount(MyDialog, {
    props: { modelValue: true, title: '命令面板' },
    slots: { default: '<input aria-label="搜索命令" />' },
    global: { plugins: [ElementPlus, i18n] },
    attachTo: document.body,
  })
  await waitFor(() => document.querySelectorAll('[role="dialog"]').length >= 2)
  const dialog = document.querySelectorAll<HTMLElement>('[role="dialog"]')[1]
  const input = dialog.querySelector('input') as HTMLInputElement
  input.focus()
  return { wrapper, input }
}

describe('GoalChip 对话框可操作性（hide-footer 回归）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('有目标时 footer 渲染出操作按钮（丢弃 / 暂停 / 保存）', async () => {
    const { session } = makeSession()
    const wrapper = mount(GoalChip, {
      props: { session, modelValue: true },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 根因断言：MyDialog 的 hideFooter 会让整个 footer 插槽对象不注册
    expect(document.querySelector('.my-dialog__footer')).not.toBeNull()
    const labels = [...document.querySelectorAll('.my-dialog button')].map((b) => (b.textContent ?? '').trim())
    expect(labels.some((l) => l.includes('丢弃'))).toBe(true)
    expect(labels.some((l) => l.includes('暂停'))).toBe(true)
    expect(labels.some((l) => l.includes('保存'))).toBe(true)
    wrapper.unmount()
  })

  it('无目标时 footer 提供取消 / 设为目标', async () => {
    const { session } = makeSession({ goal: null })
    const wrapper = mount(GoalChip, {
      props: { session, modelValue: true },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const labels = [...document.querySelectorAll('.my-dialog button')].map((b) => (b.textContent ?? '').trim())
    expect(labels.some((l) => l.includes('设为目标'))).toBe(true)
    // 无目标时不应出现「丢弃目标」
    expect(labels.some((l) => l.includes('丢弃'))).toBe(false)
    wrapper.unmount()
  })
})

describe('UiRequestDialog ask 单选互斥（omp 拒绝双答案回归）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  /**
   * 多选问题按单选处理：点两个选项只保留最后一个，且不允许勾选态残留。
   *
   * 桌面端不支持勾选多个（复选框在窄卡片上看不出选了几个），要答多项请在
   * 第 4 项自由输入框里用文字说明——界面上由 askMultiHint 指明。
   */
  it('多选问题只保留单选：点两个选项只发后点的那个', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    // 第 1 题（单选）
    const first = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    first.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.click()
    await flush()
    // 翻到第 2 题（多选）：连点两个选项
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await flush()
    const multi = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    multi.find((b) => (b.textContent ?? '').includes('缓存'))?.click()
    await flush()
    multi.find((b) => (b.textContent ?? '').includes('队列'))?.click()
    await flush()

    // 只保留后点的「队列」，且前一个不再是选中态
    const after = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    expect(after.find((b) => (b.textContent ?? '').includes('队列'))?.className ?? '').toContain('is-chosen')
    expect(after.find((b) => (b.textContent ?? '').includes('缓存'))?.className ?? '').not.toContain('is-chosen')

    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLElement | undefined
    confirm?.click()
    await flush()

    const respond = calls.find((c) => c.method === 'respondUi')
    const payload = respond?.args[1] as { answers: Array<Record<string, unknown>> } | undefined
    const answers = payload?.answers ?? []
    const second = answers.find((a) => a.id === 'q2')
    expect(second?.selectedOptions).toEqual(['队列'])
    wrapper.unmount()
  })

  /**
   * 方向键只在选项之间循环。
   *
   * 自由输入框**不是**高亮序列成员：它不作为「第 N+1 项」参与 ↑↓ 导航，
   * 但始终可编辑——鼠标点或 Tab 进去即改选「自定义回答」（见 focusAskCustom）。
   */
  it('方向键只在选项间循环，不进入自定义输入框', async () => {
    const request = askRequest()
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const card = document.querySelector('.my-dialog .ui-request-ask') as HTMLElement
    // 第 1 题有 2 个选项：按三次 ↓ 应绕回第 1 项，输入框始终不高亮。
    // 每次派发后轮询到高亮落位：focusAskOption 自己挂了一个 nextTick，
    // 连续派发会读到上一轮的旧 DOM。
    for (let i = 0; i < 3; i += 1) {
      card.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      await flush()
      await waitFor(() =>
        [...document.querySelectorAll('.my-dialog .ask-option')].some(
          (node) => (node.tagName === 'BUTTON' && (node.className ?? '').includes('is-highlight')),
        ),
      )
    }

    // 关键断言：高亮始终落在选项按钮上，从未进入自定义输入框那一行。
    // 不钉具体是哪一项——focusAskOption 走 nextTick，之后的响应式更新会再重渲染。
    const highlighted = [...document.querySelectorAll('.my-dialog .ask-option')].filter((node) =>
      (node.className ?? '').includes('is-highlight'),
    )
    expect(highlighted, '应恰有一个高亮项').toHaveLength(1)
    expect(highlighted[0]?.tagName, '高亮项必须是选项按钮，不是自定义输入框').toBe('BUTTON')
    expect(document.querySelector('.ask-option--custom')?.className ?? '').not.toContain('is-highlight')
    wrapper.unmount()
  })

  /**
   * Enter = 推进（下一题 / 提交），不替输入框聚焦。
   *
   * 自由输入框不是高亮序列成员（见上一个用例），Enter 因此只有一种语义：与页脚
   * 「继续」按钮同一条出口。第 2 题填完文本要推进，用输入框内的 @keydown.enter
   * （confirmAskCustom 复用 askAdvance，不会跳过剩余题目）。
   */
  it('Enter 推进到下一题，不进输入框', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const card = document.querySelector('.my-dialog .ui-request-ask') as HTMLElement
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()

    // 焦点没有进输入框，翻到了第 2 题，也没有直接提交（第 2 题还没答）
    expect(document.activeElement).not.toBe(document.querySelector('.ask-option--custom input'))
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  it('单选只选选项时，答案不带 customInput', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 一次呈现一题：先在第 1 题选一个选项，再翻到第 2 题选一个，凑齐必答
    const optionButtons = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    optionButtons.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    // 翻页到第 2 题（多选）
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const multiButtons = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    multiButtons.find((b) => (b.textContent ?? '').includes('缓存'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLElement | undefined
    confirm?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const respond = calls.find((c) => c.method === 'respondUi')
    expect(respond).toBeTruthy()
    const answers = (respond?.args[1] as { answers: Array<Record<string, unknown>> }).answers
    const first = answers.find((a) => a.id === 'q1')
    // 关键：单选不能同时带选项与自由文本，否则 omp 整份拒绝
    expect(first?.selectedOptions).toEqual(['PostgreSQL'])
    expect(first?.customInput).toBeUndefined()
    wrapper.unmount()
  })

  it('单选只填自由文本时，答案不带 selectedOptions 内容', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 第一个问题只填文本；翻到第二个问题点一个选项
    const customInput = document.querySelector('.ask-option--custom input') as HTMLInputElement
    customInput.value = '用 MySQL'
    customInput.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const multiButtons = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    multiButtons.find((b) => (b.textContent ?? '').includes('缓存'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLElement | undefined
    confirm?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const respond = calls.find((c) => c.method === 'respondUi')
    expect(respond).toBeTruthy()
    const answers = (respond!.args[1] as { answers: Array<Record<string, unknown>> }).answers
    const first = answers.find((a) => a.id === 'q1')
    // 单选二选一：只填文本时 selectedOptions 必须是空数组
    expect(first?.selectedOptions).toEqual([])
    expect(first?.customInput).toBe('用 MySQL')
    wrapper.unmount()
  })

  /**
   * 逐题呈现（本次改动的核心交互）：一次只显示一题，翻页不丢答案，
   * 末题提交时整份 answers[] 一次送出（omp 要求长度与 questions[] 一致）。
   */
  it('一次只呈现一题，翻页不丢答案，末题提交整份', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 初始只呈现第 1 题：第 2 题的选项不在 DOM 里
    const firstPage = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    expect(firstPage.some((b) => (b.textContent ?? '').includes('PostgreSQL'))).toBe(true)
    expect(firstPage.some((b) => (b.textContent ?? '').includes('缓存'))).toBe(false)
    // 题号指示是 1 / 2
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('1 / 2')

    // 选第 1 题的选项
    firstPage.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    // 翻到第 2 题
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')
    const secondPage = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    expect(secondPage.some((b) => (b.textContent ?? '').includes('缓存'))).toBe(true)

    // 翻回第 1 题：答案还在
    const prev = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('上一题'),
    ) as HTMLElement | undefined
    prev?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const back = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    expect(
      back.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.className ?? '',
    ).toContain('is-chosen')

    // 走到末题并作答后提交：answers[] 一次带齐两题
    next?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const multiButtons = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    multiButtons.find((b) => (b.textContent ?? '').includes('缓存'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLElement | undefined
    confirm?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const respond = calls.find((c) => c.method === 'respondUi')
    expect(respond).toBeTruthy()
    const answers = (respond?.args[1] as { answers: Array<Record<string, unknown>> }).answers
    // omp 校验：answers 长度与 questions 长度一致，顺序一致
    expect(answers).toHaveLength(2)
    expect(answers[0]?.id).toBe('q1')
    expect(answers[0]?.selectedOptions).toEqual(['PostgreSQL'])
    expect(answers[1]?.id).toBe('q2')
    expect(answers[1]?.selectedOptions).toEqual(['缓存'])
    wrapper.unmount()
  })

  /**
   * 窗口打开后焦点落在 `.my-dialog` 容器上时，↑↓/Enter/Esc 必须生效。
   *
   * 回归：ask 的 keydown 原先只挂在卡片 `@keydown` 上，而 EP 的 focus trap 用
   * `focus-start-el: "container"`——弹窗打开后焦点在对话框容器（卡片的祖先）上，
   * 卡片及其子元素都不是事件目标，于是「打开后按上下键/回车毫无反应」。
   * select 分支早因同一根因改挂 document，ask 分支漏改。
   */
  it('焦点在对话框容器上时方向键与回车仍生效', async () => {
    const request = askRequest()
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const dialog = document.querySelector('.my-dialog') as HTMLElement
    // ↓ 移动高亮到第 2 项（目标 = 容器，即真实打开态的焦点位置）
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flush()
    expect(
      (document.querySelectorAll('.my-dialog .ask-option')[1]?.className ?? ''),
    ).toContain('is-highlight')

    // 空格选中高亮项
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    await flush()
    expect(
      (document.querySelectorAll('.my-dialog .ask-option')[1]?.className ?? ''),
    ).toContain('is-chosen')
    wrapper.unmount()
  })

  /**
   * document 级监听不得串到别的对话框。
   *
   * 归属按「同一个 .my-dialog」判定：焦点在 EP 焦点容器上时目标是卡片的祖先，
   * 按 contains 会把上面那条正在修的场景原样漏掉，因此只能比对 dialog 根。
   * 别的弹层（输入框叠在 ask 之上）里的按键必须放行，否则用户在第二个弹窗里
   * 连回车都发不出去。
   */
  it('document 级键盘不串到另一个对话框', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const foreign = await mountForeignDialog()
    for (const key of ['ArrowDown', 'Enter', 'Escape']) {
      foreign.input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    }
    // ask 的 body 焦点兜底也必须让位于同屏的上层弹层。
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await flush()
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    foreign.wrapper.unmount()
    wrapper.unmount()
  })

  /**
   * 已选选项后输入框仍可编辑：聚焦输入框即改选「自定义回答」，已选项让位。
   *
   * 旧口径是「选了选项就禁用输入框，先取消选择才能打字」，用户点不动输入框，
   * 表现为「没法直接填自定义回答」（2026-11-16 用户报）。现在互斥改由聚焦与
   * 点选项两个动作完成：聚焦清选项、点选项清文本，omp 的单选校验不会收到双答案。
   *
   * `is-chosen`（选中态高亮）的口径是「聚焦即选中」：聚焦输入框就切到
   * 「自定义回答」这一项，行内立即高亮，不再等打字——与 omp-ask-option-
   * custom-exclusion.test.ts 同一口径（2026-11-21 统一改的，两份曾因此不一致）。
   */
  it('已选选项后输入框仍可编辑，聚焦即改选自定义回答', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    // 第 1 题先点一个选项（默认已预选推荐项，这里点另一个以切换）
    const optionButtons = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    optionButtons.find((b) => (b.textContent ?? '').includes('SQLite'))?.click()
    await flush()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    // 选了选项 → 输入框保持可编辑，不需要先取消选择
    expect(input.disabled).toBe(false)

    // 聚焦输入框 = 改选「自定义回答」：已选项让位，自定义行立即高亮
    input.focus()
    await flush()
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen')).toBe(true)
    expect(
      optionButtons.find((b) => (b.textContent ?? '').includes('SQLite'))?.className ?? '',
    ).not.toContain('is-chosen')

    input.value = '用 MySQL'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen')).toBe(true)
    // 反向互斥：点选项会清掉文本（见 toggleAskOption），这里只验证聚焦后可写
    expect(input.value).toBe('用 MySQL')

    // 翻到第 2 题（多选）并提交：第 1 题只发文本，不与选项并存（omp 单选契约）
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await flush()
    const multiButtons = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    multiButtons.find((b) => (b.textContent ?? '').includes('缓存'))?.click()
    await flush()
    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLElement | undefined
    confirm?.click()
    await flush()

    const respond = calls.find((c) => c.method === 'respondUi')
    // respondUi 的第二个参数固定为载荷对象（session 替身按调用顺序记录），
    // 这里只读 answers 一个字段，故显式命名该形状而不是逐点访问。
    const payload = respond?.args[1] as { answers: Array<Record<string, unknown>> } | undefined
    const answers = payload?.answers ?? []
    const first = answers.find((a) => a.id === 'q1')
    expect(first?.selectedOptions).toEqual([])
    expect(first?.customInput).toBe('用 MySQL')
    wrapper.unmount()
  })

  /**
   * 第 4 项里按 Enter = 确认第 4 项。
   *
   * 末题直接提交；非末题先翻页（答案已写进草稿）——omp 收齐 N 份答案的契约
   * 不能被 Enter 绕过后少发几份。
   */
  it('自由输入框里按 Enter 推进（末题提交）', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.value = '用 MySQL'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    // Enter：非末题先翻页，不发应答
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()

    // 末题填内容再按 Enter：整份提交
    const second = document.querySelector('.ask-option--custom input') as HTMLInputElement
    second.value = '缓存与队列都要'
    second.dispatchEvent(new Event('input', { bubbles: true }))
    second.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()

    const respond = calls.find((c) => c.method === 'respondUi')
    const payload = respond?.args[1] as { answers: Array<Record<string, unknown>> } | undefined
    const answers = payload?.answers ?? []
    expect(answers.map((a) => a.id)).toEqual(['q1', 'q2'])
    expect(answers.find((a) => a.id === 'q2')?.customInput).toBe('缓存与队列都要')
    wrapper.unmount()
  })

  /**
   * 键盘：↑↓ 移动即选中（绿色跟着光标走），Enter 是推进。
   *
   * 高亮与选中分成两套视觉是不可用的：用户按方向键把光标移到第 3 项，
   * 绿色却还留在默认项上，界面读作「我选的是第 1 项」——方向键必须一并写草稿。
   *
   * 「Enter 选中」仍不可行：Enter 同时是「推进」，焦点停在选项上时按两下
   * 就会把刚选的那项又切掉（双击陷阱）。
   */
  it('方向键移动即选中，Enter 是推进', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const card = document.querySelector('.my-dialog .ui-request-ask') as HTMLElement
    // ↓ 移动高亮到第 2 项，并直接写进草稿
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    const afterDown = [...document.querySelectorAll('.my-dialog .ask-option')]
    expect(afterDown[1]?.className ?? '').toContain('is-highlight')
    expect(afterDown[1]?.className ?? '').toContain('is-chosen')
    // 第 1 项的选中被方向键带走（不是残留默认值）
    expect(afterDown[0]?.className ?? '').not.toContain('is-chosen')

    // 空格仍是选中（停在原地重复确认不清空答案）
    card.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    const afterSpace = [...document.querySelectorAll('.my-dialog .ask-option')]
    expect(afterSpace[1]?.className ?? '').toContain('is-chosen')

    // Enter 是推进：翻到第 2 题，不发应答
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  /**
   * Enter 提交要走完整性校验：末题没答完时不能发出应答。
   * 校验不能只挂在按钮的 disabled 上——键盘路径绕过了按钮禁用态。
   */
  it('末题未答完时按 Enter 不发出应答', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const card = document.querySelector('.my-dialog .ui-request-ask') as HTMLElement
    // 第 1 题作答
    const firstPage = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    firstPage.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    // Enter 推进到末题（第 2 题）
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')
    // 末题未作答，再按 Enter：整份不发
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  /**
   * 焦点在自由回答框里时，方向键/Enter 归输入框，卡片不得劫持。
   *
   * 回归：卡片上的 keydown 处理器此前无条件 `preventDefault` 方向键与 Enter，
   * 用户在回答框里按 ↑↓ 想移动光标、按 Enter 想换行，全被吃掉——
   * 表现为「输入框里方向键和回车失灵」。
   */
  it('焦点在自由回答框时方向键与 Enter 不被卡片劫持', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    expect(input).toBeTruthy()

    const arrow = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    input?.dispatchEvent(arrow)
    await new Promise((resolve) => setTimeout(resolve, 30))
    // 未被 preventDefault → 浏览器原生处理光标移动
    expect(arrow.defaultPrevented).toBe(false)

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    input?.dispatchEvent(enter)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(enter.defaultPrevented).toBe(false)
    // 也没误触发提交
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  /**
   * 末题未作答时不能提交：omp 的应答契约要求每题都有答案
   * （少一个 answer 整份被拒：`Ask dialog response must carry N answers`）。
   */
  it('末题未作答时提交按钮禁用', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 第 1 题作答后翻到第 2 题，此时末题未作答 → 提交按钮禁用
    const firstPage = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    firstPage.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))

    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLButtonElement | undefined
    expect(confirm?.disabled).toBe(true)
    // 禁用时点不动，不会发出应答
    confirm?.click()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  /**
   * 单选预选 recommended：推荐项就是默认答案。
   *
   * 用户点「继续」前答案已在草稿里（推荐项），不需要再手动点一次。
   */
  it('单选预选推荐项：打开就带着默认答案', async () => {
    const request = askRequest()
    // 只给这道题标推荐项：共享 fixture 不带 recommended，其余用例的前提
    // （「未作答」「无选中态」）才不会被打默认选中破坏
    request.questions![0]!.recommended = 0
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const first = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    expect(first.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.className ?? '').toContain('is-chosen')

    // 直接提交（推荐项已是答案）：q1 发推荐项，q2 仍须作答
    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await flush()
    const second = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    second.find((b) => (b.textContent ?? '').includes('队列'))?.click()
    await flush()
    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLElement | undefined
    confirm?.click()
    await flush()

    const respond = calls.find((c) => c.method === 'respondUi')
    // respondUi 的第二个参数固定为载荷对象（session 替身按调用顺序记录），
    // 这里只读 answers 一个字段，故显式命名该形状而不是逐点访问。
    const payload = respond?.args[1] as { answers: Array<Record<string, unknown>> } | undefined
    const answers = payload?.answers ?? []
    expect(answers.find((a) => a.id === 'q1')?.selectedOptions).toEqual(['PostgreSQL'])
    wrapper.unmount()
  })

  /**
   * 多选不预选推荐项。
   *
   * 多选没有默认答案，预选等于替用户先答了一半；界面也只是单选呈现，预选
   * 会让用户以为「这一项已经被我选了」。
   */
  it('多选问题不预选推荐项', async () => {
    const request = askRequest()
    request.questions![1]!.recommended = 1
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement | undefined
    next?.click()
    await flush()

    const chosen = [...document.querySelectorAll('.my-dialog .ask-option.is-chosen')]
    expect(chosen).toHaveLength(0)
    // 末题未作答 → 提交按钮禁用（预选若残留，这里会变成可用）
    const confirm = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('确认'),
    ) as HTMLButtonElement | undefined
    expect(confirm?.disabled).toBe(true)
    wrapper.unmount()
  })

  /**
   * 输入框里的键盘一律放行，Esc 也不例外。
   *
   * 自由输入框不再是高亮序列成员，没有「退出输入态把键盘交还选项」这一步；
   * 输入控件内的按键（↑↓ 移动光标、Esc 归输入法/浏览器）不该被卡片劫持。
   * 要放弃整张提问：焦点移出输入框后按 Esc，或点页脚「取消」。
   */
  it('输入框里按 Esc 不取消卡片（输入控件放行）', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()

    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()

    // 焦点在卡片容器上时 Esc 才是「放弃作答」
    const card = document.querySelector('.my-dialog .ui-request-ask') as HTMLElement
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(calls.find((c) => c.method === 'respondUi')).toBeTruthy()
    wrapper.unmount()
  })

  /**
   * 页脚「取消」与「继续 / 确认」必须紧挨在一起。
   *
   * Element Plus 的 `.my-button + .my-button` 带 margin-left:12px，两个按钮
   * 之间因此被拉开一截，看着像两组操作。用 .ui-request-actions 包一层 + gap
   * 覆写掉它。这里直接读计算样式，测的是最终视觉结果而不是类名。
   */
  it('页脚取消与继续按钮间距不超过 8px', async () => {
    const request = askRequest()
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const buttons = [...document.querySelectorAll('.my-dialog .ui-request-actions .my-button')] as HTMLElement[]
    expect(buttons).toHaveLength(2)
    const cancelBox = buttons[0]!.getBoundingClientRect()
    const primaryBox = buttons[1]!.getBoundingClientRect()
    const gap = primaryBox.left - cancelBox.right
    expect(gap).toBeLessThanOrEqual(8)
    expect(gap).toBeGreaterThanOrEqual(0)
    wrapper.unmount()
  })
})

/**
 * 翻页后键盘必须仍然可用（用户报「第 1 题直接 Enter 确认了，第 2 题就不可以
 * 上下确认了」）。
 *
 * 根因是两条叠在一起：翻页前的焦点持有者随 v-if 重渲染被销毁后，EP 的 focus
 * trap 只能把焦点丢回 body；而 onAskKeydown 的归属判定只认「同一个 .my-dialog」，
 * 目标在 body 上时直接放行——方向键与 Esc 一起失灵。
 *
 * 三条进入第 2 题的路径都要覆盖，因为焦点落点各不相同：
 *   A. 焦点在选项按钮上按 Enter（按钮被销毁 → 焦点掉 body）
 *   B. 点翻页「下一题」按钮（Chrome 点击即聚焦 → 焦点停在 pager 按钮上）
 *   C. 点页脚「继续」按钮（焦点停在页脚按钮上）
 */
describe('UiRequestDialog ask 翻页后键盘仍可用', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  /** 选项高亮类名快照：用来判断方向键是否真的搬动了高亮 */
  function highlights(): string[] {
    return [...document.querySelectorAll('.my-dialog .ask-option')].map((o) => o.className)
  }
  /** 从当前焦点（或 body）发一次方向键，返回高亮是否变化 */
  async function pressArrowDown(): Promise<boolean> {
    const before = highlights()
    const from = (document.activeElement as HTMLElement | null) ?? document.body
    from.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flush()
    return JSON.stringify(highlights()) !== JSON.stringify(before)
  }

  it('A：焦点在选项按钮上按 Enter 翻页后，方向键仍搬动高亮', async () => {
    const request = askRequest()
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const firstOption = document.querySelectorAll('.my-dialog .ask-option')[0] as HTMLElement
    firstOption.focus()
    firstOption.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')

    // 焦点可能已被丢回 body：这正是复现路径，方向键必须仍然生效
    expect(await pressArrowDown()).toBe(true)
    wrapper.unmount()
  })

  it('B：点翻页按钮进入第 2 题后，方向键仍搬动高亮', async () => {
    const request = askRequest()
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const next = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('下一题'),
    ) as HTMLElement
    next.focus()
    next.click()
    await flush()
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')

    expect(await pressArrowDown()).toBe(true)
    wrapper.unmount()
  })

  it('C：点页脚继续按钮进入第 2 题后，方向键与 Esc 仍生效', async () => {
    const request = askRequest()
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const cont = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('继续'),
    ) as HTMLElement
    cont.focus()
    cont.click()
    await flush()
    expect(document.querySelector('.my-dialog .ask-pager-count')?.textContent?.trim()).toBe('2 / 2')

    expect(await pressArrowDown()).toBe(true)

    // Esc 是唯一的放弃路径：焦点停在页脚按钮上时不得被按钮豁免吃掉
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    ;(document.activeElement as HTMLElement).dispatchEvent(esc)
    await flush()
    expect(esc.defaultPrevented).toBe(true)
    expect(calls.find((c) => c.method === 'respondUi')).toBeTruthy()
    wrapper.unmount()
  })

  it('翻页后焦点搬回新题首项，屏幕阅读器跟得上', async () => {
    const request = askRequest()
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const cont = [...document.querySelectorAll('.my-dialog button')].find((b) =>
      (b.textContent ?? '').trim().includes('继续'),
    ) as HTMLElement
    cont.focus()
    cont.click()
    await flush()
    await waitFor(() => document.activeElement === document.querySelectorAll('.my-dialog .ask-option')[0])
    // 焦点与高亮一致：都在新题首项
    expect(document.activeElement).toBe(document.querySelectorAll('.my-dialog .ask-option')[0])
    expect(document.querySelectorAll('.my-dialog .ask-option')[0]?.className ?? '').toContain('is-highlight')
    wrapper.unmount()
  })
})

describe('UiRequestDialog form 键盘归属', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  function formRequest(): OmpUiRequest {
    return {
      id: 'ui-form',
      kind: 'form',
      title: 'OMP',
      message: '',
      options: [],
      form: {
        sections: [{
          title: '',
          media: [],
          fields: [{
            name: 'choice',
            label: '选择',
            kind: 'choice',
            multi: false,
            multiline: false,
            numeric: false,
            other: false,
            value: '',
            placeholder: '',
            required: false,
            options: [
              { label: '允许', value: 'yes', checked: true, disabled: false },
              { label: '拒绝', value: 'no', checked: false, disabled: false },
            ],
          }],
        }],
      },
      requestedAt: Date.now(),
    }
  }

  it('当前 form 层 Esc 只发送一次 cancelled:true', async () => {
    const { session, calls } = makeSession({ goal: null, uiRequests: [formRequest()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await waitForInDialog('.ui-request-form .ui-request-card')

    const card = document.querySelector('.ui-request-form .ui-request-card') as HTMLElement
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    card.dispatchEvent(escape)
    await nextTick()
    expect(escape.defaultPrevented).toBe(true)
    expect(calls).toEqual([{ method: 'respondUi', args: ['ui-form', { cancelled: true }] }])
    wrapper.unmount()
  })

  it('上层弹层 Esc 不取消底层 form', async () => {
    const { session, calls } = makeSession({ goal: null, uiRequests: [formRequest()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await waitForInDialog('.ui-request-form')
    const foreign = await mountForeignDialog()

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    foreign.input.dispatchEvent(escape)
    await nextTick()
    // MyDialog/Reka 可以自行阻止 Esc 默认行为；这里只锁定底层审批不被取消。
    expect(calls).toHaveLength(0)

    foreign.wrapper.unmount()
    wrapper.unmount()
  })
})

/**
 * ask 超时自动作答（倒计时归零 → 按各题推荐项提交整份答案）。
 *
 * 三条契约各自对应一种失效方式，都是「界面不报错但答案错了」：
 *   1. 归零要真的发答案，且每题都带推荐项（少一题 omp 整份拒收）。
 *   2. 用户自己改过答案后不得再自动提交——那是覆盖用户的明确选择。
 *   3. 有题没有推荐项时不起表，也不能在归零时提交（omp 拒空答案）。
 * 另外默认关闭：超时代答是「模型替你拍板」，要用户自己选。
 */
describe('UiRequestDialog ask 超时自动作答', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
    // 倒计时是 1 秒 interval：用假计时器推进，不睡真时间
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  /** 打开一个带推荐项的 ask（两题都有 recommended） */
  function recommendedAsk(): OmpUiRequest {
    const request = askRequest()
    request.questions![0]!.recommended = 0
    request.questions![1]!.recommended = 1
    return request
  }

  /** 推进假计时器并冲刷微任务（interval 回调改的是 ref，模板要一拍才更新） */
  async function tick(seconds: number): Promise<void> {
    for (let i = 0; i < seconds; i += 1) {
      await vi.advanceTimersByTimeAsync(1000)
      await nextTick()
    }
  }

  it('倒计时归零：按各题推荐项提交整份答案', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 1
    const { session, calls } = makeSession({ goal: null, uiRequests: [recommendedAsk()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    // 倒计时行显示中（mm:ss，初始 01:00）
    const countdown = document.querySelector('.my-dialog .ask-countdown')
    expect(countdown?.textContent ?? '').toContain('01:00')

    // 推进 60 秒到点
    await tick(60)
    const respond = calls.find((c) => c.method === 'respondUi')
    expect(respond).toBeTruthy()
    // respondUi 的第二个参数固定为载荷对象（session 替身按调用顺序记录）；
    // 这里只读 answers，故显式命名该形状而不是逐点访问。
    const payload = respond?.args[1] as { answers: Array<Record<string, unknown>> } | undefined
    const answers = payload?.answers ?? []
    // 每题都带推荐项：少一题 omp 会整份拒收
    expect(answers).toHaveLength(2)
    expect(answers[0]?.selectedOptions).toEqual(['PostgreSQL'])
    expect(answers[1]?.selectedOptions).toEqual(['队列'])
    // 到点后倒计时行消失
    expect(document.querySelector('.my-dialog .ask-countdown')).toBeNull()
    wrapper.unmount()
  })

  it('默认关闭：不显示倒计时，也不会自动提交', async () => {
    const store = useOmpSettingsStore()
    expect(store.askTimeoutEnabled).toBe(false)
    const { session, calls } = makeSession({ goal: null, uiRequests: [recommendedAsk()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown')).toBeNull()

    await tick(120)
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  it('用户改了答案就停表：不再自动提交', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 1
    const { session, calls } = makeSession({ goal: null, uiRequests: [recommendedAsk()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown')).not.toBeNull()

    // 第 1 题改选另一个选项（不是推荐项）→ 倒计时必须收起来
    const options = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    options.find((b) => (b.textContent ?? '').includes('SQLite'))?.click()
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown')).toBeNull()

    // 再等一个超时周期：不得发出任何应答
    await tick(90)
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  it('有题没有推荐项：不起表，只提示不会自动提交', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 1
    // 只给第 1 题推荐项，第 2 题没有
    const request = askRequest()
    request.questions![0]!.recommended = 0
    const { session, calls } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    // 没有倒计时，取而代之的是「本题没有推荐项」的说明
    const countdown = document.querySelector('.my-dialog .ask-countdown')
    expect(countdown?.className ?? '').toContain('ask-countdown--blocked')
    expect(countdown?.textContent ?? '').toContain('没有推荐项')

    await tick(90)
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  it('倒计时数字随时间递减', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 5
    const { session } = makeSession({ goal: null, uiRequests: [recommendedAsk()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown')?.textContent ?? '').toContain('05:00')

    await tick(30)
    expect(document.querySelector('.my-dialog .ask-countdown')?.textContent ?? '').toContain('04:30')
    wrapper.unmount()
  })

  it('点「我自己选」：倒计时行换成说明，此后不再自动提交', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 1
    const { session, calls } = makeSession({ goal: null, uiRequests: [recommendedAsk()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown')?.textContent ?? '').toContain('01:00')

    // 点倒计时行里的「我自己选」
    const stop = [...document.querySelectorAll('.my-dialog .ask-countdown-stop')] as HTMLElement[]
    stop[0]?.click()
    await flush()

    // 倒计时行消失，换成一句「已停止自动作答，等你选择」
    expect(document.querySelector('.my-dialog .ask-countdown-line')).toBeNull()
    const stopped = document.querySelector('.my-dialog .ask-countdown')
    expect(stopped?.className ?? '').toContain('ask-countdown--stopped')
    expect(stopped?.textContent ?? '').toContain('已停止自动作答')

    // 等满整个超时周期：不得发出任何应答
    await tick(120)
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  it('停表后改选回推荐项不复活倒计时', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 1
    const { session, calls } = makeSession({ goal: null, uiRequests: [recommendedAsk()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    const stop = [...document.querySelectorAll('.my-dialog .ask-countdown-stop')] as HTMLElement[]
    stop[0]?.click()
    await flush()

    // 先改选到非推荐项（此时 canAutoAnswerAll 已为假，watch 会补一次起表），
    // 再改选回推荐项（canAutoAnswerAll 回到真，watch 又补一次起表）——
    // 两轮都要被「用户已停表」挡住，否则倒计时会复活。
    const options = [...document.querySelectorAll('.my-dialog .ask-option')] as HTMLElement[]
    options.find((b) => (b.textContent ?? '').includes('SQLite'))?.click()
    await flush()
    options.find((b) => (b.textContent ?? '').includes('PostgreSQL'))?.click()
    await flush()

    expect(document.querySelector('.my-dialog .ask-countdown-line')).toBeNull()
    await tick(120)
    expect(calls.find((c) => c.method === 'respondUi')).toBeFalsy()
    wrapper.unmount()
  })

  it('新 ask 请求重新起表（停表标记不跨请求）', async () => {
    const store = useOmpSettingsStore()
    store.askTimeoutEnabled = true
    store.askTimeoutMinutes = 1
    const state = reactive(createTranscriptState())
    const calls: Array<{ method: string; args: unknown[] }> = []
    const session = {
      tabId: 'tab-audit-restart',
      state,
      respondUi: async (...args: unknown[]) => {
        calls.push({ method: 'respondUi', args })
      },
    } as unknown as OmpSession
    state.uiRequests = [recommendedAsk()]
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await flush()

    // 第一张提问：停表
    const stop = [...document.querySelectorAll('.my-dialog .ask-countdown-stop')] as HTMLElement[]
    stop[0]?.click()
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown-line')).toBeNull()

    // 换一张新的 ask：倒计时必须重新出现（否则用户之后每个提问都没法自动作答）
    const next = recommendedAsk()
    next.id = 'ui-ask-2'
    state.uiRequests = [next]
    await flush()
    expect(document.querySelector('.my-dialog .ask-countdown-line')?.textContent ?? '').toContain('01:00')
    wrapper.unmount()
  })
})

/* ---------------- ocr 本地模式审计第二轮（2026-10-17，P1 修复回归） ---------------- */

import { applyFrame, mergeHistoryPage, type ToolCallView } from '@/services/omp/transcript'
import { hasLiveWork } from '@/services/omp/session-registry'
import { serializeSettingsForPersist } from '@/stores/modules/omp-settings'

/** hasLiveWork 的最小会话替身：只填它真正读的字段 */
function busySession(tools: Array<Record<string, unknown>>, lastFrameAt = 0) {
  return {
    isDisposed: false,
    state: {
      status: { streaming: false, awaitingResponse: false, exitCode: null, hasPendingAsyncWork: false },
      subagents: [],
      messages: [{ role: 'assistant', tools, text: '', thinking: '', images: [], id: 'm1' }],
      lastFrameAt,
    },
  } as never
}

describe('hasLiveWork 工具存活上界（P1-2 收敛后的契约）', () => {
  it('工具与帧流都没有时间锚点时按「仍忙」处理（fail-safe，omp-session-busy-guard 同契约）', () => {
    // 双锚缺失在生产不可达（start 即置 lastFrameAt），命中只可能是构造数据；
    // 契约钉定为偏保护：缺数据宁可多显示一次运行中（见 session-registry 的注释）。
    const session = busySession([{ id: 't1', status: 'running' }], 0)
    expect(hasLiveWork(session)).toBe(true)
  })

  it('工具有自己的锚点时按上界判活（历史恢复条目补了 startedAt 之后的主路径）', () => {
    const recent = busySession([{ id: 't1', status: 'running', startedAt: Date.now() - 1000 }])
    expect(hasLiveWork(recent)).toBe(true)
    const stale = busySession([{ id: 't1', status: 'running', startedAt: Date.now() - 16 * 60_000 }])
    expect(hasLiveWork(stale)).toBe(false)
  })

  it('工具无锚点但有帧流时按帧流兜底，且帧流过期后不再判活', () => {
    const recent = busySession([{ id: 't1', status: 'running' }], Date.now() - 1000)
    expect(hasLiveWork(recent)).toBe(true)
    const stale = busySession([{ id: 't1', status: 'running' }], Date.now() - 16 * 60_000)
    expect(hasLiveWork(stale)).toBe(false)
  })
})

describe('mergeHistoryPage 工具起始锚点回填（P1-2 根治侧）', () => {
  it('恢复出的工具条目拿到消息时间戳作为 startedAt，而非留在无锚点区', () => {
    const state = createTranscriptState()
    const at = 1_760_000_000_000
    // 历史页形态：assistant 消息 content 内联 toolCall 部件（applyContentParts
    // 建条目时拿不到 timestamp），随后由 mergeHistoryPage 回填锚点
    mergeHistoryPage(state, [
      { role: 'assistant', timestamp: at, content: [{ type: 'toolCall', id: 'tc1', name: 'read' }] },
    ])
    const tool = state.messages[0].tools[0]
    expect(tool).toBeTruthy()
    expect(tool.startedAt).toBe(at)
    expect(tool.lastActivityAt).toBe(at)
  })
})

describe('toolResult 兜底挂靠的时间邻近筛选（P1-3）', () => {
  it('多张 running 卡时挂到与帧时刻最近的卡，另一张不被提前置终态', () => {
    const state = createTranscriptState()
    const at = 1_760_000_000_000
    const tools: ToolCallView[] = [
      { id: 'early', name: 'bash', argsText: '', output: '', status: 'running', startedAt: at - 60_000 },
      { id: 'late', name: 'bash', argsText: '', output: '', status: 'running', startedAt: at - 2_000 },
    ]
    state.messages.push({ id: 'm1', role: 'assistant', text: '', thinking: '', tools, images: [], streaming: false })
    // toolCallId 对不上（'ghost' 不存在）→ 走 nearestRunningTool 兜底
    applyFrame(state, {
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 'ghost', timestamp: at, isError: false, content: [{ type: 'text', text: 'result-body' }] },
    })
    expect(tools[1].output).toBe('result-body')
    expect(tools[1].status).toBe('success')
    expect(tools[0].status).toBe('running')
    expect(tools[0].output).toBe('')
  })

  it('帧无时间戳且多张 running 卡时宁可丢弃也不错挂（旧语义保持）', () => {
    const state = createTranscriptState()
    const tools: ToolCallView[] = [
      { id: 'a', name: 'bash', argsText: '', output: '', status: 'running' },
      { id: 'b', name: 'bash', argsText: '', output: '', status: 'running' },
    ]
    state.messages.push({ id: 'm1', role: 'assistant', text: '', thinking: '', tools, images: [], streaming: false })
    applyFrame(state, {
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 'ghost', content: [{ type: 'text', text: 'x' }] },
    })
    expect(tools.map((tool) => tool.status)).toEqual(['running', 'running'])
    expect(tools.map((tool) => tool.output)).toEqual(['', ''])
  })
})

describe('serializeSettingsForPersist 顶层剥离（P2-5：嵌套同名键不误删）', () => {
  it('顶层 approvalMode 被剥掉，嵌套对象里的同名键保留', () => {
    const state = {
      approvalMode: 'yolo',
      nested: { approvalMode: 'keep-me' },
    }
    const parsed = JSON.parse(serializeSettingsForPersist(state)) as Record<string, unknown>
    expect('approvalMode' in parsed).toBe(false)
    expect(parsed.nested).toEqual({ approvalMode: 'keep-me' })
  })
})

/* ---------------- ocr 本地模式审计第三轮（2026-10-17，P0/P1/P2 修复回归） ---------------- */

import { toolCategoryOf } from '@/services/omp/tool-category'
import { installLogger, logWarn } from '@/services/logger'

/** 轮询等元素出现（el-dialog 经 teleport + 过渡进 DOM，时序不定）：命中即返回，不猜固定时长 */
async function waitForInDialog(selector: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (document.querySelector(selector)) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error(`元素未出现：${selector}`)
}

describe('toolResult message_end 不把失败翻成成功（第三轮 P1）', () => {
  function runToError(state = createTranscriptState()) {
    applyFrame(state, { type: 'tool_execution_start', id: 't9', toolName: 'bash' })
    applyFrame(state, { type: 'tool_execution_end', id: 't9', isError: true })
    return state
  }

  it('end 已落 error，随后 message_end 不带 isError 键时保持 error', () => {
    const state = runToError()
    expect(state.messages[0].tools[0].status).toBe('error')
    applyFrame(state, {
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 't9', content: [{ type: 'text', text: 'boom' }] },
    })
    expect(state.messages[0].tools[0].status).toBe('error')
    expect(state.messages[0].tools[0].output).toBe('boom')
  })

  it('缺 isError 且没等到 end 帧（仍 running）时按成功收口（旧语义保持）', () => {
    const state = createTranscriptState()
    applyFrame(state, { type: 'tool_execution_start', id: 't8', toolName: 'read' })
    expect(state.messages[0].tools[0].status).toBe('running')
    applyFrame(state, {
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 't8', content: [{ type: 'text', text: 'ok' }] },
    })
    expect(state.messages[0].tools[0].status).toBe('success')
  })

  it('message_end 带显式 isError 时仍权威（旧语义保持）', () => {
    const state = createTranscriptState()
    applyFrame(state, { type: 'tool_execution_start', id: 't7', toolName: 'bash' })
    applyFrame(state, {
      type: 'message_end',
      message: { role: 'toolResult', toolCallId: 't7', isError: true, content: [{ type: 'text', text: 'x' }] },
    })
    expect(state.messages[0].tools[0].status).toBe('error')
  })
})

describe('tool_execution_start 跨消息查重（第三轮 P2）', () => {
  it('start 帧缺 messageId 且已有新 assistant 时，复用已有卡而不是另建一张', () => {
    const state = createTranscriptState()
    applyFrame(state, { type: 'tool_execution_start', id: 'dup-1', toolName: 'read' })
    applyFrame(state, { type: 'message_start', message: { id: 'm2', role: 'assistant' } })
    applyFrame(state, { type: 'tool_execution_start', id: 'dup-1', toolName: 'read' })
    const all = state.messages.flatMap((message) => message.tools)
    expect(all).toHaveLength(1)
    expect(all[0].id).toBe('dup-1')
  })
})

describe('hasLiveWork 幽灵条目不否决 pendingAsyncWork（第三轮 P2）', () => {
  it('超界 running 残留 + 新鲜异步忙信号并存时仍判在跑', () => {
    const session = {
      isDisposed: false,
      state: {
        status: { streaming: false, awaitingResponse: false, exitCode: null, hasPendingAsyncWork: true },
        subagents: [],
        messages: [{ role: 'assistant', tools: [{ id: 'ghost', status: 'running', startedAt: Date.now() - 16 * 60_000 }], text: '', thinking: '', images: [], id: 'm1' }],
        lastFrameAt: Date.now(),
      },
    } as never
    expect(hasLiveWork(session)).toBe(true)
  })
})

describe('toolCategoryOf todo 前缀（第三轮 P2）', () => {
  it('todowrite / todo_write 都归 other，不落进 edit 子串规则', () => {
    expect(toolCategoryOf('todowrite')).toBe('other')
    expect(toolCategoryOf('todo_write')).toBe('other')
    expect(toolCategoryOf('write')).toBe('edit')
  })
})

describe('UiRequestDialog select 键盘提交（第三轮 P1：焦点项优先于高亮项）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  function selectRequest(): OmpUiRequest {
    return {
      id: 'ui-select',
      kind: 'select',
      title: 'OMP',
      message: 'Allow tool: bash',
      options: [
        { label: 'Approve', value: 'yes' },
        { label: 'Deny', value: 'no' },
      ],
      requestedAt: Date.now(),
    }
  }

  it('焦点在容器上回车提交高亮项（首项）', async () => {
    const { session, calls } = makeSession({ goal: null, uiRequests: [selectRequest()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await waitForInDialog('.ui-request-options')

    const group = document.querySelector('.ui-request-options') as HTMLElement
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    await Promise.resolve()

    const respond = calls.find((c) => c.method === 'respondUi')
    expect(respond?.args[1]).toEqual({ value: 'yes' })
    wrapper.unmount()
  })

  it('焦点在选项按钮上回车不抢提交（放行原生 click，提交的是焦点项）', async () => {
    const { session, calls } = makeSession({ goal: null, uiRequests: [selectRequest()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await waitForInDialog('.ui-request-options')

    const deny = [...document.querySelectorAll('.ui-request-option')].find((button) =>
      (button.textContent ?? '').includes('拒绝'),
    ) as HTMLElement
    // 焦点（模拟 Tab 落到第二项）上按 Enter：keydown 冒泡到容器，但 target 是按钮，
    // 修复后不再提交高亮的首项（旧行为会提交 Approve）
    deny.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    await Promise.resolve()
    expect(calls).toHaveLength(0)

    // 随后原生 click（浏览器的按钮 Enter 激活等价物）提交焦点项
    deny.click()
    await nextTick()
    await Promise.resolve()
    const respond = calls.find((c) => c.method === 'respondUi')
    expect(respond?.args[1]).toEqual({ value: 'no' })
    wrapper.unmount()
  })

  it('上层命令面板内 Esc 不取消底层 select 审批', async () => {
    const { session, calls } = makeSession({ goal: null, uiRequests: [selectRequest()] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await waitForInDialog('.ui-request-options')
    const foreign = await mountForeignDialog()

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    foreign.input.dispatchEvent(escape)
    await nextTick()
    // MyDialog/Reka 可以自行阻止 Esc 默认行为；这里只锁定底层审批不被取消。
    expect(calls).toHaveLength(0)

    foreign.wrapper.unmount()
    wrapper.unmount()
  })

  it('前缀汉化保留尾巴：Allow 与 Allow all 不再渲染成同一文案', async () => {
    const request = selectRequest()
    request.options = [
      { label: 'Allow', value: 'a1' },
      { label: 'Allow all', value: 'a2' },
    ]
    const { session } = makeSession({ goal: null, uiRequests: [request] })
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await waitForInDialog('.ui-request-option')

    const labels = [...document.querySelectorAll('.ui-request-option .option-label')].map((el) => (el.textContent ?? '').trim())
    expect(labels[0]).toBe('本次允许')
    expect(labels[1]).not.toBe(labels[0])
    expect(labels[1]).toContain('all')
    wrapper.unmount()
  })
})

describe('installLogger 原型链 console 兼容（第三轮 P1；放最后：它会接管全局 console）', () => {
  it('jsdom/Node 原型链 console 下接管与落 console 都不抛错', () => {
    expect(() => installLogger()).not.toThrow()
    expect(() => logWarn('audit', '原型链 console 回归')).not.toThrow()
  })
})
