/**
 * 切会话的渲染归属：消息流是单实例随 activeSession 换 props（index.vue 只挂一份），
 * 而历史消息 id 由 mergeHistoryPage 合成 `hist-<序号>`——两个会话必然重名。
 *
 * 回归背景（2026-10-21 用户反馈）：打开着会话 A，切到一个**还在加载**的会话 B 时，
 * 输出窗口仍显示 A 的内容。三处成因，各一条用例：
 * 1. 行的 key 只按 message.id，跨会话复用组件实例；
 * 2. MessageMarkdown 的异步渲染晚到，覆盖了新会话正文；
 * 3. 消息为空且历史未就绪时显示「发送第一条消息开始会话」，把「加载中」说成「空会话」。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { defineComponent, h, reactive, ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { createTranscriptState, type ChatMessage } from '@/services/omp/transcript'

setupMyUII18n(i18n)

interface PaneSession {
  tabId: string
  isReady: boolean
  state: ReturnType<typeof createTranscriptState>
  historyProgress: Ref<HistoryProgress>
  loadFullHistory: () => Promise<void>
  refreshState: () => Promise<void>
  refreshSessionStats: () => Promise<void>
  renameSession: () => Promise<void>
  abort: () => Promise<void>
  compact: () => Promise<void>
}

interface HistoryProgress {
  loading: boolean
  loaded: number
  total: number
  retained: number
  truncated: boolean
  error: string
}

const message = (id: string, text: string): ChatMessage => ({
  id,
  role: 'assistant',
  text,
  thinking: '',
  tools: [],
  streaming: false,
})

function makeSession(options: {
  tabId: string
  texts?: string[]
  loading?: boolean
  ready?: boolean
}): PaneSession {
  const state = reactive(createTranscriptState())
  state.messages = (options.texts ?? []).map((text, index) => message(`hist-${index}`, text))
  return {
    tabId: options.tabId,
    isReady: options.ready ?? true,
    state,
    historyProgress: ref<HistoryProgress>({
      loading: options.loading ?? false,
      loaded: 0,
      total: 12,
      retained: state.messages.length,
      truncated: false,
      error: '',
    }),
    loadFullHistory: async () => undefined,
    refreshState: async () => undefined,
    refreshSessionStats: async () => undefined,
    renameSession: async () => undefined,
    abort: async () => undefined,
    compact: async () => undefined,
  }
}

/**
 * 宿主用 shallowRef 下发会话：与 index.vue 的 activeSession 同一路径。
 * ref() 不行——它会把会话对象转成 reactive，`historyProgress` 这个 ref 被提前解包，
 * 组件读 `historyProgress.value` 就成了 undefined，测试绿在一个假状态上。
 */
function mountWith(current: ShallowRef<PaneSession>) {
  const Host = defineComponent({
    setup: () => () => h(TranscriptPane as never, { session: current.value as never }),
  })
  return mount(Host, { global: { plugins: [ElementPlus, i18n] }, attachTo: document.body })
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  setActivePinia(createPinia())
  document.body.innerHTML = ''
})

describe('切会话时的消息流归属', () => {
  it('同 histor-* 的旧会话正文立即消失，加载中显示进度而非空态', async () => {
    const a = makeSession({ tabId: 'tab-a', texts: ['AAA 第一条', 'AAA 第二条'] })
    const b = makeSession({ tabId: 'tab-b', loading: true })
    const current = shallowRef(a)
    const wrapper = mountWith(current)

    await vi.waitFor(() => expect(document.body.textContent).toContain('AAA 第一条'), { timeout: 5000 })

    current.value = b
    await flush()
    const text = document.body.textContent ?? ''
    expect(text, '上一个会话的正文不能残留').not.toContain('AAA 第一条')
    expect(text, '加载中不能显示「空会话」文案').not.toContain(i18n.global.t('omp.emptyTranscript'))
    expect(wrapper.find('.transcript-loading').exists(), '应显示历史加载占位').toBe(true)

    // 历史翻完且确实没有消息，才收敛到空态
    b.historyProgress.value = { ...b.historyProgress.value, loading: false }
    await flush()
    expect(wrapper.find('.transcript-loading').exists()).toBe(false)
    expect(document.body.textContent).toContain(i18n.global.t('omp.emptyTranscript'))

    wrapper.unmount()
  })

  it('超长正文的旧渲染晚到时不能覆盖新会话正文', async () => {
    // > 60_000 字符 → MessageMarkdown 防抖 400ms，A 那次渲染必然跨过切换时刻
    const huge = `AAA-HUGE-START\n\n${'A'.repeat(70_000)}`
    const a = makeSession({ tabId: 'tab-a', texts: [huge] })
    const b = makeSession({ tabId: 'tab-b', texts: ['BBB-SHORT-BODY'] })
    const current = shallowRef(a)
    const wrapper = mountWith(current)

    await flush()
    current.value = b
    // 等过 A 的防抖窗口，让那次渲染真的落地
    await new Promise((resolve) => setTimeout(resolve, 900))
    const text = document.body.textContent ?? ''
    expect(text, '旧会话的晚到渲染必须被丢弃').not.toContain('AAA-HUGE-START')
    expect(text).toContain('BBB-SHORT-BODY')

    wrapper.unmount()
  })

  it('进程冷启动（未 ready）时显示启动态而非空态', async () => {
    // isReady 在生产里是 OmpSession 的 getter（内部读 readyState 这个 ref），
    // 所以替身也要走 getter——直接写死布尔字段的话，变更不产生依赖，组件不会重算。
    const ready = ref(false)
    const starting = {
      ...makeSession({ tabId: 'tab-new' }),
      get isReady() {
        return ready.value
      },
    }
    const current = shallowRef(starting)
    const wrapper = mountWith(current)
    await flush()

    expect(wrapper.find('.transcript-loading').text()).toContain(i18n.global.t('omp.sessionStarting'))
    expect(document.body.textContent).not.toContain(i18n.global.t('omp.emptyTranscript'))

    ready.value = true
    await flush()
    expect(document.body.textContent).toContain(i18n.global.t('omp.emptyTranscript'))
    wrapper.unmount()
  })
})
