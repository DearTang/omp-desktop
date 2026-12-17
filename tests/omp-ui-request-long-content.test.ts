import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

function sessionWithRequest(frame: Record<string, unknown>) {
  const state = createTranscriptState()
  applyFrame(state, { type: 'extension_ui_request', id: 'ui-long', ...frame } as never as RawFrame)
  const respondUi = vi.fn()
  return { state, respondUi }
}

function mountDialog(session: unknown) {
  return mount(UiRequestDialog, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

afterEach(() => {
  document.querySelectorAll('#ask-layout-host').forEach((node) => node.remove())
})

describe('UiRequestDialog 长内容布局', () => {
  it('超长审批说明进入独立滚动区，选项与说明不再互相挤占', async () => {
    const message = [
      'Allow tool: Task',
      'Reason: 需要执行任务',
      'Command: task',
      ...Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 行：独立模块的完整任务约束与验收条件。`),
    ].join('\n')
    const session = sessionWithRequest({ kind: 'select', message, options: ['Approve', 'Deny'] })
    const wrapper = mountDialog(session)
    await wrapper.vm.$nextTick()

    const context = document.querySelector<HTMLElement>('.approval-context')
    const options = document.querySelector<HTMLElement>('.ui-request-options')
    expect(context?.tabIndex).toBe(0)
    expect(context?.textContent).toContain('第 40 行')
    expect(context?.className).toBe('approval-context')
    expect(options?.previousElementSibling).toBe(context?.parentElement)
    expect(document.querySelector('.ui-request-message--context')).toBeNull()
  })

  it('长 ask 说明保留全文并放在选项之前', async () => {
    const message = Array.from({ length: 30 }, (_, index) => `背景 ${index + 1}`).join('\n')
    const session = sessionWithRequest({
      kind: 'ask',
      message,
      questions: [{ id: 'q1', question: '选择方案', options: [{ label: 'A' }, { label: 'B' }] }],
    })
    const wrapper = mountDialog(session)
    await wrapper.vm.$nextTick()

    const context = document.querySelector<HTMLElement>('.ui-request-message--context')
    const ask = document.querySelector<HTMLElement>('.ui-request-ask')
    expect(context?.textContent).toBe(message)
    expect(context?.tabIndex).toBe(0)
    expect(ask?.previousElementSibling).toBe(context)
    expect(ask?.querySelector('.ui-request-options')).not.toBeNull()
  })

  it('长表单的说明区不嵌套滚动，正文由整窗滚动', async () => {
    const session = sessionWithRequest({
      kind: 'form',
      message: Array.from({ length: 30 }, (_, index) => `表单说明 ${index + 1}`).join('\n'),
      form: { sections: [{ title: '字段', fields: [], media: [] }] },
    })
    mountDialog(session)
    await Promise.resolve()

    const content = document.querySelector<HTMLElement>('.ui-request-content')
    expect(content?.classList.contains('is-form')).toBe(true)
    expect(content?.querySelector('.ui-request-message--context')?.textContent).toContain('表单说明 30')
    expect(content?.querySelector('.ui-request-message--hint')).toBeNull()
  })
})

describe('UiRequestDialog 长内容布局 · 样式契约', () => {
  // 浏览器实测（2026-12-17）：整块内容统一滚动时，长说明会把选项压到只剩半行
  // 且在矮视口里无法点到。样式是这条布局的唯一实现，按仓库既有高度链测试口径
  // 扫源码钉住关键声明，防止后续改动把滚动职责改回去。
  const DIALOG = 'src/views/workbench/components/UiRequestDialog.vue'
  const styleOf = () => {
    const src = readFileSync(resolve(process.cwd(), DIALOG), 'utf8')
    return src.slice(src.lastIndexOf('<style'))
  }

  it('有选项区时整块内容不统一滚动，选项区自己撑开并滚动', () => {
    const css = styleOf()
    expect(css).toMatch(/:has\(>\s*\.ui-request-ask,\s*>\s*\.ui-request-options--cards\)\s*\{[^}]*overflow:\s*hidden/)
    expect(css).toMatch(
      />\s*:is\(\.ui-request-ask,\s*\.ui-request-options--cards\)\s*\{[^}]*flex:\s*1 1 auto[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/s,
    )
  })

  it('说明区自身限高滚动，长表单下取消嵌套滚动', () => {
    const css = styleOf()
    expect(css).toMatch(/&--context\s*\{[^}]*max-height:\s*min\(18dvh,\s*160px\)[^}]*overflow-y:\s*auto/s)
    expect(css).toMatch(
      /&\.is-form\s*\{[^}]*>\s*\.ui-request-message--context\s*\{[^}]*max-height:\s*none[^}]*overflow:\s*visible/s,
    )
  })
})
