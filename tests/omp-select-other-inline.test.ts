/**
 * harness ask 在 rpc-ui 下的真实形态：select + Other 选项。
 *
 * 2026-11-19 测试包（v1.88.2-test）日志定案：
 *   extension_ui_request 帧形状 {"method":"select","kindKey":"","questions":0,"options":5}
 * omp 18.22.2 的 ask 工具逐题转成 select 请求（cli.js `#R`：
 * `options:[...c,NQ,p$t]`，NQ="Other (type your own)"），questions 恒为空。
 * 用户选 Other 后 omp 再发 editor 请求（title:"Custom answer: …"）收自由文本
 * ——「二级弹窗」的根源。
 *
 * 桌面端修复：select 的 options 剔除 Other（不再渲染成选项按钮），
 * 改为选项列表下方常驻输入框；填文本回车 → 应答 Other 的 value +
 * watch 自动回填紧随的 editor 请求，一步完成。
 */
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { reactive } from 'vue'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)

function mountSelectWithOther() {
  const respondUi = vi.fn().mockResolvedValue(undefined)
  // state 必须 reactive：真实运行时来自 Pinia；普通对象的数组替换/splice
  // 不触发组件的响应式（watch request 不会重算）。
  const state = reactive({
    uiRequests: [
      {
        id: 'ui-sel-other',
        kind: 'select',
        title: '升级范围',
        message: '',
        options: [
          { label: '只升 patch', value: '只升 patch' },
          { label: '跨 minor', value: '跨 minor' },
          { label: 'Other (type your own)', value: 'Other (type your own)' },
        ],
      },
    ],
  })
  const session = { state, respondUi } as unknown as OmpSession
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wrapper = mount(UiRequestDialog, {
    props: { session },
    attachTo: host,
    global: { plugins: [ElementPlus, i18n] },
  })
  return { respondUi, state, wrapper, host }
}

function typeInto(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement | null
  if (!input) throw new Error(`找不到输入框：${selector}`)
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/**
 * ElMessageBox 的开关由 Vue transition 驱动（jsdom 里事件不由定时器推进），
 * 假时钟无法让它走完——真实延时是仅剩的确定性手段（与 overlay-components
 * 测试同一模式）。
 */
async function settle(ms = 100): Promise<void> {
  await flushPromises()
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  await promise
}

describe('harness ask 的 select+Other 形态', () => {
  afterEach(() => {
    document.querySelectorAll('.el-dialog,.el-overlay').forEach((node) => node.remove())
  })

  it('Other 不渲染为选项按钮，常驻输入框出现', async () => {
    const { wrapper, host } = mountSelectWithOther()
    await flushPromises()
    await flushPromises()

    const labels = [...document.querySelectorAll('.ui-request-card .option-label')].map((n) =>
      (n.textContent ?? '').trim(),
    )
    expect(labels).toEqual(['只升 patch', '跨 minor'])
    expect(labels.some((label) => label.includes('Other'))).toBe(false)
    expect(document.querySelector('.select-custom input'), '应有常驻自定义输入框').toBeTruthy()

    wrapper.unmount()
    host.remove()
  })

  it('填文本确认 = 应答 Other 的 value（editor 由 watch 自动回填）', async () => {
    const { respondUi, wrapper, host } = mountSelectWithOther()
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '全升到 latest')
    await flushPromises()
    ;(document.querySelector('.select-custom input') as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    await flushPromises()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    expect(respondUi.mock.calls[0]?.[1]).toEqual({ value: 'Other (type your own)' })

    wrapper.unmount()
    host.remove()
  })

  it('editor（Custom answer）请求到达时被自动应答，不再弹输入框', async () => {
    const { respondUi, state, wrapper, host } = mountSelectWithOther()
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '全升到 latest')
    await flushPromises()
    ;(document.querySelector('.select-custom input') as HTMLElement).dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    )
    await flushPromises()
    // 模拟 omp 紧随的 editor 请求：原地改数组（state 是普通对象，
    // 整体赋值不触发 Vue 的响应式；splice 走的是组件已追踪的数组）
    state.uiRequests.splice(0, state.uiRequests.length, {
      id: 'ui-editor-1',
      kind: 'editor',
      title: 'Custom answer: 升级范围',
      message: '',
      options: [],
    })
    await flushPromises()
    await flushPromises()

    const editorCall = respondUi.mock.calls.find((call) => call[0] === 'ui-editor-1')
    expect(editorCall, 'editor 请求应被自动应答').toBeTruthy()
    expect(editorCall?.[1]).toEqual({ value: '全升到 latest' })

    wrapper.unmount()
    host.remove()
  })

  it('单选点选项且输入框有文本：先弹确认，确认后清空并提交该选项', async () => {
    const { respondUi, wrapper, host } = mountSelectWithOther()
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '残留文本')
    await flushPromises()
    const cards = [...document.querySelectorAll('.ui-request-card')] as HTMLElement[]
    cards[0]?.click()
    await settle()

    // 换选项会清空自定义输入（答案互斥）：先确认，选「确认」才提交
    const box = document.querySelector('.myui-messagebox')
    expect(box, '应弹换选项确认框').toBeTruthy()
    ;[...box!.querySelectorAll<HTMLButtonElement>('.el-message-box__btns button')].at(-1)!.click()
    await settle()

    expect(respondUi).toHaveBeenCalledTimes(1)
    expect(respondUi.mock.calls[0]?.[1]).toEqual({ value: '只升 patch' })
    expect((document.querySelector('.select-custom input') as HTMLInputElement).value).toBe('')

    wrapper.unmount()
    host.remove()
  })

  it('确认框选「取消」：不选中该选项、保留文本', async () => {
    const { respondUi, wrapper, host } = mountSelectWithOther()
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '保留我')
    await flushPromises()
    const cards = [...document.querySelectorAll('.ui-request-card')] as HTMLElement[]
    cards[0]?.click()
    await settle()

    document.querySelector<HTMLButtonElement>('.myui-messagebox .el-message-box__btns button')!.click()
    await settle()

    expect(respondUi).not.toHaveBeenCalled()
    expect((document.querySelector('.select-custom input') as HTMLInputElement).value).toBe('保留我')

    wrapper.unmount()
    host.remove()
  })

  it('输入框为空时点选项：直接应答，不弹确认', async () => {
    const { respondUi, wrapper, host } = mountSelectWithOther()
    await flushPromises()
    await flushPromises()

    const cards = [...document.querySelectorAll('.ui-request-card')] as HTMLElement[]
    cards[0]?.click()
    await flushPromises()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    expect(respondUi.mock.calls[0]?.[1]).toEqual({ value: '只升 patch' })
    expect(document.querySelector('.myui-messagebox')).toBeNull()

    wrapper.unmount()
    host.remove()
  })

  it('纯审批 select（无 Other）不出现输入框', async () => {
    const respondUi = vi.fn().mockResolvedValue(undefined)
    const session = {
      state: {
        uiRequests: [
          {
            id: 'ui-approval',
            kind: 'select',
            title: '工具审批',
            message: '',
            options: [
              { label: 'allow', value: 'allow' },
              { label: 'deny', value: 'deny' },
            ],
          },
        ],
      },
      respondUi,
    } as unknown as OmpSession
    const host = document.createElement('div')
    document.body.appendChild(host)
    const wrapper = mount(UiRequestDialog, {
      props: { session },
      attachTo: host,
      global: { plugins: [ElementPlus, i18n] },
    })
    await flushPromises()
    await flushPromises()

    expect(document.querySelector('.select-custom'), '审批 select 不该有自定义输入').toBeNull()

    wrapper.unmount()
    host.remove()
  })
})
