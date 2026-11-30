/**
 * 编辑 project 技能时保存到它自己的项目。
 *
 * props.workspace 是「当前打开的工作区」：用户在另一个项目里打开流程库时，
 * 修前会用它作为 save_skill 的 cwd，技能被写到错的 .omp/skills（同名覆盖）。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import * as commands from '@/api/omp/commands'
import type { FlowEntry } from '@/stores/modules/omp-flow-library'
import FlowEditorDialog from '@/views/workbench/components/FlowEditorDialog.vue'

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof commands>()
  return {
    ...actual,
    saveSkill: vi.fn(),
    skillListFiles: vi.fn(),
    readCapabilityFile: vi.fn(),
    skillRestoreBackup: vi.fn(),
    skillWriteFile: vi.fn(),
  }
})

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

const ENTRY: FlowEntry = {
  id: 'skill:F:/proj-a:demo',
  kind: 'skill',
  name: 'demo',
  title: '演示',
  description: '演示描述',
  scope: 'project',
  cwd: 'F:/proj-a',
  tags: [],
  hidden: false,
  uses: 0,
  lastUsedAt: 0,
  createdAt: 0,
  updatedAt: 0,
  source: 'adopted',
  path: 'F:/proj-a/.omp/skills/demo',
  missing: false,
  disabled: false,
}

describe('FlowEditorDialog · project 技能写回原项目', () => {
  it('保存时用 entry.cwd 而不是当前 workspace', async () => {
    vi.mocked(commands.readCapabilityFile).mockResolvedValue('---\nname: demo\n---\n\n# 正文')
    vi.mocked(commands.skillListFiles).mockResolvedValue({ dir: ENTRY.path, files: [], backups: [] })
    vi.mocked(commands.saveSkill).mockResolvedValue(undefined)

    const wrapper = mount(FlowEditorDialog, {
      props: { modelValue: false, entry: ENTRY, workspace: 'F:/proj-b' },
      global: { plugins: [ElementPlus, i18n] },
    })
    // visible 从 false → true 才触发 initialize；直接传 true 时 watch 不会跑
    await wrapper.setProps({ modelValue: true })
    await flushPromises()

    clickButton(i18n.global.t('omp.flowSave'))
    await flushPromises()

    // 修前这里收到的是 F:/proj-b（当前工作区），技能会写到错的项目
    expect(commands.saveSkill).toHaveBeenCalledWith('demo', '演示描述', '# 正文', false, 'project', 'F:/proj-a')
  })
})
