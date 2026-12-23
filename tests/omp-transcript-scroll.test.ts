/**
 * 会话消息流：贴底跟随的「方向 + 意图」双信号判定 + 正文排版与 ZCode 的对齐口径。
 *
 * 回归背景（贴底）：旧实现在每个 scroll 事件上按「距底距离」重算 pinned。
 * scrollTop 赋值引发的 scroll 事件是**异步派发**的，派发到时流式输出往往已把
 * scrollHeight 又撑高一截，于是「仍在底部」被误判成「用户上翻」，跟随断在半路
 * （表现为跑着跑着就停在倒数几行）。现在只在「视口往上走」且「用户确实在滚」时
 * 解除跟随。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, reactive, ref, shallowRef, nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { renderMarkdown } from '@/services/omp/markdown'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)

/**
 * happy-dom 的 ResizeObserver 是空实现（回调永不触发），不换掉的话
 * 「内容长高 → RO 补滚 → 滞后 scroll 事件」这条生产上的真实时序根本测不到。
 * 这里换成可手动触发的桩。
 */
let resizeCallbacks: Array<{ cb: ResizeObserverCallback; disconnected: boolean }> = []
class FakeResizeObserver implements ResizeObserver {
  private readonly entry: { cb: ResizeObserverCallback; disconnected: boolean }
  constructor(cb: ResizeObserverCallback) {
    this.entry = { cb, disconnected: false }
    resizeCallbacks.push(this.entry)
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    this.entry.disconnected = true
  }
}

function fireResize(): void {
  const entries = [] as unknown as ResizeObserverEntry[]
  // 回调签名要求第二参数，但组件侧的回调从不使用 observer，传 null 即可
  for (const { cb, disconnected } of resizeCallbacks) {
    if (!disconnected) cb(entries, null as unknown as ResizeObserver)
  }
}

function makeSession() {
  return {
    state: reactive(createTranscriptState()),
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

/** 可变滚动几何：happy-dom 不做布局，scrollHeight/clientHeight 恒为 0 */
function fakeScroll(el: HTMLElement, clientHeight: number) {
  let top = 0
  let height = clientHeight
  Object.defineProperty(el, 'clientHeight', { get: () => clientHeight, configurable: true })
  Object.defineProperty(el, 'scrollHeight', { get: () => height, configurable: true })
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    // 与浏览器一致：赋值被夹到 [0, scrollHeight - clientHeight]
    set: (value: number) => {
      top = Math.max(0, Math.min(value, height - clientHeight))
    },
    configurable: true,
  })
  return {
    grow(by: number) {
      height += by
    },
    setTop(value: number) {
      top = Math.max(0, Math.min(value, height - clientHeight))
    },
    /** 贴底（= scrollHeight - clientHeight），比手写数字稳 */
    scrollToBottom() {
      top = Math.max(0, height - clientHeight)
    },
    getTop: () => top,
    getHeight: () => height,
    getBottom: () => Math.max(0, height - clientHeight),
  }
}

/** 悬浮工具按钮数：贴底时只有「历史问题」，脱离跟随时多一个「回到底部」 */
/**
 * 「回到底部」按钮是否出现（贴底时不出现 = false，脱离跟随时出现 = true）。
 *
 * 断言语义而非按钮总数：工具条上还有历史问题、侧问等常驻入口，按总数断言会让
 * 「新增一个浮层入口」连带打飞这一整片贴底用例（v1.31 加侧问入口时已发生过一次）。
 */
function hasBackToBottom(wrapper: ReturnType<typeof mount>): boolean {
  return wrapper.find('.float-tools .float-btn--bottom').exists()
}

function mountPane(session: ReturnType<typeof makeSession>) {
  return mount(TranscriptPane, {
    props: { session: session as unknown as OmpSession },
    global: { plugins: [ElementPlus, i18n] },
    attachTo: document.body,
  })
}

describe('消息流贴底跟随', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    document.body.innerHTML = ''
    resizeCallbacks = []
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('流式输出把内容顶高时保持跟随，不中途脱离', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(false)

    // 内容长高 → RO 补滚；补滚刚发出内容又长高，随后的 scroll 事件按旧实现
    // 会误判成「用户上翻」而解除跟随
    geo.grow(600)
    fireResize()
    geo.grow(400)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(false)
    // 并且要真的被压回底部，而不是停在原地
    expect(geo.getHeight() - geo.getTop() - 500).toBeLessThanOrEqual(1)

    wrapper.unmount()
  })

  it('RO 补滚的滞后 scroll 事件不会被算成上翻', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    // 补滚把 scrollTop 推到新的最大值；事件到达时内容又长了，视口已在底部之上
    geo.grow(500)
    fireResize()
    // 补滚在 RO 回调的 nextTick 里落盘：先等一拍再取 scrollTop，
    // 否则读到的是补滚前的旧值（2000），断言会拿它和补滚后的底边比。
    await nextTick()
    const afterAuto = geo.getTop()
    geo.grow(500)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    // 补滚只向下推，所以这条滞后事件的 scrollTop 不可能小于上一次的值
    expect(afterAuto).toBe(geo.getBottom() - 500)
    expect(hasBackToBottom(wrapper)).toBe(false)

    wrapper.unmount()
  })

  it('用户往上翻才脱离跟随，滚回底部重新跟随', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    // 往上翻一屏：脱离跟随，「回到底部」出现
    el.dispatchEvent(new Event('wheel'))
    geo.setTop(700)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    // 继续流式输出（内容变高）但视口没动：保持脱离，不被拉回底部
    geo.grow(800)
    fireResize()
    geo.grow(800)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    // 用户自己滚回底部：重新跟随
    el.dispatchEvent(new Event('wheel'))
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(false)

    wrapper.unmount()
  })

  it('贴底附近小幅上翻（原地距底小于 48px）也立即脱离跟随，内容 RO 不拽回', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    const bottom = geo.getTop()

    // 上翻 20px：原地距底 20px（小于 PIN_GAP=48），旧实现仍保持 pinned 并被拽回
    el.dispatchEvent(new Event('wheel'))
    geo.setTop(bottom - 20)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    // 流式内容继续变高触发内容 RO：保持用户位置，不追底
    geo.grow(400)
    fireResize()
    await nextTick()
    expect(geo.getTop()).toBe(bottom - 20)
    expect(hasBackToBottom(wrapper)).toBe(true)

    wrapper.unmount()
  })

  it('贴底附近连续两格上翻（距底仍在 48px 内）：保持脱离，内容 RO 到期后不拽回', async () => {
    let clock = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    const bottom = geo.getTop()

    // 第一格上翻 20px：脱离跟随
    el.dispatchEvent(new Event('wheel'))
    geo.setTop(bottom - 20)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    // 第二格再上翻 10px（仍在 PIN_GAP 内）：不能被末尾的「回底重新跟随」拉回 pinned
    el.dispatchEvent(new Event('wheel'))
    geo.setTop(bottom - 30)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    // 用户停手超过 USER_SCROLL_TTL，流式内容继续变高触发内容 RO：不得拽回底部
    clock += 1000
    geo.grow(400)
    fireResize()
    await nextTick()
    expect(geo.getTop()).toBe(bottom - 30)
    expect(hasBackToBottom(wrapper)).toBe(true)

    nowSpy.mockRestore()
    wrapper.unmount()
  })

  it('用户慢速上滚（单帧不足 1px）不会被立刻拽回底部', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    const bottom = geo.getTop()

    // 触控板惯性：每帧 0.4px，累积几帧才跨过 1px 的方向阈值
    for (let i = 1; i <= 5; i += 1) {
      el.dispatchEvent(new Event('wheel'))
      geo.setTop(geo.getTop() - 0.4)
      el.dispatchEvent(new Event('scroll'))
      await nextTick()
      expect(geo.getTop()).toBeCloseTo(bottom - 0.4 * i, 5)
    }

    wrapper.unmount()
  })

  /**
   * 拖动原生滚动条时浏览器只派发 pointerdown + scroll（无 wheel / touchmove /
   * keydown），且 scroll 之间可能隔着几百毫秒（手停住不动）。旧实现只认
   * USER_SCROLL_TTL，把整个拖动窗口的位移当成程序化滚动压回底部——用户看到
   * 「鼠标在拖、滚动条不跟手、乱跳」。这里按真实事件序列复现。
   */
  it('拖动滚动条（只有 pointerdown + scroll）时视口始终跟随鼠标，不被压回底部', async () => {
    // 不装 fake timers（会打断组件里的轮询间隔）：只接管 Date.now 推进时钟。
    // 关键在「按住超过 USER_SCROLL_TTL 后继续拖」——拖动全程不派发 wheel，
    // 只靠 pointerdown 那一次 markUserScroll 的话，600ms 后的每一格位移都会被
    // 当成程序化滚动压回底部，正是用户看到的「鼠标在拖、滚动条乱跳」。
    let clock = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)

    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    const bottom = geo.getTop()

    el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))
    // 手指/鼠标按住不放，每 400ms 上移 20px：第 2 格起已超出意图存活期
    for (let i = 1; i <= 6; i += 1) {
      clock += 400
      geo.setTop(bottom - 20 * i)
      el.dispatchEvent(new Event('scroll'))
      await nextTick()
      expect(geo.getTop()).toBe(bottom - 20 * i)
    }

    // 上移超过 48px 后应脱离跟随（指针还在按着，不回底部）
    expect(hasBackToBottom(wrapper)).toBe(true)

    window.dispatchEvent(new PointerEvent('pointerup', { button: 0 }))
    await nextTick()
    expect(geo.getTop()).toBe(bottom - 120)

    nowSpy.mockRestore()
    wrapper.unmount()
  })

  it('无 wheel / pointerdown，纯 scroll 上移也立即脱离跟随，不被压回底部', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    const bottom = geo.getTop()

    // 原生滚动条拖拽只产生 scroll：没有 wheel、没有 pointerdown
    geo.setTop(bottom - 120)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)
    expect(geo.getTop()).toBe(bottom - 120)

    // 流式内容继续长高触发内容 RO：保持用户位置，不拽回底部
    geo.grow(400)
    fireResize()
    await nextTick()
    expect(geo.getTop()).toBe(bottom - 120)
    expect(hasBackToBottom(wrapper)).toBe(true)

    wrapper.unmount()
  })

  it('无 wheel / pointerdown，向下滚回距底 48px 内重新跟随并保持贴底', async () => {
    let clock = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const wrapper = mountPane(makeSession())
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    const bottom = geo.getTop()

    // 先脱离跟随
    geo.setTop(bottom - 200)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    // 向下拖回距底 30px（PIN_GAP=48 内）：重新跟随
    geo.setTop(bottom - 30)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(false)

    // 刚滚过（120ms 抑制窗口外）内容长高：内容 RO 补滚，保持贴底
    clock += 200
    geo.grow(400)
    fireResize()
    await nextTick()
    expect(geo.getHeight() - geo.getTop() - 500).toBeLessThanOrEqual(1)
    expect(hasBackToBottom(wrapper)).toBe(false)

    nowSpy.mockRestore()
    wrapper.unmount()
  })

  it('切换会话时复位跟随状态，新会话直接停在最新行', async () => {
    // 切会话走「宿主持有的响应式引用 → 传给同一个组件实例」，与 index.vue 里
    // activeSession 的下发方式一致。这里不用 wrapper.setProps()：实测它换不掉
    // 本组件的 session 对象 prop（子组件的 $props 与 watcher 都不动，同仓库其他
    // 组件却正常），断言会一直绿在「没切过」的状态上——那等于没测。
    const current = shallowRef(makeSession())
    const Parent = defineComponent({
      setup: () => () => h(TranscriptPane as never, { session: current.value as never }),
    })
    const wrapper = mount(Parent, {
      global: { plugins: [ElementPlus, i18n] },
      attachTo: document.body,
    })
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    el.dispatchEvent(new Event('wheel'))
    geo.setTop(700)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    current.value = makeSession()
    // 三拍：watcher 自己排一次 nextTick，scrollToBottom 内部还要等一拍
    // （等 DOM 与占位更新后落笔）。旧实现靠挂载时排队的陈旧贴底回调抢跑，
    // 两拍也能绿；那个回调现在会被「已脱离跟随」拦下。
    await nextTick()
    await nextTick()
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(false)
    // 主动滚到底，不依赖 ResizeObserver 恰好触发（新旧会话高度相同时它不会触发）
    expect(geo.getTop()).toBe(geo.getBottom())

    wrapper.unmount()
  })

  it('新消息不重置「完整渲染」，切回虚拟化时保留阅读位置', async () => {
    const session = makeSession()
    const push = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        const n = session.state.messages.length
        session.state.messages.push({
          id: `m-${n}`,
          role: 'assistant',
          text: '回答',
          thinking: '',
          tools: [],
          streaming: false,
          timestamp: 0,
        })
      }
    }
    push(130)
    const wrapper = mountPane(session)
    await nextTick()

    const el = wrapper.find('.message-list').element as HTMLElement
    const geo = fakeScroll(el, 500)
    geo.grow(2000)
    geo.scrollToBottom()
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    // 用户上翻一屏：脱离跟随
    el.dispatchEvent(new Event('wheel'))
    geo.setTop(700)
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(hasBackToBottom(wrapper)).toBe(true)

    const toggle = wrapper.find('.transcript-render-mode')
    await toggle.trigger('click')
    await nextTick()
    expect(toggle.attributes('aria-pressed')).toBe('true')

    // 新消息到达：用户的「完整渲染」选择不能被行数 watch 重置
    push(1)
    await nextTick()
    expect(wrapper.find('.transcript-render-mode').attributes('aria-pressed')).toBe('true')

    // 关掉完整渲染：停在用户正在读的位置，不强制拽回底部
    await wrapper.find('.transcript-render-mode').trigger('click')
    await nextTick()
    expect(geo.getTop()).toBe(700)

    wrapper.unmount()
  })

  it('重挂载的已渲染行真实变矮：缓存行高跟着更新（不因 fresh 永不清而卡在旧高度）', async () => {
    // 渲染器是动态 import 的懒加载 chunk，冷启动要十几秒；先暖起来再挂载。
    await renderMarkdown('warmup')
    const session = makeSession()
    for (let i = 0; i < 125; i += 1) {
      session.state.messages.push({
        id: `m-${i}`,
        role: 'assistant',
        text: `回答${i}`,
        thinking: '',
        tools: [],
        streaming: false,
        timestamp: 0,
      })
    }
    // 尾行首次测量 300px；重挂载前模拟列宽变宽，真实高度只剩 60px。
    const heights = new Map<number, number>([[124, 300]])
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const match = this.classList.contains('assistant-row') ? /回答(\d+)/.exec(this.textContent ?? '') : null
      const height = match ? (heights.get(Number(match[1])) ?? 100) : 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: height, right: 0, width: 0, height, toJSON: () => ({}) } as DOMRect
    })
    let rafId = 0
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
      rafId += 1
      rafCallbacks.set(rafId, cb)
      return rafId
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
      rafCallbacks.delete(id)
    })
    const flushFrame = async (): Promise<void> => {
      await nextTick()
      const pending = [...rafCallbacks.values()]
      rafCallbacks.clear()
      for (const cb of pending) cb(0)
      await nextTick()
    }
    const settleFrames = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) await flushFrame()
    }
    const wrapper = mountPane(session)
    const waitMountedMarkdown = async (needle: string): Promise<void> => {
      for (let i = 0; i < 50; i += 1) {
        await flushPromises()
        const rows = [...document.querySelectorAll<HTMLElement>('.assistant-row')]
        const target = rows.find((row) => (row.textContent ?? '').includes(needle))
        if (target && rows.every((row) => (row.querySelector('.message-markdown-body')?.childElementCount ?? 0) > 0)) {
          return
        }
      }
      throw new Error(`markdown 未渲染：${needle}`)
    }
    const bottomSpacer = (): number => {
      const spacers = wrapper.findAll('.message-spacer')
      return Number.parseFloat((spacers[1]?.element as HTMLElement | undefined)?.style.height ?? '') || 0
    }
    try {
      await waitMountedMarkdown('回答124')
      const el = wrapper.find('.message-list').element as HTMLElement
      fireResize()
      await settleFrames()

      // 125 行实测后总高约 14700（124×116 + 316），视口 300，底部 scrollTop=14700。
      const geo = fakeScroll(el, 300)
      geo.grow(14700)
      const scrollToTopWindow = async (): Promise<number> => {
        el.dispatchEvent(new Event('wheel'))
        geo.setTop(0)
        el.dispatchEvent(new Event('scroll'))
        await settleFrames()
        await waitMountedMarkdown('回答0')
        fireResize()
        await settleFrames()
        return bottomSpacer()
      }
      const scrollToBottomWindow = async (): Promise<void> => {
        await wrapper.find('.float-tools .float-btn--bottom').trigger('click')
        await settleFrames()
        await waitMountedMarkdown('回答124')
        fireResize()
        await settleFrames()
      }

      geo.scrollToBottom()
      el.dispatchEvent(new Event('scroll'))
      await settleFrames()
      const before = await scrollToTopWindow()

      heights.set(124, 60)
      await scrollToBottomWindow()
      const after = await scrollToTopWindow()
      expect(before).toBeGreaterThan(0)
      expect(after).toBe(before - 240)
    } finally {
      wrapper.unmount()
      rectSpy.mockRestore()
    }
  })
})

describe('消息流排版与 ZCode 的对齐口径', () => {
  const read = (file: string) => readFileSync(resolve(process.cwd(), file), 'utf8')

  it('正文 14px + 1.75 行高 + 字距，块级元素留白按 ZCode 的 mt-6/mb-4 与 my-4', () => {
    const md = read('src/views/workbench/components/MessageMarkdown.vue')

    expect(md).toMatch(/\.message-markdown\s*\{[^}]*font-size:\s*\$fs-md;/)
    expect(md).toMatch(/\.message-markdown\s*\{[^}]*line-height:\s*1\.75;/)
    expect(md).toMatch(/\.message-markdown\s*\{[^}]*letter-spacing:\s*0\.025em;/)
    // 标题 24/16（ZCode mt-6 mb-4）、代码块与引用 16（my-4）
    expect(md).toMatch(/:deep\(blockquote\)\s*\{\s*margin:\s*0 0 \$space-4;/)
    expect(md).toMatch(/:deep\(pre\)\s*\{\s*margin:\s*0 0 \$space-4;/)
    expect(md).toContain('margin: $space-6 0 $space-4;')
  })

  it('用户提问与助手正文同号，避免连读时尺寸跳档', () => {
    const row = read('src/views/workbench/components/MessageRow.vue')

    expect(row).toMatch(/\.user-text\s*\{[^}]*font-size:\s*\$fs-md;/)
  })
})
