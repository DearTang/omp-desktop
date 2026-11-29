/**
 * 工作流扩展消息的实际渲染：解析层把 customType 留在 ChatMessage 上，这里钉住
 * 「workflow-result / workflows 必须走工作流卡片，而不是普通系统行」——
 * 系统行是纯文本，结果里的 Markdown 与长文折叠都会丢。
 */
import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import type { ChatMessage } from '@/services/omp/transcript'

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    role: 'system',
    text: '',
    thinking: '',
    tools: [],
    streaming: false,
    ...overrides,
  }
}

function mountRow(msg: ChatMessage) {
  return mount(MessageRow, {
    props: { message: msg, summary: null, busy: false, pendingPlanId: null },
    global: { plugins: [i18n] },
  })
}

describe('MessageRow 工作流消息渲染', () => {
  it('workflow-result 走工作流卡片，不再套系统行', async () => {
    const wrapper = mountRow(message({ customType: 'workflow-result', text: '✓ workflow finished\n\nOK' }))
    // MessageMarkdown 的正文在下一拍才落进 DOM（watch + 渲染队列）
    await flushPromises()
    expect(wrapper.find('.workflow-note').exists()).toBe(true)
    expect(wrapper.find('.system-line').exists()).toBe(false)
    expect(wrapper.text()).toContain(i18n.global.t('omp.workflowResultLabel'))
  })

  it('workflows 命令输出用命令标题，普通系统行不受影响', () => {
    const command = mountRow(message({ customType: 'workflows', text: 'No workflow runs yet.' }))
    expect(command.find('.workflow-note').exists()).toBe(true)
    expect(command.text()).toContain(i18n.global.t('omp.workflowCommandLabel'))

    const plain = mountRow(message({ text: '引擎提示：普通系统行' }))
    expect(plain.find('.workflow-note').exists()).toBe(false)
    expect(plain.find('.system-line').exists()).toBe(true)
  })
})
