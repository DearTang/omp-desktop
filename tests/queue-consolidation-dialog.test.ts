import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import QueueConsolidationDialog from '@/views/workbench/components/QueueConsolidationDialog.vue'
import type { QueuedMessage } from '@/stores/modules/omp-queue'
import type { ConsolidationGroup } from '@/utils/queue-consolidation'

setupMyUII18n(i18n)

const tasks = ['修改登录接口', '更新文档', '补充登录测试'].map((preview, index) => ({
  id: `q${index}`,
  preview,
  text: preview,
  behavior: 'followUp',
  images: [],
  attachments: [],
  summary: '',
  createdAt: index,
})) as QueuedMessage[]

const groups: ConsolidationGroup[] = [
  { id: 'g1', title: '登录相关修改', reason: '同模块', itemIds: ['q0', 'q2'], after: [] },
  { id: 'g2', title: '文档更新', reason: '独立', itemIds: ['q1'], after: [] },
]

function mountDialog(stale = false) {
  return mount(QueueConsolidationDialog, {
    props: { open: true, groups, items: tasks, stale },
    global: { plugins: [i18n, ElementPlus, createPinia()] },
    attachTo: document.body,
  })
}

function buttons(): HTMLButtonElement[] {
  return [...document.body.querySelectorAll('button')]
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('待提交整合确认弹窗', () => {
  it('按组展示原始任务，拆组后每组只含一条来源任务', async () => {
    const wrapper = mountDialog()
    await nextTick()
    expect(document.body.textContent).toContain('修改登录接口')
    expect(document.body.textContent).toContain('补充登录测试')
    await buttons().find((button) => button.textContent?.includes('拆分为单独任务'))?.click()
    await nextTick()
    const emitted = wrapper.emitted('update:groups')?.at(-1)?.[0] as ConsolidationGroup[]
    expect(emitted).toHaveLength(3)
    expect(emitted.map((group) => group.itemIds)).toEqual([['q1'], ['q0'], ['q2']])
    wrapper.unmount()
  })

  it('依赖组禁止移动与拆分，独立尾组可上移', async () => {
    const dependentGroups: ConsolidationGroup[] = [
      { id: 'g1', title: '一', reason: '', itemIds: ['q0', 'q2'], after: [] },
      { id: 'g2', title: '二', reason: '', itemIds: ['q1'], after: ['g1'] },
      { id: 'g3', title: '三', reason: '', itemIds: ['q1'], after: [] },
    ]
    const wrapper = mountDialog()
    await wrapper.setProps({ groups: dependentGroups })
    await nextTick()
    const upButtons = buttons().filter((button) => button.getAttribute('title') === '上移一组')
    expect(upButtons[0]?.disabled).toBe(true)
    expect(upButtons[1]?.disabled).toBe(true)
    expect(upButtons[2]?.disabled).toBe(false)
    upButtons[2]?.click()
    await nextTick()
    expect((wrapper.emitted('update:groups')?.at(-1)?.[0] as ConsolidationGroup[]).map((group) => group.id)).toEqual(['g1', 'g3', 'g2'])
    const split = buttons().find((button) => button.textContent?.includes('拆分为单独任务'))
    expect(split?.disabled).toBe(true)
    wrapper.unmount()
  })

  it('过期方案可关闭但确认按钮禁用', async () => {
    const wrapper = mountDialog(true)
    await nextTick()
    const apply = buttons().find((button) => button.textContent?.includes('确认整合'))
    expect(apply?.disabled).toBe(true)
    expect(document.body.textContent).toContain('待提交列表已变化')
    wrapper.unmount()
  })
})
