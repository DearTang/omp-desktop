/**
 * 配额查询对话框（QuotaQueryDialog）的草稿深拷贝行为锁定：
 *
 * ModelsPanel.openQuotaDialog 传入的 source 是 `{ ...existing }` 浅拷贝——顶层是普通对象，
 * 嵌套属性（request / extraVars …）仍是 Pinia state 的 reactive Proxy。草稿若用
 * structuredClone 克隆会碰 Proxy 抛 DataCloneError，setup 中断、对话框打不开，
 * 而异常被全局 errorHandler 吞掉只落 app.log——界面上就是「点了配额按钮没反应」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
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

// confirmDialog 一律 reject（= 用户点取消）：保存确认那两道闸问完就 return，
// 不会真的弹窗。partial mock 保住 MyUI 其余导出（MyButton/MyDialog/MyIcon/toast）
// vi.hoisted：vi.mock 的工厂被提升到文件顶部，拿不到后面才初始化的 const
const { confirmDialogMock, fakeScript } = vi.hoisted(() => ({
  confirmDialogMock: vi.fn().mockRejectedValue(new Error('cancel')),
  fakeScript: 'function extract(response) { return { metrics: [] } } // FAKE-DEFAULT',
}))
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: confirmDialogMock }
})

// quotaDefaultScript 在测试环境没有 Rust 可调，返回一段固定脚本。
// 返回**同一段**：切换模板的断言靠「preset 变了但脚本内容仍可比对」，
// 各模板不同内容由 Rust 单测覆盖（scripts.rs 的 fixture 等价测试）。
//
// 例外：StepFun 国内 / 国际是**两个模板**、两份默认脚本（各写自己站点的接口
// 地址），这里按 preset 返回不同内容，才能断言「点国际站就出国际站脚本」。
vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    quotaDefaultScript: (preset: string) =>
      Promise.resolve(
        preset === 'step-plan-intl'
          ? 'function extract(response) { return { metrics: [] } } // FAKE-INTL'
          : fakeScript,
      ),
  }
})

setupMyUII18n(i18n)

/** 复刻 ModelsPanel 传参形态：顶层浅拷贝普通对象，嵌套仍是 store 的 reactive Proxy。
 * enabled=true：开关关闭时配置区整体收起，开着才能覆盖渲染路径。
 * request.metrics 放一条：深拷贝断言要有个嵌套数组可改 */
function shallowCopiedFromStore(): { source: QuotaSource; stored: QuotaSource } {
  const stored = blankQuotaSource('wu-gateway', '吴网关')
  stored.enabled = true
  stored.request.metrics.push({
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
    // MyDialog/ElDialog teleport 到 body，从 body 取文本。
    // generic-http 的模板说明里带三个占位符字面量，是这条路径上唯一
    // 会出现 {{xxx}} 的地方（凭据 / 脚本区都不再渲染占位符）。
    const text = document.body.textContent ?? ''

    expect(text).toContain('{{baseUrl}}')
    expect(text).toContain('{{apiKey}}')
    expect(text).toContain('{{providerId}}')
  })

  it('提取脚本编辑器在场：适配器模板也能看到脚本（解析逻辑不再藏在 Rust 里）', async () => {
    const { source } = shallowCopiedFromStore()
    await mountDialog(source)
    const text = document.body.textContent ?? ''

    expect(text).toContain('提取脚本')
    // 旧的「字段映射」编辑器整套退场
    expect(text).not.toContain('请求与字段映射')
  })
})

describe('StepFun 查询模板（step-plan / step-plan-intl）', () => {
  it('双通道凭据项可见；站点由模板决定（不再有「国际站」开关）；脚本编辑器在场', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    source.preset = 'step-plan'
    const wrapper = await mountDialog(source)
    const text = document.body.textContent ?? ''

    // 「两者都要」是 StepFun 独有的第三通道选项，别家不显示
    expect(text).toContain('两者都要（登录态 + API Key）')
    // 国内 / 国际是**两个模板**，各占一个 chip
    expect(text).toContain('StepFun 阶跃星辰（国内站）')
    expect(text).toContain('StepFun 阶跃星辰（国际站）')
    // 站点不再用开关表达：StepFun 模板下不应出现国际站复选框文案
    expect(text).not.toContain('国际站（api.stepfun.ai）')
    // 提取脚本编辑器对适配器模板也显示
    expect(text).toContain('提取脚本')
  })

  it('切到 step-plan 时预选双通道凭据（省得用户自己发现要切）', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource }

    // 对话框 teleport 到 body，按钮不在 wrapper 子树里，从 document 取
    const chip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('StepFun 阶跃星辰（国内站）'),
    )
    expect(chip).toBeTruthy()
    chip!.click()
    await wrapper.vm.$nextTick()

    expect(vm.draft.preset).toBe('step-plan')
    expect(vm.draft.credential).toBe('both')
    // 站点由模板决定：international 只是它的派生缓存
    expect(vm.draft.international).toBe(false)
  })

  it('切到国际站模板时 international 跟着翻转', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource }

    const chip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('StepFun 阶跃星辰（国际站）'),
    )
    expect(chip).toBeTruthy()
    chip!.click()
    await wrapper.vm.$nextTick()

    expect(vm.draft.preset).toBe('step-plan-intl')
    expect(vm.draft.international).toBe(true)
    expect(vm.draft.credential).toBe('both')
  })

  it('点国际站模板就出国际站那份脚本（各站一份，互不覆盖）', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    source.preset = 'step-plan'
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource }

    // 国内站脚本先落进草稿
    await flushPromises()
    expect(vm.draft.extractor).toContain('FAKE-DEFAULT')
    expect(vm.draft.extractor).not.toContain('FAKE-INTL')

    const intlChip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('StepFun 阶跃星辰（国际站）'),
    )
    intlChip!.click()
    await flushPromises()

    // 切到国际站 → 草稿换成国际站那份脚本
    expect(vm.draft.extractor).toContain('FAKE-INTL')

    // 切回国内站 → 又换回国内站那份（两份各自独立，不残留）
    const cnChip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('StepFun 阶跃星辰（国内站）'),
    )
    cnChip!.click()
    await flushPromises()
    expect(vm.draft.extractor).toContain('FAKE-DEFAULT')
  })
})

describe('登录器（账号密码登录）的模板切换', () => {
  it('切走账号密码版必须清掉 authFlow：残留会让 Rust 侧继续走登录器通道', async () => {
    const source = blankQuotaSource('relay', '中转站')
    source.enabled = true
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource }

    const chip = (label: string): HTMLElement => {
      const found = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
        button.textContent?.includes(label),
      )
      if (!found) throw new Error(`找不到模板 chip：${label}`)
      return found
    }

    // 登录器没有独立 preset（14cbb88 起合并进 newapi-balance）：先切到中转站
    // 模板，「账号密码登录」才作为凭据单选出现
    chip('New API / one-api 中转站').click()
    await wrapper.vm.$nextTick()
    // el-radio 渲染成 label，按钮查询找不到它——按 label 文本直接点
    const loginRadio = [...document.body.querySelectorAll<HTMLElement>('label')].find((label) =>
      label.textContent?.includes('账号密码登录'),
    )
    expect(loginRadio, 'newapi-balance 下应出现「账号密码登录」凭据单选').toBeTruthy()
    loginRadio!.click()
    await wrapper.vm.$nextTick()
    expect(vm.draft.preset).toBe('newapi-balance')
    expect(vm.draft.credential).toBe('login')
    // credential 的 watch 单向写 authFlow（见 normalizeDraft 的注释）
    expect(vm.draft.authFlow).toBe('newapi-encrypted')

    // 切到别的模板：authFlow 必须清空，否则 Rust resolve_credential 见
    // 非空 authFlow 就走账号密码登录，用户手填的 token 被完全绕过
    chip('通用 HTTP 接口').click()
    await wrapper.vm.$nextTick()
    expect(vm.draft.preset).toBe('generic-http')
    expect(vm.draft.authFlow).toBe('')
    // credential 也要归位：'login' 只在 newapi-balance 下有意义
    expect(vm.draft.credential).toBe('providerKey')
  })
})

describe('自定义脚本的保存确认（安全模型变更的知情同意）', () => {
  it('脚本被改过且没试查询过时，保存要先过执行确认，取消则不发 save', async () => {
    // 对话框是静态 import confirmDialog 的，所以 mock 必须在模块加载前就位：
    // 放在文件顶部，见 vi.mock('@/components/MyUI') 处的 partial mock
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    // 草稿脚本非空、且与还没拉回的默认脚本不同 → extractorDirty 为真
    source.extractor =
      'function extract(r) { return { metrics: [{ key: "a", kind: "amount", window: "none", unit: "CNY", remaining: 1 }] } }'
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { save: () => void }

    vm.save()
    await vi.waitFor(() => expect(confirmDialogMock).toHaveBeenCalled())

    // mock 一律 reject（= 用户点取消）→ 不向上发 save，对话框保持打开
    expect(wrapper.emitted('save')).toBeUndefined()
  })

  it('没改过脚本（等于默认脚本）时不弹执行确认，直接保存', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    // extractor 留空：刷新默认脚本之后草稿仍等于默认值 → 不算自定义
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { save: () => void }

    vm.save()
    await vi.waitFor(() => expect(confirmDialogMock).toHaveBeenCalled())
    // 没数据那道闸仍会问（一次），但问的不是「执行确认」那条
    const messages = confirmDialogMock.mock.calls.map((call) => String(call[0]?.message ?? ''))
    expect(messages.some((text) => text.includes('任意 JavaScript'))).toBe(false)
  })
})

describe('选中模板后脚本框自动填充默认脚本（用户 2026-11-04 报：选了模板脚本框还空着）', () => {
  /** quotaDefaultScript 的返回值由本文件顶部的 mock 决定，这里只断言草稿被写满 */
  it('打开对话框就填上当前模板的默认脚本（不必再点一次模板）', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    source.preset = 'step-plan'
    source.extractor = ''
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource; presetDefaultScript: string }

    await vi.waitFor(() => expect(vm.presetDefaultScript.length).toBeGreaterThan(0))
    // 草稿是空串（用户从没配过脚本）→ 打开即写入默认脚本
    expect(vm.draft.extractor).toBe(vm.presetDefaultScript)
    expect(vm.draft.extractor.length).toBeGreaterThan(0)
  })

  it('换模板时草稿跟着换成（当时的）默认脚本', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    source.extractor = ''
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource; presetDefaultScript: string }

    await vi.waitFor(() => expect(vm.presetDefaultScript.length).toBeGreaterThan(0))

    // 切到另一个模板：preset 换掉，草稿仍等于当时的默认脚本
    const chip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('智谱 GLM Coding Plan'),
    )
    expect(chip).toBeTruthy()
    chip!.click()
    await wrapper.vm.$nextTick()

    await vi.waitFor(() => expect(vm.draft.preset).toBe('zhipu-coding-plan'))
    expect(vm.draft.extractor).toBe(vm.presetDefaultScript)
    expect(vm.draft.extractor.length).toBeGreaterThan(0)
  })

  it('用户改过脚本时换模板不覆盖他的改动', async () => {
    const source = blankQuotaSource('stepfun', 'StepFun')
    source.enabled = true
    source.extractor = 'function extract(r) { return { metrics: [] } } // 我改过的'
    const wrapper = await mountDialog(source)
    const vm = wrapper.vm as unknown as { draft: QuotaSource; presetDefaultScript: string }

    await vi.waitFor(() => expect(vm.presetDefaultScript.length).toBeGreaterThan(0))
    const mine = vm.draft.extractor

    const chip = [...document.body.querySelectorAll<HTMLElement>('button')].find((button) =>
      button.textContent?.includes('智谱 GLM Coding Plan'),
    )
    chip!.click()
    await wrapper.vm.$nextTick()

    // 预设换了，但脚本还是用户自己那段
    expect(vm.draft.preset).toBe('zhipu-coding-plan')
    expect(vm.draft.extractor).toBe(mine)
  })
})
