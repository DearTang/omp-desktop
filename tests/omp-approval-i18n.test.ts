/**
 * 审批请求显示层汉化与对齐的回归。
 *
 * 引擎（pi-coding-agent tools/approval.ts）在 RPC 模式下把工具审批发成
 * ui.select(英文全文, ["Approve","Deny"])。桌面端只做显示层翻译：
 * - 选项按钮显示中文（回发的 value 仍是英文原词，应答契约不受影响）；
 * - 正文按已知行首前缀（Allow tool:/Reason:/Command: 等）逐行替换，未命中原样。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Mock } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import type { TranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

/** 真实解析链路：extension_ui_request 帧进 transcript state（不手搓 uiRequests 形状） */
function sessionWithApproval(options = ['Approve', 'Deny']): { respondUi: Mock; state: TranscriptState } {
  const state = createTranscriptState()
  applyFrame(
    state,
    {
      type: 'extension_ui_request',
      id: 'ui-1',
      kind: 'select',
      title: 'OMP',
      message: "Allow tool: bash\nReason: approval mode is 'write' (exec tier requires a prompt)\nCommand: pnpm test\nunknown line stays as-is",
      options,
    } as never as RawFrame,
  )
  const respondUi: Mock = vi.fn()
  return { respondUi, state }
}

function mountDialog(session: unknown) {
  // MyDialog 走 teleport 到 body，wrapper.find 看不到弹层内容——从 document 取
  return mount(UiRequestDialog, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

function dialogLabels(): string[] {
  return [...document.querySelectorAll('.ui-request-options .option-label')].map((node) => node.textContent ?? '')
}

describe('审批请求显示层汉化', () => {
  it('选项按钮显示中文，回发 value 仍是引擎原词', async () => {
    const session = sessionWithApproval()
    mountDialog(session)
    await flushPromises()
    expect(dialogLabels()).toEqual(['本次允许', '拒绝'])

    // 点「允许」：应答载荷是英文 Approve（引擎契约），不是显示文案
    const first = document.querySelectorAll('.ui-request-options .ui-request-option')[0] as HTMLButtonElement
    first.click()
    await flushPromises()
    expect(session.respondUi).toHaveBeenCalledWith('ui-1', { value: 'Approve' })
  })

  it('正文拆成结构化字段：工具 chip + 逐条标签，未命中原样保留', async () => {
    mountDialog(sessionWithApproval())
    await flushPromises()

    // 工具名进 chip 与标题，不再是「允许工具：bash」这样的流水行
    expect(document.querySelector('.approval-chip b')?.textContent).toBe('bash')
    const fields = [...document.querySelectorAll('.approval-field')].map((node) => ({
      label: node.querySelector('.approval-field-label')?.textContent ?? '',
      value: node.querySelector('.approval-field-value')?.textContent ?? '',
    }))
    expect(fields).toEqual([
      { label: '原因：', value: "approval mode is 'write' (exec tier requires a prompt)" },
      { label: '命令：', value: 'pnpm test' },
    ])
    // 未命中前缀的行原样展示，不吞掉
    expect(document.querySelector('.approval-extra')?.textContent?.trim()).toBe('unknown line stays as-is')
    expect(document.body.textContent).not.toContain('Allow tool:')
  })

  it('选项卡片可读性：说明作用范围，且拒绝项不按许可色高亮', async () => {
    mountDialog(sessionWithApproval(['Allow', 'Approve bash for this session', 'Deny']))
    await flushPromises()
    const descs = [...document.querySelectorAll('.ui-request-option .option-desc')].map(
      (node) => node.textContent ?? '',
    )
    expect(descs).toEqual([
      '执行这一条，下次仍会询问',
      '本会话内所有 bash 命令不再询问',
      '不执行，把拒绝结果告诉模型',
    ])

    const group = document.querySelector('.ui-request-options') as HTMLElement
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await flushPromises()
    const active = document.querySelector('.ui-request-option.is-active')
    expect(active?.classList.contains('is-danger')).toBe(true)
  })

  it('会话级放行选项带工具名翻译：Approve bash for this session', async () => {
    mountDialog(sessionWithApproval(['Allow', 'Approve bash for this session', 'Deny']))
    await flushPromises()
    expect(dialogLabels()).toEqual(['本次允许', '本次会话允许 bash', '拒绝'])
  })

  it('选项纵向卡片排列：容器带 cards 类 + 卡片撑满宽度', async () => {
    mountDialog(sessionWithApproval(['Allow', 'Approve bash for this session', 'Deny']))
    await flushPromises()
    const options = document.querySelector('.ui-request-options')
    expect(options?.classList.contains('ui-request-options--cards')).toBe(true)
    const source = readFileSync(
      resolve(process.cwd(), 'src/views/workbench/components/UiRequestDialog.vue'),
      'utf8',
    )
    const cards = /\.ui-request-options--cards\s*\{[^}]*\}/.exec(source)?.[0] ?? ''
    expect(cards).toContain('gap')
    const card = /\.ui-request-card\s*\{[^}]*\}/.exec(source)?.[0] ?? ''
    expect(card).toContain('width: 100%')
  })

  it('键盘导航：上下/左右键移动高亮、Enter 提交高亮项', async () => {
    const session = sessionWithApproval(['Allow', 'Approve bash for this session', 'Deny'])
    mountDialog(session)
    await flushPromises()
    const group = document.querySelector('.ui-request-options') as HTMLElement
    const activeLabel = () =>
      document.querySelector('.ui-request-option.is-active .option-label')?.textContent ?? ''

    expect(activeLabel()).toBe('本次允许')
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await flushPromises()
    expect(activeLabel()).toBe('本次会话允许 bash')
    // 移动高亮不应立即应答
    expect(session.respondUi).not.toHaveBeenCalled()

    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flushPromises()
    expect(activeLabel()).toBe('拒绝')

    // 回到第一项再提交：Enter 的应答必须是高亮项，不是焦点项
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    await flushPromises()
    expect(activeLabel()).toBe('本次允许')
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(session.respondUi).toHaveBeenCalledWith('ui-1', { value: 'Allow' })
  })

  it('模板不再有独立外观色值：强调/危险色全部走 token', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/views/workbench/components/UiRequestDialog.vue'),
      'utf8',
    )
    const style = source.slice(source.indexOf('<style'))
    expect(style).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(style).not.toMatch(/rgb\(/)
    expect(style).toContain('var(--accent)')
    expect(style).toContain('var(--danger)')
  })
})
