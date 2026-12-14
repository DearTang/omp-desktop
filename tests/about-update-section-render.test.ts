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
let healthUpdateError = ref('')
let healthDiagnosis = ref('')
let healthManagedBy = ref('')
let healthPath = ref('')

vi.mock('@/composables/useOmpHealth', () => ({
  useOmpHealth: () => ({
    status: healthStatus,
    checking: ref(false),
    installed: ref(false),
    current: healthCurrent,
    latest: ref(''),
    upstream: ref(''),
    diagnosis: healthDiagnosis,
    installing: ref(false),
    updating: ref(false),
    installError: ref(''),
    updateError: healthUpdateError,
    installCommand: ref(''),
    bunSource: ref('unknown'),
    managedBy: healthManagedBy,
    path: healthPath,
    openGuide: openGuideMock,
    update: vi.fn(),
    check: vi.fn(),
    install: vi.fn(),
  }),
}))

/** 托管方站点跳转替身：外链统一走 utils/external-url（window.open 包装） */
const openExternalUrlMock = vi.fn((_url: string) => true)
vi.mock('@/utils/external-url', () => ({
  openExternalUrl: (url: string) => openExternalUrlMock(url),
}))

/**
 * omp 后台自动更新开关的替身：组件挂载时向 omp 全局配置读一次开关值。
 * 默认 false + 已就绪（= 读到了配置，开关可点）。
 */
let autoUpdateEnabled = ref(false)
let autoUpdateReady = ref(true)
let autoUpdateErrorText = ref('')
const autoUpdateSet = vi.fn(async (next: boolean) => {
  autoUpdateEnabled.value = next
  return true
})
vi.mock('@/composables/useOmpAutoUpdate', () => ({
  useOmpAutoUpdate: () => ({
    enabled: autoUpdateEnabled,
    ready: autoUpdateReady,
    loading: ref(false),
    saving: ref(false),
    errorText: autoUpdateErrorText,
    load: vi.fn(async () => undefined),
    set: autoUpdateSet,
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
    // MyToggle 自绘后的开关本体也是 button（role=switch），它不是动作按钮
    .filter((b) => b.attributes('role') !== 'switch')
    .map((b) => b.text())
    .filter((text) => !text.includes(CHECK_ALL_TEXT))
}

describe('AboutUpdateSection 实际渲染', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    healthCurrent.value = ''
    recommended.value = '18.14.0'
    autoUpdateEnabled.value = false
    autoUpdateReady.value = true
    healthUpdateError.value = ''
    healthDiagnosis.value = ''
    healthManagedBy.value = ''
    healthPath.value = ''
    autoUpdateErrorText.value = ''
    autoUpdateSet.mockClear()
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

    // 版本表只有「应用版本 / 构建时间 / omp CLI」三行，不再有「建议 omp 版本」行。
    // 自动更新开关行（.about-auto-update）也用 version-label 做标签列对齐，
    // 但它不是版本行——按版本表容器取，别把它算进来。
    const versionRows = wrapper.findAll('.about-version > .version-row:not(.about-auto-update)')
    const labels = versionRows.map((row) => row.find('.version-label').text())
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

  it('关于区块不再重复遥测开关与状态', () => {
    const wrapper = mountSection()
    expect(wrapper.find('.about-telemetry').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('匿名使用统计')
    expect(wrapper.text()).not.toContain('待发送')
    wrapper.unmount()
  })

  it('omp 后台自动更新开关随 CLI 行渲染，点一下写 omp 配置', async () => {
    healthStatus.value = 'latest'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    // 开关本身在：不再是一句「去终端 omp setup 开」的只读说明
    const row = wrapper.find('.about-auto-update')
    expect(row.exists(), '应有自动更新开关行').toBe(true)
    expect(row.find('.version-label').text()).toBe('omp 自动更新')
    // MyToggle 自绘：外壳 span.my-toggle，开关本体是内层 button.my-toggle__track[role=switch]
    const toggle = row.find('.my-toggle__track')
    expect(toggle.exists(), '应渲染成开关控件').toBe(true)

    // 点它：写的是 omp 的 update.auto（替身 set 收到 true）
    autoUpdateSet.mockClear()
    await toggle.trigger('click')
    expect(autoUpdateSet).toHaveBeenCalledWith(true)
    wrapper.unmount()
  })

  it('读不到 omp 配置时开关禁用（不拿默认值假装已读到）', async () => {
    autoUpdateReady.value = false
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const row = wrapper.find('.about-auto-update')
    expect(row.exists()).toBe(true)
    // 自绘 MyToggle 的禁用态落在开关本体的原生 disabled 属性上（不是 is-disabled 类）
    expect(row.find('.my-toggle__track').attributes('disabled')).toBeDefined()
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

  it('自动更新开关的读写失败与 broken 诊断同时显示（互不吞）', async () => {
    // 审查发现：开关失败提示曾插进 v-else-if 链中间，status=broken 且
    // errorText 非空时「装了起不来」的诊断被吞
    healthStatus.value = 'broken'
    healthDiagnosis.value = '需要 Bun 1.3.14'
    autoUpdateErrorText.value = '保存失败'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    expect(wrapper.text()).toContain('需要 Bun 1.3.14')
    expect(wrapper.text()).toContain('保存失败')
    wrapper.unmount()
  })

  /* ---------- 第三方托管更新（本机实测：Tern 装的 omp 占了 PATH 首位） ---------- */

  it('托管态不显示「更新」按钮，改为「去 X 更新」并说明实际路径', async () => {
    // 用户报的：点「更新」后命令跑完、版本原地不动，界面上还没有别的出路。
    // 契约：托管态没有无效的更新按钮，只有去管理器升级的出口 + 原因说明。
    healthStatus.value = 'managed'
    healthManagedBy.value = 'Tern'
    healthCurrent.value = '19.0.1'
    healthPath.value = 'C:\\Users\\example\\AppData\\Local\\Tern\\omp\\bin\\omp.exe'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()
    await wrapper.vm.$nextTick()

    const buttons = actionButtons(wrapper)
    expect(buttons.some((text) => text === '更新')).toBe(false)
    const managed = buttons.find((text) => text.includes('去 Tern 更新'))
    expect(managed, '托管态应有「去 Tern 更新」按钮').toBeTruthy()
    // 说明要点出「桌面端命令无效」与「实际用的是哪一份」：否则用户不知道
    // 为什么更新不了，也不知道 PATH 上那份不是桌面端装的
    expect(wrapper.text()).toContain('Tern 安装并管理的')
    expect(wrapper.text()).toContain('Tern\\omp\\bin\\omp.exe')
    wrapper.unmount()
  })

  it('点「去 X 更新」打开托管方站点（已知托管方才有落点）', async () => {
    healthStatus.value = 'managed'
    healthManagedBy.value = 'Tern'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()

    const button = wrapper.findAll('button').find((b) => b.text().includes('去 Tern 更新'))
    expect(button).toBeTruthy()
    await button!.trigger('click')

    // Tern 站点已知：给了确定去处，不是一句「请自行查找」
    expect(openExternalUrlMock).toHaveBeenCalledWith('https://stencil.so/tern')
    wrapper.unmount()
  })

  it('未知托管方不瞎指去处：按钮不给错链接', async () => {
    // Rust 认出了管理器但前端没有收录它的站点：宁可只给文字说明，
    // 也不打开一个猜出来的 URL
    healthStatus.value = 'managed'
    healthManagedBy.value = 'Some New Tool'
    const wrapper = mountSection()
    await wrapper.vm.$nextTick()

    const button = wrapper.findAll('button').find((b) => b.text().includes('Some New Tool'))
    expect(button).toBeTruthy()
    openExternalUrlMock.mockClear()
    await button!.trigger('click')
    expect(openExternalUrlMock).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
