import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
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

function rewindStub(overrides: Partial<SessionRewind> = {}): SessionRewind {
  return {
    supported: true,
    locked: false,
    busy: false,
    rewound: new Set(),
    canReapply: false,
    nodes: [
      { name: 'test/baseline', refName: 'refs/omp/checkpoints/test/baseline', treeOid: 'a', createdAt: 1, kind: 'baseline', files: [] },
    ],
    history: [],
    preview: vi.fn(async (paths: string[]) => paths.map((path) => ({ path, state: 'safe' as const }))),
    apply: vi.fn(async () => ({ ok: true, output: '', files: [] })),
    reapply: vi.fn(async () => ({ ok: true, output: '', files: [] })),
    ...overrides,
  }
}

function view(tools: ToolCallView[], rewind: SessionRewind): SessionChangesView {
  const session = sessionWith(tools)
  return {
    changes: collectToolChanges(tools, session.fileChangeRoots),
    gitChanges: new Map(),
    statsAvailable: true,
    loading: false,
    partial: false,
    refresh: async () => {},
    rewind,
  }
}

const wrappers: VueWrapper[] = []
function mountPanel(tools: ToolCallView[], rewind: SessionRewind) {
  const wrapper = mount(SessionChangesPanel, {
    props: { session: sessionWith(tools), workspace: 'F:/demo', changes: view(tools, rewind) },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  wrappers.push(wrapper)
  return wrapper
}

function dialogConfirm(): HTMLButtonElement | undefined {
  const dialog = document.querySelector('.my-dialog')
  return [...(dialog?.querySelectorAll('button') ?? [])].find(
    (node) => node.textContent?.trim() === '撤销文件',
  ) as HTMLButtonElement | undefined
}

beforeEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('本会话变更撤销', () => {
  it('点撤销先预检，确认后才写入', async () => {
    const rewind = rewindStub()
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewind)
    await flushPromises()

    await wrapper.find('.change-action').trigger('click')
    await flushPromises()
    expect(rewind.preview).toHaveBeenCalledWith(['src/a.ts'])
    expect(document.querySelector('.my-dialog')?.textContent).toContain('可安全撤销')
    expect(rewind.apply).not.toHaveBeenCalled()

    dialogConfirm()!.click()
    await flushPromises()
    expect(rewind.apply).toHaveBeenCalledWith(['src/a.ts'], 'refs/omp/checkpoints/test/baseline')
  })

  it('被外部改动过的文件不能确认撤销', async () => {
    const rewind = rewindStub({
      preview: vi.fn(async (paths: string[]) => paths.map((path) => ({ path, state: 'modified' as const }))),
    })
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewind)
    await flushPromises()

    await wrapper.find('.change-action').trigger('click')
    await flushPromises()
    expect(document.querySelector('.my-dialog')?.textContent).toContain('已被其他改动修改')
    expect(dialogConfirm()!.disabled).toBe(true)

    dialogConfirm()!.click()
    await flushPromises()
    expect(rewind.apply).not.toHaveBeenCalled()
  })

  it('会话运行中锁定撤销按钮', async () => {
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewindStub({ locked: true }))
    await flushPromises()
    expect(wrapper.find('.change-action').attributes('disabled')).toBeDefined()
  })

  it('会话运行中同时锁定撤销与重新应用', async () => {
    const rewind = rewindStub({ locked: true, rewound: new Set(['src/a.ts']), canReapply: true })
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewind)
    await flushPromises()
    const actions = wrapper.findAll('.change-action')
    expect(actions).toHaveLength(2)
    expect(actions[0]!.attributes('disabled')).toBeDefined()
    expect(actions[1]!.attributes('disabled')).toBeDefined()
  })

  it('已撤销的文件改用重新应用入口', async () => {
    const rewind = rewindStub({ rewound: new Set(['src/a.ts']), canReapply: true })
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewind)
    await flushPromises()

    expect(wrapper.find('.change-path').classes()).toContain('is-rewound')
    await wrapper.findAll('.change-action')[1]!.trigger('click')
    await flushPromises()
    expect(rewind.reapply).toHaveBeenCalledWith(['src/a.ts'])
  })

  it('混合预检只撤销安全文件并展示跳过原因', async () => {
    const rewind = rewindStub({
      preview: vi.fn(async (paths: string[]) => paths.map((path) => ({
        path,
        state: path === 'src/a.ts' ? 'safe' as const : 'type-mismatch' as const,
        reason: '文件类型冲突',
      }))),
    })
    const wrapper = mountPanel([edit('src/a.ts', 200), edit('src/b.ts', 300)], rewind)
    await flushPromises()
    await wrapper.find('.changes-head-actions button').trigger('click')
    await flushPromises()
    const dialog = document.querySelector('.my-dialog')!
    expect(dialog.textContent).toContain('文件类型冲突，跳过')
    expect(dialog.textContent).toContain('1 个文件因冲突或被忽略已跳过')
    expect(dialogConfirm()!.disabled).toBe(false)
    dialogConfirm()!.click()
    await flushPromises()
    expect(rewind.apply).toHaveBeenCalledWith(['src/a.ts'], 'refs/omp/checkpoints/test/baseline')
  })

  it('撤销历史可以按指定记录重新应用', async () => {
    const entry = {
      redoRef: 'refs/omp/checkpoints/test/redo-1', targetRef: 'refs/omp/checkpoints/test/baseline',
      verifyRef: 'refs/omp/checkpoints/test/after', paths: ['src/a.ts'], createdAt: 2,
    }
    const rewind = rewindStub({ rewound: new Set(['src/a.ts']), canReapply: true, history: [entry] })
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewind)
    await flushPromises()
    await wrapper.find('.changes-head-actions button').trigger('click')
    await flushPromises()
    expect(document.body.textContent).toContain('撤销与重新应用历史')
    const reapply = document.querySelector('.rewind-history-row .change-action') as HTMLButtonElement | null
    expect(reapply).not.toBeNull()
    reapply!.click()
    await flushPromises()
    expect(rewind.reapply).toHaveBeenCalledWith(['src/a.ts'], entry)
  })

  it('附加目录文件保留预览根但不显示撤销入口，撤销全部只处理当前工作区', async () => {
    const tools = [edit('F:/shared/a.ts', 200), edit('src/b.ts', 300)]
    const session = sessionWith(tools)
    session.fileChangeRoots.push({ path: 'F:/shared' })
    const rewind = rewindStub()
    const changes: SessionChangesView = {
      ...view(tools, rewind),
      changes: collectToolChanges(tools, session.fileChangeRoots),
    }
    const wrapper = mount(SessionChangesPanel, {
      props: { session, workspace: 'F:/demo', changes },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    wrappers.push(wrapper)
    await flushPromises()
    const rows = wrapper.findAll('.change-row')
    const shared = rows.find((row) => row.find('.change-path').text() === 'a.ts')!
    expect(shared.find('.change-actions').exists()).toBe(false)
    await wrapper.find('.changes-head-actions button').trigger('click')
    await flushPromises()
    dialogConfirm()!.click()
    await flushPromises()
    expect(rewind.apply).toHaveBeenCalledWith(['src/b.ts'], 'refs/omp/checkpoints/test/baseline')
  })

  it('不支持撤销（远程/非 Git）时不渲染入口', async () => {
    const wrapper = mountPanel([edit('src/a.ts', 200)], rewindStub({ supported: false }))
    await flushPromises()
    expect(wrapper.find('.change-action').exists()).toBe(false)
  })
})
