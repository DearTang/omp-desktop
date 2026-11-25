/**
 * 项目下拉的「新会话（选分支…）」：原顶栏「+」下拉删除后，分支会话的唯一入口。
 * 锁两件事：菜单首组里有这一项；点它派发 branch 事件而不是被当成项目路径 select。
 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import ProjectMenu from '@/views/workbench/components/ProjectMenu.vue'

setupMyUII18n(i18n)

const options = [{ path: 'F:/a', name: '项目 A', type: 'dev' }]

function mountMenu() {
  return mount(ProjectMenu, {
    props: { options, currentPath: 'F:/a' },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('ProjectMenu：新会话（选分支…）入口', () => {
  it('菜单首组带分支项，且排在项目列表之前', () => {
    const wrapper = mountMenu()
    const items = wrapper.findComponent({ name: 'MyDropdown' }).props('items') as Array<{
      command?: string
      label?: string
    }>
    const commands = items.map((item) => item.command)
    expect(commands).toHaveLength(3)
    expect(commands[1]).toBe('__branch_session__')
    expect(commands[2]).toBe('F:/a')
    wrapper.unmount()
  })

  it('点分支项只派发 branch，不派发 select', () => {
    const wrapper = mountMenu()
    wrapper
      .findComponent({ name: 'MyDropdown' })
      .vm.$emit('command', { command: '__branch_session__', label: '新会话（选分支…）' })
    expect(wrapper.emitted('branch')).toHaveLength(1)
    expect(wrapper.emitted('select')).toBeUndefined()
    wrapper.unmount()
  })
})
