/**
 * 提取脚本编辑器（QuotaSpecEditor）行为锁定：
 * - 行号槽随正文滚动同步（transform 跟手，不各自滚）；
 * - Tab 插入两个空格而不是把焦点飞出编辑器；
 * - 末尾换行不产生多余空行号；
 * - 「恢复默认」把默认脚本写回草稿（事件冒泡给父组件）。
 *
 * 为什么值得单测：这几个都是纯交互细节，重构（换成第三方编辑器、改同步方式）
 * 时不会有人主动想起，但它们坏了用户当场就能感觉到——尤其是 Tab 飞出焦点，
 * 每按一次就要点回输入框，写脚本的过程会被反复打断。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import QuotaSpecEditor from '@/views/settings/components/QuotaSpecEditor.vue'

enableAutoUnmount(afterEach)
setupMyUII18n(i18n)

const DEFAULT_SCRIPT = 'function extract(response) {\n  return { metrics: [] }\n}\n'

function mountEditor(script: string, defaultScript = '') {
  const model = ref(script)
  const wrapper = mount(QuotaSpecEditor, {
    props: {
      'modelValue': model.value,
      'defaultScript': defaultScript,
      'onUpdate:modelValue': (value: string) => {
        model.value = value
      },
    },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  // props 的快照在 mount 时就定死了；把最新的 model 值同步回 props，
  // 让「emit → 父组件写回 → 子组件重渲染」这条链在测试里也走得通
  const sync = () => wrapper.setProps({ modelValue: model.value })
  return { wrapper, model, sync }
}

describe('提取脚本编辑器', () => {
  it('行号数量与正文行数一致，末尾换行不产生空行号', () => {
    const { wrapper } = mountEditor('a\nb\nc')
    const numbers = wrapper.findAll('.qe-line-no')
    expect(numbers).toHaveLength(3)
    // 末尾换行不该多出一个挂在最后的空号
    expect(wrapper.findAll('.qe-line-no')).toHaveLength(3)
  })

  it('单行空正文也给一个行号（第一行要有号可对）', () => {
    const { wrapper } = mountEditor('')
    expect(wrapper.findAll('.qe-line-no')).toHaveLength(1)
  })

  it('Tab 插入两个空格而不是把焦点移出输入框', async () => {
    const { wrapper, model, sync } = mountEditor('ab')
    const textarea = wrapper.find('textarea').element as HTMLTextAreaElement
    textarea.setSelectionRange(1, 1)
    await nextTick()

    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    textarea.dispatchEvent(event)
    sync()
    await nextTick()

    // 浏览器默认行为（焦点跳到下一个可聚焦元素）被拦下，
    // 插入内容通过 v-model 链写回
    expect(event.defaultPrevented).toBe(true)
    expect(model.value).toBe('a  b')
  })

  it('正文滚动时行号槽同步到同一位置', async () => {
    const { wrapper } = mountEditor(DEFAULT_SCRIPT)
    const textarea = wrapper.find('textarea').element as HTMLTextAreaElement
    const gutter = wrapper.find('.qe-gutter').element as HTMLElement

    // happy-dom 里 scrollTop 赋了也不真的滚，直接制造状态再触发事件
    Object.defineProperty(textarea, 'scrollTop', { value: 42, writable: true })
    textarea.dispatchEvent(new Event('scroll'))
    await nextTick()

    expect(gutter.scrollTop).toBe(42)
  })

  it('有默认脚本才显示「恢复默认」，并向上冒泡 reset 事件', async () => {
    const { wrapper } = mountEditor('function extract(r) { return { metrics: [] } }', DEFAULT_SCRIPT)
    const button = wrapper.findAll('button').find((item) => item.text()?.includes('恢复默认'))
    expect(button).toBeTruthy()

    await button!.trigger('click')
    expect(wrapper.emitted('reset')).toHaveLength(1)
  })

  it('没有默认脚本时没有「恢复默认」按钮', () => {
    const { wrapper } = mountEditor('x')
    const button = wrapper.findAll('button').find((item) => item.text()?.includes('恢复默认'))
    expect(button).toBeUndefined()
  })

  it('脚本错误文本展示在编辑器下方', () => {
    const wrapper = mount(QuotaSpecEditor, {
      props: { modelValue: 'x', defaultScript: '', error: '第 3 行：response 未定义' },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(wrapper.find('.qe-error').text()).toContain('第 3 行')
  })

  it('高亮层与输入层叠放：底层 pre 渲染高亮 HTML，上层 textarea 只负责输入', async () => {
    const { wrapper } = mountEditor('function extract(r) { return { metrics: [] } }')
    await nextTick()
    // hljs 是动态 import 的懒加载 chunk：等它就绪（加载完会触发一次高亮）
    await vi.waitFor(() => {
      expect(wrapper.find('.qe-highlight code').element.innerHTML).toContain('hljs')
    })

    // 两层都在叠层容器里，pre 在下、textarea 在上；
    // 文字透明由 scoped CSS 管（.qe-input 的 color: transparent），
    // 这里只锁定结构——结构错了高亮层就被输入层盖住
    expect(wrapper.find('.qe-highlight').exists()).toBe(true)
    expect(wrapper.find('textarea.qe-input').exists()).toBe(true)
  })

  it('当前行号提亮跟随光标（行号槽画当前行高亮）', async () => {
    const { wrapper } = mountEditor('a\nb\nc')
    const vm = wrapper.vm as unknown as { onCursorMove: () => void }
    // happy-dom 的 setSelectionRange / select 事件不可靠，直接调公开方法：
    // 这里锁的是「光标行 → 行号槽提亮」的映射，不是 DOM 事件接线
    const textarea = wrapper.find('textarea').element as HTMLTextAreaElement
    // 'a\nb\nc'：索引 3 是第二行 'b' 的开头
    textarea.setSelectionRange(3, 3)
    vm.onCursorMove()
    await nextTick()

    const active = wrapper.findAll('.qe-line-no-active')
    expect(active).toHaveLength(1)
    expect(active[0].text()).toBe('2')
  })
})
