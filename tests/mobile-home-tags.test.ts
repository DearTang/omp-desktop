/**
 * 手机首页的项目标签串联：按标签两级分组渲染、workspace 视图标签行、
 * 编辑面板打开与保存。分组纯逻辑已在 mobile-tab-groups.test.ts 钉住，
 * 这里只验证 HomeView 把数据接到模板上（remote.tabs → 两级结构）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import HomeView from '@/mobile/views/HomeView.vue'
import { remote, type TabView } from '@/mobile/store'

enableAutoUnmount(afterEach)

const PREF_KEY = 'omp-remote-home-pref'

function seedTabs() {
  const base = {
    runtime: 'r1',
    status: 'idle',
    unread: false,
    mode: '',
    exited: false,
    exitCode: null,
    createdAt: 1,
    updatedAt: 5,
  }
  const tabs: TabView[] = [
    { ...base, id: 'a', sessionId: 'a', title: '会话A', cwd: 'F:/work/omp', tags: ['工作'] },
    { ...base, id: 'b', sessionId: 'b', title: '会话B', cwd: 'F:/work/site', tags: [] },
  ]
  remote.tabs.value = tabs
}

function mountHome() {
  return mount(HomeView, {
    props: { compact: false },
    global: { plugins: [i18n, ElementPlus] },
  })
}

afterEach(() => {
  remote.tabs.value = []
  sessionStorage.clear()
})

describe('手机首页：项目标签', () => {
  it('按标签视图渲染两级结构，未标签组用本地化文案且沉底', async () => {
    seedTabs()
    sessionStorage.setItem(PREF_KEY, JSON.stringify({ organize: 'tag', sortBy: 'updated', collapsed: [] }))
    const wrapper = mountHome()
    await flushPromises()

    const heads = wrapper.findAll('.group-head .group-label').map((node) => node.text())
    expect(heads).toEqual(['工作', '未打标签'])
    // 第二层是项目子头，每项下挂各自的会话卡片
    const projectHeads = wrapper.findAll('.tag-project-head .tag-project-label').map((node) => node.text())
    expect(projectHeads).toEqual(['work / omp', 'work / site'])
    expect(wrapper.findAll('.tab-card')).toHaveLength(2)
    wrapper.unmount()
  })

  it('workspace 视图分组头下渲染标签行，铅笔打开编辑面板并保存关闭', async () => {
    seedTabs()
    const wrapper = mountHome()
    await flushPromises()

    const rows = wrapper.findAll('.group-tags')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('工作')

    await rows[0]!.find('.group-tag-edit').trigger('click')
    await flushPromises()
    const editor = wrapper.find('.tag-editor')
    expect(editor.exists()).toBe(true)
    expect(editor.text()).toContain('工作')

    await editor.findAll('button').find((b) => b.text() === '保存')!.trigger('click')
    await flushPromises()
    // 未连接 relay 时 transport 为空：保存只是本地关闭面板，不抛错
    expect(wrapper.find('.tag-editor').exists()).toBe(false)
    wrapper.unmount()
  })
})
