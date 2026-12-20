/**
 * GitDiffView 的语法高亮与只读形态契约。
 *
 * - diff 代码行（ctx/add/del）去掉 +/-/空格前缀后按文件类型高亮，
 *   前缀符号保留在文本里（复制出来仍是 `+const …`）；
 * - meta/hunk 行保持纯文本，不掺 hljs token；
 * - readOnly（远程 Git 面板）不显示评论入口、不响应修饰键选行。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import GitDiffView from '@/views/workbench/components/GitDiffView.vue'
import type { GitDiffResult } from '@/api/omp/types'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const DIFF: GitDiffResult = {
  path: 'src/a.ts',
  availability: 'patch',
  patch: [
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@',
    '-const old = 1',
    '+const fresh = 2',
    ' const keep = 3',
  ].join('\n'),
  added: 1,
  removed: 1,
  summary: '',
}

function mountView(readOnly?: boolean) {
  return mount(GitDiffView, {
    props: { loading: false, diff: DIFF, error: '', path: 'src/a.ts', ...(readOnly ? { readOnly: true } : {}) },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('GitDiffView 语法高亮', () => {
  it('代码行按扩展名高亮，前缀保留，meta/hunk 行不高亮', async () => {
    const wrapper = mountView()
    await vi.waitFor(() => {
      expect(wrapper.find('.git-diff-line.is-add').classes()).toContain('has-syntax')
    })
    await flushPromises()
    const rows = wrapper.findAll('[data-diff-row]')
    const del = rows.find((row) => row.classes().includes('is-del'))!
    const add = rows.find((row) => row.classes().includes('is-add'))!
    const ctx = rows.find((row) => row.classes().includes('is-ctx'))!
    const meta = rows[0]!

    expect(del.classes()).toContain('has-syntax')
    expect(del.find('.git-diff-sign').text()).toBe('-')
    expect(del.find('.git-diff-cell').text()).toContain('-const old = 1')
    expect(del.html()).toContain('hljs-keyword')
    expect(add.find('.git-diff-sign').text()).toBe('+')
    expect(add.html()).toContain('hljs-keyword')
    expect(ctx.find('.git-diff-sign').element.textContent).toBe(' ')
    expect(ctx.html()).toContain('hljs-keyword')
    expect(meta.html()).not.toContain('hljs-')
  })

  it('未知语言回落纯文本，行级绿/红着色保留', async () => {
    const wrapper = mount(GitDiffView, {
      props: { loading: false, diff: { ...DIFF, path: 'notes.unknown' }, error: '', path: 'notes.unknown' },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()
    const add = wrapper.findAll('[data-diff-row]').find((row) => row.classes().includes('is-add'))!
    expect(add.classes()).not.toContain('has-syntax')
    expect(add.find('.git-diff-cell').text()).toContain('+const fresh = 2')
    expect(add.html()).not.toContain('hljs-')
  })

  it('readOnly 隐藏评论按钮且修饰键选行不生效', async () => {
    const wrapper = mountView(true)
    await flushPromises()
    expect(wrapper.findAll('button').some((item) => item.text() === '评论选中行')).toBe(false)
    const rows = wrapper.findAll('[data-diff-row]')
      .filter((row) => !row.classes().some((name) => name === 'is-meta' || name === 'is-hunk'))
    await rows[1]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    await rows[2]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    expect(wrapper.findAll('.git-diff-line.is-comment-range')).toHaveLength(0)
  })
})
