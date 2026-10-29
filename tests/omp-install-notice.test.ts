/**
 * omp 安装 / 修复进度卡（左下角常驻）的渲染验证。
 *
 * 背景：安装引导是 dismissable 对话框，用户点其他位置就消失，而后台安装要跑
 * 约 1 分钟——界面没了就完全不知道进度。这张卡接管状态展示：
 * 进行中常驻（不可误关）、失败带重试、成功给生效说明。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { ref } from 'vue'
import OmpInstallNotice from '@/components/OmpInstallNotice/index.vue'

setupMyUII18n(i18n)

const mocks = vi.hoisted(() => ({
  openGuide: vi.fn(),
  dismissInstallNotice: vi.fn(),
  appRestart: vi.fn(),
}))

vi.mock('@/composables/useOmpHealth', () => ({
  useOmpHealth: () => healthMock,
}))

// 重启走既有 app_restart 命令（与托盘重启同路径：先清场再拉起），不真重启
vi.mock('@/api/omp/commands', () => ({
  appRestart: mocks.appRestart,
}))

/** 只给组件实际消费的字段 */
function mockHealth(overrides: Record<string, unknown> = {}) {
  return {
    installing: ref(false),
    installSucceeded: ref(false),
    installError: ref(''),
    installNoticeHandled: ref(false),
    current: ref(''),
    openGuide: mocks.openGuide,
    dismissInstallNotice: mocks.dismissInstallNotice,
    ...overrides,
  }
}

let healthMock = mockHealth()

function mountCard() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(OmpInstallNotice, {
    global: { plugins: [i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  healthMock = mockHealth()
  mocks.openGuide.mockClear()
  mocks.dismissInstallNotice.mockClear()
  mocks.appRestart.mockClear()
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('OmpInstallNotice 安装进度卡', () => {
  it('安装中：常驻进度文案，不展示成功/失败内容', () => {    healthMock = mockHealth({ installing: ref(true) })
    const wrapper = mountCard()
    const text = document.body.textContent ?? ''
    expect(text).toContain('正在安装 omp CLI')
    expect(text).toContain('约需 1 分钟')
    expect(text).not.toContain('安装失败')
    wrapper.unmount()
  })

  it('启动检测后 installed=true 也不弹卡（一次性标志只在安装跑完后置位）', () => {
    // 回归：卡片可见性曾用 installed 判据，而启动健康检测就会把它置 true——
    // 已装用户每次开应用都会看到一张「刚装好、请重启」的误报卡。
    // install() 真跑完并成功才置 installSucceeded，启动检测不碰它。
    healthMock = mockHealth({ installed: ref(true), current: ref('18.13.3') })
    const wrapper = mountCard()
    const text = document.body.textContent ?? ''
    expect(text).not.toContain('已安装')
    expect(text).not.toContain('重启')
    wrapper.unmount()
  })

  it('安装失败：错误原因 + 重试入口（重试重新打开引导）', async () => {
    healthMock = mockHealth({ installError: ref('Bun 1.4.4 or newer is required') })
    const wrapper = mountCard()
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('安装失败')
    expect(text).toContain('Bun 1.4.4 or newer is required')
    await wrapper.find('button').trigger('click')
    expect(mocks.openGuide).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('安装成功：常驻卡片 + 立即重启/稍后再说（不自动收起）', async () => {
    // 用户要求：成功也不自动收起——已开的会话仍跑旧 omp 进程，
    // 卡片要把状态与重启按钮留在用户眼前，收起只由用户点「稍后再说」触发。
    vi.useFakeTimers()
    healthMock = mockHealth({ installSucceeded: ref(true), current: ref('18.13.3') })
    const wrapper = mountCard()
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('18.13.3')
    expect(text).toContain('重启应用后全部恢复可用')
    // 30 秒后仍不自动收起
    vi.advanceTimersByTime(30000)
    expect(mocks.dismissInstallNotice).not.toHaveBeenCalled()
    // 「稍后再说」收起
    const buttons = wrapper.findAll('button')
    for (const b of buttons) {
      if (b.text().includes('稍后')) {
        await b.trigger('click')
        break
      }
    }
    expect(mocks.dismissInstallNotice).toHaveBeenCalled()
    vi.useRealTimers()
    wrapper.unmount()
  })

  it('安装成功：立即重启调 app_restart（与托盘重启同路径）', async () => {
    healthMock = mockHealth({ installSucceeded: ref(true), current: ref('18.13.3') })
    const wrapper = mountCard()
    await flushPromises()
    const buttons = wrapper.findAll('button')
    for (const b of buttons) {
      if (b.text().includes('立即重启')) {
        await b.trigger('click')
        break
      }
    }
    expect(mocks.appRestart).toHaveBeenCalled()
    wrapper.unmount()
  })
})
