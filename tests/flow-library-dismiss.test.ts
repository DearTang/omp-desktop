/**
 * 编辑器里的「移出流程库」在用户取消确认时不能关闭编辑器。
 *
 * 修前 onEditorDismiss 无条件把 editorOpen 置 false：点「取消」后编辑器也被关掉，
 * 用户刚编辑的内容连同对话框一起消失。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import * as commands from '@/api/omp/commands'
import type { CapabilitiesSnapshot } from '@/api/omp/types'
import * as myui from '@/components/MyUI'
import { MyDialog } from '@/components/MyUI'
import FlowLibraryDialog from '@/views/workbench/components/FlowLibraryDialog.vue'
import FlowEditorDialog from '@/views/workbench/components/FlowEditorDialog.vue'
import { workflowCenterFocus, workflowCenterOpen } from '@/services/omp/workflow-center'

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof commands>()
  return {
    ...actual,
    listCapabilities: vi.fn(),
    listSavedWorkflows: vi.fn(),
    listSessionPrompts: vi.fn(),
    listWorkflowScriptRuns: vi.fn(),
    readCapabilityFile: vi.fn(),
    skillListFiles: vi.fn(),
    saveSkill: vi.fn(),
    deleteSkill: vi.fn(),
    deleteResource: vi.fn(),
  }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof myui>()
  return { ...actual, confirmDialog: vi.fn() }
})

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

// MyDialog 挂到 body（teleport），按钮在 body 里按文本找
function clickButton(label: string): void {
  const button = [...document.querySelectorAll('button')].find(
    (element) => element.textContent?.replace(/\s+/g, ' ').trim() === label,
  )
  if (!button) throw new Error(`找不到按钮：${label}`)
  button.click()
}

const SNAPSHOT: CapabilitiesSnapshot = {
  subagents: [],
  mcpServers: [],
  skills: [
    {
      name: 'demo',
      description: '演示',
      dir: 'F:/proj/.omp/skills/demo',
      source: 'user',
      disabled: false,
      hidden: false,
      mtimeMs: 1,
    },
  ],
  commands: [],
  hooks: [],
  tools: [],
  pluginSkillSummaries: {},
  agentDir: '',
  userMcpPath: '',
}

describe('FlowLibraryDialog · 工作流条目跳转', () => {
  beforeEach(() => {
    workflowCenterOpen.value = false
    workflowCenterFocus.value = ''
  })

  it('点「编辑」打开工作流中心并定位该工作流，不再误提示定时任务', async () => {
    vi.mocked(commands.listCapabilities).mockResolvedValue({ ...SNAPSHOT, skills: [] })
    vi.mocked(commands.listSavedWorkflows).mockResolvedValue([
      {
        id: 'wf-demo',
        scope: 'project',
        name: '演示工作流',
        description: '',
        source: 'project',
        path: 'F:/proj/.pi/workflows/saved/wf-demo.json',
        readable: true,
        definition: { schemaVersion: 1, name: '演示工作流', steps: [] },
      },
    ])
    vi.mocked(commands.listSessionPrompts).mockResolvedValue([])
    vi.mocked(commands.listWorkflowScriptRuns).mockResolvedValue([])

    const wrapper = mount(FlowLibraryDialog, {
      props: { modelValue: true, workspace: 'F:/proj' },
      global: { plugins: [createPinia(), i18n, ElementPlus] },
    })
    await flushPromises()

    clickButton(i18n.global.t('omp.flowEdit'))
    await flushPromises()

    // 修前走 else 分支只弹「定时任务请…」，工作流中心根本没打开
    expect(workflowCenterOpen.value).toBe(true)
    expect(workflowCenterFocus.value).toBe('wf-demo')
    wrapper.unmount()
  })
})

describe('FlowLibraryDialog · 取消移出不关编辑器', () => {
  it('confirmDialog 返回 false 时编辑器保持打开', async () => {
    vi.mocked(commands.listCapabilities).mockResolvedValue(SNAPSHOT)
    vi.mocked(commands.listSavedWorkflows).mockResolvedValue([])
    vi.mocked(commands.listSessionPrompts).mockResolvedValue([])
    vi.mocked(commands.listWorkflowScriptRuns).mockResolvedValue([])
    vi.mocked(commands.readCapabilityFile).mockResolvedValue('---\nname: demo\n---\n\n正文')
    vi.mocked(commands.skillListFiles).mockResolvedValue({ dir: SNAPSHOT.skills[0].dir, files: [], backups: [] })
    vi.mocked(myui.confirmDialog).mockResolvedValue(false)

    const wrapper = mount(FlowLibraryDialog, {
      props: { modelValue: true, workspace: 'F:/proj' },
      global: { plugins: [createPinia(), i18n, ElementPlus] },
    })
    await flushPromises()
    // hide-footer 去掉了默认按钮：dismissable 再不传（MyDialog 默认 false），
    // 遮罩 / ESC / × 三条关闭路径全失效，流程库就关不掉了
    expect(wrapper.findComponent(MyDialog).props('dismissable')).toBe(true)

    // 打开已有条目的编辑器（编辑态才有「移出流程库」）
    clickButton(i18n.global.t('omp.flowEdit'))
    await flushPromises()

    const editor = wrapper.findComponent(FlowEditorDialog)
    expect(editor.props('modelValue')).toBe(true)

    clickButton(i18n.global.t('omp.flowRemove'))
    await flushPromises()

    // 确认真的走到了确认框（否则「编辑器还开着」只是没触发，不是取消后保持）
    expect(myui.confirmDialog).toHaveBeenCalledTimes(1)
    // 修前这里已被置 false，编辑器消失
    expect(wrapper.findComponent(FlowEditorDialog).props('modelValue')).toBe(true)
  })
})
