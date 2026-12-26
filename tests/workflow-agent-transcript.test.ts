import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref, type Ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import AgentDetailPanel from '@/views/workbench/components/AgentDetailPanel.vue'
import { useWorkbenchPanels } from '@/views/workbench/components/use-workbench-panels'
import { useWorkflowTranscript } from '@/views/workbench/components/use-subagent-transcript'
import { useSessionUi } from '@/views/workbench/components/session-ui-state'
import type { AgentRun } from '@/views/workbench/components/task-hud'
import type { OmpSession } from '@/services/omp/rpc-client'

const getSessionHistoryPageMock = vi.hoisted(() => vi.fn())
vi.mock('@/api/omp/commands', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/api/omp/commands')
  return { ...actual, getSessionHistoryPage: getSessionHistoryPageMock }
})

setupMyUII18n(i18n)

function page(messages: unknown[]) {
  return { messages, hasMore: false, totalMessages: messages.length, warnings: [] }
}

const rawMessages = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: '实现登录' }] },
  { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '开始改代码' }] },
]

function workflowAgent(sessionFile: string): AgentRun {
  return {
    id: 'wf:r1:2',
    label: 'Implement',
    status: 'running',
    state: 'running',
    prompt: '实现登录',
    output: '',
    background: true,
    source: 'workflow',
    workflowAgentId: '2',
    sessionFile,
  }
}

describe('工作流子智能体转录', () => {
  it('按 sessionFile 读本地会话尾页，运行中轮询、终态停轮询', async () => {
    getSessionHistoryPageMock.mockResolvedValue(page(rawMessages))
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const file = ref('C:/sessions/a.jsonl')
    const running = ref(true)
    const Harness = defineComponent({
      setup() {
        const transcript = useWorkflowTranscript(file, running)
        return () => h('pre', transcript.messages.value.map((message) => message.text).join('|'))
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()

    expect(getSessionHistoryPageMock).toHaveBeenCalledWith('C:/sessions/a.jsonl')
    expect(wrapper.text()).toContain('实现登录')
    expect(wrapper.text()).toContain('开始改代码')
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    const tick = setIntervalSpy.mock.calls.at(-1)?.[0] as () => void
    tick()
    await flushPromises()
    expect(getSessionHistoryPageMock).toHaveBeenCalledTimes(2)

    running.value = false
    await flushPromises()
    expect(getSessionHistoryPageMock).toHaveBeenCalledTimes(3)
    expect(clearIntervalSpy).toHaveBeenCalled()

    file.value = 'C:/sessions/b.jsonl'
    await flushPromises()
    expect(getSessionHistoryPageMock).toHaveBeenLastCalledWith('C:/sessions/b.jsonl')
    wrapper.unmount()
    setIntervalSpy.mockRestore()
    clearIntervalSpy.mockRestore()
  })

  it('读取失败时错误可见，不清空既有转录前不报错态', async () => {
    getSessionHistoryPageMock.mockRejectedValue(new Error('会话文件不在允许的目录内'))
    const file = ref('C:/not-allowed.jsonl')
    const running = ref(false)
    const Harness = defineComponent({
      setup() {
        const transcript = useWorkflowTranscript(file, running)
        return () => h('pre', transcript.error.value)
      },
    })
    const wrapper = mount(Harness)
    await flushPromises()
    expect(wrapper.text()).toContain('会话文件不在允许的目录内')
    wrapper.unmount()
  })

  it('详情面板对工作流智能体按 sessionFile 渲染转录（无会话也能看）', async () => {
    getSessionHistoryPageMock.mockResolvedValue(page(rawMessages))
    const wrapper = mount(AgentDetailPanel, {
      props: { agent: workflowAgent('C:/sessions/wf.jsonl'), session: null },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()
    expect(wrapper.find('.agent-transcript').text()).toContain('实现登录')
    await vi.waitFor(() => {
      expect(wrapper.find('.agent-transcript').text()).toContain('开始改代码')
    })
    wrapper.unmount()
  })

  it('点击工作流智能体：有 sessionFile 开右侧详情，无 sessionFile 聚焦进度卡', () => {
    const run = {
      runId: 'r1',
      name: 'dev-squad',
      status: 'running',
      agentCount: 2,
      runningCount: 2,
      doneCount: 0,
      errorCount: 0,
      updatedAt: Date.now(),
      agents: [
        { id: '1', label: 'Intake', status: 'running', sessionFile: 'C:/sessions/intake.jsonl' },
        { id: '2', label: 'Old', status: 'running' },
      ],
    }
    const session = {
      tabId: 'tab-wf',
      processStartedAt: Date.now() - 1000,
      isDisposed: false,
      state: {
        messages: [],
        todos: [],
        subagents: [],
        workflowRuns: [run],
        status: { exitCode: null, sessionName: 'wf' },
      },
    } as unknown as OmpSession
    const tabId = 'tab-wf-routing'
    const sessionUi = useSessionUi(() => tabId)
    const activeSessionRef = ref(session) as unknown as Ref<OmpSession | null>
    let panels: ReturnType<typeof useWorkbenchPanels> | undefined
    const Host = defineComponent({
      setup() {
        panels = useWorkbenchPanels({
          activeSession: activeSessionRef,
          activeTask: ref(null),
          sessionUi,
          settings: { sideWindowSplit: 40, sessionInfoBarExpanded: false } as never,
          welcomeRemote: ref(false),
          t: ((key: string) => key) as never,
        })
        return () => h('div')
      },
    })
    const wrapper = mount(Host)
    panels!.openAgentTab('wf:r1:1')
    expect(sessionUi.value.focusedAgentId).toBe('wf:r1:1')
    expect(sessionUi.value.sideTab).toBe('agents')
    expect(sessionUi.value.focusedWorkflowAgentId).toBe('')

    panels!.openAgentTab('wf:r1:2')
    expect(sessionUi.value.focusedAgentId).toBe('')
    expect(sessionUi.value.focusedWorkflowAgentId).toBe('2')
    expect(sessionUi.value.focusedWorkflowAgentTick).toBe(1)
    wrapper.unmount()
  })
})
