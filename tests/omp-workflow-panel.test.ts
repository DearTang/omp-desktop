import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia, setActivePinia } from 'pinia'
import WorkflowPanel from '@/views/workbench/components/WorkflowPanel.vue'
import { i18n } from '@/languages'
import { workflowCenterFocus } from '@/services/omp/workflow-center'
import type { WorkflowRunDetail, WorkflowSavedEntry } from '@/api/omp/types'

const mocks = vi.hoisted(() => ({
  listSavedWorkflows: vi.fn(),
  listWorkflowRuns: vi.fn(),
  getWorkflowRun: vi.fn(),
  getSavedWorkflow: vi.fn(),
  saveWorkflow: vi.fn(),
  deleteWorkflow: vi.fn(),
  writeWorkflowPendingScript: vi.fn(),
  sendAgentInput: vi.fn(),
  // 脚本运行列表与产物导出：测试里不能走真实命令桥（会 reject，整个 refresh 中断）
  listWorkflowScriptRuns: vi.fn(),
  exportWorkflowScriptArtifacts: vi.fn(),
  stopWorkflow: vi.fn(),
  resumeWorkflow: vi.fn(),
  openInApp: vi.fn(),
  workflowCapabilities: vi.fn(),
  listenChannel: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, ...mocks }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return { ...actual, listenChannel: mocks.listenChannel, canInvokeCommands: () => true }
})

setupMyUII18n(i18n)
// 顺序约束：必须先卸载组件、再清空 body（afterEach 逆序执行，后注册的先跑），
// 所以清空钩子要注册在 enableAutoUnmount 之前。myui v1.47.x 的弹层基于 Reka Portal，
// 传送内容以 Fragment 直接落在 body；先清空再卸载会让 Vue 的 removeFragment 拿到
// 已脱离 DOM 的锚点而抛错（Cannot read properties of null (reading 'nextSibling')）。
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

const saved: WorkflowSavedEntry = {
  id: 'review',
  name: 'Review',
  description: 'Review the workspace',
  scope: 'project',
  source: 'project',
  path: 'F:/demo/.omp/workflows/review.json',
  readable: true,
  definition: {
    id: 'review',
    schemaVersion: 1,
    name: 'Review',
    description: 'Review the workspace',
    parameters: { focus: { type: 'string', required: true, default: 'src' } },
    steps: [
      { id: 'inspect', name: 'Inspect', kind: 'agent', prompt: 'Inspect {{focus}}' },
      { id: 'report', name: 'Report', kind: 'report', dependsOn: ['inspect'] },
    ],
  },
}

const run: WorkflowRunDetail = {
  schemaVersion: 1,
  runId: 'run-1',
  definitionId: 'review',
  cwd: 'F:/demo',
  status: 'completed',
  createdAt: 1,
  updatedAt: 2,
  sequence: 4,
  generation: 1,
  definition: saved.definition,
  args: { focus: 'src' },
  runtimeOptions: { excludedTools: [] },
  steps: [
    { id: 'inspect', kind: 'agent', status: 'completed', dependsOn: [], output: { ok: true }, attempts: 1, actorId: 'actor-1' },
    { id: 'report', kind: 'report', status: 'completed', dependsOn: ['inspect'], output: 'done', attempts: 0 },
  ],
  reports: [{ stepId: 'report', content: 'done' }],
  artifacts: [],
  questions: [],
}

beforeEach(() => {
  setActivePinia(createPinia())
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.workflowCapabilities.mockResolvedValue({ version: 1, features: ['dag', 'typed-actor'], maxConcurrency: 4, formats: ['json'] })
  mocks.listenChannel.mockResolvedValue(() => undefined)
  mocks.listSavedWorkflows.mockResolvedValue([saved])
  mocks.listWorkflowRuns.mockResolvedValue([run])
  mocks.getWorkflowRun.mockResolvedValue(run)
  mocks.listWorkflowScriptRuns.mockResolvedValue([])
  mocks.exportWorkflowScriptArtifacts.mockResolvedValue([])
  mocks.writeWorkflowPendingScript.mockResolvedValue('F:/demo/.omp/workflows/pending/wf-review.mjs')
  mocks.sendAgentInput.mockResolvedValue(undefined)
  workflowCenterFocus.value = ''
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

describe('WorkflowPanel', () => {
  it('加载保存定义和运行详情，运行列表只通过详情命令补齐', async () => {
    const wrapper = mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    expect(mocks.listSavedWorkflows).toHaveBeenCalledWith('F:/demo')
    expect(mocks.listWorkflowRuns).toHaveBeenCalledWith('F:/demo')
    expect(mocks.getWorkflowRun).toHaveBeenCalledWith('F:/demo', 'run-1')
    expect(document.body.textContent).toContain('Review')
    expect(document.body.textContent).toContain('Inspect')

    const tabs = document.querySelectorAll<HTMLButtonElement>('.workflow-tabs button')
    tabs[1]!.click()
    await flushPromises()
    expect(document.body.textContent).toContain('run-1')
    expect(document.body.textContent).toContain('done')
  })

  it('没有工作区时不调用后端并显示明确空态', async () => {
    const wrapper = mount(WorkflowPanel, {
      props: { modelValue: true, workspace: '' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    expect(mocks.listSavedWorkflows).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('请先选择项目')
  })

  it('可选结构化参数留空时不把空字符串转换成 0 或非法 JSON', async () => {
    const optional: WorkflowSavedEntry = {
      ...saved,
      definition: {
        ...saved.definition,
        parameters: {
          count: { type: 'number' },
          payload: { type: 'object' },
          enabled: { type: 'boolean' },
        },
      },
    }
    mocks.listSavedWorkflows.mockResolvedValue([optional])
    mocks.listWorkflowRuns.mockResolvedValue([])
    mocks.getWorkflowRun.mockResolvedValue(run)
    const wrapper = mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo', sessionTabId: 'tab-1' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    const runButtons = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
      (button) => button.textContent?.trim() === '运行',
    )
    runButtons[0]?.click()
    await flushPromises()
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter((button) => button.textContent?.trim() === '运行')
      .at(-1)
    confirm?.click()
    await flushPromises()

    // 运行入口已换成脚本引擎：DAG 编译成脚本后经当前会话下发。
    // 留空的数字/对象参数不出现（不转成 0 / null / 非法 JSON）；布尔取默认 false
    expect(mocks.sendAgentInput).toHaveBeenCalledWith(
      'tab-1',
      '/workflows exec F:/demo/.omp/workflows/pending/wf-review.mjs {"enabled":false}',
    )
  })

  it('布尔参数只接受明确的 true 或 false', async () => {
    const optionalBoolean: WorkflowSavedEntry = {
      ...saved,
      definition: {
        ...saved.definition,
        parameters: { enabled: { type: 'boolean' } },
      },
    }
    mocks.listSavedWorkflows.mockResolvedValue([optionalBoolean])
    mocks.listWorkflowRuns.mockResolvedValue([])
    const wrapper = mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo', sessionTabId: 'tab-1' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    ;[...document.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '运行')
      ?.click()
    await flushPromises()
    const label = [...document.querySelectorAll<HTMLElement>('.workflow-editor label')].find((item) =>
      item.textContent?.includes('enabled'),
    )
    const input = label?.querySelector('input')
    expect(input).toBeTruthy()
    input!.value = 'yes'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    ;[...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter((button) => button.textContent?.trim() === '运行')
      .at(-1)
      ?.click()
    await flushPromises()

    expect(mocks.sendAgentInput).not.toHaveBeenCalled()
  })

  it('点击编辑打开编辑器并带上已保存的步骤', async () => {
    mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    ;[...document.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '编辑')
      ?.click()
    await flushPromises()

    const editor = document.querySelector<HTMLElement>('.workflow-editor')
    expect(editor).toBeTruthy()
    const nameInput = editor!.querySelector<HTMLInputElement>('label input')
    expect(nameInput?.value).toBe('Review')
    expect(editor!.textContent).toContain('inspect')
  })

  it('切换工作区时立即清空上一项目的运行详情', async () => {
    const wrapper = mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    const tabs = document.querySelectorAll<HTMLButtonElement>('.workflow-tabs button')
    tabs[1]?.click()
    await flushPromises()
    expect(document.body.textContent).toContain('run-1')

    mocks.listSavedWorkflows.mockResolvedValue([])
    mocks.listWorkflowRuns.mockResolvedValue([])
    await wrapper.setProps({ workspace: 'F:/other' })
    await flushPromises()

    expect(document.body.textContent).not.toContain('run-1')
    expect(document.body.textContent).not.toContain('done')
  })

  it('快速关闭再打开时释放两次异步事件订阅', async () => {
    const first = deferred<() => void>()
    const second = deferred<() => void>()
    const offFirst = vi.fn()
    const offSecond = vi.fn()
    mocks.listenChannel.mockReset().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const wrapper = mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await wrapper.setProps({ modelValue: false })
    await wrapper.setProps({ modelValue: true })
    second.resolve(offSecond)
    await flushPromises()
    first.resolve(offFirst)
    await flushPromises()

    await wrapper.setProps({ modelValue: false })
    expect(offFirst).toHaveBeenCalledTimes(1)
    expect(offSecond).toHaveBeenCalledTimes(1)
  })

  it('带工作流名打开时落到运行记录页并选中其最近一次脚本运行，不显示空态', async () => {
    workflowCenterFocus.value = 'probe_one'
    mocks.listSavedWorkflows.mockResolvedValue([])
    mocks.listWorkflowRuns.mockResolvedValue([])
    mocks.listWorkflowScriptRuns.mockResolvedValue([
      { runId: 's-old', workflowName: 'probe_one', status: 'completed', updatedAt: '2026-11-01T00:00:00Z' },
      { runId: 's-new', workflowName: 'probe_one', status: 'completed', updatedAt: '2026-11-28T00:00:00Z' },
      { runId: 's-other', workflowName: 'exec_probe', status: 'completed', updatedAt: '2026-11-29T00:00:00Z' },
    ])
    mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    // 此前停在空的「工作流」页并显示「还没有工作流」，看着像什么都没有
    const tabs = document.querySelectorAll<HTMLButtonElement>('.workflow-tabs button')
    expect(tabs[1]?.classList.contains('active')).toBe(true)
    expect(document.body.textContent).not.toContain('还没有工作流')
    expect(document.body.textContent).toContain('probe_one')
    expect(document.body.textContent).toContain('s-new')
    expect(document.body.textContent).not.toContain('s-old')
    // 一次性：名字被读走，下次从侧栏打开回到「工作流」页
    expect(workflowCenterFocus.value).toBe('')
  })

  it('只有脚本运行记录时不显示空态', async () => {
    mocks.listSavedWorkflows.mockResolvedValue([])
    mocks.listWorkflowRuns.mockResolvedValue([])
    mocks.listWorkflowScriptRuns.mockResolvedValue([
      { runId: 's-1', workflowName: 'probe_one', status: 'completed', updatedAt: '2026-11-28T00:00:00Z' },
    ])
    mount(WorkflowPanel, {
      props: { modelValue: true, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    expect(document.body.textContent).not.toContain('还没有工作流')
  })
})
