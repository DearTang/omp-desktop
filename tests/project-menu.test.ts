import { afterEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { readFile } from 'node:fs/promises'
import { nextTick } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import ProjectMenu from '@/views/workbench/components/ProjectMenu.vue'
import type { ProjectOption } from '@/views/workbench/components/workbench-types'

enableAutoUnmount(afterEach)
setupMyUII18n(i18n)

const PROJECTS: ProjectOption[] = [
  { path: 'F:/work/ompDesktop', name: 'ompDesktop', type: 'dev' },
  { path: 'F:/work/OmniDo', name: 'OmniDo', type: 'dev' },
  { path: 'F:/work/tools', name: 'Tools', type: 'dev' },
  {
    path: 'remote:alpha',
    name: 'Alpha API',
    type: '',
    remote: { hostName: 'Prod Server', backend: 'omp', detail: '/srv/alpha' },
  },
]

async function mountMenu(canCreateRemote = true) {
  const pinia = createPinia()
  const wrapper = mount(ProjectMenu, {
    props: { options: PROJECTS, currentPath: PROJECTS[0]!.path, canCreateRemote },
    slots: { default: '<button type="button">选择项目</button>' },
    global: { plugins: [pinia, i18n, ElementPlus] },
    attachTo: document.body,
  })
  await wrapper.get('button').trigger('click')
  await nextTick()
  await flushPromises()
  return wrapper
}

function optionLabels(wrapper: VueWrapper): string[] {
  return [...document.querySelectorAll<HTMLElement>('.project-menu-popper .project-menu-option')]
    .map((element) => element.querySelector('.project-option-name')?.textContent?.trim() ?? '')
}

async function search(wrapper: VueWrapper, value: string) {
  const input = document.querySelector<HTMLInputElement>('.project-menu-popper .project-menu-search input')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flushPromises()
}

describe('项目菜单', () => {
  it('默认展示分组与项目，列表具有限高滚动容器', async () => {
    const wrapper = await mountMenu()
    expect(optionLabels(wrapper)).toHaveLength(4)
    expect(document.body.textContent).toContain('本机项目')
    expect(document.body.textContent).toContain('远程项目')
    expect(document.querySelector('.project-menu-list')?.className).toContain('project-menu-list')
    const style = await readFile('src/views/workbench/components/ProjectMenu.vue', 'utf8')
    expect(style).toMatch(/\.project-menu-list\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/s)
    // 弹层自身按 reka 的可用高度收缩，内层 flex 让列表滚动而搜索框留驻（窗口压小时不再顶出视口）
    expect(style).toMatch(/\.my-popper\.project-menu-popper\s*\{[^}]*max-height:\s*var\(--reka-popper-available-height/s)
    expect(document.querySelectorAll('.project-menu-action')).toHaveLength(2)
    wrapper.unmount()
  })

  it('搜索项目名大小写不敏感，保留新建动作并发出选择事件', async () => {
    const wrapper = await mountMenu()
    await search(wrapper, 'omnido')
    expect(optionLabels(wrapper)).toEqual(['OmniDo'])
    expect(document.querySelectorAll('.project-menu-action')).toHaveLength(2)

    const option = document.querySelector<HTMLElement>('.project-menu-option')!
    option.click()
    await nextTick()
    await flushPromises()
    expect(wrapper.emitted('select')).toEqual([[PROJECTS[1]!.path]])
    wrapper.unmount()
  })

  it('搜索远程项目的主机与目录信息', async () => {
    const wrapper = await mountMenu()
    await search(wrapper, 'PROD server')
    expect(optionLabels(wrapper)).toHaveLength(1)
    expect(optionLabels(wrapper)[0]).toContain('Alpha API')

    await search(wrapper, '/SRV/ALPHA')
    expect(optionLabels(wrapper)).toHaveLength(1)
    wrapper.unmount()
  })

  it('无匹配显示空态，清空后恢复完整列表', async () => {
    const wrapper = await mountMenu()
    await search(wrapper, 'not-a-project')
    expect(optionLabels(wrapper)).toHaveLength(0)
    expect(document.querySelector('.project-menu-empty')?.textContent?.trim()).toBe('没有匹配的项目')

    await search(wrapper, '')
    expect(optionLabels(wrapper)).toHaveLength(4)
    wrapper.unmount()
  })

  it('新建项目与新建远程项目分别派发原事件', async () => {
    const wrapper = await mountMenu()
    const actions = [...document.querySelectorAll<HTMLButtonElement>('.project-menu-action')]
    actions[0]!.click()
    actions[1]!.click()
    await nextTick()
    await flushPromises()
    expect(wrapper.emitted('create')).toHaveLength(1)
    expect(wrapper.emitted('createRemote')).toHaveLength(1)
    wrapper.unmount()
  })

  it('桌面端隐藏新建远程项目时只保留本机新建动作', async () => {
    const wrapper = await mountMenu(false)
    expect(document.querySelectorAll('.project-menu-action')).toHaveLength(1)
    wrapper.unmount()
  })
})
