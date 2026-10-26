/**
 * 计划批注的界面链路：点正文块 → 生成草稿 → 卡片里能编辑/发送。
 *
 * 锁的是三件容易静默坏掉的事：
 * - 待确认的计划正文真的挂了块锚点（否则点了没反应，用户只会以为功能不存在）；
 * - 点块回传的草稿带原文摘录（反馈靠它定位，缺了模型只能猜指的是哪一段）；
 * - 非待确认 / 会话忙碌时不可批注（流式期间点块会把批注绑到半截内容上）。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import ElementPlus from 'element-plus'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import { i18n } from '@/languages'
import type { ChatMessage } from '@/services/omp/transcript'
import type { PlanAnnotationDraft } from '@/services/omp/plan-annotations'

setupMyUII18n(i18n)

const PLAN_ID = 'plan-1'
const PLAN_TEXT = '## 实施计划\n\n### 目标\n\n把队列换成数据库。\n\n### 风险\n\n迁移期间旧 worker 仍在跑。\n'

function planMessage(): ChatMessage {
  return { id: PLAN_ID, role: 'assistant', text: PLAN_TEXT, thinking: '', tools: [], streaming: false }
}

const plugins = () => [createPinia(), i18n, ElementPlus]

/**
 * 带宿主状态的挂载：草稿由父级持有（与真实链路的 index.vue → session-ui-state 同构），
 * 否则「点块后条目出现并聚焦」这条路径根本走不到——子组件只回传草稿，不自持副本。
 */
function mountWithHost(options: { pending?: boolean; busy?: boolean; planNotes?: PlanAnnotationDraft | null } = {}) {
  const notes = ref<PlanAnnotationDraft | null>(options.planNotes ?? null)
  const emitted: PlanAnnotationDraft[] = []
  const host = defineComponent({
    setup() {
      return () =>
        h(MessageRow, {
          message: planMessage(),
          summary: null,
          busy: options.busy ?? false,
          pendingPlanId: options.pending === false ? null : PLAN_ID,
          planAnnotatable: true,
          planNotes: notes.value,
          onPlanNotesChange: (draft: PlanAnnotationDraft | null) => {
            notes.value = draft
            if (draft) emitted.push(draft)
          },
        })
    },
  })
  const wrapper = mount(host, { attachTo: document.body, global: { plugins: plugins() } })
  return { wrapper, notes, emitted }
}

/** 等 markdown 异步渲染出块锚点（renderMarkdown 首次要动态加载渲染器） */
async function waitBlocks(wrapper: VueWrapper): Promise<HTMLElement[]> {
  const root = wrapper.element as HTMLElement
  return (await vi.waitFor(
    () => {
      const blocks = Array.from(root.querySelectorAll('[data-plan-block]')) as HTMLElement[]
      if (blocks.length === 0) throw new Error('还没有块锚点')
      return blocks
    },
    { timeout: 8000, interval: 20 },
  )) as HTMLElement[]
}

describe('计划批注界面', () => {
  it('待确认的计划正文挂块锚点，点块生成带摘录的草稿并聚焦输入', async () => {
    const { wrapper, emitted } = mountWithHost()
    const blocks = await waitBlocks(wrapper)
    // 标题与段落各成一块
    expect(blocks.length).toBeGreaterThanOrEqual(4)

    const risks = blocks.find((block) => (block.textContent ?? '').includes('迁移期间'))
    expect(risks, '「风险」段落应有独立块序号').toBeTruthy()
    risks!.click()

    await vi.waitFor(() => expect(emitted).toHaveLength(1), { timeout: 4000, interval: 20 })
    const draft = emitted[0]
    const notes = Object.values(draft.blocks)
    expect(notes).toHaveLength(1)
    expect(notes[0].excerpt).toContain('迁移期间')
    expect(notes[0].note).toBe('')
    // 新条目自动聚焦：点完就能直接写
    await vi.waitFor(() => expect(document.activeElement?.tagName).toBe('TEXTAREA'), {
      timeout: 4000,
      interval: 20,
    })
    wrapper.unmount()
  })

  it('已有批注时高亮对应块，卡片显示条数且可一键发送', async () => {
    const { wrapper } = mountWithHost({
      planNotes: { blocks: { '2': { block: 2, excerpt: '目标', note: '写细一点' } }, global: '' },
    })
    const blocks = await waitBlocks(wrapper)
    expect(blocks.some((block) => block.classList.contains('is-noted'))).toBe(true)
    expect(wrapper.text()).toContain('已写 1 条批注')

    const root = wrapper.element as HTMLElement
    const send = (Array.from(root.querySelectorAll('button')) as HTMLButtonElement[]).find(
      (button) => (button.textContent ?? '').trim() === i18n.global.t('omp.planAnnotateSend'),
    )
    expect(send, '应渲染「按批注修订」按钮').toBeTruthy()
    ;(send as HTMLButtonElement).click()
    await vi.waitFor(() => expect(wrapper.findComponent(MessageRow).emitted('plan-annotate-send')).toHaveLength(1), {
      timeout: 4000,
      interval: 20,
    })
    wrapper.unmount()
  })

  it('会话忙碌时正文不可批注（流式期间点块会把批注绑到半截内容）', async () => {
    const { wrapper } = mountWithHost({ busy: true })
    // 正文已渲染出内容，只是没有块锚点
    await vi.waitFor(() => expect(wrapper.element.querySelector('.message-prose')?.textContent).toContain('迁移期间'), {
      timeout: 8000,
      interval: 20,
    })
    expect(wrapper.element.querySelectorAll('[data-plan-block]')).toHaveLength(0)
    expect(wrapper.find('.plan-annotate').exists()).toBe(false)
    wrapper.unmount()
  })

  it('计划不是待确认态时既没有块锚点也没有批注区', async () => {
    const { wrapper } = mountWithHost({ pending: false })
    await vi.waitFor(() => expect(wrapper.element.querySelector('.message-prose')?.textContent).toContain('迁移期间'), {
      timeout: 8000,
      interval: 20,
    })
    expect(wrapper.element.querySelectorAll('[data-plan-block]')).toHaveLength(0)
    expect(wrapper.find('.plan-annotate').exists()).toBe(false)
    wrapper.unmount()
  })
})
