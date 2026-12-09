import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import SessionChangesPill from '@/views/workbench/components/SessionChangesPill.vue'
import type { SessionChangesView } from '@/views/workbench/composables/use-session-changes'
import type { SessionFileChange } from '@/services/omp/session-changes'
import type { WorkspaceChange } from '@/services/omp/git-workspace'

setupMyUII18n(i18n)

function file(path: string, lastAt: number): SessionFileChange {
  return { path, root: 'F:/demo', kind: 'modified', source: 'main', count: 1, firstAt: lastAt, lastAt, status: 'success', toolCallId: `t-${path}` }
}

function view(files: SessionFileChange[], available = true): SessionChangesView {
  return {
    changes: { changes: files, unmatched: 0 },
    gitChanges: new Map(files.map((item) => [item.path, { path: item.path, kind: 'modified', section: 'unstaged', added: 2, removed: 1 } satisfies WorkspaceChange])),
    statsAvailable: available,
    loading: false,
    partial: false,
    refresh: async () => {},
    rewind: {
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
    },
  }
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('会话变更胶囊', () => {
  it('显示文件数与增删统计，点击展开最近修改 tips', async () => {
    const wrapper = mount(SessionChangesPill, {
      props: { changes: view([file('src/a.ts', 200), file('src/b.ts', 100)]), workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    const button = wrapper.find('.session-changes-pill')
    expect(button.text()).toContain('2 个文件变更')
    expect(button.text()).toContain('+4')
    expect(button.text()).toContain('-2')
    expect(button.attributes('aria-expanded')).toBe('false')
    await button.trigger('click')
    await flushPromises()
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(document.body.textContent).toContain('最近一次文件修改')
    expect(document.body.textContent).toContain('src/a.ts')
    expect(document.body.textContent).toContain('查看全部变更')
  })

  it('附加目录文件不套用主工作区的 Git 行数', async () => {
    const extra: SessionFileChange = { ...file('a.ts', 200), root: 'F:/shared' }
    const wrapper = mount(SessionChangesPill, {
      props: { changes: view([file('src/a.ts', 200), extra]), workspace: 'F:/demo' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await wrapper.find('.session-changes-pill').trigger('click')
    await flushPromises()
    const rows = [...document.querySelectorAll<HTMLButtonElement>('.tips-file')]
    expect(rows[0]!.textContent).toContain('+2')
    expect(rows[1]!.textContent).not.toContain('+2')
  })

  it('点击 tips 文件与查看全部分别发出定位事件', async () => {
    const wrapper = mount(SessionChangesPill, {
      props: { changes: view([file('src/a.ts', 200)]) },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await wrapper.find('.session-changes-pill').trigger('click')
    await flushPromises()
    const rows = document.querySelectorAll<HTMLButtonElement>('.tips-file')
    expect(rows).toHaveLength(1)
    rows[0]!.click()
    await flushPromises()
    expect(wrapper.emitted('open-file')).toEqual([['F:/demo', 'src/a.ts']])
    await wrapper.find('.session-changes-pill').trigger('click')
    await flushPromises()
    document.querySelector<HTMLButtonElement>('.tips-all')!.click()
    expect(wrapper.emitted('open-all')).toHaveLength(1)
  })

  it('最多展示七条，且无 Git 时不显示伪造行数', async () => {
    const wrapper = mount(SessionChangesPill, {
      props: { changes: view(Array.from({ length: 9 }, (_, index) => file(`src/${index}.ts`, 900 - index)), false) },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    expect(wrapper.find('.session-changes-pill').text()).toContain('9 个文件变更')
    expect(wrapper.find('.session-changes-pill').text()).not.toContain('+18')
    await wrapper.find('.session-changes-pill').trigger('click')
    await flushPromises()
    expect(document.querySelectorAll('.tips-file')).toHaveLength(7)
    expect(document.body.textContent).toContain('Git 不可用')
  })
})
