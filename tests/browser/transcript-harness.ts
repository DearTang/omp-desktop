// 消息流回归夹具：直接挂载 TranscriptPane，用长消息列表验证虚拟滚动 / 贴底跟随。
// 只在 Playwright 用例里访问 /tests/browser/transcript-harness.html；不进生产构建。
import { createApp, h, reactive, ref } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'

import '@/styles/reset.scss'
import 'element-plus/theme-chalk/dark/css-vars.css'
import 'myui/styles'
import 'myui/element-theme'
import '@/styles/tokens.scss'
import '@/styles/element-theme.scss'
import '@/styles/utilities.scss'
import '@/styles/prose-baseline.scss'

import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { i18n } from '@/languages'
import { createTranscriptState, type ChatMessage, type ToolCallView } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n as never)

const state = reactive(createTranscriptState())
state.status.streaming = true
state.status.sessionId = 'harness-session'
state.status.sessionName = 'harness'
state.status.tokensPerSecond = 40
state.status.contextTokens = 120_000
state.status.contextWindow = 200_000

const longText = (n: number): string =>
  Array.from({ length: n }, (_, i) => `第 ${i + 1} 行：这是一段用于制造行高差异的正文，包含 \`inline code\` 与中文换行行为。`).join('\n\n')

function tool(i: number, running: boolean): ToolCallView {
  return {
    id: `tool-${i}`,
    name: 'bash',
    argsText: JSON.stringify({ command: `pnpm vitest run tests/case-${i}.test.ts 2>&1 | tail -30`, timeout: 300 }, null, 2),
    output: running ? '' : `RUN v5.0.5\n\nTest Files  ${i} passed\nTests  ${i * 3} passed\nDuration ${i * 0.7}s`,
    status: running ? 'running' : 'success',
    durationMs: running ? undefined : 1200 + i,
    startedAt: running ? Date.now() - 52_000 : undefined,
    lastActivityAt: running ? Date.now() : undefined,
  }
}

function assistant(i: number, running = false): ChatMessage {
  return {
    id: `a${i}`,
    role: 'assistant',
    text: longText(i % 7 === 0 ? 30 : 2 + (i % 5)),
    thinking: '',
    tools: i % 3 === 0 ? [tool(i, running)] : [],
    streaming: running,
    timestamp: Date.now() - (200 - i) * 1000,
    completedAt: running ? undefined : Date.now() - (200 - i) * 900,
  }
}

// 超过虚拟滚动阈值 120，且行高差异显著
for (let i = 0; i < 110; i += 1) {
  state.messages.push({ id: `u${i}`, role: 'user', text: `第 ${i} 个问题：检查这一批会话滚动与渲染是否稳定。`, thinking: '', tools: [], streaming: false, timestamp: Date.now() })
  state.messages.push(assistant(i))
}
state.messages.push({ id: 'u-live', role: 'user', text: '继续', thinking: '', tools: [], streaming: false, timestamp: Date.now() })
state.messages.push(assistant(110, true))

const session = {
  tabId: 'harness',
  state,
  cwd: 'F:/personalProject/ompDesktop',
  isReady: true,
  isDisposed: false,
  historyProgress: ref({ loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' }),
  refreshState: async () => undefined,
  refreshSessionStats: async () => undefined,
  refreshCommands: async () => undefined,
  loadFullHistory: async () => undefined,
  renameSession: async () => undefined,
} as unknown as OmpSession

// 流式期间的两路持续变化：状态读数每秒更新、末尾正文每 250ms 增长
window.setInterval(() => {
  state.status.tokensPerSecond = 30 + Math.round(Math.random() * 30)
  state.status.contextTokens = Math.min(199_000, state.status.contextTokens + 120)
}, 1000)
window.setInterval(() => {
  const last = state.messages[state.messages.length - 1]
  if (last && last.role === 'assistant') last.text += `\n\n增量 ${Date.now() % 1000}`
}, 250)

const app = createApp({
  render: () =>
    h('div', { style: 'height:100vh;padding:12px;box-sizing:border-box;background:var(--bg-base);' }, [
      h('div', { style: 'height:100%;display:flex;flex-direction:column;min-height:0;' }, [h(TranscriptPane, { session })]),
    ]),
})

app.use(createPinia()).use(i18n).use(ElementPlus)
app.mount('#app')

// 探针字段：window 上没有它们，无法类型收窄——只有这一处写入，用局部别名标注用途。
const harnessWindow = window as unknown as { __roErrors: string[] }
harnessWindow.__roErrors = []
window.addEventListener('error', (event) => {
  harnessWindow.__roErrors.push(String(event.message ?? ''))
})
