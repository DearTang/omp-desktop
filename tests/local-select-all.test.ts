import { defineComponent, h, nextTick, withDirectives } from 'vue'
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { localSelectAll } from '@/directives/modules/localSelectAll'

function mountSurface() {
  return mount(defineComponent({
    setup: () => () => h('section', [
      h('button', { 'data-select-all-exclude': '' }, '工具栏'),
      withDirectives(h('div', { class: 'content' }, [
        h('span', { 'data-select-all-exclude': '' }, '行号'),
        h('span', { class: 'text' }, '正文一'),
        h('span', { class: 'text' }, '正文二'),
      ]), [[localSelectAll, '.text']]),
    ]),
  }), { attrs: { tabindex: '-1' } })
}

const press = (target: Element, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

describe('局部 Ctrl/Cmd+A', () => {
  it('跨多个内容节点建立选区，排除工具栏与行号', async () => {
    const wrapper = mountSurface()
    const event = press(wrapper.find('.content').element)
    expect(event.defaultPrevented).toBe(true)
    const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null
    expect(range?.startContainer.parentElement?.textContent).toBe('正文一')
    expect(range?.endContainer.parentElement?.textContent).toContain('正文二')
    expect(window.getSelection()?.toString()).toContain('正文二')
    expect(window.getSelection()?.toString()).not.toContain('工具栏')
    expect(window.getSelection()?.toString()).not.toContain('行号')
    expect(window.getSelection()?.rangeCount).toBe(1)
    await nextTick()
    wrapper.unmount()
  })

  it('Cmd+A 同样生效，输入框内仍走原生行为', () => {
    const wrapper = mount(defineComponent({
      setup: () => () => h('section', [
        withDirectives(h('div', { class: 'content' }, '正文'), [[localSelectAll, null]]),
        h('textarea', { class: 'editor' }),
      ]),
    }))
    expect(press(wrapper.find('.content').element, { ctrlKey: false, metaKey: true }).defaultPrevented).toBe(true)
    const editor = wrapper.find('textarea')
    ;(editor.element as HTMLTextAreaElement).focus()
    expect(press(editor.element).defaultPrevented).toBe(false)
    wrapper.unmount()
  })

  it('内容只有排除项时清空选区，不回退到整个文档', () => {
    const wrapper = mount(defineComponent({
      setup: () => () => h('div', [
        h('span', { 'data-select-all-exclude': '' }, '仅工具栏'),
        withDirectives(h('div', { class: 'empty-content' }), [[localSelectAll, null]]),
      ]),
    }))
    expect(press(wrapper.find('.empty-content').element).defaultPrevented).toBe(true)
    expect(window.getSelection()?.rangeCount).toBe(0)
    wrapper.unmount()
  })
})
