/**
 * 设置页「关于」的更新入口实际渲染验证。
 *
 * 契约测试（app-update-about-dialog.test.ts）只能证明源码里两处都引用了
 * AboutUpdateSection，证不了**渲染出来真的有更新按钮和更新提示**。这里挂载
 * 共用组件本身，用真实 store 状态断言用户能看到什么：
 * - 有更新 → 出现「更新」按钮 + 版本提示标签（就是用户报缺的那个）；
 * - 无更新 → 不出现待更新按钮（只有「检查更新」这个常驻入口）；
 * - 另有一条：常驻「检查更新」入口在两处都可用，不必先打开对话框。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { ref } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import AboutUpdateSection from '@/views/workbench/components/AboutUpdateSection.vue'
import { useAppUpdateStore } from '@/stores/modules/app-update'

setupMyUII18n(i18n)

/** 建议版本来源替身：面板挂载时向后台拉一次，测试里不联网 */
let recommended = ref('18.14.0')
vi.mock('@/services/omp/recommended-version', () => ({
  fetchRecommendedOmpVersion: () => Promise.resolve(recommended.value),
}))

/** omp CLI 健康状态替身：About 面板只读 status/按钮回调，不真跑检查。
 *  默认 latest（已装且最新）——「无新版本」旧用例据此断言不出现状态按钮 */
const openGuideMock = vi.fn()
let healthStatus = ref('latest')
let healthCurrent = ref('')

vi.mock('@/composables/useOmpHealth', () => ({
  useOmpHealth: () => ({
    status: healthStatus,
    checking: ref(false),
    installed: ref(false),
    current: healthCurrent,
    latest: ref(''),
    upstream: ref(''),
    diagnosis: ref(''),
    installing: ref(false),
    updating: ref(false),
    installError: ref(''),
    updateError: ref(''),
    installCommand: ref(''),
    bunSource: ref('unknown'),
    openGuide: openGuideMock,
    update: vi.fn(),
    check: vi.fn(),
    install: vi.fn(),
  }),
}))

/** 常驻的「检查更新」入口自带「更新」二字，断言待更新按钮时要把它排除 */
const CHECK_ALL_TEXT = '检查更新'

function mountSection() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(AboutUpdateSection, {
    global: { plugins: [i18n, ElementPlus, pinia] },
  })
}

/** 除「检查更新」外的按钮文案（= 状态机按钮） */
function actionButtons(wrapper: ReturnType<typeof mountSection>): string[] {
  return wrapper
    .findAll('button')
    .map((b) => b.text())
    .filter((text) => !text.includes(CHECK_ALL_TEXT))
}

describe('AboutUpdateSection 实际渲染', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    healthCurrent.value = ''
    recommended.value = '18.14.0'
  })

  it('没有新版本时不出现更新按钮（不误报）', () => {
    const wrapper = mountSection()
    expect(wrapper.text()).toContain('v')         // 应用版本行在
    expect(actionButtons(wrapper)).toHaveLength(0)
    wrapper.unmount()
  })

  it('omp CLI 低于建议版本时在顶部给出黄底提示', async () => {
    healthCurrent.value = '18.10.0'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const alert = wrapper.find('.my-alert')
    expect(alert.exists(), '低于建议版本应有提示条').toBe(true)
    expect(alert.classes()).toContain('my-alert--warning')
    expect(alert.text()).toContain('18.10.0')
    expect(alert.text()).toContain('18.14.0')
    wrapper.unmount()
  })

  it('omp CLI 达到建议版本时不显示提示条', async () => {
    healthCurrent.value = '18.14.0'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.my-alert').exists()).toBe(false)
    wrapper.unmount()
  })

  it('读不到当前 omp 版本时不比较（不造提示）', async () => {
    healthCurrent.value = ''
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(wrapper.find('.my-alert').exists()).toBe(false)
    wrapper.unmount()
  })

  it('建议版本只出现在提示条里，不再单列一行', async () => {
    healthCurrent.value = '18.10.0'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    // 版本表只有「应用版本 / 构建时间 / omp CLI」三行，不再有「建议 omp 版本」行
    const labels = wrapper.findAll('.version-label').map((el) => el.text())
    expect(labels).toEqual(['应用版本', '构建时间', 'omp CLI'])
    wrapper.unmount()
  })

  it('发现新版本时渲染「更新」按钮与版本提示', async () => {
    const wrapper = mountSection()
    // 挂载后取同一 pinia 实例上的 store（与组件内 useAppUpdateStore() 同源）
    const store = useAppUpdateStore()
    store.release = {
      version: '999.0.0',
      tag: 'v999.0.0',
      assetUrl: 'https://example.invalid/setup.exe',
      assetSize: 1024,
    } as never
    await wrapper.vm.$nextTick()

    expect(wrapper.text()).toContain('999.0.0')
    expect(actionButtons(wrapper).some((text) => text.includes('更新'))).toBe(true)
    wrapper.unmount()
  })

  it('提供可点的「检查更新」入口（两处共用，不依赖对话框）', () => {
    const wrapper = mountSection()
    expect(wrapper.text()).toContain(CHECK_ALL_TEXT)
    wrapper.unmount()
  })

  it('omp CLI 未安装时也给「一键安装」入口（不只是只读标签）', async () => {
    // 用户报的：missing 状态只有「未安装」标签、没有任何可点动作，
    // 必须关掉对话框才会弹引导。契约：按钮在、文案对、点了开的是同一个引导对话框。
    healthStatus.value = 'missing'
    openGuideMock.mockClear()
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('未安装')
    const install = actionButtons(wrapper).find((text) => text.includes('一键安装'))
    expect(install, 'missing 状态应有「一键安装」按钮').toBeTruthy()
    // 点那个具体按钮（不是检查更新入口）：直接调 openGuide 复用安装引导
    const buttons = wrapper.findAll('button')
    for (const b of buttons) {
      if (b.text().includes('一键安装')) {
        await b.trigger('click')
        break
      }
    }
    expect(openGuideMock).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('omp CLI 未安装时不出现「更新」按钮（没有可更新的东西）', async () => {
    healthStatus.value = 'missing'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    expect(actionButtons(wrapper).some((text) => text.includes('一键修复'))).toBe(false)
    wrapper.unmount()
  })
})
