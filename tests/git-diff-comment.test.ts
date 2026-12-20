import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import GitDiffView from '@/views/workbench/components/GitDiffView.vue'
import DiffCommentDialog from '@/views/workbench/components/DiffCommentDialog.vue'
import { INSERT_DRAFT_EVENT } from '@/views/workbench/components/use-text-drag'
import { createReviewComment, listReviewComments } from '@/services/omp/review-comments'
import type { GitDiffResult } from '@/api/omp/types'

vi.mock('@/services/omp/file-highlight', () => ({
  highlightLanguageOf: () => '',
  ensureFileHighlight: async () => false,
  highlightLines: (lines: readonly string[]) =>
    lines.map((line) => line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')),
}))
setupMyUII18n(i18n)

const DIFF: GitDiffResult = {
  path: 'src/a.ts',
  availability: 'patch',
  patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context\n',
  added: 1,
  removed: 1,
  summary: '',
}

const dialogStub = { template: '<div><slot /><slot name="footer" /></div>' }

function mountView(workspace?: string) {
  return mount(GitDiffView, {
    props: { loading: false, diff: DIFF, error: '', ...(workspace ? { workspace } : {}) },
    attachTo: document.body,
    global: { plugins: [i18n, ElementPlus], stubs: { MyDialog: dialogStub } },
  })
}

beforeEach(() => {
  localStorage.clear()
  document.getSelection()?.removeAllRanges()
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('diff 行评论', () => {
  it('修饰键点选两行后生成评论入口，范围与原文进入弹窗', async () => {
    const wrapper = mountView()
    const rows = wrapper.findAll('[data-diff-row]')
    expect(rows).toHaveLength(6) // 两个 meta + 一个 hunk + 三行正文
    const contentRows = rows.filter((row) => !row.classes().some((name) => name === 'is-meta' || name === 'is-hunk'))
    expect(contentRows).toHaveLength(3)

    await contentRows[1]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    await contentRows[2]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    await flushPromises()

    const button = wrapper.findAll('button').find((item) => item.text() === '评论选中行')
    expect(button?.attributes('disabled')).toBeUndefined()
    await button!.trigger('click')
    await flushPromises()
    await wrapper.vm.$nextTick()
    const dialog = wrapper.findComponent(DiffCommentDialog)
    expect(dialog.text()).toContain('L1-L2')
    expect(dialog.text()).toContain('+new')
    wrapper.unmount()
  })

  it('键盘可聚焦行、扩展选区并打开评论', async () => {
    const wrapper = mountView()
    const rows = wrapper.findAll('[data-diff-row]')
      .filter((row) => !row.classes().some((name) => name === 'is-meta' || name === 'is-hunk'))
    expect(rows.every((row) => row.attributes('tabindex') === '0')).toBe(true)
    const focusedRow = rows[1]!.element as HTMLElement
    focusedRow.focus()
    expect(document.activeElement).toBe(rows[1]!.element)
    await rows[1]!.trigger('keydown', { key: ' ', shiftKey: true })
    await rows[1]!.trigger('keydown', { key: 'ArrowDown', shiftKey: true })
    expect((document.activeElement as HTMLElement | null)?.getAttribute('data-diff-row')).toBe('5')
    await rows[1]!.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(wrapper.findComponent(DiffCommentDialog).exists()).toBe(true)
    expect(wrapper.findComponent(DiffCommentDialog).text()).toContain('L1-L2')
    wrapper.unmount()
  })

  it('普通单击清除旧选区，评论按钮重新禁用', async () => {
    const wrapper = mountView()
    const rows = wrapper.findAll('[data-diff-row]')
      .filter((row) => !row.classes().some((name) => name === 'is-meta' || name === 'is-hunk'))
    await rows[1]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    await rows[2]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    expect(wrapper.findAll('button').find((item) => item.text() === '评论选中行')?.attributes('disabled')).toBeUndefined()
    await rows[2]!.trigger('pointerdown', { button: 0 })
    expect(wrapper.findAll('button').find((item) => item.text() === '评论选中行')?.attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('空选区禁用评论，键盘 Enter 不打开弹窗', async () => {
    const wrapper = mountView()
    const button = wrapper.findAll('button').find((item) => item.text() === '评论选中行')
    expect(button?.attributes('disabled')).toBeDefined()
    await wrapper.find('.git-diff-scroll').trigger('keydown', { key: 'Enter' })
    expect(wrapper.findComponent(DiffCommentDialog).exists()).toBe(false)
    wrapper.unmount()
  })

  it('已保存评论在对应行显示标记，可再次编辑且不重复创建', async () => {
    const wrapper = mountView('F:/repo')
    const rows = wrapper.findAll('[data-diff-row]')
      .filter((row) => !row.classes().some((name) => name === 'is-meta' || name === 'is-hunk'))
    await rows[1]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    await wrapper.findAll('button').find((item) => item.text() === '评论选中行')!.trigger('click')
    await wrapper.find('textarea').setValue('需要校验')
    await wrapper.findAll('button').find((item) => item.text() === '填入输入框')!.trigger('click')
    await flushPromises()
    expect(listReviewComments('F:/repo')).toHaveLength(1)
    const marker = wrapper.find('.git-diff-comment-marker')
    expect(marker.exists()).toBe(true)
    expect(marker.attributes('title')).toContain('需要校验')
    await marker.trigger('click')
    const dialog = wrapper.findComponent(DiffCommentDialog)
    expect((dialog.find('textarea').element as HTMLTextAreaElement).value).toBe('需要校验')
    await dialog.find('textarea').setValue('补充边界')
    await dialog.findAll('button').find((item) => item.text() === '填入输入框')!.trigger('click')
    await flushPromises()
    expect(listReviewComments('F:/repo')).toHaveLength(1)
    expect(listReviewComments('F:/repo')[0].comment).toBe('补充边界')
    wrapper.unmount()
  })

  it('删除评论后对应行标记消失', async () => {
    const wrapper = mountView('F:/repo')
    const rows = wrapper.findAll('[data-diff-row]')
      .filter((row) => !row.classes().some((name) => name === 'is-meta' || name === 'is-hunk'))
    await rows[1]!.trigger('pointerdown', { button: 0, ctrlKey: true })
    await wrapper.findAll('button').find((item) => item.text() === '评论选中行')!.trigger('click')
    await wrapper.find('textarea').setValue('待删除')
    await wrapper.findAll('button').find((item) => item.text() === '填入输入框')!.trigger('click')
    await wrapper.find('.git-diff-comment-marker').trigger('click')
    await wrapper.findAll('button').find((item) => item.text() === '删除评论')!.trigger('click')
    await flushPromises()
    expect(listReviewComments('F:/repo')).toEqual([])
    expect(wrapper.find('.git-diff-comment-marker').exists()).toBe(false)
    wrapper.unmount()
  })

  it('传工作区时先保存评论再填入输入框', async () => {
    let payload: { path: string } | null = null
    const listener = (event: Event) => { payload = (event as CustomEvent<{ path: string }>).detail }
    window.addEventListener(INSERT_DRAFT_EVENT, listener)
    const wrapper = mount(DiffCommentDialog, {
      props: { path: 'src/a.ts', startLine: 2, endLine: 2, text: '+new', workspace: 'F:/repo', diffText: DIFF.patch },
      attachTo: document.body,
      global: { plugins: [i18n, ElementPlus], stubs: { MyDialog: dialogStub } },
    })
    await wrapper.find('textarea').setValue('持久化意见')
    await wrapper.findAll('button').find((item) => item.text() === '填入输入框')!.trigger('click')
    expect(payload).not.toBeNull()
    expect(listReviewComments('F:/repo')[0]).toMatchObject({ comment: '持久化意见', startLine: 2, endLine: 2 })
    wrapper.unmount()
    window.removeEventListener(INSERT_DRAFT_EVENT, listener)
  })

  it('编辑旧评论只改意见，不把 diff 基线刷新成当前版本', async () => {
    const created = createReviewComment({
      workspace: 'F:/repo',
      path: 'src/a.ts',
      section: 'unstaged',
      startLine: 2,
      endLine: 2,
      text: '+new',
      comment: '旧意见',
      diffText: DIFF.patch,
    })
    const persisted = listReviewComments('F:/repo').find((item) => item.id === created.id)!
    const changedDiff = DIFF.patch.replace('+new', '+changed')
    const wrapper = mount(DiffCommentDialog, {
      props: {
        path: 'src/a.ts',
        section: 'unstaged',
        startLine: 2,
        endLine: 2,
        text: '+new',
        workspace: 'F:/repo',
        diffText: changedDiff,
        existing: persisted,
      },
      attachTo: document.body,
      global: { plugins: [i18n, ElementPlus], stubs: { MyDialog: dialogStub } },
    })
    await wrapper.find('textarea').setValue('新意见')
    await wrapper.findAll('button').find((item) => item.text() === '填入输入框')!.trigger('click')

    expect(listReviewComments('F:/repo')[0]?.diffText).toBe(persisted.diffText)
    wrapper.unmount()
  })

  it('评论弹窗只发预填事件，不直接发送会话消息', async () => {
    let payload: { path: string; rawText?: boolean } | null = null
    const listener = (event: Event) => {
      payload = (event as CustomEvent<{ path: string; rawText?: boolean }>).detail
    }
    window.addEventListener(INSERT_DRAFT_EVENT, listener)
    const wrapper = mount(DiffCommentDialog, {
      props: { path: 'src/a.ts', startLine: 2, endLine: 2, text: '+new' },
      attachTo: document.body,
      global: { plugins: [i18n, ElementPlus], stubs: { MyDialog: dialogStub } },
    })
    await flushPromises()
    await wrapper.vm.$nextTick()
    await wrapper.find('textarea').setValue('这里要校验')
    await wrapper.findAll('button').find((item) => item.text() === '填入输入框')!.trigger('click')
    await flushPromises()
    expect(payload).not.toBeNull()
    expect(payload!.path).toContain('src/a.ts 的第 2 行改动')
    expect(payload!.path).toContain('修改意见：这里要校验')
    expect(payload!.rawText).toBe(true)
    expect(localStorage.getItem('omp.review-comments.v1')).toBeNull()
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
    window.removeEventListener(INSERT_DRAFT_EVENT, listener)
  })
})
