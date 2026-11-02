/**
 * 版本不一致时的界面契约。
 *
 * 钉住一件事：桌面端过旧（握手超时）时，远程端**不挂载桌面界面**，而是显示
 * 「请升级桌面端」的明确提示。挂着界面只会让每个按钮超时 60 秒——用户看到
 * 的现象是「卡住了」而不是「版本不对」，这是最难查的一类故障。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia } from 'pinia'
import { createRouter, createWebHashHistory } from 'vue-router'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import App from '@/mobile/App.vue'
import { remote } from '@/mobile/store'

enableAutoUnmount(afterEach)
setupMyUII18n(i18n as unknown as Parameters<typeof setupMyUII18n>[0])
const pinia = createPinia()
// 桌面 App 内部用 useRoute：给一个最小 router，只为让 setup 能跑起来
const router = createRouter({
  history: createWebHashHistory(),
  routes: [{ path: '/:rest(.*)', component: { template: '<div />' } }],
})

/** 把 store 摆到「已连上但握手失败」的状态（桌面端过旧）。 */
function seedIncompatible() {
  remote.fatal.value = ''
  remote.link.state = 'ready'
  remote.link.access = 'control'
  remote.auth.state = 'none'
  remote.incompatible.value = true
}

afterEach(() => {
  remote.incompatible.value = false
  remote.serverNotice.value = ''
  remote.fatal.value = ''
  remote.link.state = 'error'
})

describe('远程端版本不一致界面', () => {
  it('握手失败时显示版本提示，不挂载桌面界面', async () => {
    seedIncompatible()
    const wrapper = mount(App, { global: { plugins: [ElementPlus, i18n, pinia] } })
    await flushPromises()

    expect(wrapper.find('.version-mismatch').exists()).toBe(true)
    // 桌面壳不能挂载：它的每个按钮都会走到不存在的命令代理
    expect(wrapper.find('.workbench-shell').exists()).toBe(false)
    const text = wrapper.text()
    expect(text).toContain('桌面端版本过旧')
    expect(text).toContain('升级桌面端')
  })

  it('握手成功时不显示版本提示（桌面界面由 omp-workbench 测试覆盖）', async () => {
    remote.fatal.value = ''
    remote.link.state = 'ready'
    remote.link.access = 'control'
    remote.auth.state = 'none'
    remote.desktop.value = { version: '1.76.0', capabilities: ['cmd-proxy'] }
    const wrapper = mount(App, { global: { plugins: [ElementPlus, i18n, pinia, router] } })
    await flushPromises()

    expect(wrapper.find('.version-mismatch').exists()).toBe(false)
    // 门开着：渲染的是桌面 App 而非验证码/提示视图。不断言 shell 内部结构——
    // 最小 router 不渲染桌面的 layouts，那是 omp-workbench 的职责。
    expect(wrapper.findComponent(App).exists()).toBe(true)
    expect(wrapper.find('.fatal').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('桌面端版本过旧')
  })

  it('收到服务端公告后显示刷新横幅，可关闭', async () => {
    remote.fatal.value = ''
    remote.link.state = 'ready'
    remote.link.access = 'control'
    remote.auth.state = 'none'
    remote.desktop.value = { version: '1.76.0', capabilities: ['cmd-proxy'] }
    remote.serverNotice.value = '1.77.0'
    const wrapper = mount(App, { global: { plugins: [ElementPlus, i18n, pinia, router] } })
    await flushPromises()

    expect(wrapper.find('.update-banner').exists()).toBe(true)
    expect(wrapper.text()).toContain('1.77.0')
    // 关闭后横幅消失，但桌面界面还在
    await wrapper.find('.update-dismiss').trigger('click')
    expect(wrapper.find('.update-banner').exists()).toBe(false)
    expect(wrapper.find('.version-mismatch').exists()).toBe(false)
  })

  it('没有公告时不显示刷新横幅', async () => {
    remote.fatal.value = ''
    remote.link.state = 'ready'
    remote.link.access = 'control'
    remote.auth.state = 'none'
    remote.desktop.value = { version: '1.76.0', capabilities: ['cmd-proxy'] }
    remote.serverNotice.value = ''
    const wrapper = mount(App, { global: { plugins: [ElementPlus, i18n, pinia, router] } })
    await flushPromises()

    expect(wrapper.find('.update-banner').exists()).toBe(false)
  })
})
