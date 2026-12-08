import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import SessionChangesPanel from '@/views/workbench/components/SessionChangesPanel.vue'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { ToolCallView } from '@/services/omp/transcript'

vi.mock('@/views/workbench/components/FileViewPane.vue', () => ({
  default: {
    props: ['cwd', 'path'],
    template: '<section class="preview-stub">{{ cwd }}:{{ path }}</section>',
  },
}))

setupMyUII18n(i18n)

function sessionWith(tools: ToolCallView[]): OmpSession {
  return {
    state: reactive({ fileChanges: tools, subagents: [] }),
    fileChangeRoots: [{ path: 'F:/demo' }],
    subagentMessages: vi.fn(),
  } as unknown as OmpSession
}

function edit(path: string, endedAt: number): ToolCallView {
  return { id: `t-${path}-${endedAt}`, name: 'edit', argsText: JSON.stringify({ path }), output: '', status: 'success', endedAt }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('本会话变更面板', () => {
  it('无 Git 数据也显示会话文件，点击后按正确根目录打开预览', async () => {
    const wrapper = mount(SessionChangesPanel, {
      props: { session: sessionWith([edit('src/a.ts', 200)]), workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    expect(wrapper.text()).toContain('src/a.ts')
    expect(wrapper.text()).toContain('主会话')
    expect(wrapper.text()).not.toContain('本会话还没有文件修改')
    await wrapper.find('.change-file').trigger('click')
    expect(wrapper.find('.preview-stub').text()).toBe('F:/demo:src/a.ts')
  })

  it('没有会话与没有变更分别显示明确空态', async () => {
    const empty = mount(SessionChangesPanel, {
      props: { session: sessionWith([]), workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(empty.text()).toContain('本会话还没有文件修改')
    const absent = mount(SessionChangesPanel, {
      props: { session: null, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(absent.text()).toContain('请先打开一个会话')
  })

  it('附加目录里的绝对路径保留自己的预览根', async () => {
    const session = sessionWith([edit('F:/shared/a.ts', 200)])
    session.fileChangeRoots.push({ path: 'F:/shared' })
    const wrapper = mount(SessionChangesPanel, {
      props: { session, workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()
    await wrapper.find('.change-file').trigger('click')
    expect(wrapper.find('.preview-stub').text()).toBe('F:/shared:a.ts')
  })
})
