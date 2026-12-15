/**
 * 真机测试入口的项目门槛：`manual-qa-test` 只在带 `docs/manual-qa.json` 的项目里出现。
 *
 * 锁两条接线（解析层的行为由 omp-prompts.test.ts 覆盖，这里只管 bar 有没有把
 * 探测结果传下去）：
 * 1. 探测为 false → chip 不出现（否则用户在别的项目点了必然 ENOENT）；
 * 2. 探测为 true → chip 出现（门槛把该出现的也挡掉，等于删了这个入口）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { KeepAlive, defineComponent, h, ref } from 'vue'
import type { VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import QuickPromptBar from '@/views/workbench/components/QuickPromptBar.vue'

// vi.mock 会被提升到 import 之上：替身本身也得用 vi.hoisted 一起提上去，
// 否则工厂在模块求值时撞上 const 的暂时性死区
const { present } = vi.hoisted(() => ({ present: vi.fn<(cwd: string) => Promise<boolean>>() }))
vi.mock('@/services/omp/manual-qa', () => ({
  manualQaChecklistPresent: (cwd: string) => present(cwd),
}))

setupMyUII18n(i18n)

function mountBar(cwd = '/tmp/demo-project'): VueWrapper {
  return mount(QuickPromptBar, {
    props: { cwd, mode: 'session' },
    attachTo: document.body,
    global: { plugins: [createPinia(), i18n, ElementPlus] },
  })
}

/** 探测是异步的：等它落地后重渲染 */
async function settle(wrapper: VueWrapper): Promise<void> {
  await wrapper.vm.$nextTick()
  await Promise.resolve()
  await wrapper.vm.$nextTick()
  await wrapper.vm.$nextTick()
}

describe('真机测试入口的项目门槛', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    sessionStorage.clear()
    document.body.innerHTML = ''
    present.mockReset()
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('项目里没有清单时不渲染真机测试 chip', async () => {
    present.mockResolvedValue(false)
    const wrapper = mountBar()
    await settle(wrapper)

    const labels = wrapper.findAll('.quick-prompt-bar > .qp-chip').map((chip) => chip.text())
    expect(labels).not.toContain('真机测试')
    // 同一排里无门槛的条目仍在（否则空 bar 会让断言假通过）
    expect(labels).toContain('通用助手')
  })

  it('项目里带清单时渲染真机测试 chip', async () => {
    present.mockResolvedValue(true)
    const wrapper = mountBar()
    await settle(wrapper)

    const labels = wrapper.findAll('.quick-prompt-bar > .qp-chip').map((chip) => chip.text())
    expect(labels).toContain('真机测试')
  })

  it('切到新项目时先撤掉旧结论，探测未返回前不显示真机测试 chip', async () => {
    let resolveSecond: ((value: boolean) => void) | undefined
    present.mockImplementation((cwd) => {
      if (cwd === '/tmp/with-checklist') return Promise.resolve(true)
      const pending = Promise.withResolvers<boolean>()
      resolveSecond = pending.resolve
      return pending.promise
    })
    const wrapper = mountBar('/tmp/with-checklist')
    await settle(wrapper)
    expect(wrapper.findAll('.quick-prompt-bar > .qp-chip').map((chip) => chip.text())).toContain('真机测试')

    await wrapper.setProps({ cwd: '/tmp/without-checklist' })
    await wrapper.vm.$nextTick()
    expect(wrapper.findAll('.quick-prompt-bar > .qp-chip').map((chip) => chip.text())).not.toContain('真机测试')

    resolveSecond?.(false)
    await settle(wrapper)
    expect(wrapper.findAll('.quick-prompt-bar > .qp-chip').map((chip) => chip.text())).not.toContain('真机测试')
  })

  it('KeepAlive 失活期间丢弃的探测结果在重新激活后补回', async () => {
    const pending = Promise.withResolvers<boolean>()
    let calls = 0
    present.mockImplementation(() => {
      calls += 1
      return calls === 1 ? pending.promise : Promise.resolve(true)
    })
    const show = ref(true)
    const Host = defineComponent({
      setup() {
        return () =>
          h(KeepAlive, null, {
            default: () =>
              show.value ? h(QuickPromptBar, { cwd: '/tmp/keepalive-a', mode: 'session' }) : h('div'),
          })
      },
    })
    const wrapper = mount(Host, {
      attachTo: document.body,
      global: { plugins: [createPinia(), i18n, ElementPlus] },
    })
    await settle(wrapper)
    show.value = false
    await wrapper.vm.$nextTick()
    pending.resolve(true)
    await settle(wrapper)
    show.value = true
    await wrapper.vm.$nextTick()
    await settle(wrapper)
    await settle(wrapper)
    expect(wrapper.findAll('.quick-prompt-bar > .qp-chip').map((chip) => chip.text())).toContain('真机测试')
  })
})
