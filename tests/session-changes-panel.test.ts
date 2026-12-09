import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { reactive } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import SessionChangesPanel from '@/views/workbench/components/SessionChangesPanel.vue'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { ToolCallView } from '@/services/omp/transcript'
import type { SessionChangesView, SessionRewind } from '@/views/workbench/composables/use-session-changes'
import { collectToolChanges } from '@/services/omp/session-changes'

vi.mock('@/views/workbench/components/FileViewPane.vue', () => ({
  default: {
    props: ['cwd', 'path', 'initialView'],
    template: '<section class="preview-stub">{{ cwd }}:{{ path }}:{{ initialView }}</section>',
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

function noRewind(): SessionRewind {
  return {
    supported: false,
    locked: false,
    busy: false,
    rewound: new Set(),
    canReapply: false,
    nodes: [],
    history: [],
    preview: async () => [],
    apply: async () => ({ ok: false, output: '', files: [] }),
    reapply: async () => ({ ok: false, output: '', files: [] }),
  }
}

function changesView(tools: ToolCallView[], extraRoots: Array<{ path: string }> = []): SessionChangesView {
  const session = sessionWith(tools)
  session.fileChangeRoots.push(...extraRoots)
  return {
    changes: collectToolChanges(tools, session.fileChangeRoots),
    gitChanges: new Map(), statsAvailable: false,
    loading: false, partial: false, refresh: async () => {},
    rewind: noRewind(),
  }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('本会话变更面板', () => {
  it('无 Git 数据也显示会话文件，点击后按正确根目录打开差异视图', async () => {
    const tools = [edit('src/a.ts', 200)]
    const wrapper = mount(SessionChangesPanel, {
      props: { session: sessionWith(tools), workspace: 'F:/demo', changes: changesView(tools) },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    expect(wrapper.text()).toContain('src/a.ts')
    expect(wrapper.text()).toContain('主会话')
    await wrapper.find('.change-file').trigger('click')
    expect(wrapper.find('.preview-stub').text()).toBe('F:/demo:src/a.ts:changes')
  })

  it('没有会话与没有变更分别显示明确空态', () => {
    const empty = mount(SessionChangesPanel, {
      props: { session: sessionWith([]), workspace: 'F:/demo', changes: changesView([]) },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(empty.text()).toContain('本会话还没有文件修改')
    const absent = mount(SessionChangesPanel, {
      props: { session: null, workspace: 'F:/demo', changes: changesView([]) },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(absent.text()).toContain('请先打开一个会话')
  })

  it('附加目录里的绝对路径保留自己的预览根', async () => {
    const tools = [edit('F:/shared/a.ts', 200)]
    const session = sessionWith(tools)
    session.fileChangeRoots.push({ path: 'F:/shared' })
    const wrapper = mount(SessionChangesPanel, {
      props: { session, workspace: 'F:/demo', changes: changesView(tools, [{ path: 'F:/shared' }]) },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()
    await wrapper.find('.change-file').trigger('click')
    expect(wrapper.find('.preview-stub').text()).toBe('F:/shared:a.ts:changes')
  })

  it('外部定位请求打开指定文件，消费后不因清空定位而关闭预览', async () => {
    const tools = [edit('src/a.ts', 200)]
    const wrapper = mount(SessionChangesPanel, {
      props: {
        session: sessionWith(tools), workspace: 'F:/demo', changes: changesView(tools),
        preselect: { root: 'F:/demo', path: 'src/a.ts', request: 1 }, request: 1,
      },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(wrapper.find('.preview-stub').text()).toBe('F:/demo:src/a.ts:changes')
    expect(wrapper.emitted('consume-preselect')).toHaveLength(1)
    await wrapper.setProps({ preselect: null })
    expect(wrapper.find('.preview-stub').exists()).toBe(true)
  })

  it('切换会话后关闭上一会话的文件预览', async () => {
    const tools = [edit('src/a.ts', 200)]
    const wrapper = mount(SessionChangesPanel, {
      props: { session: sessionWith(tools), workspace: 'F:/demo', changes: changesView(tools) },
      global: { plugins: [i18n, ElementPlus] },
    })
    await wrapper.find('.change-file').trigger('click')
    expect(wrapper.find('.preview-stub').text()).toBe('F:/demo:src/a.ts:changes')
    const next = [edit('src/b.ts', 300)]
    await wrapper.setProps({ session: sessionWith(next), changes: changesView(next) })
    expect(wrapper.find('.preview-stub').exists()).toBe(false)
    expect(wrapper.find('.change-path').text()).toBe('src/b.ts')
    expect(wrapper.emitted('dirty-change')?.at(-1)).toEqual([false])
  })
})
