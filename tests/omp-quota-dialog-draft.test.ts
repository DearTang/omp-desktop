/**
 * 配额查询对话框（QuotaQueryDialog）的草稿深拷贝行为锁定：
 *
 * ModelsPanel.openQuotaDialog 传入的 source 是 `{ ...existing }` 浅拷贝——顶层是普通对象，
 * 嵌套属性（request / extraVars …）仍是 Pinia state 的 reactive Proxy。草稿若用
 * structuredClone 克隆会碰 Proxy 抛 DataCloneError，setup 中断、对话框打不开，
 * 而异常被全局 errorHandler 吞掉只落 app.log——界面上就是「点了配额按钮没反应」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount, type VueWrapper } from '@vue/test-utils'
import { reactive } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import QuotaQueryDialog from '@/views/settings/components/QuotaQueryDialog.vue'
import { blankQuotaSource } from '@/stores/modules/quota'
import type { QuotaSource } from '@/api/omp/types'

enableAutoUnmount(afterEach)

// store 依赖链（commands/bridge/auto-switch）与本用例无关；blankQuotaSource 要真实实现
vi.mock('@/stores/modules/quota', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/modules/quota')>()
  return { ...actual, useQuotaStore: () => ({ testSource: vi.fn() }) }
})

setupMyUII18n(i18n)

function withMetric(source: QuotaSource): QuotaSource {
  source.request.metrics.push({
    key: 'quota',
    kind: 'amount',
    window: 'none',
    label: '',
    unit: '',
    usedPercent: { paths: ['data.usedPercent'] },
    used: { paths: [] },
    total: { paths: [] },
    remaining: { paths: [] },
    resetsAt: { paths: [] },
  })
  return source
}

/** 复刻 ModelsPanel 传参形态：顶层浅拷贝普通对象，嵌套仍是 store 的 reactive Proxy。
 * enabled=true：开关关闭时配置区整体收起，开着才能覆盖渲染路径 */
function shallowCopiedFromStore(): { source: QuotaSource; stored: QuotaSource } {
  const stored = withMetric(blankQuotaSource('wu-gateway', '吴网关'))
  stored.enabled = true
  const state = reactive({ list: [stored] })
  return { source: { ...state.list[0] }, stored }
}

async function mountDialog(source: QuotaSource): Promise<VueWrapper> {
  const wrapper = mount(QuotaQueryDialog, {
    props: { modelValue: true, source },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  await wrapper.vm.$nextTick()
  return wrapper
}

describe('配额查询对话框草稿拷贝', () => {
  it('嵌套 reactive Proxy 的 source 能正常初始化（structuredClone 碰 Proxy 必抛 DataCloneError）', async () => {
    const { source } = shallowCopiedFromStore()
    await expect(mountDialog(source)).resolves.toBeTruthy()
  })

  it('草稿是深拷贝：引用与嵌套引用都断开，不回写 store 里的原配置', async () => {
    const { source, stored } = shallowCopiedFromStore()
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource }

    expect(vm.draft).not.toBe(source)
    expect(vm.draft.request).not.toBe(source.request)
    expect(vm.draft.request.metrics).not.toBe(source.request.metrics)

    vm.draft.request.metrics.splice(0, 1)
    expect(stored.request.metrics).toHaveLength(1)
  })

  it('模板占位符文案按字面量渲染（裸 {{xxx}} 是 vue-i18n 非法嵌套插值，会让对话框渲染失败）', async () => {
    const { source } = shallowCopiedFromStore()
    await mountDialog(source)
    // MyDialog/ElDialog teleport 到 body，从 body 取文本
    const text = document.body.textContent ?? ''

    expect(text).toContain('{{baseUrl}}')
    expect(text).toContain('{{apiKey}}')
    expect(text).toContain('Bearer {{apiKey}}')
  })
})

describe('StepFun 查询模板（step-plan）', () => {
  it('双通道凭据项与站点开关可见；请求编辑器收起（形状由 Rust 适配器固定）', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    source.preset = 'step-plan'
    const wrapper = await mountDialog(source)
    const text = document.body.textContent ?? ''

    // 「两者都要」是 StepFun 独有的第三通道选项，别家不显示
    expect(text).toContain('两者都要（登录态 + API Key）')
    // 国际站开关走 StepFun 自己的域名文案
    expect(text).toContain('国际站（api.stepfun.ai）')
    // 声明式请求编辑器不该出现（step-plan 是适配器模板）
    expect(text).not.toContain('请求与字段映射')
  })

  it('切到 step-plan 时预选双通道凭据（省得用户自己发现要切）', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource }

    // 对话框 teleport 到 body，按钮不在 wrapper 子树里，从 document 取
    const chip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('StepFun Step Plan'),
    )
    expect(chip).toBeTruthy()
    chip!.click()
    await wrapper.vm.$nextTick()

    expect(vm.draft.preset).toBe('step-plan')
    expect(vm.draft.credential).toBe('both')
  })
})
